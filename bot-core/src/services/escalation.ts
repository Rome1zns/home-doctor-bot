// OWNER: PROMPT 6 (Эскалация) — реализация. Сигнатура фабрики/портов заморожена.
//
// EscalationService — механика передачи клиента менеджеру (TZ §11, ARCHITECTURE §3.7):
//   (a) запись Escalation в таблицу escalations (reason, created_at);
//   (b) выключение бота по диалогу — ConversationService.setBotEnabled(false);
//   (c) уведомление менеджера (config.manager.whatsapp) через активный канал;
//   (d) событие воронки 'escalated' — ConversationService.logEvent.
//
// Идемпотентность — по АКТИВНОЙ (resolved_at IS NULL) эскалации диалога: пока она открыта,
// повторный escalate ничего не дублирует. escalate реализован как «converge»: для новой
// эскалации всегда уведомляет менеджера (ключ дедупликации — открытая строка, а НЕ флаг
// bot_enabled: после resolve флаг может оставаться false, но новую причину менеджер обязан
// узнать); для уже открытой — довыполняет недостающие шаги (recovery после частичного сбоя:
// гарантирует, что бот выключен и менеджер уведомлён). Триггеры эскалации (чек/реальное
// фото/агрессия/вне компетенции) определяет агент-оркестратор — здесь только механика.

import type { SupabaseClient } from '@supabase/supabase-js';
import type { AppConfig } from '../config/env.js';
import type { Logger } from '../config/logger.js';
import { getSupabase } from '../db/client.js';
import type {
  Channel,
  ChannelAdapter,
  ConversationService,
  EscalateInput,
  Escalation,
  EscalationReason,
  EscalationService,
  IsoDateString,
  Uuid,
} from '../domain/index.js';

/**
 * Резолвер контакта клиента в его КАНАЛЕ-источнике (не в канале уведомления консультанту).
 * Сейчас нужен для Instagram: консультанту нужен @username клиента (номера у IG-клиента нет), а
 * получить его можно ТОЛЬКО там, где есть IG-токен (cf-worker). Инжектится опционально — в
 * WhatsApp-рантайме (VPS) отсутствует, там контакт клиента = номер телефона (Baileys getContactInfo).
 */
export interface ClientContactResolver {
  /**
   * Профиль клиента по его идентификатору в канале (IGSID): @username и/или name. undefined — профиль
   * недоступен (эскалация продолжается с пометкой «контакт не определён»). Best-effort.
   *
   * Ключевое свойство: имя берётся из канального сигнала текущего клиента (Graph API / pushName), а не
   * из произвольной строки, которую LLM могла сохранить в clients.name — устраняет первопричину
   * фантомных клиентов в уведомлениях эскалации.
   */
  resolveProfile(channelUserId: string): Promise<{ username?: string; name?: string } | undefined>;
}

export interface EscalationServiceDeps {
  config: AppConfig;
  logger: Logger;
  /** Активный канал — для отправки уведомления менеджеру. */
  channel: ChannelAdapter;
  /** Для выключения бота по диалогу и записи событий. */
  conversations: ConversationService;
  /**
   * Опц.: резолвер контакта клиента в его канале-источнике (Instagram username). Инжектится только в
   * IG-рантайме cf-worker, где есть IG-токен; на VPS отсутствует (WhatsApp-контакт = номер телефона).
   */
  clientContact?: ClientContactResolver;
}

const ESCALATIONS_TABLE = 'escalations';

/** Строка таблицы escalations (snake_case ↔ Escalation в camelCase, см. db/schema.sql). */
interface EscalationRow {
  id: Uuid;
  conversation_id: Uuid;
  reason: EscalationReason;
  manager_notified_at: IsoDateString | null;
  resolved_at: IsoDateString | null;
  created_at: IsoDateString;
}

/** Минимальная форма ответа PostgREST, к которой приводим нетипизированный клиент. */
interface DbResult<T> {
  data: T;
  /** code — SQLSTATE Postgres (например, '23505' — нарушение UNIQUE). */
  error: { message: string; code?: string } | null;
}

/** SQLSTATE нарушения уникальности (дубль активной эскалации на диалог). */
const UNIQUE_VIOLATION = '23505';

/** Человекочитаемые причины эскалации для текста менеджеру (RU). */
const REASON_LABELS: Record<EscalationReason, string> = {
  checkout: 'оформление заказа (этап чека)',
  real_photo: 'клиент прислал реальное фото',
  aggression: 'агрессия со стороны клиента',
  out_of_scope: 'запрос вне компетенции бота',
  manual: 'ручная эскалация',
};

/**
 * Причина пустого города в уведомлении (вместо сухого «не указан»). Зависит от пути эскалации:
 * для out_of_scope+медиа → «Не успел уточнить (передача на медиа)», для сбоя обработки → «…(сбой)»
 * и т.п. По note различаем медиа-подкатегорию (видео/аудио/фото). Без счётчика шагов телеметрии.
 */
