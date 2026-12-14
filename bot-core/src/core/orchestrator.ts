// OWNER: PROMPT 11 (Оркестратор + системный промпт) — реализация. Сигнатура фабрики/портов заморожена.
//
// MessageOrchestrator — сердце системы (ARCHITECTURE §3.3). На каждое входящее, строго
// последовательно по диалогу:
//   1) sync-гарды ингресса: белый список + дедуп (без await — race-free);
//   2) resolve клиента+диалога, touch, событие message_received;
//   3) bot_enabled=false → записать входящее и молчать (TZ §11);
//   4) предобработка по типу: voice→Whisper→текст; sticker/gif→позитивная реакция;
//      реальное фото→принудительная эскалация менеджеру (без vision);
//   5) текст/расшифрованный голос → загрузить память → собрать промпт → агент с инструментами;
//   6) отправить ответ через канал, сохранить сообщения.
// Жёсткие правила страхуются в коде, не только в промпте. handle() не бросает наружу — ловит
// и логирует ошибки (контракт MessageOrchestrator). Последовательность по диалогу исключает
// двойные ответы; bot_enabled уважается на каждом сообщении.

import type { AppConfig } from '../config/env.js';
import type { Logger } from '../config/logger.js';
import type {
  AgentRunner,
  AgentRunResult,
  Channel,
  ChannelAdapter,
  ChatTurn,
  ConversationService,
  EscalationService,
  IncomingMessage,
  Language,
  MemoryService,
  Message,
  MessageOrchestrator,
  NewMessage,
  PromptBuilder,
  SpeechService,
  Tool,
  ToolContext,
} from '../domain/index.js';
import type { DedupStore, Whitelist } from '../ingress/types.js';
import { getSupabase } from '../db/client.js';
import {
  createAggregator,
  type AggregationContext,
  type AggregationEntry,
  type FlushPayload,
} from './aggregator.js';
import { containsUnderageTerm, safeFallback, sanitizeClientReply } from './guardrails.js';
import { buildGreeting, shouldGreet } from './greeting.js';
import { currentSessionMessages } from './sessionWindow.js';
import {
  enabledAtMs,
  isBeforeEnableByCreatedAt,
  isBeforeEnableByTimestamp,
} from './watermark.js';
import { autoReactivateIfDue, sweepDueReactivations } from './reactivation.js';
import {
  mediaCategoryFromMime,
  mediaHandoffNote,
  mediaHandoffReply,
  type MediaHandoffCategory,
} from './handoff.js';
import {
  detectCatalogConsultantHandoff,
  detectPriceHandoff,
  priceHandoffNote,
  priceHandoffReply,
} from './priceHandoff.js';
import { recognizeMedia, type MediaRecognitionResult } from './vision.js';
import nodeProcess from 'node:process';
import {
  getDialogFormat,
  setDialogFormat,
  parseFormatTrigger,
  isGreetingOnly,
  buildFormatMenuReply,
  buildFormatSetReply,
  buildFormatResetReply,
} from './dialogFormat.js';
import { synthesizeVoiceReply } from '../speech/tts.js';

export interface OrchestratorDeps {
  channel: ChannelAdapter;
  conversations: ConversationService;
  memory: MemoryService;
  speech: SpeechService;
  agent: AgentRunner;
  escalation: EscalationService;
  promptBuilder: PromptBuilder;
  /** Инструменты, уже привязанные к сервисам (createTools). */
  tools: Tool[];
  dedup: DedupStore;
  whitelist: Whitelist;
  config: AppConfig;
  logger: Logger;
}

/** Позитивная реакция на стикер/gif — нейтральный «палец вверх», без шуток (CLAUDE.md). */
const POSITIVE_REACTION_EMOJI = '👍';

/**
 * Потолок одной задачи в локе диалога (анти-дедлок). Если обработка ingest/flush ЗАВИСНЕТ
 * навсегда (зависший await: канал/OpenAI/БД), без watchdog хвост сериализации по диалогу не
 * сдвинется и все следующие сообщения встанут молча. 5 минут — выше любого реального тёрна
 * (агент max 8 итераций), это страховка от ИНДЕФИНИТНОГО зависания, а не SLA.
 */
export const LOCK_WATCHDOG_MS = 300_000;
const RECOVERY_FETCH_LIMIT = 100;
const STARTUP_RECOVERY_DELAY_MS = 1_000;

/** Казахские специфичные буквы — маркер языка kz (русский их не использует). */
const KZ_SPECIFIC = /[әғқңөұүһіӘҒҚҢӨҰҮҺІ]/;
/** Любая кириллица — отделяет ru/kz от латиницы/цифр/эмодзи. */
const CYRILLIC = /[а-яёА-ЯЁ]/;

/**
 * Лёгкий детект языка клиента (владелец языка — оркестратор, TZ §7): kz-специфичные буквы → kz,
 * иначе кириллица → ru (приоритет), иначе unknown (модель ответит на языке клиента сама).
 */
function detectLanguage(text: string | null | undefined): Language {
  if (!text) return 'unknown';
  if (KZ_SPECIFIC.test(text)) return 'kz';
  if (CYRILLIC.test(text)) return 'ru';
  return 'unknown';
}

/**
 * Маппинг истории памяти в ходы для модели (контракт ChatTurn, agent.ts): client→user,
 * bot/manager→assistant; контент — transcript для голоса, иначе text; пустые — пропускаем.
 */
function toChatTurns(messages: Message[]): ChatTurn[] {
  const turns: ChatTurn[] = [];
  for (const message of messages) {
    const text = (message.text ?? '').trim();
    const transcript = (message.transcript ?? '').trim();
    let content = text;
    if (message.kind === 'voice') {
      content = transcript || text;
    } else if (message.kind === 'image') {
      content = transcript ? (text ? `${text} [Фото: ${transcript}]` : `[Фото: ${transcript}]`) : text;
    }
    if (content.trim().length === 0) continue;
    turns.push({ role: message.sender === 'client' ? 'user' : 'assistant', content });
  }
  return turns;
}

/**
 * Доступен ли менеджер сейчас (часы из config, текущее время в его таймзоне). Влияет только
 * на финальный чек (TZ §11). Ошибку таймзоны трактуем как «вне смены» (бот всё равно 24/7).
 */
function computeManagerOnline(manager: AppConfig['manager'], now: Date): boolean {
  try {
    const hourText = new Intl.DateTimeFormat('en-US', {
      timeZone: manager.timezone,
      hour: '2-digit',
      hour12: false,
    }).format(now);
    let hour = Number.parseInt(hourText, 10);
    if (!Number.isFinite(hour)) return false;
    if (hour === 24) hour = 0;
    const { workStartHour: start, workEndHour: end } = manager;
    return start <= end ? hour >= start && hour < end : hour >= start || hour < end;
  } catch {
    return false;
  }
}

/** Мягкий ответ, если голосовое не удалось распознать (на проде заменён честной передачей с причиной). */
function voiceFallback(language: Language): string {
  if (language === 'kz') {
    return 'Кешіріңіз, дауысты хабарламаны тани алмадым. Мәтінмен жазыңызшы — көмектесемін.';
  }
  return 'Извините, не смог разобрать голосовое. Напишите, пожалуйста, текстом — помогу.';
}

/** Мягкий ответ при сбое обработки: не молчим, передаём консультанту (без стоп-слов клиенту). */
function agentFailureFallback(language: Language): string {
  if (language === 'kz') {
    return 'Кешіріңіз, техникалық кідіріс орын алды. Сұрағыңызды консультантымызға жеткіземін — ол сізбен жақын арада хабарласады.';
  }
  return 'Извините, возникла техническая заминка. Передаю ваш вопрос нашему консультанту — он свяжется с вами в ближайшее время.';
}

