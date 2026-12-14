// OWNER: PROMPT 2 (Каналы + Ingress + HTTP-сервер ядра).
//
// BaileysAdapter — АКТИВНЫЙ канал WhatsApp на тестах (неофициальный веб-протокол, TZ §5):
// постоянный сокет, авторизация по QR, сессия на диске (useMultiFileAuthState), авто-переподключение.
// Тип входящего определяется ПО МЕТАДАННЫМ Baileys (text/voice/sticker/gif/image) без vision.
// Конвейер onMessage: normalize → dedup → whitelist → handler (гарды идемпотентны с оркестратором).

import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  generateMessageIDV2,
  jidDecode,
  jidNormalizedUser,
  useMultiFileAuthState,
  type WAMessage,
  type WAMessageContent,
  type WAMessageKey,
  type WASocket,
} from '@whiskeysockets/baileys';
// @ts-ignore
import qrcodeTerminal from 'qrcode-terminal';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

function cleanSessionFolder(dirPath: string): void {
  try {
    if (!existsSync(dirPath)) {
      mkdirSync(dirPath, { recursive: true });
      return;
    }
    const entries = readdirSync(dirPath);
    for (const entry of entries) {
      const fullPath = join(dirPath, entry);
      try {
        rmSync(fullPath, { recursive: true, force: true });
      } catch {
        /* best-effort */
      }
    }
  } catch {
    try {
      rmSync(dirPath, { recursive: true, force: true });
      mkdirSync(dirPath, { recursive: true });
    } catch {
      /* best-effort */
    }
  }
}
import type { AppConfig } from '../config/env.js';
import type { Logger } from '../config/logger.js';
import type {
  ChannelAdapter,
  IncomingMessage,
  IncomingMessageHandler,
  MediaPayload,
  MessageKind,
} from '../domain/index.js';
import { createDedupStore } from '../ingress/dedup.js';
import { createWhitelist } from '../ingress/whitelist.js';
import { isPhantomMessage } from '../config/guardPatterns.js';

export interface BaileysAdapterDeps {
  config: AppConfig;
  logger: Logger;
}

/** Минимальный pino-совместимый логгер для Baileys (тихий: свои события логируем сами). */
interface BaileysLogger {
  level: string;
  child: (bindings: Record<string, unknown>) => BaileysLogger;
  trace: (...args: unknown[]) => void;
  debug: (...args: unknown[]) => void;
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
  fatal: (...args: unknown[]) => void;
}

function makeSilentLogger(): BaileysLogger {
  const noop = (): void => {};
  // [TEMP DIAG] warn/error/fatal печатаем в stderr (→ /tmp/botcore.log): ловим сбои расшифровки
  // входящих и stream-ошибки, которые иначе скрыты. trace/debug/info глушим (иначе firehose).
  const emit =
    (level: string) =>
    (...args: unknown[]): void => {
      try {
        process.stderr.write(`[baileys:${level}] ${JSON.stringify(args)}\n`);
      } catch {
        process.stderr.write(`[baileys:${level}] <unserializable>\n`);
      }
    };
  const logger: BaileysLogger = {
    level: 'warn',
    child: () => logger,
    trace: noop,
    debug: noop,
    info: noop,
    warn: emit('warn'),
    error: emit('error'),
    fatal: emit('fatal'),
  };
  return logger;
}

/** Снять обёртки ephemeral/viewOnce, добраться до реального контента сообщения. */
function unwrapContent(content: WAMessageContent | null | undefined): WAMessageContent | undefined {
  if (!content) return undefined;
  return (
    content.ephemeralMessage?.message ??
    content.viewOnceMessage?.message ??
    content.viewOnceMessageV2?.message ??
    content.viewOnceMessageV2Extension?.message ??
    content.documentWithCaptionMessage?.message ??
    content
  );
}

/** Тип сообщения по метаданным Baileys (без распознавания содержимого, TZ §8.3). */
function isSystemOrBroadcastJid(jid: string | null | undefined): boolean {
  if (!jid || typeof jid !== 'string') return true;
  return (
    jid === 'status@broadcast' ||
    jid.endsWith('@broadcast') ||
    jid.endsWith('@newsletter') ||
    jid.endsWith('@g.us') ||
    jid.endsWith('@call')
  );
}

function detectKind(content: WAMessageContent): MessageKind | null {
  if (
    content.protocolMessage ||
    content.reactionMessage ||
    content.pollUpdateMessage ||
    content.senderKeyDistributionMessage
  ) {
    return null;
  }
  if (content.conversation !== undefined && content.conversation !== null) return 'text';
  if (content.extendedTextMessage) return 'text';
  if (content.audioMessage) return 'voice';
  if (content.stickerMessage) return 'sticker';
  if (content.videoMessage) return content.videoMessage.gifPlayback ? 'gif' : 'image';
  if (content.imageMessage) return 'image';
  if (content.documentMessage) return 'image'; // реальный файл → эскалация, как и фото
  return null;
}

function extractText(content: WAMessageContent): string | undefined {
  if (content.conversation) return content.conversation;
  if (content.extendedTextMessage?.text) return content.extendedTextMessage.text;
  // documentMessage.caption: документ → kind 'image' (эскалация), как и фото, но подпись-вопрос клиента
  // должна попасть и в историю, и в заметку консультанту — иначе теряется суть обращения.
  return (
    content.imageMessage?.caption ??
    content.videoMessage?.caption ??
    content.documentMessage?.caption ??
    undefined
  );
}

