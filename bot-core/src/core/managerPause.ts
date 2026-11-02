// OWNER: ACT (вкл/выкл бота) — АВТОПАУЗА БОТА при вмешательстве живого менеджера.
//
// Задача: как только в диалог вмешался ЖИВОЙ человек (менеджер написал клиенту), бот по ЭТОМУ
// диалогу замолкает до 10:00 следующего дня (по таймзоне бизнеса), затем автоматически включается.
//
// РЕИСПОЛЬЗУЕТ инфраструктуру эскалационной паузы (core/reactivation.ts): пауза = bot_enabled=false
// + метка автоснятия conversations.bot_reactivate_at. Её снимают ТЕ ЖЕ два механизма, что и для
// эскалации: гейт входящего (autoReactivateIfDue) и фоновый sweep (sweepDueReactivations, VPS-таймер
// 60с / cron cf-worker). Отличие от эскалации ТОЛЬКО в триггере (ответ человека, а не решение бота)
// и в метке времени (фиксированные 10:00 следующего дня вместо «now + 24 ч»). Консультанта здесь НЕ
// уведомляем и эскалацию НЕ создаём: человек уже в диалоге.
//
// ОПРЕДЕЛЕНИЕ «сообщение от человека» (Правило №1 ТЗ) — по каналу:
//   • ЯВНАЯ МЕТКА (надёжно): менеджер отвечает через CRM-панель → ядро пишет messages.sender='manager'
//     и вызывает pauseForManagerReply напрямую (admin /reply). Работает для обоих каналов.
//   • КОСВЕННО (менеджер пишет НАПРЯМУЮ из приложения): исходящее сообщение с номера/аккаунта бота,
//     которого САМ БОТ не отправлял. Различение «своё эхо ↔ человек» — по id/mid собственных отправок
//     (Baileys: pre-gen messageId в channels/baileys.ts; Instagram: DO-реестр в cf-worker), плюс
//     страховка isRecentOwnOutgoing (совпадение текста со свежим исходящим бота/менеджера) — чтобы
//     сбой первичного различения НИКОГДА не заглушил бота на его же ответ. handleManagerIntervention —
//     общая точка косвенного пути обоих рантаймов.
//
// Пауза действует ТОЛЬКО на диалог этого клиента (ключ — conversations.id). Идемпотентность:
// повторное сообщение менеджера во время уже действующей паузы её НЕ продлевает (решение владельца).

import type { SupabaseClient } from '@supabase/supabase-js';
import type { Channel } from '../domain/index.js';
import type { ReactivationLog } from './reactivation.js';

const CONVERSATIONS_TABLE = 'conversations';
const CLIENTS_TABLE = 'clients';
const MESSAGES_TABLE = 'messages';
const EVENTS_TABLE = 'events';

/** Окно «свежего исходящего» для страховки от самопаузы (совпадение текста), мс. */
const OWN_ECHO_WINDOW_MS = 120_000;

/** Минимальная форма ответа PostgREST (клиент намеренно без generic Database — см. db/client.ts). */
interface DbResult<T> {
  data: T;
  error: { message: string } | null;
}

async function runQuery<T>(query: PromiseLike<unknown>): Promise<DbResult<T>> {
  return (await query) as DbResult<T>;
}

// ── Расчёт момента автоснятия «до 10:00 следующего дня» ──────────────────────

/**
 * Смещение таймзоны на момент instantMs, мс: (локальное настенное время «как будто UTC») − фактический
 * UTC. Для Asia/Almaty (UTC+5, без переходов) = +18_000_000. Через Intl.formatToParts — работает и в
 * Node 20 (VPS), и в Cloudflare Workers.
 */
function tzOffsetMs(instantMs: number, timeZone: string): number {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const map: Record<string, string> = {};
  for (const part of dtf.formatToParts(new Date(instantMs))) {
    if (part.type !== 'literal') map[part.type] = part.value;
  }
  let hour = Number(map['hour']);
  if (hour === 24) hour = 0; // некоторые окружения печатают полночь как «24»
  const asUtc = Date.UTC(
    Number(map['year']),
    Number(map['month']) - 1,
    Number(map['day']),
    hour,
    Number(map['minute']),
    Number(map['second']),
  );
  return asUtc - instantMs;
}

/**
 * ISO-момент автоснятия паузы: resumeHour:00:00 СЛЕДУЮЩЕГО календарного дня в таймзоне бизнеса.
 * Пример (Asia/Almaty, resumeHour=10): менеджер написал 09.07 14:32 → 10.07 10:00 (то есть НЕ «ровно
 * 24 ч», а фиксированные 10:00 следующих суток). Момент фиксированный: последующие сообщения его не
 * сдвигают (см. pauseForManagerReply). Ночной кейс (написал в 02:00) даёт 10:00 следующего дня —
 * буквально по правилу «до 10:00 следующего дня»; при желании час/таймзона правятся env.
 */