function cityFallbackReason(reason: EscalationReason, note: string | undefined): string {
  if (note && /медиа|видео|аудио|фото|изображен/iu.test(note)) {
    return 'не успел уточнить (передача на медиа)';
  }
  switch (reason) {
    case 'out_of_scope':
      return 'не успел уточнить (вне компетенции бота)';
    case 'checkout':
      return 'не успел уточнить (оформление заказа)';
    case 'aggression':
      return 'не успел уточнить (агрессия клиента)';
    default:
      return 'не указан';
  }
}

/** Человекочитаемая метка канала-источника для консультанта («откуда пишет клиент»). */
const CHANNEL_LABELS: Record<Channel, string> = {
  baileys: 'WhatsApp',
  whatsapp_cloud: 'WhatsApp',
  instagram: 'Instagram',
};

/**
 * Метка канала клиента для уведомления. Источник — context.channel (проставляется в каждой точке
 * эскалации из channel входящего сообщения); фолбэк — канал рантайма (config.channel): на VPS все
 * клиенты из WhatsApp, поэтому фолбэк корректен даже для старых вызовов без context.channel.
 */
export function escalationChannelLabel(
  context: Record<string, unknown> | undefined,
  defaultChannel: Channel,
): string {
  const raw = strField(context?.['channel']);
  if (raw && raw in CHANNEL_LABELS) return CHANNEL_LABELS[raw as Channel];
  // Неизвестный/пустой канал (неполный тестовый конфиг) — WhatsApp: канал прод-VPS.
  return CHANNEL_LABELS[defaultChannel] ?? 'WhatsApp';
}

/**
 * Выполнить запрос Supabase и привести нетипизированный ответ к DbResult<T>.
 * Клиент намеренно без generic Database (db/client.ts), поэтому типобезопасность строки —
 * на стороне этого модуля через EscalationRow.
 */
async function runQuery<T>(query: PromiseLike<unknown>): Promise<DbResult<T>> {
  return (await query) as DbResult<T>;
}

function mapRow(row: EscalationRow): Escalation {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    reason: row.reason,
    managerNotifiedAt: row.manager_notified_at,
    resolvedAt: row.resolved_at,
    createdAt: row.created_at,
  };
}

/** Канал, умеющий резолвить контакт клиента (Baileys). Прочие каналы без него — фолбэк. */
type ContactResolvingChannel = {
  getContactInfo?: (jid: string) => { phone?: string; name?: string } | undefined;
};