interface ResolvedRefs {
  conversationId: string;
  clientId: string;
  clientPhone?: string | null;
  clientName: string | null;
  /** Город клиента из БД — передаётся в эскалацию, чтобы консультант его видел (инцидент 2026-07-17). */
  clientCity: string | null;
}

/** Параметры генерации ответа — общий путь для немедленного прогона и для flush пачки. */
interface GenerateAndSendParams {
  conversationId: string;
  clientId: string;
  clientName: string | null;
  channel: Channel;
  from: string;
  language: Language;
  /** Готовый ввод для модели (одно сообщение или склейка пачки через перевод строки). */
  userMessage: string;
  /** id уже записанных входящих, которые НЕ дублировать в history (они идут как userMessage). */
  excludeIds: ReadonlySet<string>;
  /** Перед отправкой ответа: true → диалог уже забрало фото/передача — ответ агента подавить. */
  shouldSuppress?: () => boolean;
  log: Logger;
}

interface RecoveryMessageRow {
  id: string;
  conversation_id: string;
  sender: 'client' | 'bot' | 'manager';
  kind: 'text' | 'voice' | 'sticker' | 'gif' | 'image';
  text: string | null;
  transcript: string | null;
  created_at: string;
}

export function createOrchestrator(deps: OrchestratorDeps): MessageOrchestrator {
  const baseLog = deps.logger.child({ component: 'orchestrator', tools: deps.tools.length });

  // Сериализация по диалогу: цепочка промисов на ключ channel:from (1:1 к conversationId и
  // доступен ещё до resolve), чтобы бот не отвечал на два сообщения одного клиента вперехлёст.
  const tails = new Map<string, Promise<void>>();

  // Гонка фото vs debounce-flush: когда приходит фото, активная текстовая пачка может уже быть
  // В ПОЛЁТЕ (flushBatch держит лок и крутит agent.run). aggregator.cancel такой flush не
  // остановит (пачка уже отделена). Чтобы бот не выдал полный ответ агента, а следом «передаю
  // консультанту», синхронно в handle() (до лока) помечаем диалог; generateAndSend перед
  // отправкой проверяет метку и подавляет ответ. Снимается в process() finally.
  const handoffSuppress = new Set<string>();
  function suppressKey(channel: Channel, from: string): string {
    return `${channel}:${from}`;
  }

  function runExclusive(key: string, task: () => Promise<void>): Promise<void> {
    const prev = tails.get(key) ?? Promise.resolve();
    // Задача оборачивается watchdog'ом: выполнить независимо от исхода предыдущей И гарантированно
    // завершиться в пределах LOCK_WATCHDOG_MS — даже если task зависла навсегда (анти-дедлок).
    const guarded = (): Promise<void> => runWithWatchdog(key, task);
    const run = prev.then(guarded, guarded);
    const settled = run.then(
      () => {},
      () => {},
    );
    tails.set(key, settled);
    void settled.then(() => {
      if (tails.get(key) === settled) tails.delete(key);
    });
    return run;
  }

  function isLocked(key: string): boolean {
    return tails.has(key);
  }

  /**
   * Выполнить задачу лока с watchdog: гонка task против таймера LOCK_WATCHDOG_MS. На таймауте/сбое
   * НЕ пробрасываем наружу (лог + resolve) — лок диалога освобождается, следующее сообщение
   * обрабатывается, а не висит молча навечно. Зависшая task при этом брошена (отменить нельзя).
   */
  async function runWithWatchdog(key: string, task: () => Promise<void>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const watchdog = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`lock watchdog timeout (${LOCK_WATCHDOG_MS}ms)`)),
        LOCK_WATCHDOG_MS,
      );
    });
    try {
      await Promise.race([Promise.resolve().then(task), watchdog]);
    } catch (error) {
      baseLog.error('runExclusive: задача упала/таймаут — лок диалога освобождён', { key, error });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // Агрегация (debounce) входящих по диалогу. При выключенной — старое поведение (ответ на каждое).
  // Aggregator создаётся внутри (из config), без новых портов — OrchestratorDeps/index.ts не меняем.
  const aggregationEnabled = deps.config.aggregation?.enabled ?? false;
  const recoverySweepMs = deps.config.aggregation?.recoverySweepMs ?? 30_000;
  const aggregator = createAggregator({
    windowMs: deps.config.aggregation?.windowMs ?? 25_000,
    maxMs: deps.config.aggregation?.maxMs ?? 90_000,
    onFlush: flushBatch,
    onError: (error, conversationId) =>
      baseLog.error('агрегация: сбой flush (backstop)', { conversationId, error }),
    logger: deps.logger,
  });
  let recoveryTimer: ReturnType<typeof setTimeout> | null = null;
  let recoveryRunning = false;

  function armRecoverySweep(delayMs: number): void {
    if (!aggregationEnabled || recoverySweepMs <= 0) return;
    recoveryTimer = setTimeout(() => {
      void runRecoverySweep();
    }, delayMs);
    if (typeof recoveryTimer === 'object' && typeof recoveryTimer.unref === 'function') {
      recoveryTimer.unref();
    }
  }

  // Автовключение после эскалации: фоновый sweep снимает истёкшие паузы (bot_reactivate_at ≤ now)
  // и БЕЗ нового сообщения клиента — «автовключение срабатывает всегда» (core/reactivation.ts).
  // Не зависит от агрегации (в отличие от recovery sweep); выключен только при окне 0 (конфиг) —
  // в т.ч. в юнит-тестах с частичным конфигом. Интервал — константа: метке достаточно минутной
  // точности при окне в часы. Таймер unref — не держит процесс при завершении.
  const REACTIVATION_SWEEP_MS = 60_000;
  // Sweep нужен и для эскалационной паузы (24 ч), и для паузы вмешательства менеджера (до 10:00):
  // обе снимаются через bot_reactivate_at. Включаем, если активна хотя бы одна из них.
  const reactivationEnabled =
    (deps.config.manager?.escalationReactivateMs ?? 0) > 0 ||
    (deps.config.manager?.pauseOnReplyEnabled ?? false);
  let reactivationTimer: ReturnType<typeof setTimeout> | null = null;

  function armReactivationSweep(delayMs: number): void {
    if (!reactivationEnabled) return;
    reactivationTimer = setTimeout(() => {
      void runReactivationSweep();
    }, delayMs);
    if (typeof reactivationTimer === 'object' && typeof reactivationTimer.unref === 'function') {
      reactivationTimer.unref();
    }
  }

  async function runReactivationSweep(): Promise<void> {
    try {
      await sweepDueReactivations(getSupabase(deps.config), Date.now(), baseLog);
    } catch (error) {
      baseLog.error('sweep автовключения не выполнен', { error });
    } finally {
      armReactivationSweep(REACTIVATION_SWEEP_MS);
    }
  }

  async function fetchRecoveryCandidates(): Promise<string[]> {
    const cutoffIso = new Date(Date.now() - (deps.config.aggregation?.windowMs ?? 25_000)).toISOString();
    const db = getSupabase(deps.config);
    const { data, error } = (await db
      .from('messages')
      .select('id, conversation_id, sender, kind, text, transcript, created_at')
      .eq('sender', 'client')
      .lte('created_at', cutoffIso)
      .order('created_at', { ascending: false })
      .limit(RECOVERY_FETCH_LIMIT)) as {
      data: RecoveryMessageRow[] | null;
      error: { message: string } | null;
    };
    if (error) {
      throw new Error(`messages: recovery candidates failed: ${error.message}`);
    }

    const conversationIds: string[] = [];
    const seen = new Set<string>();
    for (const row of data ?? []) {
      if (seen.has(row.conversation_id)) continue;
      seen.add(row.conversation_id);
      conversationIds.push(row.conversation_id);
    }
    return conversationIds;
  }

  function buildRecoveryEntries(
    messages: Message[],
    wm: number | null,
  ): {
    entries: AggregationEntry[];
    firstAt: number;
  } | null {
    const ordered = messages
      .slice()
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    const last = ordered[ordered.length - 1];
    if (!last || last.sender !== 'client') return null;

    const lastAt = Date.parse(last.createdAt);
    const windowMs = deps.config.aggregation?.windowMs ?? 25_000;
    if (!Number.isFinite(lastAt) || Date.now() - lastAt < windowMs) return null;

    let start = ordered.length - 1;
    while (start > 0 && ordered[start - 1]?.sender === 'client') {
      start--;
    }
    // Watermark включения: из неотвеченного хвоста берём ТОЛЬКО сообщения, пришедшие ПОСЛЕ включения
    // бота. Если все они до включения (диалог выключали, копились сообщения, потом включили) — recovery
    // не отвечает вовсе (ни на последнее, ни на предыдущие). См. core/watermark.ts.
    const tail = ordered.slice(start).filter((m) => !isBeforeEnableByCreatedAt(m.createdAt, wm));
    if (tail.length === 0) return null;

    const entries: AggregationEntry[] = [];
    for (const message of tail) {
      if (message.kind !== 'text' && message.kind !== 'voice') return null;
      const text = (message.kind === 'voice' ? message.transcript : message.text)?.trim() ?? '';
      if (text.length === 0) return null;
      entries.push({ text, messageId: message.id, language: detectLanguage(text) });
    }

    const firstAt = Date.parse(tail[0]?.createdAt ?? '');
    if (entries.length === 0 || !Number.isFinite(firstAt)) return null;
    return { entries, firstAt };
  }

  async function recoverConversation(conversationId: string): Promise<boolean> {
    const log = baseLog.child({ conversationId, recovery: true });
    if (aggregator.pending(conversationId)) {
      log.debug('recovery: пропуск, есть активный timer/batch');
      return false;
    }

    let botEnabled: boolean;
    try {
      botEnabled = await deps.conversations.isBotEnabled(conversationId);
    } catch (error) {
      log.warn('recovery: isBotEnabled не удался — пропуск', { error });
      return false;
    }
    if (!botEnabled) return false;

    const [conversation, client, memoryContext] = await Promise.all([
      deps.conversations.getById(conversationId),
      deps.conversations.getClientByConversation(conversationId),
      deps.memory.loadContext(conversationId),
    ]);
    if (!conversation || !client) {
      log.warn('recovery: диалог или клиент не найден — пропуск');
      return false;
    }

    const key = `${conversation.channel}:${client.channelUserId}`;
    if (isLocked(key) || aggregator.pending(conversationId)) {
      log.debug('recovery: пропуск, есть активный лок или timer/batch');
      return false;
    }

    const recovered = buildRecoveryEntries(
      memoryContext.recentMessages,
      enabledAtMs(conversation.botEnabledAt),
    );
    if (!recovered) return false;

    const context: AggregationContext = {
      conversationId,
      clientId: client.id,
      // Имя для эскалации — из канального сигнала, не из client.name (фантомные клиенты).
      clientName: channelClientName(client.channelUserId),
      channel: conversation.channel,
      from: client.channelUserId,
    };
    log.info('recovery: найден осиротевший входящий хвост, запускаем flush', {
      entries: recovered.entries.length,
    });
    // flushBatch сам сериализуется через runExclusive(key) — повторный runExclusive здесь приводил к дедлоку.
    await flushBatch({ context, entries: recovered.entries, firstAt: recovered.firstAt });
    return true;
  }

  async function runRecoverySweep(): Promise<void> {
    if (!aggregationEnabled || recoverySweepMs <= 0) return;
    if (recoveryRunning) {
      baseLog.debug('recovery sweep уже идёт — пропуск');
      return;
    }
    recoveryRunning = true;
    const startedAt = Date.now();
    let recovered = 0;
    try {
      const candidates = await fetchRecoveryCandidates();
      for (const conversationId of candidates) {
        try {
          if (await recoverConversation(conversationId)) recovered++;
        } catch (error) {
          baseLog.error('recovery: ошибка восстановления диалога', { conversationId, error });
        }
      }
      baseLog.info('recovery sweep завершён', {
        candidates: candidates.length,
        recovered,
        latencyMs: Date.now() - startedAt,
      });
    } catch (error) {
      baseLog.error('recovery sweep не выполнен', { error });
    } finally {
      recoveryRunning = false;
      armRecoverySweep(recoverySweepMs);
    }
  }

  /** Записать входящее сообщение клиента в память/историю (для голоса — с расшифровкой). */
  async function recordIncoming(
    conversationId: string,
    message: IncomingMessage,
    transcript: string | null,
  ): Promise<Message> {
    const stored: NewMessage = {
      sender: 'client',
      kind: message.kind,
      text: message.text ?? transcript ?? '',
      transcript: transcript ?? undefined,
    };
    return deps.memory.append(conversationId, stored);
  }

  /**
   * Имя клиента из канального сигнала (pushName WhatsApp / имя профиля Instagram) по `from`. НЕ из
   * clients.name — туда ранее LLM могла сохранить произвольную строку (первопричина фантомных клиентов
   * в уведомлениях эскалации). Канальный сигнал = текущий, достоверный профиль отправителя сообщения.
   * VPS (Baileys): getContactInfo(fom).name = pushName текущего тёрна. cf-worker — имя приходит через
   * IG-резолв на стороне эскалации (enrichClientContact), здесь возвращаем null.
   */
  function channelClientName(from: string): string | null {
    const resolver = deps.channel as ChannelAdapter & {
      getContactInfo?(jid: string): { phone?: string; name?: string } | undefined;
    };
    const info = resolver.getContactInfo?.(from);
    const name = info?.name?.trim();
    return name && name.length > 0 ? name : null;
  }

  /**
   * Реальный номер телефона клиента из канального сигнала (Baileys getContactInfo по senderPn). Для
   * LID-чатов это ЕДИНСТВЕННЫЙ способ получить номер — он резолвится из key.senderPn в in-memory
   * кэше канала. Возвращает null, если канал не отдаёт телефон (Instagram) или кэш холодный.
   */
  function channelPhone(from: string): string | null {
    const resolver = deps.channel as ChannelAdapter & {
      getContactInfo?(jid: string): { phone?: string; name?: string } | undefined;
    };
    const phone = resolver.getContactInfo?.(from)?.phone?.trim();
    return phone && phone.length > 0 ? phone : null;
  }

  /** Мягкий фолбэк клиенту + эскалация менеджеру при сбое обработки (клиент не молчит, B2/§5.3). */
  async function softFailToClient(
    from: string,
    conversationId: string,
    clientName: string | null,
    language: Language,
    log: Logger,
  ): Promise<void> {
    try {
      await deps.channel.sendText(from, sanitizeClientReply(agentFailureFallback(language), language));
    } catch (sendError) {
      log.error('не удалось отправить мягкий фолбэк клиенту', { error: sendError });
    }
    try {
      await deps.escalation.escalate({
        conversationId,
        reason: 'out_of_scope',
        note: 'Сбой обработки сообщения — требуется консультант.',
        // channel рантайма = канал клиента (VPS-оркестратор обслуживает один канал);
        // phone — контакт-ключ для резолва номера консультантом (как в остальных точках).
        context: { phone: from, clientName: clientName ?? undefined, channel: deps.config.channel },
      });
    } catch (escalateError) {
      log.error('эскалация после сбоя обработки не удалась', { error: escalateError });
    }
  }

  /** Позитивная реакция на стикер/gif. Контрактный фолбэк (channel.ts): нет sendReaction → sendText. */
  async function reactPositively(message: IncomingMessage): Promise<void> {
    if (deps.channel.sendReaction) {
      try {
        await deps.channel.sendReaction(message.from, message.id, POSITIVE_REACTION_EMOJI);
        return;
      } catch (error) {
        baseLog.warn('sendReaction не сработал — фолбэк на sendText', { error });
      }
    }
    await deps.channel.sendText(message.from, POSITIVE_REACTION_EMOJI);
  }

  /**
   * Общий путь генерации: loadContext → промпт → агент → отправка → запись ответа. Используется
   * и немедленным прогоном (runAgent), и flush пачки (flushBatch). Любой сбой конвейера
   * (loadContext/agent.run/отправка) не оставляет клиента без ответа (B2/§5.3): мягкий фолбэк +
   * эскалация. Входящее уже записано ВЫШЕ (до вызова) — excludeIds исключают его из history.
   */
  async function generateAndSend(p: GenerateAndSendParams): Promise<void> {
    try {
      const memoryContext = await deps.memory.loadContext(p.conversationId);
      // Окно ТЕКУЩЕЙ сессии: сообщения из прошлой сессии (пауза ≥ SESSION_GAP_MS = порог re-greeting)
      // в модель не подаём — иначе на возврате после долгой паузы бот «воскрешает» брошенную тему
      // (инцидент 2026-07-07: на «Здравствуйте» продолжил 5-дневную ветку про тест-полоски). См.
      // core/sessionWindow.ts. Память в Supabase не трогаем — фильтруется лишь вход модели.
      const sessionMessages = currentSessionMessages(memoryContext.recentMessages, Date.now());
      const history = toChatTurns(sessionMessages.filter((m) => !p.excludeIds.has(m.id)));

      const systemPrompt = deps.promptBuilder.build({
        language: p.language,
        clientName: p.clientName,
        managerOnline: computeManagerOnline(deps.config.manager, new Date()),
      });

      const context: ToolContext = {
        conversationId: p.conversationId,
        clientId: p.clientId,
        channel: p.channel,
        from: p.from,
        language: p.language,
        logger: p.log,
      };

      const result: AgentRunResult = await deps.agent.run({
        systemPrompt,
        summary: memoryContext.summary ?? undefined,
        relevant: memoryContext.relevant,
        history,
        userMessage: p.userMessage,
        tools: deps.tools,
        context,
      });

      const priceHandoff = detectPriceHandoff(p.userMessage, result.toolInvocations);
      const catalogHandoff = priceHandoff
        ? null
        : detectCatalogConsultantHandoff(result.toolInvocations);

      let reply = priceHandoff
        ? priceHandoffReply(p.language)
        : sanitizeClientReply(result.reply ?? '', p.language);
      // Инвариант раздела 25: на выходе клиенту НЕ должно остаться запрещённой возрастной лексики
      // (подросток/несовершеннолетний/тинейджер). sanitizeClientReply уже детерминированно её
      // заменяет — это финальная страховка от регрессий: уцелела → безопасный фолбэк, не отправляем.
      if (containsUnderageTerm(reply)) {
        p.log.error('терминология: запрещённое слово уцелело после санитайзера — безопасный фолбэк');
        reply = safeFallback(p.language);
      }
      if (reply.length === 0) {
        p.log.warn('агент вернул пустой ответ — мягкий фолбэк и эскалация', {
          tools: result.toolInvocations.length,
        });
        await softFailToClient(p.from, p.conversationId, p.clientName, p.language, p.log);
        return;
      }
      // Диалог мог быть передан консультанту (фото) уже после старта прогона — не отвечаем поверх.
      if (p.shouldSuppress?.()) {
        p.log.info('ответ агента подавлен — диалог передан консультанту (фото/передача)');
        return;
      }

      let sentVoice = false;
      const currentFormat = getDialogFormat([
        p.from,
        p.conversationId,
        p.clientId,
        channelPhone(p.from) ?? '',
        p.clientName ?? '',
      ]);
      p.log.info('[VOICE-FLOW] generateAndSend формат диалога', {
        format: currentFormat,
        hasSendVoice: Boolean(deps.channel.sendVoice),
        from: p.from,
      });
      const channelSupportsVoice =
        (deps.channel as { supportsVoice?: (to: string) => boolean }).supportsVoice?.(p.from) ?? true;
      if (currentFormat === 'audio' && deps.channel.sendVoice && channelSupportsVoice) {
        try {
          const ttsVoice =
            deps.config?.speech?.ttsVoice || nodeProcess.env.TTS_VOICE || 'gemini-echo';
          p.log.info('[VOICE-FLOW] старт синтеза речи Google Gemini Flash TTS', {
            length: reply.length,
            voice: ttsVoice,
          });
          const audioBuffer = await synthesizeVoiceReply(reply, {
            openRouterApiKey: nodeProcess.env.OPENROUTER_API_KEY,
            geminiApiKey: deps.config?.speech?.geminiApiKey ?? nodeProcess.env.GEMINI_API_KEY,
            defaultVoice: ttsVoice,
            logger: p.log,
          });
          if (audioBuffer) {
            p.log.info('[VOICE-FLOW] аудио успешно синтезировано, отправка WhatsApp PTT...', {
              bytes: audioBuffer.length,
              header: audioBuffer.slice(0, 4).toString(),
            });
            await deps.channel.sendVoice(p.from, audioBuffer);
            sentVoice = true;
            p.log.info('[VOICE-FLOW] ответ успешно отправлен голосовым сообщением (PTT)');
            // Опциональное дублирование текстом (по умолчанию выключено)
            if (deps.config?.speech?.voiceTextDuplication) {
              try {
                await deps.channel.sendText(p.from, `📝 ${reply}`);
              } catch (textErr) {
                p.log.warn('[VOICE-FLOW] не удалось отправить текстовое дублирование голосового', { error: textErr });
              }
            }
          } else {
            p.log.warn('[VOICE-FLOW] synthesizeVoiceReply вернул null — откат на sendText');
          }
        } catch (voiceError) {
          p.log.warn('[VOICE-FLOW] sendVoice не сработал — откат на sendText', { error: voiceError });
        }
      }
      if (!sentVoice) {
        await deps.channel.sendText(p.from, reply);
      }

      // Запись ответа — ПОСЛЕ успешной отправки и в отдельном try: сбой записи НЕ должен скатиться
      // во внешний catch и выдать клиенту второй (фолбэк) ответ поверх уже отправленного (двойной
      // ответ). Клиент уже получил настоящий ответ; запись best-effort.
      try {
        await deps.memory.append(p.conversationId, { sender: 'bot', kind: 'text', text: reply });
      } catch (appendError) {
        p.log.error('ответ отправлен, но не записан — без повторного фолбэка', { error: appendError });
      }
      p.log.info('ответ отправлен', { tools: result.toolInvocations.length, length: reply.length });

      if (priceHandoff || catalogHandoff) {
        try {
          const note = priceHandoff
            ? priceHandoffNote(priceHandoff.subject)
            : `Клиент спрашивает «${catalogHandoff!.subject}» (${catalogHandoff!.disposition}) — требуется уточнение модели/наличия/аренды консультантом.`;
          await deps.escalation.escalate({
            conversationId: p.conversationId,
            reason: 'out_of_scope',
            note,
            context: {
              phone: p.from,
              clientName: p.clientName ?? undefined,
              interest: priceHandoff?.subject ?? catalogHandoff?.subject,
              question: note,
              channel: p.channel,
            },
          });
          p.log.info('диалог передан консультанту (прайс/модель/аренда)', {
            disposition: catalogHandoff?.disposition ?? 'price_missing',
            subject: priceHandoff?.subject ?? catalogHandoff?.subject,
          });
        } catch (escalateErr) {
          p.log.warn('не удалось выполнить эскалацию после ответа по прайсу/модели', {
            error: escalateErr,
          });
        }
      }
    } catch (error) {
      p.log.error('generateAndSend: сбой конвейера — мягкий фолбэк и эскалация консультанту', {
        error,
      });
      await softFailToClient(p.from, p.conversationId, p.clientName, p.language, p.log);
    }
  }

  /**
   * Немедленный прогон агента (агрегация выключена): записать входящее В САМОМ НАЧАЛЕ (не теряем
   * ход при сбое — B2/§5.6), затем собрать ответ и отправить. mediaTranscript — расшифровка голоса
   * или описание фото (для истории/аудита).
   */
  async function runAgent(
    message: IncomingMessage,
    refs: ResolvedRefs,
    userMessage: string,
    language: Language,
    log: Logger,
    mediaTranscript: string | null = null,
  ): Promise<void> {
    let saved: Message | undefined;
    try {
      saved = await recordIncoming(refs.conversationId, message, mediaTranscript);
    } catch (error) {
      log.error('runAgent: запись входящего не удалась — мягкий фолбэк', { error });
      await softFailToClient(message.from, refs.conversationId, refs.clientName, language, log);
      return;
    }
    await generateAndSend({
      conversationId: refs.conversationId,
      clientId: refs.clientId,
      clientName: refs.clientName,
      channel: message.channel,
      from: message.from,
      language,
      userMessage,
      excludeIds: new Set(saved?.id ? [saved.id] : []),
      shouldSuppress: () => handoffSuppress.has(suppressKey(message.channel, message.from)),
      log,
    });
  }

  /**
   * Текст/расшифрованный голос → агрегация или немедленный прогон. При агрегации входящее пишется
   * в историю СРАЗУ (шаг 2), затем кладётся в буфер диалога; агент вызывается ОДИН раз на пачку
   * при flush. При выключенной агрегации — прежнее немедленное поведение (runAgent).
   */
  async function handleAgentInput(
    message: IncomingMessage,
    refs: ResolvedRefs,
    userMessage: string,
    language: Language,
    log: Logger,
    mediaTranscript: string | null = null,
  ): Promise<void> {
    if (!aggregationEnabled) {
      await runAgent(message, refs, userMessage, language, log, mediaTranscript);
      return;
    }
    let saved: Message | undefined;
    try {
      saved = await recordIncoming(refs.conversationId, message, mediaTranscript);
    } catch (error) {
      log.error('агрегация: запись входящего не удалась — мягкий фолбэк', { error });
      await softFailToClient(message.from, refs.conversationId, refs.clientName, language, log);
      return;
    }
    aggregator.add(
      {
        conversationId: refs.conversationId,
        clientId: refs.clientId,
        clientName: refs.clientName,
        channel: message.channel,
        from: message.from,
      },
      { text: userMessage, messageId: saved?.id, language },
    );
    log.debug('сообщение буферизовано для агрегации', {
      pending: aggregator.pending(refs.conversationId),
    });
  }

  /**
   * Срабатывание debounce: собрать ВСЮ пачку в ОДИН ввод и ответить РОВНО один раз. Идёт через ту
   * же сериализацию по диалогу (runExclusive), что и ингест, — без двойных ответов и гонок (шаг 7).
   * bot_enabled перепроверяется на момент flush (шаг 6): выключен → молча отбрасываем пачку.
   */
  async function flushBatch(payload: FlushPayload): Promise<void> {
    const { context: ctx, entries } = payload;
    if (entries.length === 0) return;
    const key = `${ctx.channel}:${ctx.from}`;
    await runExclusive(key, async () => {
      const log = baseLog.child({ conversationId: ctx.conversationId, batch: entries.length });
      const startedAt = Date.now();
      log.info('агрегация: flush начат', { entries: entries.length });

      let botEnabled: boolean;
      try {
        botEnabled = await deps.conversations.isBotEnabled(ctx.conversationId);
      } catch (error) {
        log.warn('агрегация: isBotEnabled при flush не удался — пачку не отвечаем (fail-safe)', {
          error,
        });
        return;
      }
      if (!botEnabled) {
        // warn (не info): молчаливый отброс пачки = клиент не получит ответа. Раньше это терялось в
        // info-шуме recovery-sweep'ов, из-за чего самопауза бота (инцидент 2026-08-04) не замечалась.
        // conversationId уже в child-log; messageIds пачки добавлены для разбора.
        log.warn('агрегация: бот выключен на момент flush — пачка отброшена без ответа', {
          messageIds: entries.map((e) => e.messageId),
        });
        return;
      }

      // Watermark: если пачка началась ДО включения бота (выключили и снова включили в пределах окна
      // агрегации) — отбрасываем без ответа, чтобы не «догнать» хвост. firstAt — момент первого
      // сообщения пачки. Сбой чтения метки не должен ронять ответ → продолжаем без watermark.
      try {
        const conv = await deps.conversations.getById(ctx.conversationId);
        if (isBeforeEnableByTimestamp(payload.firstAt, enabledAtMs(conv?.botEnabledAt))) {
          log.info('агрегация: пачка началась до включения бота — отброшена без ответа (watermark)');
          return;
        }
      } catch (error) {
        log.warn('агрегация: чтение watermark при flush не удалось — продолжаем', { error });
      }

      const userMessage = entries.map((entry) => entry.text).join('\n');
      const language = entries[entries.length - 1]?.language ?? 'unknown';
      const excludeIds = new Set(
        entries.map((entry) => entry.messageId).filter((id): id is string => Boolean(id)),
      );

      // best-effort «печатает…» перед прогоном (пауза ожидания не должна выглядеть зависанием).
      if (deps.channel.sendTyping) {
        try {
          await deps.channel.sendTyping(ctx.from);
        } catch (error) {
          log.debug('агрегация: sendTyping при flush не сработал', { error });
        }
      }

      await generateAndSend({
        conversationId: ctx.conversationId,
        clientId: ctx.clientId,
        clientName: ctx.clientName,
        channel: ctx.channel,
        from: ctx.from,
        language,
        userMessage,
        excludeIds,
        shouldSuppress: () => handoffSuppress.has(suppressKey(ctx.channel, ctx.from)),
        log,
      });
      log.info('агрегация: flush завершён', {
        entries: entries.length,
        latencyMs: Date.now() - startedAt,
      });
    });
  }

  /**
   * Голос → Whisper → текст (распознаём ru/kz и отвечаем сами — основной путь). Возвращает null,
   * если отвечать дальше не нужно: пустая расшифровка (тишина/шум) → мягко просим текст; реальный
   * сбой обработки аудио → честная передача консультанту с понятной причиной (mediaHandoffReply).
   */
  async function transcribeVoice(
    message: IncomingMessage,
    conversationId: string,
    clientName: string | null,
    log: Logger,
  ): Promise<{ text: string; language: Language } | null> {
    const hint = detectLanguage(message.text);
    try {
      const media = await deps.channel.downloadMedia(message);
      const transcript = await deps.speech.transcribe({
        data: media.data,
        mimeType: media.mimeType,
        languageHint: hint === 'unknown' ? undefined : hint,
      });
      const text = transcript.text.trim();
      const language = transcript.language ?? detectLanguage(text);
      if (text.length === 0) {
        await recordIncoming(conversationId, message, null);
        await deps.channel.sendText(message.from, sanitizeClientReply(voiceFallback(language), language));
        log.info('пустая расшифровка голосового — попросили текст');
        return null;
      }
      return { text, language };
    } catch (error) {
      // Аудио не удалось обработать (скачивание/Whisper) → бот не может его «прослушать»: честно
      // передаём консультанту с причиной, а не молчим и не просим переписать текстом.
      log.error('не удалось распознать голосовое — передача консультанту (аудио)', { error });
      await recordIncoming(conversationId, message, null);
      const language = hint === 'unknown' ? 'ru' : hint;
      await handoffMedia(conversationId, message, 'audio', language, clientName, log);
      return null;
    }
  }

  /**
   * Передать диалог консультанту из-за медиа, которое бот не умеет обработать (фото/видео/документ/
   * аудио/сторис). Эскалация (escalate ставит bot_enabled=false и уведомляет консультанта с причиной
   * «как есть» в note) + уведомление КЛИЕНТУ С ПОНЯТНОЙ ПРИЧИНОЙ передачи (не сухой скрипт). Входящее
   * уже записано вызывающим. Каждый шаг best-effort — клиент не остаётся без передачи при сбое БД.
   */
  async function handoffMedia(
    conversationId: string,
    message: IncomingMessage,
    category: MediaHandoffCategory,
    language: Language,
    clientName: string | null,
    log: Logger,
    clientCity: string | null = null,
    clientPhone: string | null = null,
    customDetail?: string,
  ): Promise<void> {
    try {
      // escalate уведомляет консультанта и ставит bot_enabled=false (бот по диалогу замолкает).
      await deps.escalation.escalate({
        conversationId,
        reason: 'out_of_scope',
        note: mediaHandoffNote(category, customDetail),
        // Город передаём из БД (client.city) — раньше терялся на медиа-эскалации, теперь консультант
        // его видит. ФИКС 2 (enrichContextFromDb в escalation) — страховка, если здесь забыли.
        context: {
          phone: clientPhone ?? channelPhone(message.from) ?? message.from,
          clientName: clientName ?? undefined,
          channel: message.channel,
          ...(clientCity ? { city: clientCity } : {}),
        },
      });
    } catch (error) {
      log.error('медиа: эскалация не удалась', { error });
    }
    try {
      await deps.channel.sendText(
        message.from,
        sanitizeClientReply(mediaHandoffReply(category, language), language),
      );
    } catch (error) {
      log.error('медиа: не удалось отправить уведомление о передаче', { error });
    }
  }

  /**
   * Медиа (фото/видео/документ): распознавание через Vertex AI Gemini 2.5 Flash.
   * При медицинском риске (раны/симптомы) -> немедленная эскалация консультанту без диагноза.
   * При товаре/рецепте -> агент получает синтезированный промпт и отвечает клиенту напрямую.
   */
  async function handleMedia(
    message: IncomingMessage,
    refs: ResolvedRefs,
    log: Logger,
  ): Promise<void> {
    const language = detectLanguage(message.text);
    const mimeType = message.attachment?.mimeType ?? 'image/jpeg';
    const isVideo = mimeType.toLowerCase().startsWith('video/');

    aggregator.cancel(refs.conversationId);

    let recognition: MediaRecognitionResult | null = null;
    try {
      const media = await deps.channel.downloadMedia(message);
      recognition = await recognizeMedia(
        {
          data: media.data,
          mimeType: media.mimeType,
          caption: message.text,
          language,
        },
        {
          config: deps.config,
          logger: log,
          speech: deps.speech,
        },
      );
    } catch (recError) {
      log.warn('медиа: распознавание не удалось или упало с ошибкой, фолбэк на передачу консультанту', {
        error: recError,
      });
    }

    // Если распознавание упало совсем (например, поврежденный медиафайл или сбой сети)
    if (!recognition) {
      const fallbackCat = mediaCategoryFromMime(mimeType);
      try {
        await recordIncoming(refs.conversationId, message, null);
      } catch (error) {
        log.error('медиа: запись входящего не удалась', { error });
      }
      await handoffMedia(
        refs.conversationId,
        message,
        fallbackCat,
        language,
        refs.clientName,
        log,
        refs.clientCity,
        refs.clientPhone,
      );
      return;
    }

    // 1. Медицинский Guardrail: раны, кровь, тяжелые симптомы -> СТРОГАЯ ЭСКАЛАЦИЯ БЕЗ ДИАГНОЗА
    if (recognition.category === 'medical_risk') {
      log.info('медиа: обнаружен медицинский риск -> эскалация консультанту', {
        riskReason: recognition.riskReason,
      });
      try {
        await recordIncoming(refs.conversationId, message, recognition.summary);
      } catch (error) {
        log.error('медиа: запись входящего не удалась', { error });
      }
      const noteDetail = recognition.riskReason
        ? `${recognition.riskReason}: ${recognition.summary}`
        : recognition.summary;
      await handoffMedia(
        refs.conversationId,
        message,
        'medical_risk',
        language,
        refs.clientName,
        log,
        refs.clientCity,
        refs.clientPhone,
        noteDetail,
      );
      return;
    }

    // 2. Обработка чеков и квитанций об оплате (Kaspi, Halyk, POS-терминалы)
    // Категорию чека определяет мультимодальная модель (recognition.category === 'receipt')
    // либо явная подпись клиента (caption). Поиск по тексту summary запрещён, так как фразы
    // вроде «чеки отсутствуют» приводили к ложной эскалации.
    const caption = (message.text ?? '').trim();
    const receiptRegex =
      /(?:^|[^а-яa-z0-9])(чек|чеки|чека|оплат[а-я]|перевод[а-я]?|квитанци[а-я]|kaspi|каспи|платеж[а-я]?)(?:$|[^а-яa-z0-9])/i;
    const isReceipt =
      recognition.category === 'receipt' ||
      receiptRegex.test(caption);

    if (isReceipt) {
      log.info('медиа: обнаружен чек/квитанция об оплате -> эскалация консультанту', {
        summary: recognition.summary,
      });
      try {
        await recordIncoming(refs.conversationId, message, recognition.summary);
      } catch (error) {
        log.error('медиа: запись входящего не удалась', { error });
      }
      await handoffMedia(
        refs.conversationId,
        message,
        'receipt',
        language,
        refs.clientName,
        log,
        refs.clientCity,
        refs.clientPhone,
        recognition.summary,
      );
      return;
    }

    // Неразборчивое / пустое / поврежденное фото (other)
    const isUnreadable =
      !recognition.summary ||
      recognition.summary.length < 15 ||
      /размыт|темн|невозможно разобрать|не удалось разобрать|не удалось распознать|поврежден|пустой кадр|пустое фото|черный экран|полностью бел/i.test(
        recognition.summary,
      );

    if (recognition.category === 'other' && isUnreadable) {
      log.info('медиа: неразборчивый кадр (other) -> просьба прислать четкое фото', {
        summary: recognition.summary,
      });
      try {
        await recordIncoming(refs.conversationId, message, recognition.summary);
      } catch (error) {
        log.error('медиа: запись входящего не удалась', { error });
      }

      const clarificationReply =
        language === 'kz'
          ? 'Сурет анық емес немесе қате ашылды. Тауарды немесе жазуды анығырақ түсіріп қайта жібересіз бе, немесе текпен жазыңыз — мен көмектесемін!'
          : 'Изображение не удалось разобрать (слишком размыто или темно). Пожалуйста, сфотографируйте предмет или надпись четче, либо напишите текстом — я помогу!';

      try {
        await deps.channel.sendText(message.from, clarificationReply);
        await deps.memory.append(refs.conversationId, {
          sender: 'bot',
          kind: 'text',
          text: clarificationReply,
        });
      } catch (sendErr) {
        log.error('медиа: не удалось отправить уточнение клиенту', { error: sendErr });
      }
      return;
    }

    // 3. Товар, рецепт, прибор, скриншот -> передача агенту для ответа клиенту
    let synthesizedPrompt = '';
    if (isVideo) {
      synthesizedPrompt = `[Клиент прислал видео. В кадре: ${recognition.summary}.${
        recognition.voiceTranscript ? ` Речь клиента на видео: "${recognition.voiceTranscript}".` : ''
      }${caption ? ` Подпись клиента к видео: "${caption}".` : ''}]`;
    } else if (recognition.category === 'prescription') {
      synthesizedPrompt = `[Клиент прислал фото рецепта/назначения врача. Распознано: ${recognition.summary}.${
        caption ? ` Подпись клиента: "${caption}".` : ' Подскажи наличие и помоги клиенту.'
      }]`;
    } else if (recognition.category === 'other') {
      synthesizedPrompt = `[Клиент прислал изображение. Распознано: ${recognition.summary}.${
        caption ? ` Подпись клиента к фото: "${caption}".` : ' Ответь клиенту на его вопрос или помоги.'
      }]`;
    } else {
      synthesizedPrompt = `[Клиент прислал фото. Распознано: ${recognition.summary}.${
        caption ? ` Подпись клиента: "${caption}".` : ' Подскажи наличие и ответь клиенту.'
      }]`;
    }

    log.info('медиа: успешно распознано, передаём агенту', {
      category: recognition.category,
      summary: recognition.summary,
      isVideo,
    });

    // Снимаем suppress, так как диалог забирает агент для реального ответа клиенту
    handoffSuppress.delete(suppressKey(message.channel, message.from));

    await handleAgentInput(
      message,
      refs,
      synthesizedPrompt,
      language,
      log,
      recognition.summary,
    );
  }

  /** Полный поток одного сообщения (внутри лока диалога). Ошибки ловятся здесь, наружу не идут. */
  async function process(message: IncomingMessage): Promise<void> {
    const log = baseLog.child({ messageId: message.id, from: message.from, kind: message.kind });
    // Захватываем по мере разрешения — нужны во внешнем catch для best-effort эскалации (B2).
    let conversationId: string | undefined;
    let clientName: string | null = null;
    try {
      const { client, conversation } = await deps.conversations.resolve({
        channel: message.channel,
        channelUserId: message.from,
      });
      conversationId = conversation.id;
      // Имя для уведомления эскалации — ТОЛЬКО из канального сигнала (pushName WhatsApp), не из
      // client.name (туда ранее LLM могла сохранить произвольную строку — источник фантомных клиентов).
      clientName = channelClientName(message.from);
      // Best-effort: пополняем clients.name канальным именем и clients.phone — канальным номером
      // (теперь это всегда профиль канала, не выдумка LLM). ТЕЛЕФОН критичен для эскалаций: для
      // LID-чатов реальный номер живёт только в in-memory кэше канала (TTL 6ч); без persist в БД
      // после рестарта VPS / истечения TTL эскалация теряет номер и показывает «не определён»
      // (инцидент фантомных эскалаций). Сбой записи не роняет ответ клиенту.
      const channelPhoneDigits = channelPhone(message.from);
      const clientPatch: { name?: string; phone?: string } = {};
      if (clientName && clientName !== client.name) clientPatch.name = clientName;
      if (channelPhoneDigits && channelPhoneDigits !== client.phone) {
        clientPatch.phone = channelPhoneDigits;
      }
      if (Object.keys(clientPatch).length > 0) {
        try {
          await deps.conversations.updateClient(client.id, clientPatch);
        } catch (error) {
          log.warn('не удалось обновить clients.name/phone канальными данными (не критично)', { error });
        }
      }
      const convLog = log.child({ conversationId });

      // Служебное/аналитика — best-effort: сбой touch/logEvent не должен срывать ответ клиенту.
      try {
        await deps.conversations.touch(conversationId);
      } catch (error) {
        convLog.warn('touch не выполнено (не критично для ответа)', { error });
      }
      try {
        await deps.conversations.logEvent(conversationId, 'message_received', {
          kind: message.kind,
        });
      } catch (error) {
        convLog.warn('logEvent message_received не выполнен (не критично)', { error });
      }

      // bot_enabled=false → диалог у менеджера: фиксируем входящее и молчим (TZ §11).
      // Исключение — истёкшая пауза эскалации (bot_reactivate_at ≤ now): автовключение прямо на
      // этом сообщении (см. core/reactivation.ts) — бот снова активен, и это же входящее получает
      // обычный ответ ниже; watermark при этом = метка автовключения (хвост паузы не «догоняем»).
      let botEnabled = await deps.conversations.isBotEnabled(conversationId);
      let watermarkIso = conversation.botEnabledAt ?? null;
      if (!botEnabled) {
        const check = await autoReactivateIfDue(
          getSupabase(deps.config),
          conversationId,
          Date.now(),
          convLog,
        );
        if (check.botEnabled) {
          // Включён этим вызовом ИЛИ параллельным (sweep/другой рантайм выиграл гонку) —
          // в обоих случаях сообщение живое, обрабатываем; watermark — фактический bot_enabled_at.
          botEnabled = true;
          watermarkIso = check.watermark;
        }
      }
      if (!botEnabled) {
        await recordIncoming(conversationId, message, null);
        convLog.info('бот выключен по диалогу — молчим');
        return;
      }

      // Watermark включения: не «догоняем» хвост, накопившийся пока бот был выключен. Если сообщение
      // по своей транспортной метке пришло ДО момента последнего включения (bot_enabled_at) — фиксируем
      // и молчим. Для живых сообщений метка ≈ сейчас > watermark → отвечаем как обычно; срабатывает лишь
      // на поздней пере-доставке старого сообщения (реплей Baileys/ретрай). См. core/watermark.ts.
      if (isBeforeEnableByTimestamp(message.timestamp, enabledAtMs(watermarkIso))) {
        await recordIncoming(conversationId, message, null);
        convLog.info('сообщение пришло до включения бота — молчим (watermark)');
        return;
      }

      // автоприветствие отключено для исключения дублирования
      // время долгой обработки (Whisper/vision/агент) и сброс после отправки — внутри адаптера.
      const willType =
        message.kind === 'voice' ||
        (message.kind === 'text' && (message.text ?? '').trim().length > 0);
      if (willType && deps.channel.sendTyping) {
        try {
          await deps.channel.sendTyping(message.from);
        } catch (error) {
          convLog.debug('ранний sendTyping не сработал', { error });
        }
      }

      const refs: ResolvedRefs = {
        conversationId,
        clientId: client.id,
        clientPhone: client.phone,
        // Имя для эскалации — из канального сигнала (pushName), не из client.name (фантомные клиенты).
        clientName: channelClientName(client.channelUserId),
        // Город из БД — передаётся в эскалацию, чтобы консультант его видел (раньше терялся на медиа).
        clientCity: client.city,
      };

      switch (message.kind) {
        case 'sticker':
        case 'gif': {
          await recordIncoming(conversationId, message, null);
          await reactPositively(message);
          convLog.info('стикер/gif — позитивная реакция');
          return;
        }
        case 'image': {
          await handleMedia(message, refs, convLog);
          return;
        }
        case 'voice': {
          const transcribed = await transcribeVoice(message, conversationId, refs.clientName, convLog);
          if (!transcribed) return;

          // Если в расшифрованном голосовом была команда переключения формата (1, 2, 3)
          const voiceTrigger = parseFormatTrigger(transcribed.text);
          if (voiceTrigger) {
            await recordIncoming(conversationId, message, transcribed.text);
            let replyText = '';
            if (voiceTrigger === 'set_text') {
              setDialogFormat([message.from, conversationId, refs.clientId, refs.clientPhone ?? ''], 'text');
              replyText = buildFormatSetReply('text', transcribed.language);
              await deps.channel.sendText(message.from, replyText);
            } else if (voiceTrigger === 'set_audio') {
              setDialogFormat([message.from, conversationId, refs.clientId, refs.clientPhone ?? ''], 'audio');
              replyText = buildFormatSetReply('audio', transcribed.language);
              let voiceSent = false;
              const supportsVoice =
                (deps.channel as { supportsVoice?: (to: string) => boolean }).supportsVoice?.(message.from) ?? true;
              if (deps.channel.sendVoice && supportsVoice) {
                try {
                  const ttsVoice =
                    deps.config?.speech?.ttsVoice || nodeProcess.env.TTS_VOICE || 'gemini-echo';
                  const audioBuffer = await synthesizeVoiceReply(replyText, {
                    openRouterApiKey: nodeProcess.env.OPENROUTER_API_KEY,
                    geminiApiKey: deps.config?.speech?.geminiApiKey ?? nodeProcess.env.GEMINI_API_KEY,
                    defaultVoice: ttsVoice,
                    logger: convLog,
                  });
                  if (audioBuffer) {
                    await deps.channel.sendVoice(message.from, audioBuffer);
                    voiceSent = true;
                    if (deps.config?.speech?.voiceTextDuplication) {
                      await deps.channel.sendText(message.from, `📝 ${replyText}`);
                    }
                  }
                } catch (voiceErr) {
                  convLog.warn('не удалось синтезировать аудио-подтверждение выбора режима 2', { error: voiceErr });
                }
              }
              if (!voiceSent) {
                await deps.channel.sendText(message.from, replyText);
              }
            } else if (voiceTrigger === 'menu') {
              setDialogFormat([message.from, conversationId, refs.clientId, refs.clientPhone ?? ''], 'undecided');
              replyText = buildFormatResetReply(transcribed.language);
              await deps.channel.sendText(message.from, replyText);
            }
            try {
              await deps.memory.append(conversationId, { sender: 'bot', kind: 'text', text: replyText });
            } catch {}
            convLog.info('голосовая команда: формат переключен', { trigger: voiceTrigger });
            return;
          }

          // Если клиент прислал голосовое и формат ещё не был задан — логично отвечать аудио
          if (getDialogFormat([message.from, conversationId, refs.clientId, refs.clientPhone ?? '']) === 'undecided') {
            setDialogFormat([message.from, conversationId, refs.clientId, refs.clientPhone ?? ''], 'audio');
          }

          await handleAgentInput(
            message,
            refs,
            transcribed.text,
            transcribed.language,
            convLog,
            transcribed.text,
          );
          return;
        }
        case 'text': {
          const userMessage = (message.text ?? '').trim();
          if (userMessage.length === 0) {
            // Контента нет, но фиксируем входящее для целостности истории/аудита (симметрично
            // пустому голосу и режиму bot_enabled=false). Агента не зовём, ответа нет.
            await recordIncoming(conversationId, message, null);
            convLog.debug('пустой текст — записан, агент не вызывается');
            return;
          }

          const language = detectLanguage(userMessage);

          // 1. Проверяем Fast-Path триггеры выбора формата (1: Текст, 2: Аудио, 3: Меню/Откат)
          const trigger = parseFormatTrigger(userMessage);
          if (trigger) {
            await recordIncoming(conversationId, message, null);
            let replyText = '';
            if (trigger === 'set_text') {
              setDialogFormat([message.from, conversationId, refs.clientId, refs.clientPhone ?? ''], 'text');
              replyText = buildFormatSetReply('text', language);
              await deps.channel.sendText(message.from, replyText);
            } else if (trigger === 'set_audio') {
              setDialogFormat([message.from, conversationId, refs.clientId, refs.clientPhone ?? ''], 'audio');
              replyText = buildFormatSetReply('audio', language);
              let voiceSent = false;
              const supportsVoice =
                (deps.channel as { supportsVoice?: (to: string) => boolean }).supportsVoice?.(message.from) ?? true;
              if (deps.channel.sendVoice && supportsVoice) {
                try {
                  const ttsVoice =
                    deps.config?.speech?.ttsVoice || nodeProcess.env.TTS_VOICE || 'gemini-echo';
                  const audioBuffer = await synthesizeVoiceReply(replyText, {
                    openRouterApiKey: nodeProcess.env.OPENROUTER_API_KEY,
                    geminiApiKey: deps.config?.speech?.geminiApiKey ?? nodeProcess.env.GEMINI_API_KEY,
                    defaultVoice: ttsVoice,
                    logger: convLog,
                  });
                  if (audioBuffer) {
                    await deps.channel.sendVoice(message.from, audioBuffer);
                    voiceSent = true;
                    if (deps.config?.speech?.voiceTextDuplication) {
                      await deps.channel.sendText(message.from, `📝 ${replyText}`);
                    }
                  }
                } catch (voiceErr) {
                  convLog.warn('не удалось синтезировать аудио-подтверждение выбора режима 2', { error: voiceErr });
                }
              }
              if (!voiceSent) {
                await deps.channel.sendText(message.from, replyText);
              }
            } else if (trigger === 'menu') {
              setDialogFormat([message.from, conversationId, refs.clientId, refs.clientPhone ?? ''], 'undecided');
              replyText = buildFormatResetReply(language);
              await deps.channel.sendText(message.from, replyText);
            }
            try {
              await deps.memory.append(conversationId, { sender: 'bot', kind: 'text', text: replyText });
            } catch {}
            convLog.info('fast-path формат переключен', { trigger, from: message.from });
            return;
          }

          // 2. Если клиент просто поздоровался и формат еще не выбран (undecided)
          if (isGreetingOnly(userMessage) && getDialogFormat([message.from, conversationId, refs.clientId, refs.clientPhone ?? '']) === 'undecided') {
            await recordIncoming(conversationId, message, null);
            const menuReply = buildFormatMenuReply(language);
            await deps.channel.sendText(message.from, menuReply);
            try {
              await deps.memory.append(conversationId, { sender: 'bot', kind: 'text', text: menuReply });
            } catch {}
            convLog.info('fast-path показано интерактивное меню формата', { from: message.from });
            return;
          }

          await handleAgentInput(message, refs, userMessage, language, convLog);
          return;
        }
      }
    } catch (error) {
      // Необработанный сбой ДО/ВНЕ runAgent (resolve/isBotEnabled/служебные ветки): клиент не
      // должен молчать (B2). Мягкий фолбэк всегда; эскалация — best-effort, если диалог уже
      // разрешён (без conversationId запись эскалации невозможна — FK).
      log.error('handle: необработанная ошибка, поток не роняем', { error });
      if (conversationId !== undefined) {
        await softFailToClient(message.from, conversationId, clientName, detectLanguage(message.text), log);
      } else {
        try {
          await deps.channel.sendText(message.from, agentFailureFallback(detectLanguage(message.text)));
        } catch (sendError) {
          log.error('не удалось отправить мягкий фолбэк клиенту', { error: sendError });
        }
      }
    } finally {
      // Снять метку передачи (фото обработано или диалог был выключен) — иначе следующая пачка
      // диалога была бы ошибочно подавлена.
      if (message.kind === 'image') {
        handoffSuppress.delete(suppressKey(message.channel, message.from));
      }
    }
  }

  armRecoverySweep(Math.min(STARTUP_RECOVERY_DELAY_MS, recoverySweepMs));
  armReactivationSweep(REACTIVATION_SWEEP_MS);

  return {
    handle(message: IncomingMessage): Promise<void> {
      // Sync-гарды ингресса (без await — атомарны в одном тике): белый список + дедуп.
      if (!deps.whitelist.isAllowed(message.from)) {
        baseLog.debug('сообщение вне белого списка — игнор', { from: message.from, id: message.id });
        return Promise.resolve();
      }
      if (deps.dedup.isDuplicate(message.id)) {
        baseLog.debug('дубликат сообщения — игнор', { id: message.id });
        return Promise.resolve();
      }
      deps.dedup.remember(message.id);

      // Фото забирает диалог: помечаем СИНХРОННО (до лока), чтобы in-flight flush/прогон этой
      // пачки не отправил ответ агента поверх передачи консультанту. Метка снимается в process().
      if (message.kind === 'image') {
        handoffSuppress.add(suppressKey(message.channel, message.from));
      }

      // Строгая последовательность по диалогу — «без двойных ответов» (ARCHITECTURE §10).
      return runExclusive(`${message.channel}:${message.from}`, () => process(message));
    },
  };
}