export function computeManagerResumeAt(nowMs: number, timeZone: string, resumeHour: number): string {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const map: Record<string, string> = {};
  for (const part of dtf.formatToParts(new Date(nowMs))) {
    if (part.type !== 'literal') map[part.type] = part.value;
  }
  const year = Number(map['year']);
  const month = Number(map['month']) - 1; // Intl — 1-based, Date.UTC — 0-based
  const day = Number(map['day']);

  // Целевое настенное время «как будто UTC» → фактический UTC вычитанием смещения таймзоны.
  // day+1 нормализуется Date.UTC (переход через месяц/год). resumeHour зажат в 0–23 конфигом.
  const targetAsUtc = Date.UTC(year, month, day + 1, resumeHour, 0, 0);
  const offset = tzOffsetMs(targetAsUtc, timeZone);
  let instant = targetAsUtc - offset;
  // Уточнение на случай перехода летнего времени (для Almaty оффсет постоянный — второй проход
  // ничего не меняет, но модуль общий и переживёт переезд в DST-зону).
  const refinedOffset = tzOffsetMs(instant, timeZone);
  if (refinedOffset !== offset) instant = targetAsUtc - refinedOffset;
  return new Date(instant).toISOString();
}

// ── Установка паузы ──────────────────────────────────────────────────────────

export interface ManagerPauseResult {
  /** Диалог по итогу на паузе (этим вызовом или уже был). */
  paused: boolean;
  /** Пауза уже действовала до вызова (повтор/эскалация/ручное выкл) — метку НЕ трогали. */
  alreadyPaused: boolean;
}

/**
 * Поставить диалог на паузу до resumeAtIso из-за вмешательства менеджера. Идемпотентно и fail-safe:
 *   • бот уже выключен (эскалация / ручное выкл / прошлое вмешательство) → НИЧЕГО не меняем
 *     (не продлеваем — решение владельца; не переопределяем ручное выключение) → alreadyPaused;
 *   • бот включён → атомарный переход вкл→выкл (guard bot_enabled=true) + метка bot_reactivate_at.
 * bot_enabled_at НЕ трогаем: это watermark ПРОШЛОГО включения; при автоснятии в 10:00 reactivation.ts
 * выставит bot_enabled_at = resumeAt (бот не «догоняет» сообщения, пришедшие за время паузы).
 * Никогда не бросает: при любом сбое БД возвращает «не поставили» (в т.ч. чтобы не сорвать доставку
 * ответа менеджера, из которого вызвано).
 */