/** Непустая строка из значения контекста, иначе undefined. */
function strField(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Строковые поля контекста уведомления для события воронки 'escalated' (без phone: контакт-ключ
 * добор берёт из clients.channel_user_id, а `…@lid`-мусор в аналитике не нужен). `username` —
 * @username Instagram-клиента: резолвится в IG-рантайме (cf-worker), а уведомление шлёт VPS-добор,
 * поэтому username обязан пережить событие воронки, откуда добор его и прочтёт (escalationNotify.ts).
 */
function pickNotifyContext(
  context: Record<string, unknown> | undefined,
): Record<string, string> | null {
  if (!context) return null;
  const out: Record<string, string> = {};
  for (const key of ['interest', 'question', 'city', 'clientName', 'channel', 'username'] as const) {
    const value = strField(context[key]);
    if (value) out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Цифры E.164 (без «+») ТОЛЬКО для явного WhatsApp-номера: «…@s.whatsapp.net» или «+7 700…».
 * Приватный LID («…@lid») и голые идентификаторы (например, Instagram PSID — числовой, без «@»)
 * НЕ считаем номером (возвращаем undefined), чтобы не отдать консультанту мусор / битую wa.me.
 * Настоящий номер для LID-чата приходит отдельно — из канала (Baileys getContactInfo по senderPn).
 */
function phoneDigitsIfReal(value: string | null | undefined): string | undefined {
  if (!value || value.includes('@lid')) return undefined;
  let digits: string | undefined;
  if (value.endsWith('@s.whatsapp.net')) {
    digits = (value.split('@')[0] ?? '').replace(/\D/g, '');
  } else if (value.startsWith('+')) {
    digits = value.replace(/\D/g, '');
  } else {
    return undefined; // голый идентификатор (Instagram PSID и т.п.) — это НЕ телефон
  }
  return digits.length >= 8 && digits.length <= 15 ? digits : undefined;
}

/**
 * Нормализовать телефон из ЛЮБОГО формата (вкл. голые цифры E.164 из clients.phone). Строже
 * phoneDigitsIfReal по LID/PSID (отвергает «…@lid» и слишком длинные числовые Instagram-IGSID),
 * но ДОПУСКАЕТ голые цифры — именно так номер хранится в БД после persist-а из senderPn.
 * 8–15 цифр — диапазон E.164 (международные номера). Instagram IGSID обычно длиннее или содержит
 * не-цифры, поэтому длина 8–15 + «только цифры» — надёжный отличитель телефона от IGSID/PSID.
 */
function normalizePhoneDigits(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  if (value.includes('@lid') || value.includes('@s.whatsapp.net')) {
    return phoneDigitsIfReal(value); // JID → стандартная обработка
  }
  let digits = value.replace(/\D/g, ''); // снимаем «+», пробелы, дефисы
  if (digits.length === 11 && digits.startsWith('8')) {
    digits = '7' + digits.slice(1);
  }
  return digits.length >= 8 && digits.length <= 15 ? digits : undefined;
}

/**
 * Восстановить телефон/город из БД, когда их нет в контексте эскалации. Возвращает нормализованные
 * цифры телефона (если clients.phone — валидный E.164-подобный номер) и город. Best-effort: ошибка
 * чтения БД не роняет эскалацию — возвращаем undefined, buildManagerMessage покажет «не определён».
 *
 * Это последний эшелон закрытия утечки телефона для LID-чатов (инцидент фантомных эскалаций):
 * оркестратор persist-ит реальный номер из senderPn в clients.phone (см. orchestrator.ts), поэтому
 * даже после рестарта VPS / истечения 6ч in-memory кэша канала здесь номер восстанавливается из БД.
 */
async function resolveClientFromDb(
  conversations: ConversationService,
  conversationId: Uuid,
  log: Logger,
): Promise<{ phone?: string; city?: string }> {
  try {
    const client = await conversations.getClientByConversation(conversationId);
    if (!client) return {};
    // normalizePhoneDigits (не phoneDigitsIfReal): client.phone — голые цифры из БД, их тоже берём.
    const phone = normalizePhoneDigits(client.phone ?? undefined);
    const city = client.city?.trim() || undefined;
    return { ...(phone ? { phone } : {}), ...(city ? { city } : {}) };
  } catch (error) {
    log.warn('эскалация: не удалось прочитать клиента из БД для backsup телефона/города', {
      conversationId,
      error: error instanceof Error ? error.message : String(error),
    });
    return {};
  }
}

/**
 * Дополнить контекст эскалации телефоном/городом из БД, если их нет в context. Не перезаписывает
 * уже заданные значения (контекст от точки эскалации приоритетнее). Возвращает НОВЫЙ объект context.
 */
async function enrichContextFromDb(
  conversations: ConversationService,
  input: EscalateInput,
  log: Logger,
): Promise<EscalateInput> {
  const ctx = input.context ?? {};
  const hasPhone = Boolean(phoneDigitsIfReal(strField(ctx['phone'])));
  const hasCity = Boolean(strField(ctx['city']));
  if (hasPhone && hasCity) return input; // обе точки уже заполнены — БД не дёргаем
  const fromDb = await resolveClientFromDb(conversations, input.conversationId, log);
  const merged: Record<string, unknown> = { ...ctx };
  if (!hasPhone && fromDb.phone) merged['phone'] = fromDb.phone;
  if (!hasCity && fromDb.city) merged['city'] = fromDb.city;
  return { ...input, context: merged };
}

/**
 * Нормализовать Instagram username для показа консультанту: снять ведущий «@» и пробелы, чтобы не
 * задвоить символ (Meta отдаёт username без «@»). Пусто/мусор → undefined (тогда покажем «не определён»).
 */
function normalizeUsername(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const clean = value.trim().replace(/^@+/, '').trim();
  return clean.length > 0 ? clean : undefined;
}

/**
 * Текст уведомления консультанту: понятный, пригодный для связи. Первой строкой данных — КАНАЛ
 * (WhatsApp/Instagram), чтобы консультант сразу видел, откуда клиент. Далее — строка «Контакт»,
 * СТРОГО зависящая от канала-источника:
 *   • WhatsApp → реальный номер телефона «+…» (а НЕ приватный «…@lid»): канал резолвит его из senderPn
 *     (Baileys.getContactInfo по `from`/channelUserId); кликабельный для звонка/чата.
 *   • Instagram → @username клиента (номера у IG-клиента нет): резолвится в IG-рантайме и приезжает
 *     сюда через context.username (см. enrichClientContact / VPS-добор escalationNotify.ts).
 * Если контакт определить не удалось — ЯВНАЯ пометка «не определён …, проверьте диалог» (а не тихая
 * неопределённость): консультант сразу видит, что нужна ручная проверка. Плюс имя из профиля, город и
 * краткая суть. Никакого служебного мусора (wa.me-дубль, UUID диалога, сырой «…@lid»/PSID).
 *
 * ИМЯ КЛИЕНТА — только из канального сигнала текущего события эскалации: WhatsApp pushName
 * (ctx.clientName от оркестратора/ingress, либо Baileys getContactInfo) либо имя профиля Instagram
 * (ctx.clientName от enrichClientContact). clients.name (бывшее имя, свободно сохраняемое LLM через
 * save_client_info) намеренно НЕ используется — это была первопричина фантомных клиентов.
 * Если канальный сигнал имени отсутствует → «неизвестен» (а не выдуманное имя).
 *
 * Экспорт — для добора неуведомлённых эскалаций (escalationNotify.ts) тем же текстом.
 */
export function buildManagerMessage(
  input: EscalateInput,
  channel: ChannelAdapter,
  defaultChannel: Channel,
): string {
  const ctx = input.context ?? {};
  const contactKey = strField(ctx['phone']); // = client.channelUserId (для LID-чата «…@lid»)
  const resolved = contactKey
    ? (channel as ContactResolvingChannel).getContactInfo?.(contactKey)
    : undefined;
  // Порядок resolution телефона: канальный кэш (getContactInfo по LID) → JID-нормализация → голые
  // цифры из БД (normalizePhoneDigits допускает их, в отличие от phoneDigitsIfReal — нужно для
  // backsup-а из clients.phone после того, как enrichContextFromDb подложил реальный номер в context).
  const digits = normalizePhoneDigits(resolved?.phone) ?? normalizePhoneDigits(strField(ctx['clientPhone'])) ?? normalizePhoneDigits(strField(ctx['phone']));
  const username = normalizeUsername(strField(ctx['username']));

  // Имя — только из канального сигнала (pushName WhatsApp / имя профиля Instagram). Никогда не из
  // clients.name (туда LLM мог записать произвольную строку — источник фантомных клиентов).
  const name = strField(ctx['clientName']) ?? strField(resolved?.name);
  const interest = strField(ctx['interest']);
  const question = strField(ctx['question']);
  const city = strField(ctx['city']);
  const note = strField(input.note);
  const channelLabel = escalationChannelLabel(ctx, defaultChannel);

  const lines: string[] = ['🔔 Требуется консультант', ''];
  lines.push(`Канал: ${channelLabel}`);
  lines.push(`Клиент: ${name ?? 'неизвестен'}`);
  // Контакт — по каналу-источнику: Instagram → @username; WhatsApp → номер телефона + кликабельный
  // wa.me (оператор получает уведомление В WhatsApp — тап по ссылке открывает диалог с клиентом).
  if (channelLabel === 'Instagram') {
    if (username) {
      lines.push(`Контакт: @${username} (Instagram Direct)`);
    } else {
      lines.push('Контакт: не определён — клиент пишет из Instagram, ответьте в Direct (проверьте диалог)');
    }
  } else if (digits) {
    lines.push(`Контакт: +${digits} (WhatsApp)`);
    lines.push(`Чат: https://wa.me/${digits}`);
  } else {
    lines.push('Контакт: не определён — клиент пишет из WhatsApp, ответьте через админ-панель (проверьте диалог)');
  }
  if (interest) lines.push(`Интересовался: ${interest}`);
  if (question) lines.push(`Вопрос: ${question}`);
  lines.push(`Город: ${city ?? cityFallbackReason(input.reason, note)}`);
  lines.push(`Причина передачи: ${REASON_LABELS[input.reason]}`);
  // Комментарий — для путей без interest/question (фото/сбой обработки), чтобы не терять суть.
  if (note && !interest && !question) lines.push(`Комментарий: ${note}`);
  return lines.join('\n');
}

/**
 * Активный номер консультанта. Источник истины — singleton-таблица active_consultant (id=true),
 * редактируется из админ-панели. Читается на КАЖДОЙ передаче, поэтому смена номера применяется без
 * рестарта. Fallback на config.manager.whatsapp (env MANAGER_WHATSAPP) при пустой записи / ошибке
 * чтения / отсутствии таблицы — безопасная деградация (старый номер вместо тишины).
 */
async function getActiveConsultantPhone(
  db: SupabaseClient,
  config: AppConfig,
  log: Logger,
): Promise<string | null> {
  try {
    const { data, error } = await runQuery<{ phone: string | null } | null>(
      db.from('active_consultant').select('phone').eq('id', true).maybeSingle(),
    );
    if (error) {
      log.warn('active_consultant: ошибка чтения — fallback на env', { error: error.message });
      return config.manager.whatsapp;
    }
    const phone = data?.phone?.trim();
    return phone && phone.length > 0 ? phone : config.manager.whatsapp;
  } catch (error) {
    log.error('active_consultant: исключение чтения — fallback на env', {
      error: error instanceof Error ? error.message : String(error),
    });
    return config.manager.whatsapp;
  }
}

/**
 * Получатели уведомления об эскалации. Если задана команда config.manager.escalationNumbers —
 * возвращаем её (рассылка на всех). Иначе — одиночный active_consultant/MANAGER_WHATSAPP как раньше.
 * `?? []` — защита от неполного конфига (в т.ч. тестовых заглушек), чтобы не падать на undefined.
 * Экспорт — для добора неуведомлённых эскалаций (escalationNotify.ts): один список получателей.
 */
export async function resolveEscalationRecipients(
  db: SupabaseClient,
  config: AppConfig,
  log: Logger,
): Promise<string[]> {
  const team = config.manager.escalationNumbers ?? [];
  if (team.length > 0) {
    const normalizedTeam = team
      .map((num) => normalizePhoneDigits(num))
      .filter((num): num is string => Boolean(num));
    if (normalizedTeam.length > 0) return normalizedTeam;
  }
  const single = await getActiveConsultantPhone(db, config, log);
  if (!single) return [];
  const normalizedSingle = normalizePhoneDigits(single);
  return normalizedSingle ? [normalizedSingle] : [];
}

/**
 * Разослать уведомление ОСТАЛЬНЫМ номерам команды со сдвигом staggerMs: №2 — через один сдвиг,
 * №3 — через два и т.д. Fire-and-forget (setTimeout в долгоживущем Node-процессе VPS): паузы
 * НЕ держат лок диалога и не задерживают ответ клиенту. Сбой отправки одному номеру не влияет на
 * остальных (изолированный try/catch внутри таймера).
 */
export function scheduleStaggeredTeamNotifications(
  channel: ChannelAdapter,
  rest: string[],
  message: string,
  staggerMs: number,
  conversationId: Uuid,
  log: Logger,
): void {
  const normalizedRest = rest
    .map((to) => normalizePhoneDigits(to))
    .filter((to): to is string => Boolean(to));

  normalizedRest.forEach((to, i) => {
    const delayMs = staggerMs * (i + 1);
    setTimeout(() => {
      void (async () => {
        try {
          await channel.sendText(to, message);
          log.info('эскалация: доп.уведомление отправлено', {
            conversationId,
            position: i + 2,
            delayMs,
            recipient: to,
          });
        } catch (error) {
          log.error('эскалация: доп.уведомление не удалось', {
            conversationId,
            position: i + 2,
            recipient: to,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      })();
    }, delayMs);
  });
}

export function createEscalationService(deps: EscalationServiceDeps): EscalationService {
  const log = deps.logger.child({ service: 'escalation' });
  const db: SupabaseClient = getSupabase(deps.config);

  /**
   * Дообогатить контекст уведомления контактом клиента в его КАНАЛЕ-источнике. Для Instagram
   * консультанту нужен @username (номера у IG-клиента нет), а резолвить его можно ТОЛЬКО там, где есть
   * IG-токен (cf-worker) — поэтому username проставляем здесь, в рантайме СОЗДАНИЯ эскалации: он уйдёт
   * и в текст уведомления, и (через pickNotifyContext) в событие воронки, откуда VPS-добор его прочтёт
   * и подставит в своё сообщение. Best-effort: сбой резолва НЕ валит эскалацию — уведомление уйдёт с
   * явной пометкой «контакт не определён» (а не тихой неопределённостью), и это залогировано.
   */
  async function enrichClientContact(input: EscalateInput): Promise<void> {
    if (!deps.clientContact) return; // WhatsApp-рантайм (VPS) / нет резолвера — контакт = номер
    const context = input.context ?? {};
    if (escalationChannelLabel(context, deps.config.channel) !== 'Instagram') return;
    const igsid = strField(context['phone']); // для Instagram context.phone = IGSID
    if (!igsid) {
      log.warn('эскалация: контакт Instagram не определён — в контексте нет IGSID', {
        conversationId: input.conversationId,
      });
      return;
    }
    // Не выходим при наличии username/name в контексте: резолв всегда свежий (канальный сигнал
    // текущего клиента), перезаписывает только пустые поля.
    try {
      const profile = await deps.clientContact.resolveProfile(igsid);
      const username = normalizeUsername(profile?.username);
      const name = strField(profile?.name);
      if (username || name) {
        input.context = {
          ...context,
          ...(username ? { username } : {}),
          ...(name && !strField(context['clientName']) ? { clientName: name } : {}),
        };
      }
      if (!username && !name) {
        log.warn('эскалация: профиль Instagram-клиента не определён (Graph API вернул пусто)', {
          conversationId: input.conversationId,
        });
      }
    } catch (error) {
      log.warn('эскалация: резолв профиля Instagram-клиента не удался', {
        conversationId: input.conversationId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Активная (неразрешённая) эскалация диалога — единственный ключ идемпотентности. */
  async function findActiveEscalation(conversationId: Uuid): Promise<EscalationRow | null> {
    const { data, error } = await runQuery<EscalationRow | null>(
      db
        .from(ESCALATIONS_TABLE)
        .select('*')
        .eq('conversation_id', conversationId)
        .is('resolved_at', null)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle(),
    );
    if (error) {
      throw new Error(`escalations: не удалось проверить активную эскалацию: ${error.message}`);
    }
    return data ?? null;
  }

  /**
   * Вставить новую эскалацию. created=true — строка действительно создана этим вызовом;
   * created=false — мы проиграли гонку UNIQUE (23505) и сошлись к строке, созданной параллельным
   * процессом. Различие важно для (d): событие воронки 'escalated' логирует ТОЛЬКО создатель —
   * победитель гонки уже его залогирует, иначе будет дубль 'escalated'.
   */
  async function insertEscalation(
    input: EscalateInput,
  ): Promise<{ row: EscalationRow; created: boolean }> {
    const { data, error } = await runQuery<EscalationRow | null>(
      db
        .from(ESCALATIONS_TABLE)
        .insert({ conversation_id: input.conversationId, reason: input.reason })
        .select('*')
        .single(),
    );
    // Гонка: параллельная эскалация уже создала активную строку (UNIQUE partial index, 23505).
    // Не падаем и не дублируем — берём существующую активную (converge), как при идемпотентном пути.
    // created=false: эту строку создали НЕ мы, событие воронки залогирует победитель гонки.
    if (error?.code === UNIQUE_VIOLATION) {
      log.info('escalations: гонка вставки (23505) — converge к существующей активной', {
        conversationId: input.conversationId,
      });
      const active = await findActiveEscalation(input.conversationId);
      if (active) return { row: active, created: false };
    }
    if (error || !data) {
      throw new Error(
        `escalations: не удалось записать эскалацию: ${error?.message ?? 'пустой ответ'}`,
      );
    }
    return { row: data, created: true };
  }

  async function markNotified(id: Uuid, notifiedAt: IsoDateString): Promise<void> {
    const { error } = await runQuery<unknown>(
      db.from(ESCALATIONS_TABLE).update({ manager_notified_at: notifiedAt }).eq('id', id),
    );
    if (error) {
      // Уведомление уже ушло; провал отметки времени не критичен — логируем, не роняем поток.
      log.error('escalations: не удалось проставить manager_notified_at', { id, error });
    }
  }

  /**
   * Атомарно захватить право на уведомление: уведомляет ТОЛЬКО тот вызов, что перевёл
   * manager_notified_at из NULL в метку и получил строку обратно (UPDATE ... WHERE
   * manager_notified_at IS NULL RETURNING). Параллельные escalate, сошедшиеся на одну строку,
   * не задвоят уведомление (B4). Возвращает захваченную метку либо null (уже захвачено/ошибка).
   */
  async function claimNotification(id: Uuid): Promise<IsoDateString | null> {
    const claimedAt = new Date().toISOString();
    const { data, error } = await runQuery<EscalationRow[] | null>(
      db
        .from(ESCALATIONS_TABLE)
        .update({ manager_notified_at: claimedAt })
        .eq('id', id)
        .is('manager_notified_at', null)
        .select('*'),
    );
    if (error) {
      log.error('escalations: не удалось атомарно захватить уведомление', { id, error });
      return null; // не уверены — не уведомляем (избегаем дубля)
    }
    return Array.isArray(data) && data.length > 0 ? claimedAt : null;
  }

  /** Освободить захват (откат manager_notified_at в NULL), если отправка не удалась/пропущена. */
  async function releaseNotifyClaim(id: Uuid): Promise<void> {
    const { error } = await runQuery<unknown>(
      db.from(ESCALATIONS_TABLE).update({ manager_notified_at: null }).eq('id', id),
    );
    if (error) {
      log.error('escalations: не удалось освободить захват уведомления', { id, error });
    }
  }

  /** Записать событие воронки. Сбой аналитики не должен валить уже выполненную эскалацию. */
  async function safeLogEvent(
    conversationId: Uuid,
    payload: Record<string, unknown>,
  ): Promise<void> {
    try {
      await deps.conversations.logEvent(conversationId, 'escalated', payload);
    } catch (error) {
      log.error('escalations: не удалось записать событие воронки escalated', {
        conversationId,
        error,
      });
    }
  }

  /**
   * Гарантировать, что бот по диалогу выключен (идемпотентно). Приоритет «без двойных ответов».
   * Возвращает true, если переключение вкл→выкл выполнил ИМЕННО этот вызов (нужно для окна
   * автовключения: новая передача = новое окно), false — бот уже был выключен.
   */
  async function ensureBotDisabled(conversationId: Uuid): Promise<boolean> {
    if (await deps.conversations.isBotEnabled(conversationId)) {
      await deps.conversations.setBotEnabled(conversationId, false);
      return true;
    }
    return false;
  }

  /**
   * Назначить автовключение бота: bot_reactivate_at = now + окно (ESCALATION_REACTIVATE_MS,
   * деф. 24 ч) — отсчёт от момента передачи консультанту, метка фиксированная (см.
   * core/reactivation.ts: её снимают гейт входящего и фоновый sweep, ручное вкл/выкл очищает).
   * При переходе вкл→выкл (transitioned) — безусловно: новая передача = новое окно 24 ч.
   * Если бот уже был выключен (converge/гонка параллельных escalate) — только если метки ещё нет
   * (ремонт после частичного сбоя); существующее окно НЕ сдвигаем — «не терять метку эскалации».
   * Сбой записи не валит эскалацию: критичное (бот выключен, консультант уведомлён) уже сделано,
   * а пауза без метки останется до ручного включения — прежнее поведение (залогировано).
   */
  async function scheduleAutoReactivation(conversationId: Uuid, transitioned: boolean): Promise<void> {
    const windowMs = deps.config.manager.escalationReactivateMs ?? 0;
    if (windowMs <= 0) return; // автовключение отключено конфигом — пауза бессрочная, как раньше
    const reactivateAt = new Date(Date.now() + windowMs).toISOString();
    let query = db
      .from('conversations')
      .update({ bot_reactivate_at: reactivateAt })
      .eq('id', conversationId);
    if (!transitioned) query = query.is('bot_reactivate_at', null);
    const { error } = await runQuery<unknown>(query);
    if (error) {
      log.error('эскалация: не удалось назначить автовключение бота', {
        conversationId,
        reactivateAt,
        error: error.message,
      });
    }
  }

  /**
   * Уведомить консультанта(ов) в WhatsApp. Команда (escalationNumbers) → шлём ВСЕМ со сдвигом:
   * ПЕРВЫЙ номер синхронно (его успех и есть «manager_notified»), ОСТАЛЬНЫЕ — фоновыми отложенными
   * отправками, чтобы 25-секундные паузы не держали лок и не задерживали ответ клиенту. Возвращает
   * ISO-время первой отправки либо null (нет получателей или первая отправка не удалась). Сбой не
   * отменяет эскалацию: бот уже выключен, запись создана — консультанта можно поднять через CRM.
   */
  async function notifyManager(
    escalation: Escalation,
    input: EscalateInput,
  ): Promise<IsoDateString | null> {
    const recipients = await resolveEscalationRecipients(db, deps.config, log);
    const botPhone = normalizePhoneDigits(
      (deps.channel as { getBotPhone?: () => string | undefined }).getBotPhone?.(),
    );
    const validRecipients = botPhone ? recipients.filter((to) => to !== botPhone) : recipients;

    if (validRecipients.length === 0) {
      log.warn('эскалация: получатели не заданы — отправка пропущена', {
        conversationId: escalation.conversationId,
      });
      return null;
    }

    const clientDigits =
      normalizePhoneDigits(strField(input.context?.['clientPhone'])) ??
      normalizePhoneDigits(strField(input.context?.['phone']));
    if (clientDigits && validRecipients.includes(clientDigits)) {
      log.warn('[SELF_ESCALATION_DETECTED] телефон клиента совпадает с номером консультанта', {
        conversationId: escalation.conversationId,
        clientPhone: clientDigits,
      });
    }

    const message = buildManagerMessage(input, deps.channel, deps.config.channel);
    const [firstTo, ...rest] = validRecipients;

    try {
      await deps.channel.sendText(firstTo as string, message);
      log.info('эскалация: уведомление первому консультанту отправлено', {
        conversationId: escalation.conversationId,
        recipient: firstTo,
      });
    } catch (error) {
      log.error('эскалация: не удалось отправить первому консультанту', {
        conversationId: escalation.conversationId,
        recipient: firstTo,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }

    if (rest.length > 0) {
      const staggerMs = deps.config.manager.escalationStaggerMs ?? 2500;
      scheduleStaggeredTeamNotifications(
        deps.channel,
        rest,
        message,
        staggerMs,
        escalation.conversationId,
        log,
      );
    }

    return new Date().toISOString();
  }

  /**
   * Довести эскалацию до целевого состояния идемпотентно: бот выключен (b) и менеджер
   * уведомлён (c). Безопасно вызывать повторно — пропускает уже выполненные шаги, поэтому
   * восстанавливает частично выполненную эскалацию (recovery после сбоя между шагами).
   */
  async function finalize(row: EscalationRow, input: EscalateInput): Promise<Escalation> {
    const escalation = mapRow(row);
    // (b) выключить бота — до уведомления (приоритет «без двойных ответов», TZ §11).
    const transitioned = await ensureBotDisabled(escalation.conversationId);
    // (b2) назначить автовключение через окно паузы (ПОСЛЕ setBotEnabled(false): тот очищает метку).
    await scheduleAutoReactivation(escalation.conversationId, transitioned);
    // (c) уведомить менеджера РОВНО ОДИН раз: право на отправку захватывается атомарно, поэтому
    // параллельные escalate по одной строке не задвоят уведомление (B4).
    if (!escalation.managerNotifiedAt) {
      const claimedAt = await claimNotification(escalation.id);
      if (claimedAt) {
        const notifiedAt = await notifyManager(escalation, input);
        if (notifiedAt) {
          // Отметить фактическим временем отправки (захват ставил провизорное время).
          await markNotified(escalation.id, notifiedAt);
          escalation.managerNotifiedAt = notifiedAt;
        } else {
          // Отправка не удалась/пропущена (нет MANAGER_WHATSAPP) — освободить захват для повтора.
          await releaseNotifyClaim(escalation.id);
        }
      }
    }
    return escalation;
  }

  return {
    async escalate(input: EscalateInput): Promise<Escalation> {
      const conversationId = input.conversationId;
      log.info('escalate', { conversationId, reason: input.reason });

      // Дообогатить контакт клиента (Instagram @username) ДО уведомления и записи события: тогда он
      // попадёт и в текст консультанту, и в событие воронки для VPS-добора. Мутирует input.context.
      // ПРИМЕЧАНИЕ (известный редкий край, деградирует безопасно): событие 'escalated' с username
      // пишется ОДИН раз — на создающем вызове (created=true). Если у создающего вызова резолв не
      // удался (временный сбой Graph), а у параллельного converge-вызова удался — новый username в
      // событие уже не попадёт (converge событие не переписывает), и VPS-добор покажет «контакт не
      // определён — проверьте диалог». Это safe-fallback по ТЗ; вероятность снижена ретраем резолва
      // (fetchInstagramUsername) и тем, что оба параллельных вызова обычно резолвят один и тот же id.
      await enrichClientContact(input);

      // Идемпотентность: по диалогу уже открыта эскалация — не создаём новую и не уведомляем
      // повторно; лишь довыполняем недостающие шаги (на случай прошлого частичного сбоя).
      // Исключение: при явном запросе человека (reason='manual') или если эскалация старше 5 минут,
      // закрываем старую и создаём свежую эскалацию с повторным уведомлением.
      const active = await findActiveEscalation(conversationId);
      if (active) {
        const isExplicitManual = input.reason === 'manual';
        const ageMs = Date.now() - Date.parse(active.created_at);
        const isStale = ageMs > 5 * 60 * 1000;

        if (isExplicitManual || isStale) {
          log.info('escalate: закрываем старую/повторную эскалацию для принудительного уведомления', {
            conversationId,
            oldEscalationId: active.id,
            reason: input.reason,
            ageMs,
          });
          await runQuery(
            db
              .from(ESCALATIONS_TABLE)
              .update({ resolved_at: new Date().toISOString() })
              .eq('id', active.id),
          );
        } else {
          log.info('escalate: активная эскалация уже существует — converge без дублей', {
            conversationId,
            escalationId: active.id,
          });
          return finalize(active, input);
        }
      }

      // Новая эскалация: (a) запись, затем (b) выключение бота и (c) уведомление менеджера.
      const { row, created } = await insertEscalation(input);
      const escalation = await finalize(row, input);

      // (d) событие воронки для CRM — РОВНО один раз на эскалацию. Если мы проиграли гонку
      // вставки (created=false, converge к чужой строке), 'escalated' залогирует победитель —
      // не дублируем (дубль исказил бы воронку конверсии в CRM).
      if (created) {
        await safeLogEvent(conversationId, {
          escalationId: escalation.id,
          reason: input.reason,
          notified: escalation.managerNotifiedAt !== null,
          // Суть/город/канал — для VPS-добора неуведомлённых эскалаций (escalationNotify.ts):
          // serverless-рантайм (cf-worker) не может отправить консультанту в WhatsApp сам, добор
          // восстанавливает текст уведомления из этого события.
          note: strField(input.note) ?? null,
          context: pickNotifyContext(input.context),
        });
      }

      return escalation;
    },

    async resolve(conversationId: Uuid): Promise<void> {
      const resolvedAt = new Date().toISOString();
      const { error } = await runQuery<unknown>(
        db
          .from(ESCALATIONS_TABLE)
          .update({ resolved_at: resolvedAt })
          .eq('conversation_id', conversationId)
          .is('resolved_at', null),
      );
      if (error) {
        throw new Error(`escalations: не удалось закрыть эскалацию: ${error.message}`);
      }
      log.info('resolve: активная эскалация закрыта', { conversationId });
      // Повторное включение бота здесь НЕ выполняется намеренно: это отдельное действие
      // менеджера через admin-кнопку (ConversationService.setBotEnabled(true) — P2/P5/P12),
      // чтобы бот не вернулся в диалог, который менеджер ещё ведёт (TZ §11).
    },
  };
}