/**
 * WhatsApp Business «Away Message» / «Greeting Message» — автоответ сервера WhatsApp (НЕ нашего
 * бота, НЕ менеджера), который срабатывает вне рабочих часов / при первом обращении и приходит к
 * нам как ИСХОДЯЩЕЕ с номера бота (fromMe=true). По контенту это двуязычная заглушка с подписью
 * «С уважением, ваш «Домашний Доктор» 🩺» и маркерами «нерабочее время»/«жұмыс уақытынан тыс».
 *
 * ОПАСНОСТЬ: без этого фильтра handleOutgoing принимает away-message за «живой ответ менеджера»
 * и ставит диалог на автопаузу каждый раз, когда клиент пишет вне часов — бот замолкает, хотя
 * менеджер ничего не отвечал (инцидент 2026-08-04). Поэтому такие исходящие надо отвергать ДО
 * триггера автопаузы. Чистая функция — для юнит-теста.
 *
 * Маркеры выбраны устойчивыми (одновременное presence ≥2 нетипичных для живого ответа бота
 * признаков), чтобы не задеть реальные ответы менеджера: подпись «С уважением, ваш» + 🩺,
 * двуязычный автоответ, формулировки про рабочие часы. Одиночный маркер не достаточен.
 */
const WHATSAPP_AWAY_MARKERS_RE =
  /нерабочее\s+время|жұмыс\s+уақытынан\s+тыс|обратились\s+в\s+нерабочее|С\s+уважением,?\s+ваш|Құрметпен,?\s+сіздің|күн\s+сайын\s+жауап/iu;

export function isWhatsappBusinessAutoReply(text: string | undefined | null): boolean {
  if (!text) return false;
  if (/не\s+получилось\s+ответить\s+сразу/iu.test(text)) return true;
  if (/передаю\s+вас\s+консультанту.*свяжется\s+с\s+вами/iu.test(text)) return true;
  if (/извините.*не\s+получилось/iu.test(text)) return true;
  if (/с\s+вами\s+свяжется\s+наш\s+консультант/iu.test(text)) return true;
  // ≥2 разных маркера: подпись И (расписание ИЛИ двуязычность ИЛИ эмодзи-🩺). Так реальный ответ
  // менеджера с одной фразой («с уважением») не отбросится, а полный автоответ — да.
  const markers = [
    /нерабочее\s+время|жұмыс\s+уақытынан|обратились\s+в\s+нерабочее/iu.test(text),
    /С\s+уважением,?\s+ваш|Құрметпен,?\s+сіздің/iu.test(text),
    /🩺/u.test(text),
    /09:00.*19:0|19:00.*09:0|күн\s+сайын\s+жауап/iu.test(text),
  ];
  return markers.filter(Boolean).length >= 2;
}

/**
 * Нормализовать телефонный номер: очистить от нецифровых символов,
 * а также привести 11-значные номера, начинающиеся с 8 (Казахстан/РФ), к международному формату с 7.
 */
export function normalizePhoneDigits(phone: string | null | undefined): string {
  if (!phone || typeof phone !== 'string') return '';
  const clean = phone.replace(/\D/g, '');
  if (clean.length === 11 && clean.startsWith('8')) {
    return '7' + clean.slice(1);
  }
  return clean;
}

function mediaMimeType(content: WAMessageContent): string | undefined {
  return (
    content.audioMessage?.mimetype ??
    content.imageMessage?.mimetype ??
    content.videoMessage?.mimetype ??
    content.stickerMessage?.mimetype ??
    content.documentMessage?.mimetype ??
    undefined
  );
}

/** messageTimestamp (number | Long) → миллисекунды. */
function timestampToMillis(ts: WAMessage['messageTimestamp']): number {
  if (typeof ts === 'number') return ts * 1000;
  if (ts && typeof ts === 'object' && 'toNumber' in ts && typeof ts.toNumber === 'function') {
    return ts.toNumber() * 1000;
  }
  return Date.now();
}

/**
 * Исходящее сообщение с номера бота, которого САМ бот не отправлял → его написал живой менеджер
 * напрямую из WhatsApp (Правило №1, косвенный путь). `from` — jid КЛИЕНТА (получателя = адресат
 * исходящего), по нему определяется диалог для паузы. Различение «своё эхо ↔ человек» уже сделано
 * по id отправок в адаптере — сюда попадает только не-бот исходящее.
 */
export interface BaileysManagerMessage {
  channel: 'baileys';
  from: string;
  kind: MessageKind;
  timestamp: number;
  text?: string;
}

export type ManagerMessageHandler = (message: BaileysManagerMessage) => void | Promise<void>;

/**
 * Максимальный «возраст» исходящего fromMe, при котором оно считается ЖИВЫМ ответом менеджера.
 * Исходящие (в т.ч. ручной ответ менеджера с номера бота) приходят как upsert type 'append' — тем же
 * каналом, что и history-sync при реконнекте Baileys (частые 408/503). Старые исходящие из синка НЕ
 * должны ставить паузу задним числом, поэтому по метке времени берём только свежие (< этого окна).
 */
const MANAGER_MSG_MAX_AGE_MS = 5 * 60 * 1000;

/** Контакт клиента для уведомления консультанту: реальный номер + имя из профиля WhatsApp. */
export interface BaileysContactInfo {
  /** Реальный номер цифрами E.164 без «+», либо undefined (доступен только LID — номер скрыт). */
  phone?: string;
  /** Имя из профиля WhatsApp (pushName), если открыто. */
  name?: string;
}

/**
 * Реальный номер клиента (цифры E.164 без «+») из ключа входящего сообщения: для LID-чатов
 * remoteJid имеет вид «…@lid» (приватный идентификатор, НЕ номер) — тогда настоящий номер лежит
 * в key.senderPn («…@s.whatsapp.net»). Если remoteJid уже «…@s.whatsapp.net» — берём его.
 * Возвращает undefined, когда номер недоступен (есть только LID) — в этом случае «…@lid» НИКОГДА
 * не уходит консультанту, вместо номера показывается «не определён».
 */
function extractContactDigits(senderPn: string | null | undefined, from: string): string | undefined {
  const pnJid = senderPn ?? (from.endsWith('@s.whatsapp.net') ? from : undefined);
  const user = jidDecode(pnJid ?? undefined)?.user;
  const digits = user?.replace(/\D/g, '') ?? '';
  return digits.length >= 8 && digits.length <= 15 ? digits : undefined;
}