export async function pauseForManagerReply(
  db: SupabaseClient,
  conversationId: string,
  resumeAtIso: string,
  log: ReactivationLog,
): Promise<ManagerPauseResult> {
  try {
    const { data, error } = await runQuery<{ bot_enabled: boolean } | null>(
      db.from(CONVERSATIONS_TABLE).select('bot_enabled').eq('id', conversationId).maybeSingle(),
    );
    if (error) {
      log.warn('пауза менеджера: чтение состояния не удалось — пауза не поставлена', {
        conversationId,
        error: error.message,
      });
      return { paused: false, alreadyPaused: false };
    }
    if (!data) return { paused: false, alreadyPaused: false };
    if (!data.bot_enabled) {
      // Уже на паузе. Повторное сообщение менеджера окно НЕ продлевает; ручное выключение не трогаем.
      return { paused: true, alreadyPaused: true };
    }

    // Атомарный переход вкл→выкл: guard bot_enabled=true — из гонки (два эха/CRM+эхо) строку
    // переведёт ровно один; проигравший получит 0 строк и честно вернёт alreadyPaused.
    const { data: updated, error: updErr } = await runQuery<Array<{ id: string }> | null>(
      db
        .from(CONVERSATIONS_TABLE)
        .update({ bot_enabled: false, bot_reactivate_at: resumeAtIso })
        .eq('id', conversationId)
        .eq('bot_enabled', true)
        .select('id'),
    );
    if (updErr) {
      log.error('пауза менеджера: UPDATE не удался — пауза не поставлена', {
        conversationId,
        error: updErr.message,
      });
      return { paused: false, alreadyPaused: false };
    }
    if (!Array.isArray(updated) || updated.length === 0) {
      return { paused: true, alreadyPaused: true }; // гонку выиграл параллельный вызов
    }

    // Аудит воронки — best-effort (сбой аналитики не отменяет уже поставленную паузу).
    const { error: evErr } = await runQuery<unknown>(
      db.from(EVENTS_TABLE).insert({
        conversation_id: conversationId,
        type: 'bot_disabled',
        payload_json: { source: 'manager_intervention', resumeAt: resumeAtIso },
      }),
    );
    if (evErr) {
      log.warn('пауза менеджера: событие воронки bot_disabled не записано', {
        conversationId,
        error: evErr.message,
      });
    }
    log.info('живой менеджер вмешался — бот на паузе до автоснятия', { conversationId, resumeAt: resumeAtIso });
    return { paused: true, alreadyPaused: false };
  } catch (error) {
    log.error('пауза менеджера: непредвиденный сбой — пауза не поставлена', {
      conversationId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { paused: false, alreadyPaused: false };
  }
}

// ── Косвенный путь: определить диалог по каналу и поставить паузу ─────────────

/**
 * Найти АКТУАЛЬНЫЙ диалог по паре (канал, идентификатор в канале) БЕЗ создания клиента/диалога
 * (в отличие от ConversationService.resolve — тот upsert'ит). Нужно, чтобы исходящее менеджера
 * НЕ порождало диалог для контакта, с которым бот не общался (напр. личная переписка владельца).
 * Возвращает null, если диалога нет. Никогда не бросает.
 */
export async function findConversationByChannelUser(
  db: SupabaseClient,
  channel: Channel,
  channelUserId: string,
  log: ReactivationLog,
): Promise<{ conversationId: string; botEnabled: boolean } | null> {
  try {
    const { data: clientRow, error: clientErr } = await runQuery<{ id: string } | null>(
      db
        .from(CLIENTS_TABLE)
        .select('id')
        .eq('channel', channel)
        .eq('channel_user_id', channelUserId)
        .maybeSingle(),
    );
    if (clientErr) {
      log.warn('пауза менеджера: поиск клиента не удался', { channel, error: clientErr.message });
      return null;
    }
    if (!clientRow) return null;

    const { data: convRow, error: convErr } = await runQuery<{ id: string; bot_enabled: boolean } | null>(
      db
        .from(CONVERSATIONS_TABLE)
        .select('id, bot_enabled')
        .eq('client_id', clientRow.id)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle(),
    );
    if (convErr) {
      log.warn('пауза менеджера: поиск диалога не удался', { channel, error: convErr.message });
      return null;
    }
    if (!convRow) return null;
    return { conversationId: convRow.id, botEnabled: convRow.bot_enabled };
  } catch (error) {
    log.error('пауза менеджера: сбой поиска диалога по каналу', {
      channel,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * Страховка от самопаузы: совпадает ли текст кандидата со свежим (< 2 мин) исходящим бота/менеджера
 * в этом диалоге. Первичное различение «своё эхо ↔ человек» уже сделано по id/mid отправок ДО вызова
 * handleManagerIntervention; это — второй, независимый барьер: чтобы редкий сбой реестра id НИКОГДА
 * не заглушил бота на его же сообщение. Пустой текст (медиа) → false (бот медиа не шлёт — это человек).
 * best-effort: при сбое чтения возвращает false (первичный барьер уже отработал).
 */
async function isRecentOwnOutgoing(
  db: SupabaseClient,
  conversationId: string,
  text: string,
  nowMs: number,
): Promise<boolean> {
  const norm = text.trim();
  if (norm.length === 0) return false;
  try {
    const sinceIso = new Date(nowMs - OWN_ECHO_WINDOW_MS).toISOString();
    const { data } = await runQuery<Array<{ text: string | null }> | null>(
      db
        .from(MESSAGES_TABLE)
        .select('text')
        .eq('conversation_id', conversationId)
        .in('sender', ['bot', 'manager'])
        .gte('created_at', sinceIso)
        .order('created_at', { ascending: false })
        .limit(5),
    );
    return (data ?? []).some((row) => (row.text ?? '').trim() === norm);
  } catch {
    return false;
  }
}

export interface ManagerInterventionParams {
  channel: Channel;
  /** Идентификатор клиента в канале (= clients.channel_user_id): Baileys jid / Instagram IGSID. */
  channelUserId: string;
  /** Текст исходящего менеджера (если есть) — для страховки от самопаузы. */
  text?: string;
  nowMs: number;
  timeZone: string;
  resumeHour: number;
}

export interface ManagerInterventionResult extends ManagerPauseResult {
  /** Нашёлся ли диалог по (канал, id). false → исходящее не к клиенту бота (диалога нет) — игнор. */
  matched: boolean;
}

/**
 * Косвенный путь (менеджер пишет напрямую из приложения): по (канал, id) найти диалог, отфильтровать
 * собственное эхо (страховка isRecentOwnOutgoing) и поставить паузу до 10:00 следующего дня. Вызывать
 * ПОСЛЕ первичного различения по id/mid отправок (Baileys-Set / IG DO-реестр). Никогда не бросает.
 */
export async function handleManagerIntervention(
  db: SupabaseClient,
  params: ManagerInterventionParams,
  log: ReactivationLog,
): Promise<ManagerInterventionResult> {
  const conv = await findConversationByChannelUser(db, params.channel, params.channelUserId, log);
  if (!conv) return { matched: false, paused: false, alreadyPaused: false };
  if (!conv.botEnabled) {
    // Уже на паузе — окно не трогаем (эскалация/ручное выкл/прошлое вмешательство).
    return { matched: true, paused: true, alreadyPaused: true };
  }
  if (params.text && (await isRecentOwnOutgoing(db, conv.conversationId, params.text, params.nowMs))) {
    // Текст совпал со свежим исходящим бота/менеджера → это наше эхо, не человек. Паузу НЕ ставим.
    return { matched: true, paused: false, alreadyPaused: false };
  }
  const resumeAt = computeManagerResumeAt(params.nowMs, params.timeZone, params.resumeHour);
  const res = await pauseForManagerReply(db, conv.conversationId, resumeAt, log);
  return { matched: true, ...res };
}