/** Bounded-кэш контента сообщений для обработчика E2EE Retry Request (getMessage в Baileys). */
const MESSAGE_STORE_MAX_ENTRIES = 2_000;
const messageContentStore = new Map<string, WAMessageContent>();

function storeMessageContent(id: string, content: WAMessageContent): void {
  messageContentStore.delete(id);
  messageContentStore.set(id, content);
  while (messageContentStore.size > MESSAGE_STORE_MAX_ENTRIES) {
    const oldestKey = messageContentStore.keys().next().value;
    if (oldestKey !== undefined) messageContentStore.delete(oldestKey);
  }
}

export function createBaileysAdapter(
  deps: BaileysAdapterDeps,
): ChannelAdapter & {
  getBotPhone?(): string | undefined;
  getContactInfo(jid: string): BaileysContactInfo | undefined;
  onManagerMessage(handler: ManagerMessageHandler): void;
} {
  const { config } = deps;
  const log = deps.logger.child({ adapter: 'baileys' });
  const waLogger = makeSilentLogger();
  const whitelist = createWhitelist({ config });
  const dedup = createDedupStore({ logger: deps.logger });
  // Реестр id СОБСТВЕННЫХ отправок бота (id генерируем сами ДО отправки — см. sendText/sendReaction).
  // Эхо своего исходящего приходит fromMe с тем же id → отфильтровываем его, чтобы не принять за
  // вмешательство менеджера. Bounded/TTL как у dedup (эхо приходит секунды спустя — TTL с запасом).
  const botSent = createDedupStore({ logger: deps.logger });

  // Локальный «снимок» недавних отправок бота (jid + нормализованный текст + ts) — ВТОРОЙ, независимый
  // барьер против самопаузы. handleOutgoing различает «своё эхо ↔ живой менеджер» в первую очередь по
  // botSent-реестру id, но этого недостаточно: WhatsApp сервер иногда подменяет id на проводе (эхо
  // приходит как extendedTextMessage с другим id) → botSent промахивается → бот принимал СВОЁ
  // приветствие за вмешательство менеджера и ставил себя на паузу (инцидент 2026-08-04, молчание на
  // голосовое). Этот локальный реестр иммунен к рассинхрону id и к лагу read-after-write в БД
  // (в отличие от isRecentOwnOutgoing в managerPause.ts, который ходит в Supabase). TTL/размер — как у
  // эха (секунды), с запасом; Map сохраняет порядок вставки → вытеснение самых старых.
  const SENT_TEXT_TTL_MS = 2 * 60 * 1000;
  const SENT_TEXT_MAX_ENTRIES = 5_000;
  const recentSentTexts = new Map<string, { text: string; expiresAt: number }>();

  function rememberSentText(jid: string, text: string): void {
    const norm = text.trim();
    if (norm.length === 0) return;
    const key = `${jid}::${norm}`;
    recentSentTexts.delete(key); // переустановка → ключ свежий (в конец очереди)
    recentSentTexts.set(key, { text: norm, expiresAt: Date.now() + SENT_TEXT_TTL_MS });
    while (recentSentTexts.size > SENT_TEXT_MAX_ENTRIES) {
      const oldest = recentSentTexts.keys().next().value;
      if (oldest === undefined) break;
      recentSentTexts.delete(oldest);
    }
  }

  /** Совпадает ли исходящий текст кандидата со свежей (< TTL) отправкой САМОГО бота в этот jid. */
  function isRecentOwnSentText(jid: string, text: string): boolean {
    const norm = text.trim();
    if (norm.length === 0) return false;
    const entry = recentSentTexts.get(`${jid}::${norm}`);
    if (!entry) return false;
    if (Date.now() >= entry.expiresAt) {
      recentSentTexts.delete(`${jid}::${norm}`);
      return false;
    }
    return true;
  }

  let sock: WASocket | null = null;
  let handler: IncomingMessageHandler | null = null;
  let managerHandler: ManagerMessageHandler | null = null;
  let stopping = false;
  let reconnectAttempts = 0;
  let onReady: (() => void) | null = null;

  // Карта контакта по `from` (= jidNormalizedUser(remoteJid), для LID-чата это «…@lid»):
  // реальный номер из senderPn и имя из pushName. Заполняется на каждом входящем
  // (normalize), используется эскалацией для пригодного к связи контакта консультанту — чтобы
  // вместо приватного «…@lid» уходил настоящий номер и имя профиля. Bounded: TTL защищает от
  // устаревших имён при реассигменте номера (запись протухает, если клиент долго не писал), а
  // ограничение размера вытесняет самые старые — память не течёт.
  const CONTACT_TTL_MS = 6 * 60 * 60 * 1000; // 6 часов: контакт актуален в рамках активного диалога
  const CONTACT_MAX_ENTRIES = 5_000;
  const contactInfo = new Map<string, BaileysContactInfo & { expiresAt: number }>();

  function rememberContact(from: string, info: BaileysContactInfo): void {
    contactInfo.delete(from); // переустановка → ключ свежий (в конец очереди вставки)
    contactInfo.set(from, { ...info, expiresAt: Date.now() + CONTACT_TTL_MS });
    while (contactInfo.size > CONTACT_MAX_ENTRIES) {
      const oldest = contactInfo.keys().next().value;
      if (oldest === undefined) break;
      contactInfo.delete(oldest);
    }
  }

  function lookupContact(from: string): BaileysContactInfo | undefined {
    const entry = contactInfo.get(from);
    if (!entry) return undefined;
    if (Date.now() >= entry.expiresAt) {
      contactInfo.delete(from); // протухло — не выдаём возможно устаревшее имя (реассигмент номера)
      return undefined;
    }
    const { expiresAt: _ignored, ...info } = entry;
    return info;
  }

  // «Печатает…»: composing-презенс WhatsApp гаснет через ~10с. Держим индикатор живым,
  // пере-отправляя composing каждые TYPING_REFRESH_MS, пока не уйдёт ответ (sendText снимает
  // keep-alive) или не сработает страховочный TYPING_MAX_MS — чтобы индикатор не «завис».
  const TYPING_REFRESH_MS = 8_000;
  const TYPING_MAX_MS = 60_000;
  const typingTimers = new Map<
    string,
    { refresh: ReturnType<typeof setInterval>; stop: ReturnType<typeof setTimeout> }
  >();

  function stopTyping(to: string): void {
    const timers = typingTimers.get(to);
    if (!timers) return;
    clearInterval(timers.refresh);
    clearTimeout(timers.stop);
    typingTimers.delete(to);
  }

  function normalize(message: WAMessage): IncomingMessage | null {
    const remoteJid = message.key.remoteJid;
    const id = message.key.id;
    if (!remoteJid || !id) return null;
    if (isSystemOrBroadcastJid(remoteJid)) return null;

    const content = unwrapContent(message.message);
    if (!content) return null;
    const kind = detectKind(content);
    if (!kind) return null;

    const from = jidNormalizedUser(remoteJid);
    // Запоминаем реальный номер (senderPn) и имя профиля (pushName) клиента для эскалации —
    // чтобы консультанту ушёл настоящий контакт, а не приватный «…@lid».
    const phoneDigits = extractContactDigits(
      (message.key as { senderPn?: string | null }).senderPn,
      from,
    );
    const pushName = message.pushName?.trim();
    if (phoneDigits || (pushName && pushName.length > 0)) {
      const prev = lookupContact(from) ?? {};
      const next: BaileysContactInfo = {};
      const phone = phoneDigits ?? prev.phone;
      // pushName из ТЕКУЩЕГО сообщения — всегда свежий канальный сигнал; запоминаем его. Если pushName
      // отсутствует в этом сообщении — сохраняем ранее увиденный (в рамках TTL), чтобы не терять имя
      // при разреженной передаче pushName протоколом.
      const name = pushName && pushName.length > 0 ? pushName : prev.name;
      if (phone) next.phone = phone;
      if (name) next.name = name;
      rememberContact(from, next);
    }
    const incoming: IncomingMessage = {
      id,
      channel: 'baileys',
      from,
      kind,
      timestamp: timestampToMillis(message.messageTimestamp),
      raw: message,
    };
    const text = extractText(content);
    if (text !== undefined) incoming.text = text;

    const mimeType = mediaMimeType(content);
    const durationSec = content.audioMessage?.seconds ?? undefined;
    if (mimeType !== undefined || durationSec !== undefined) {
      incoming.attachment = {};
      if (mimeType !== undefined) incoming.attachment.mimeType = mimeType;
      if (durationSec !== undefined) incoming.attachment.durationSec = durationSec;
    }
    return incoming;
  }

  /**
   * Исходящее (fromMe) сообщение: отличить эхо СОБСТВЕННОЙ отправки бота от сообщения, которое живой
   * менеджер написал напрямую с номера бота (Правило №1, косвенный путь). Своё эхо (id в реестре
   * botSent) — молча игнорируем, как раньше. Не-бот исходящее в ЛИЧНЫЙ диалог → отдаём managerHandler
   * (пауза диалога). Никогда не роняет сокет. НИКОГДА не идёт в обычный конвейер входящих.
   */
  async function handleOutgoing(message: WAMessage): Promise<void> {
    const id = message.key.id;
    const remoteJid = message.key.remoteJid;
    if (!id || !remoteJid) return;
    if (botSent.isDuplicate(id)) return; // эхо нашей же отправки — не вмешательство
    // Только личные диалоги клиентов (не группы/списки/статусы).
    if (remoteJid.endsWith('@g.us') || remoteJid.endsWith('@broadcast') || remoteJid === 'status@broadcast') {
      return;
    }
    // Свежесть: только живой ответ (≈ сейчас). Старые исходящие из history-sync при реконнекте — мимо.
    const ageMs = Date.now() - timestampToMillis(message.messageTimestamp);
    if (ageMs > MANAGER_MSG_MAX_AGE_MS) return;
    const currentHandler = managerHandler;
    if (!currentHandler) return; // фича автопаузы не подключена
    const content = unwrapContent(message.message);
    if (!content) return;
    // WhatsApp Business Away/Greeting — серверный автоответ, приходит как исходящее с номера
    // бота вне рабочих часов. НЕ вмешательство менеджера: отбросить ДО автопаузы, иначе бот
    // молча встанет на паузу при каждом обращении клиента ночью (инцидент 2026-08-04).
    if (isWhatsappBusinessAutoReply(extractText(content))) {
      log.info('исходящее опознано как WhatsApp Business автоответ (away/greeting) — игнор', {
        id,
        remoteJid,
      });
      return;
    }
    const kind = detectKind(content);
    if (!kind) return; // реакция/протокольное без полезного типа — не считаем сообщением менеджера
    const from = jidNormalizedUser(remoteJid);
    // ВТОРОЙ барьер (локальный, иммунный к рассинхрону id): если текст совпадает со свежей отправкой
    // САМОГО бота в этот jid — это наше эхо, а не живой менеджер. Без этого бот принимал своё
    // приветствие (эхо с подменённым сервером id) за вмешательство менеджера и ставил себя на паузу
    // (инцидент 2026-08-04: после этого голосовое клиента молча отбрасывалось). См. recentSentTexts.
    const echoText = extractText(content);
    if (echoText !== undefined && isRecentOwnSentText(from, echoText)) {
      log.debug('исходящее опознано как собственное эхо бота по тексту — не вмешательство', { id, ageMs });
      return;
    }
    log.info('исходящее не от бота — кандидат на вмешательство менеджера (автопауза)', {
      id,
      remoteJid,
      kind,
      ageMs,
    });
    const event: BaileysManagerMessage = {
      channel: 'baileys',
      from,
      kind,
      timestamp: timestampToMillis(message.messageTimestamp),
    };
    const text = extractText(content);
    if (text !== undefined) event.text = text;
    try {
      await currentHandler(event);
    } catch (error) {
      log.error('обработчик исходящего менеджера упал (не критично)', { id, error });
    }
  }

  /**
   * Проверить, является ли сообщение служебным уведомлением эскалации менеджерам.
   * Служебные уведомления содержат шаблонный заголовок «🔔 Требуется консультант» и/или направлены
   * на номера менеджеров/команды эскалации. Для них Guard-проверка фантомных фраз отключается.
   */
  function isEscalationNotice(to: string | null | undefined, text: string | null | undefined): boolean {
    if (!text || typeof text !== 'string') return false;
    if (!to || typeof to !== 'string') return false;

    if (text.includes('🔔 Требуется консультант')) return true;
    const cleanTo = normalizePhoneDigits(to);
    if (!cleanTo) return false;

    const managerPhone = normalizePhoneDigits(deps.config.manager.whatsapp);
    if (managerPhone && managerPhone.length >= 8 && cleanTo.endsWith(managerPhone)) {
      return true;
    }

    const escalationNumbers = deps.config.manager.escalationNumbers ?? [];
    for (const num of escalationNumbers) {
      const cleanNum = normalizePhoneDigits(num);
      if (cleanNum && cleanNum.length >= 8 && cleanTo.endsWith(cleanNum)) {
        return true;
      }
    }

    return false;
  }

  async function checkAndRevokePhantom(message: WAMessage): Promise<boolean> {
    const content = unwrapContent(message.message);
    if (!content) return false;
    const text = extractText(content);
    if (!text) return false;
    const remoteJid = message.key.remoteJid ?? '';
    if (isEscalationNotice(remoteJid, text)) {
      return false;
    }
    if (isPhantomMessage(text) || isWhatsappBusinessAutoReply(text)) {
      log.info('[AUTO_REPLY_IGNORED] Auto-reply or phantom detected (ignoring without pause/delete)', {
        chatId: remoteJid,
        id: message.key.id,
        textSnippet: text.slice(0, 80),
      });
      return true;
    }
    return false;
  }

  async function onUpsert(messages: WAMessage[]): Promise<void> {
    for (const message of messages) {
      if (message.key.id && message.message) {
        const content = unwrapContent(message.message);
        if (content) storeMessageContent(message.key.id, content);
      }
      if (await checkAndRevokePhantom(message)) {
        continue;
      }
      // [TEMP DIAG] — видеть КАЖДОЕ входящее до фильтров (убрать после диагностики)
      log.info('upsert item', {
        fromMe: message.key.fromMe,
        remoteJid: message.key.remoteJid,
        id: message.key.id,
        types: message.message ? Object.keys(message.message) : null,
      });
      if (message.key.fromMe) {
        // Исходящее: эхо бота отсеиваем, ручное сообщение менеджера → автопауза диалога.
        await handleOutgoing(message);
        continue;
      }
      if (!message.message && !message.messageStubType) {
        // Сигнал сбоя расшифровки E2EE (Bad MAC / SessionError в Baileys)
        const remoteJid = message.key.remoteJid;
        const senderPn = (message.key as { senderPn?: string | null })?.senderPn;
        const jidsToClean = new Set<string>();
        if (remoteJid) {
          const user = jidDecode(remoteJid)?.user || remoteJid.replace(/@.*$/, '');
          if (user) jidsToClean.add(user);
        }
        if (senderPn) {
          const user = jidDecode(senderPn)?.user || senderPn.replace(/@.*$/, '');
          if (user) jidsToClean.add(user);
        }
        for (const user of jidsToClean) {
          try {
            if (existsSync(config.baileys.sessionPath)) {
              const files = readdirSync(config.baileys.sessionPath);
              for (const file of files) {
                if (file.startsWith(`session-${user}`)) {
                  const filePath = join(config.baileys.sessionPath, file);
                  rmSync(filePath, { force: true });
                  log.warn('[SESSION_SELF_HEAL] Удалена повреждённая сессия Signal (Bad MAC)', {
                    user,
                    file,
                  });
                }
              }
            }
          } catch (cleanErr) {
            log.error('[SESSION_SELF_HEAL] Ошибка очистки сессии Signal', { user, error: cleanErr });
          }
        }
      }
      const incoming = normalize(message);
      if (!incoming) {
        log.info('[TEMP DIAG] normalize → null (группа / без контента / неизвестный тип)', {
          remoteJid: message.key.remoteJid,
        });
        continue;
      }

      // Ingress: белый список → дедуп (чтобы dedup-окно не засорялось чужими контактами).
      if (!whitelist.isAllowed(incoming.from)) {
        log.debug('контакт не в белом списке — игнор', { from: incoming.from });
        continue;
      }
      if (dedup.isDuplicate(incoming.id)) {
        log.debug('пропуск дубликата', { id: incoming.id });
        continue;
      }
      dedup.remember(incoming.id);

      // Онлайн-статус: сразу активны для входящего чата
      try {
        await sock?.sendPresenceUpdate('available');
      } catch (error) {
        log.debug('presence available не сработал', { error });
      }

      // «Прочитано/прослушано»: отмечаем принятое сообщение сразу — у клиента мгновенно
      // появляются две синие галочки, а у голосового ещё и синий микрофон.
      // Дедуп выше уже отсёк повтор вебхука, поэтому receipt уходит ровно один раз.
      try {
        const jidsToAck = new Set<string>();
        if (message.key.remoteJid) {
          jidsToAck.add(message.key.remoteJid);
        }
        const senderPn = (message.key as { senderPn?: string | null })?.senderPn;
        if (senderPn) {
          const pnJid = senderPn.includes('@') ? senderPn : `${senderPn}@s.whatsapp.net`;
          jidsToAck.add(pnJid);
        }
        const contactDigits = extractContactDigits(senderPn, incoming.from);
        if (contactDigits) {
          jidsToAck.add(`${contactDigits}@s.whatsapp.net`);
        }
        const cached = lookupContact(incoming.from);
        if (cached?.phone) {
          jidsToAck.add(`${cached.phone}@s.whatsapp.net`);
        }

        // 1) Прямой receipt 'read' по всем целевым JID (LID + телефонный номер @s.whatsapp.net)
        for (const targetJid of jidsToAck) {
          try {
            await sock?.sendReceipt(targetJid, undefined, [incoming.id], 'read');
          } catch (rErr) {
            log.debug('sendReceipt target error', { targetJid, error: rErr });
          }
        }

        // 2) Вызываем readMessages для Baileys
        await sock?.readMessages([message.key]);

        // Для каждого телефонного JID шлём также readMessages с целевым JID
        for (const targetJid of jidsToAck) {
          if (targetJid !== message.key.remoteJid) {
            try {
              await sock?.readMessages([{
                remoteJid: targetJid,
                id: incoming.id,
                fromMe: false,
              }]);
            } catch {
              /* best effort */
            }
          }
        }

        log.info('Отправлен статус «прочитано» (две синие галочки)', {
          id: incoming.id,
          from: incoming.from,
          targets: Array.from(jidsToAck),
        });

        // 3) 'played' для голосового/аудио → синий микрофон («прослушано»)
        if (incoming.kind === 'voice') {
          for (const targetJid of jidsToAck) {
            try {
              await sock?.sendReceipt(targetJid, undefined, [incoming.id], 'played');
            } catch {
              /* best effort */
            }
          }
        }
      } catch (error) {
        log.warn('read/played receipt не сработал', { error, id: incoming.id });
      }

      const currentHandler = handler;
      if (!currentHandler) {
        log.warn('handler не зарегистрирован, сообщение пропущено', { id: incoming.id });
        continue;
      }

      try {
        await currentHandler(incoming);
      } catch (error) {
        // Ошибка хендлера не должна ронять сокет.
        log.error('ошибка обработки входящего', { id: incoming.id, error });
      }
    }
  }

  async function connect(): Promise<void> {
    const { state, saveCreds } = await useMultiFileAuthState(config.baileys.sessionPath);
    const waWeb = await fetchLatestWaWebVersion({});
    const { version, isLatest } = waWeb.isLatest
      ? waWeb
      : await fetchLatestBaileysVersion();
    log.info('Версия WhatsApp Web для подключения', {
      version,
      source: waWeb.isLatest ? 'wa-web' : 'baileys-fallback',
      isLatest,
    });

    const socket = makeWASocket({
      version,
      auth: state,
      logger: waLogger,
      browser: Browsers.ubuntu('Chrome'),
      markOnlineOnConnect: true,
      syncFullHistory: false,
      fireInitQueries: false,
      shouldSyncHistoryMessage: () => false,
      getMessage: async (key: WAMessageKey) => {
        if (!key.id) return undefined;
        return messageContentStore.get(key.id);
      },
    });
    sock = socket;

    // Обход бага Baileys #2810: при >100 offline-событий Baileys шлёт offline_batch count=100
    // только один раз и не дозапрашивает остальные пачки. Без этого CB:ib,,offline не приходит,
    // event-buffer остаётся заблокированным (isBuffering=true), и входящие сообщения не доходят до бота.
    const OFFLINE_BATCH_IDLE_MS = 1_500;
    const OFFLINE_BATCH_MAX = 40;
    let offlinePending = false;
    let offlineBatchCount = 0;
    let offlineBatchTimer: ReturnType<typeof setTimeout> | null = null;
    let bufferFlushGuardTimer: ReturnType<typeof setTimeout> | null = null;

    const clearOfflineTimers = (): void => {
      if (offlineBatchTimer) {
        clearTimeout(offlineBatchTimer);
        offlineBatchTimer = null;
      }
      if (bufferFlushGuardTimer) {
        clearTimeout(bufferFlushGuardTimer);
        bufferFlushGuardTimer = null;
      }
    };

    const scheduleBufferFlushGuard = (): void => {
      if (bufferFlushGuardTimer) clearTimeout(bufferFlushGuardTimer);
      bufferFlushGuardTimer = setTimeout(() => {
        bufferFlushGuardTimer = null;
        if (!offlinePending && !stopping && sock === socket && socket.ev.isBuffering()) {
          log.warn('Event buffer остался активен после завершения offline-синхронизации — принудительный flush');
          socket.ev.flush();
        }
      }, 2_000);
    };

    const scheduleNextOfflineBatch = (): void => {
      if (offlineBatchTimer) clearTimeout(offlineBatchTimer);
      if (!offlinePending || stopping || sock !== socket) return;
      offlineBatchTimer = setTimeout(() => {
        offlineBatchTimer = null;
        if (!offlinePending || stopping || sock !== socket) return;
        if (offlineBatchCount >= OFFLINE_BATCH_MAX) {
          log.warn('Достигнут лимит дозапросов offline_batch', { offlineBatchCount });
          offlinePending = false;
          scheduleBufferFlushGuard();
          return;
        }
        offlineBatchCount += 1;
        log.info('Запрос следующей пачки offline_batch', { batch: offlineBatchCount });
        void socket
          .sendNode({
            tag: 'ib',
            attrs: {},
            content: [{ tag: 'offline_batch', attrs: { count: '100' } }],
          })
          .then(() => {
            if (offlinePending) scheduleNextOfflineBatch();
          })
          .catch((error: unknown) => {
            log.warn('Ошибка отправки offline_batch', {
              batch: offlineBatchCount,
              error: error instanceof Error ? error.message : String(error),
            });
          });
      }, OFFLINE_BATCH_IDLE_MS);
    };

    socket.ws.on(
      'CB:ib,,offline_preview',
      (node: { content?: Array<{ tag?: string; attrs?: Record<string, string> }> }) => {
        const preview = Array.isArray(node.content)
          ? node.content.find((c) => c.tag === 'offline_preview')
          : undefined;
        const total = Number(preview?.attrs?.count ?? 0);
        offlinePending = true;
        offlineBatchCount = 1;
        log.info('Получен offline_preview', {
          total: Number.isFinite(total) ? total : preview?.attrs?.count,
          messages: preview?.attrs?.message,
          notifications: preview?.attrs?.notification,
        });
        scheduleNextOfflineBatch();
      },
    );

    const onOfflineNode = (node: { attrs?: Record<string, string> }): void => {
      if (offlinePending && node.attrs?.offline !== undefined) {
        scheduleNextOfflineBatch();
      } else if (!offlinePending && socket.ev.isBuffering()) {
        scheduleBufferFlushGuard();
      }
    };
    socket.ws.on('CB:message', onOfflineNode);
    socket.ws.on('CB:notification', onOfflineNode);
    socket.ws.on('CB:receipt', onOfflineNode);
    socket.ws.on('CB:call', onOfflineNode);

    socket.ws.on('CB:ib,,offline', () => {
      offlinePending = false;
      clearOfflineTimers();
      log.info('Очередь offline завершена (CB:ib,,offline)', {
        batches: offlineBatchCount,
        buffering: socket.ev.isBuffering(),
      });
      scheduleBufferFlushGuard();
    });

    socket.ev.on('creds.update', () => void saveCreds());

    socket.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        log.info('Отсканируйте QR в WhatsApp (Связанные устройства)');
        qrcodeTerminal.generate(qr, { small: true });
        // [TEMP DIAG] выгрузить актуальную строку QR для рендера картинкой
        try {
          writeFileSync('/tmp/wa_qr.txt', qr);
        } catch {
          /* best-effort */
        }
      }

      if (connection === 'open') {
        try {
          writeFileSync('/tmp/wa_qr.txt', 'CONNECTED');
        } catch {}

        reconnectAttempts = 0;
        log.info('Baileys подключён');
        // Ставим доступность «в сети»
        socket.sendPresenceUpdate('available').catch(() => {});
        // Запрос и гарантия включения отчётов о прочтении (с таймаутом, чтобы не вешать сокет)
        const fetchPrivacyWithTimeout = Promise.race([
          socket.fetchPrivacySettings(true),
          new Promise<null>((_, reject) => setTimeout(() => reject(new Error('Privacy settings timeout')), 8000)),
        ]);
        fetchPrivacyWithTimeout.then(async (priv) => {
          if (!priv) return;
          log.info('WhatsApp Privacy Settings', { privacy: priv });
          if (priv?.readreceipts !== 'all') {
            log.info('Отчёты о прочтении выключены в аккаунте. Принудительно включаем readreceipts: all...');
            await socket.updateMessagesPrivacy('all');
            log.info('Отчёты о прочтении (две синие галочки) успешно включены в WhatsApp!');
          }
        }).catch((err) => {
          log.warn('Проверка privacy settings пропущена (таймаут/ошибка)', { err: String(err) });
        });
        if (onReady) {
          onReady();
          onReady = null;
        }
      }

      if (connection === 'close') {
        offlinePending = false;
        clearOfflineTimers();
        const statusCode = (
          lastDisconnect?.error as { output?: { statusCode?: number } } | undefined
        )?.output?.statusCode;
        const loggedOut = statusCode === DisconnectReason.loggedOut || statusCode === 401;
        log.warn('Baileys соединение закрыто', { statusCode, loggedOut, stopping });

        if (stopping) {
          return;
        }

        if (loggedOut) {
          log.warn('Сессия отвязана на устройстве (loggedOut / 401). Очищаем недействительные ключи сессии и генерируем новый QR...');
          try {
            sock?.end(undefined);
            sock?.ev.removeAllListeners('connection.update');
            sock?.ev.removeAllListeners('creds.update');
            sock?.ev.removeAllListeners('messages.upsert');
          } catch {
            /* best-effort */
          }
          sock = null;
          cleanSessionFolder(config.baileys.sessionPath);
          reconnectAttempts = 0;
          setTimeout(() => {
            void connect().catch((error: unknown) => log.error('ошибка переподключения после сброса сессии', { error }));
          }, 1500);
          return;
        }

        reconnectAttempts += 1;
        const delayMs = Math.min(30_000, 1_000 * 2 ** Math.min(reconnectAttempts, 5));
        log.info('переподключение', { attempt: reconnectAttempts, delayMs });
        setTimeout(() => {
          void connect().catch((error: unknown) => log.error('ошибка переподключения', { error }));
        }, delayMs);
      }
    });

    socket.ev.on('messages.upsert', (upsert) => {
      // [TEMP DIAG] — фиксируем ЛЮБОЙ upsert, включая history (type!=notify)
      log.info('[TEMP DIAG] ev messages.upsert', {
        type: upsert.type,
        count: upsert.messages.length,
      });
      if (upsert.type === 'notify') {
        void onUpsert(upsert.messages);
        return;
      }
      // Исходящие с номера бота — В ТОМ ЧИСЛЕ РУЧНОЙ ОТВЕТ МЕНЕДЖЕРА прямо из WhatsApp — приходят как
      // 'append', а не 'notify' (подтверждено логами прода). Обрабатываем из append ТОЛЬКО fromMe для
      // детекта вмешательства (handleOutgoing отсеет собственные эхо бота и старьё из history-sync);
      // входящие в append (история клиента при синке) в клиентский конвейер НЕ пускаем.
      if (upsert.type === 'append') {
        for (const message of upsert.messages) {
          void (async () => {
            if (await checkAndRevokePhantom(message)) return;
            if (message.key.fromMe) await handleOutgoing(message);
          })();
        }
      }
    });
  }

  function requireSocket(): WASocket {
    if (!sock) throw new Error('BaileysAdapter: сокет не инициализирован (вызовите start())');
    return sock;
  }

  return {
    /** Контакт клиента (реальный номер + имя профиля) по его `from`/channelUserId — для эскалации. */
    getBotPhone(): string | undefined {
      if (!sock?.user?.id) return undefined;
      return normalizePhoneDigits(sock.user.id.split(':')[0].split('@')[0]);
    },

    getContactInfo(jid: string): BaileysContactInfo | undefined {
      const info = lookupContact(jid);
      if (info && (info.phone || info.name)) return info;
      // Фолбэк: jid уже «…@s.whatsapp.net» — номер берём прямо из него (не LID-чат).
      const digits = extractContactDigits(undefined, jid);
      return digits ? { phone: digits } : undefined;
    },
    onMessage(next: IncomingMessageHandler): void {
      handler = next;
      log.debug('onMessage handler зарегистрирован');
    },

    /** Обработчик ручного сообщения менеджера (исходящее с номера бота, не от бота) — автопауза. */
    onManagerMessage(next: ManagerMessageHandler): void {
      managerHandler = next;
      log.debug('onManagerMessage handler зарегистрирован');
    },

    async start(): Promise<void> {
      stopping = false;
      const ready = new Promise<void>((resolve) => {
        onReady = resolve;
      });
      await connect();
      log.info('ожидание готовности соединения (возможно, нужно отсканировать QR)', {
        session: config.baileys.sessionPath,
      });
      await ready;
    },

    async stop(): Promise<void> {
      stopping = true;
      for (const to of [...typingTimers.keys()]) stopTyping(to);
      try {
        sock?.end(undefined);
      } finally {
        sock = null;
        log.info('Baileys остановлен');
      }
      await Promise.resolve();
    },

    async sendText(to: string, text: string): Promise<void> {

      if (!isEscalationNotice(to, text) && isPhantomMessage(text)) {
        log.warn('[GUARD_BLOCKED] Dropped phantom message to client', {
          to,
          textSnippet: text.slice(0, 100),
        });
        return;
      }
      const socket = requireSocket();
      // Получатель может прийти «голым» номером (напр. MANAGER_WHATSAPP для эскалации) — Baileys
      // требует JID, иначе jidDecode → undefined и relayMessage падает. Клиентский `from` уже JID.
      const jid = to?.includes('@') ? to : `${normalizePhoneDigits(to)}@s.whatsapp.net`;
      // Уходит ответ — снимаем keep-alive индикатора «печатает…», шлём текст, гасим набор.
      stopTyping(jid);

      const sent = await socket.sendMessage(jid, { text });
      if (sent?.key?.id) {
        botSent.remember(sent.key.id);
        if (sent.message) {
          const content = unwrapContent(sent.message);
          if (content) storeMessageContent(sent.key.id, content);
        }
      }
      rememberSentText(jid, text); // локальный барьер: эхо этого текста не должно ставить паузу
      try {
        await socket.sendPresenceUpdate('paused', jid);
      } catch {
        // best-effort: индикатор и так гаснет при доставке сообщения
      }
    },

    async sendVoice(to: string, audio: Uint8Array | Buffer): Promise<void> {
      const socket = requireSocket();
      const jid = to?.includes('@') ? to : `${normalizePhoneDigits(to)}@s.whatsapp.net`;
      stopTyping(jid);

      try {
        await socket.sendPresenceUpdate('recording', jid);
      } catch {
        // best-effort
      }

      const buffer = Buffer.isBuffer(audio) ? audio : Buffer.from(audio);
      const sent = await socket.sendMessage(jid, {
        audio: buffer,
        mimetype: 'audio/ogg; codecs=opus',
        ptt: true,
      });
      if (sent?.key?.id) {
        botSent.remember(sent.key.id);
        if (sent.message) {
          const content = unwrapContent(sent.message);
          if (content) storeMessageContent(sent.key.id, content);
        }
      }
      try {
        await socket.sendPresenceUpdate('paused', jid);
      } catch {
        // best-effort
      }
    },

    async sendTyping(to: string): Promise<void> {
      const socket = requireSocket();
      await socket.presenceSubscribe(to);
      await socket.sendPresenceUpdate('composing', to);
      // keep-alive: перезапускаем таймеры удержания индикатора набора (composing гаснет ~10с).
      stopTyping(to);
      const refresh = setInterval(() => {
        sock?.sendPresenceUpdate('composing', to).catch(() => {
          // best-effort удержание индикатора
        });
      }, TYPING_REFRESH_MS);
      if (typeof refresh.unref === 'function') refresh.unref();
      const stop = setTimeout(() => stopTyping(to), TYPING_MAX_MS);
      if (typeof stop.unref === 'function') stop.unref();
      typingTimers.set(to, { refresh, stop });
    },

    async sendReaction(to: string, messageId: string, emoji: string): Promise<void> {
      const socket = requireSocket();
      // messageId — id входящего, на которое реагируем.
      const sent = await socket.sendMessage(
        to,
        { react: { text: emoji, key: { remoteJid: to, id: messageId, fromMe: false } } },
      );
      if (sent?.key?.id) {
        botSent.remember(sent.key.id);
        if (sent.message) {
          const content = unwrapContent(sent.message);
          if (content) storeMessageContent(sent.key.id, content);
        }
      }
    },

    async downloadMedia(message: IncomingMessage): Promise<MediaPayload> {
      const socket = requireSocket();
      if (!message.raw) throw new Error('BaileysAdapter.downloadMedia: отсутствует raw-сообщение');
      const waMessage = message.raw as WAMessage;
      const content = unwrapContent(waMessage.message);
      const mimeType = (content && mediaMimeType(content)) ?? 'application/octet-stream';

      const buffer = await downloadMediaMessage(
        waMessage,
        'buffer',
        {},
        { logger: waLogger, reuploadRequest: socket.updateMediaMessage.bind(socket) },
      );
      return { data: new Uint8Array(buffer), mimeType };
    },
  };
}
