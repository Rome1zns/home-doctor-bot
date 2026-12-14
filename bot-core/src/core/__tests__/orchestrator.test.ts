// OWNER: PROMPT 11 (Оркестратор + системный промпт) — тесты MessageOrchestrator.
// Все зависимости замоканы (канал/память/диалоги/речь/агент/эскалация). Проверяем маршрутизацию
// по типу сообщения, страховку жёстких правил, молчание при bot_enabled=false, гарды ингресса
// и строгую последовательность по диалогу (без двойных ответов).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../db/client.js', () => ({ getSupabase: vi.fn() }));

import { createLogger } from '../../config/logger.js';
import type { AppConfig } from '../../config/env.js';
import { getSupabase } from '../../db/client.js';
import type {
  AgentRunInput,
  AgentRunner,
  ChannelAdapter,
  Client,
  Conversation,
  ConversationService,
  EscalationService,
  IncomingMessage,
  Language,
  MemoryService,
  Message,
  PromptBuilder,
  SpeechService,
} from '../../domain/index.js';
import type { DedupStore, Whitelist } from '../../ingress/types.js';
import { createOrchestrator, LOCK_WATCHDOG_MS } from '../orchestrator.js';
import { GREETING_KZ, GREETING_RU } from '../greeting.js';
import { buildFormatMenuReply, clearDialogFormat } from '../dialogFormat.js';

const FROM = '77010000001';
const CLIENT_ID = '11111111-1111-1111-1111-111111111111';
const CONV_ID = '22222222-2222-2222-2222-222222222222';

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function makeIncoming(partial: Partial<IncomingMessage>): IncomingMessage {
  return {
    id: 'm-1',
    channel: 'baileys',
    from: FROM,
    kind: 'text',
    timestamp: 1700000000000,
    ...partial,
  };
}

function makeMessage(partial: Partial<Message>): Message {
  return {
    id: 'msg',
    conversationId: CONV_ID,
    sender: 'client',
    kind: 'text',
    text: null,
    transcript: null,
    mediaRef: null,
    createdAt: '2026-06-14T00:00:00Z',
    ...partial,
  };
}

function makeResolved(botEnabled: boolean): { client: Client; conversation: Conversation } {
  const client: Client = {
    id: CLIENT_ID,
    channel: 'baileys',
    channelUserId: FROM,
    name: 'Айгерим',
    phone: null,
    city: null,
    createdAt: '2026-06-14T00:00:00Z',
  };
  const conversation: Conversation = {
    id: CONV_ID,
    clientId: CLIENT_ID,
    channel: 'baileys',
    status: 'open',
    botEnabled,
    createdAt: '2026-06-14T00:00:00Z',
    lastMessageAt: '2026-06-14T00:00:00Z',
  };
  return { client, conversation };
}

interface SetupOpts {
  botEnabled?: boolean;
  withReaction?: boolean;
  allowed?: boolean;
  isDuplicate?: boolean;
  recentMessages?: Message[];
  transcript?: string;
  transcriptLang?: Language;
  reply?: string;
  aggregation?: { enabled: boolean; windowMs?: number; maxMs?: number; recoverySweepMs?: number };
}

function setup(opts: SetupOpts = {}) {
  const botEnabled = opts.botEnabled ?? true;

  // Канал
  const sendText = vi.fn().mockResolvedValue(undefined);
  const downloadMedia = vi
    .fn()
    .mockResolvedValue({ data: new Uint8Array([1, 2, 3]), mimeType: 'audio/ogg' });
  const sendReaction = vi.fn().mockResolvedValue(undefined);
  const sendTyping = vi.fn().mockResolvedValue(undefined);
  const channelBase = { onMessage: vi.fn(), start: vi.fn(), stop: vi.fn(), sendText, downloadMedia, sendTyping };
  // getContactInfo = pushName текущего тёрна (имя из канала для эскалации/промпта, не из clients.name).
  const getContactInfo = vi.fn().mockReturnValue({ phone: FROM, name: 'Айгерим' });
  const channel = (
    opts.withReaction === false
      ? { ...channelBase, getContactInfo }
      : { ...channelBase, sendReaction, getContactInfo }
  ) as unknown as ChannelAdapter;

  // Диалоги/клиент
  const resolve = vi.fn().mockResolvedValue(makeResolved(botEnabled));
  const getById = vi.fn().mockResolvedValue(makeResolved(botEnabled).conversation);
  const getClientByConversation = vi.fn().mockResolvedValue(makeResolved(botEnabled).client);
  const isBotEnabled = vi.fn().mockResolvedValue(botEnabled);
  const touch = vi.fn().mockResolvedValue(undefined);
  const logEvent = vi.fn().mockResolvedValue(undefined);
  const setBotEnabled = vi.fn().mockResolvedValue(undefined);
  const conversations = {
    resolve,
    getById,
    getClientByConversation,
    isBotEnabled,
    setBotEnabled,
    setStatus: vi.fn(),
    touch,
    updateClient: vi.fn(),
    logEvent,
  } as unknown as ConversationService;

  // Память
  const loadContext = vi
    .fn()
    .mockResolvedValue({ recentMessages: opts.recentMessages ?? [], summary: null, relevant: [] });
  const append = vi.fn().mockResolvedValue(undefined);
  const memory = { loadContext, append, recall: vi.fn() } as unknown as MemoryService;

  // Речь
  const transcribe = vi
    .fn()
    .mockResolvedValue({ text: opts.transcript ?? 'нужен тонометр', language: opts.transcriptLang ?? 'ru' });
  const speech = { transcribe } as unknown as SpeechService;

  // Агент
  const run = vi
    .fn()
    .mockResolvedValue({ reply: opts.reply ?? 'Здравствуйте, чем помочь?', toolInvocations: [] });
  const agent = { run } as unknown as AgentRunner;

  // Эскалация
  const escalate = vi.fn().mockResolvedValue(undefined);
  const escalation = { escalate, resolve: vi.fn() } as unknown as EscalationService;

  // Системный промпт
  const build = vi.fn().mockReturnValue('SYSTEM PROMPT');
  const promptBuilder = { build } as unknown as PromptBuilder;

  // Гарды ингресса
  const isDuplicate = vi.fn().mockReturnValue(opts.isDuplicate ?? false);
  const remember = vi.fn();
  const dedup = { isDuplicate, remember } as unknown as DedupStore;
  const isAllowed = vi.fn().mockReturnValue(opts.allowed ?? true);
  const whitelist = { isAllowed } as unknown as Whitelist;

  const config = {
    openai: { apiKey: 'test', model: 'gpt-5.4-nano', visionModel: 'gpt-5.2' },
    manager: { timezone: 'Asia/Almaty', workStartHour: 9, workEndHour: 18, whatsapp: null },
    aggregation: {
      enabled: opts.aggregation?.enabled ?? false,
      windowMs: opts.aggregation?.windowMs ?? 25000,
      maxMs: opts.aggregation?.maxMs ?? 90000,
      recoverySweepMs: opts.aggregation?.recoverySweepMs ?? 0,
    },
  } as unknown as AppConfig;

  const orchestrator = createOrchestrator({
    channel,
    conversations,
    memory,
    speech,
    agent,
    escalation,
    promptBuilder,
    tools: [],
    dedup,
    whitelist,
    config,
    logger: createLogger({ sink: () => {} }),
  });

  return {
    orchestrator,
    spies: {
      sendText,
      downloadMedia,
      sendReaction,
      sendTyping,
      resolve,
      getById,
      getClientByConversation,
      isBotEnabled,
      setBotEnabled,
      touch,
      logEvent,
      loadContext,
      append,
      transcribe,
      run,
      escalate,
      build,
      isDuplicate,
      remember,
      isAllowed,
    },
  };
}

/**
 * Мок getSupabase для greeting.shouldGreet: новейшее сообщение клиента (created_at) либо его
 * отсутствие (null → первый контакт). Зеркалит цепочку select.eq.eq.order.limit.maybeSingle.
 */
function mockLastClientMessage(createdAt: string | null) {
  const builder = {
    select: vi.fn(() => builder),
    eq: vi.fn(() => builder),
    order: vi.fn(() => builder),
    limit: vi.fn(() => builder),
    maybeSingle: vi.fn(() =>
      Promise.resolve({ data: createdAt ? { created_at: createdAt } : null, error: null }),
    ),
  };
  const db = { from: vi.fn(() => builder) };
  vi.mocked(getSupabase).mockReturnValue(db as never);
  return { db, builder };
}

function mockRecoveryCandidates(rows: unknown[]) {
  const query = {
    select: vi.fn(() => query),
    eq: vi.fn(() => query),
    lte: vi.fn(() => query),
    order: vi.fn(() => query),
    limit: vi.fn(() => Promise.resolve({ data: rows, error: null })),
  };
  const db = { from: vi.fn(() => query) };
  vi.mocked(getSupabase).mockReturnValue(db as never);
  return { db, query };
}

/**
 * Мок getSupabase для автовключения после эскалации (core/reactivation.ts) при bot_enabled=false:
 * conversations.select → пауза с меткой dueIso; conversations.update → включение (побеждает guard);
 * escalations.update → закрытие активной; events.insert → воронка. Плюс messages для greeting
 * (недавнее сообщение клиента → без приветствия). Возвращает журнал вызовов для утверждений.
 */
function mockReactivationDb(dueIso: string) {
  const calls: Array<{ table: string; op: string; values?: unknown }> = [];
  const db = {
    from: vi.fn((table: string) => {
      let op = 'select';
      const builder = {
        select: vi.fn(() => builder),
        update: vi.fn((v: unknown) => {
          op = 'update';
          calls.push({ table, op, values: v });
          return builder;
        }),
        insert: vi.fn((v: unknown) => {
          op = 'insert';
          calls.push({ table, op, values: v });
          return builder;
        }),
        eq: vi.fn(() => builder),
        is: vi.fn(() => builder),
        order: vi.fn(() => builder),
        limit: vi.fn(() => builder),
        maybeSingle: vi.fn(() =>
          Promise.resolve(
            table === 'conversations'
              ? { data: { bot_enabled: false, bot_reactivate_at: dueIso }, error: null }
              : { data: { created_at: new Date().toISOString() }, error: null },
          ),
        ),
        then: <R>(onFulfilled: (v: { data: unknown; error: null }) => R) =>
          Promise.resolve({
            data: table === 'conversations' && op === 'update' ? [{ id: CONV_ID }] : [],
            error: null,
          }).then(onFulfilled),
      };
      return builder;
    }),
  };
  vi.mocked(getSupabase).mockReturnValue(db as never);
  return { db, calls };
}

beforeEach(() => {
  vi.mocked(getSupabase).mockReset();
});

describe('MessageOrchestrator.handle — маршрутизация по типу', () => {
  it('текст → агент → ответ клиенту и запись клиента+бота в память', async () => {
    const { orchestrator, spies } = setup();

    await orchestrator.handle(makeIncoming({ kind: 'text', text: 'Есть тонометр?' }));

    expect(spies.remember).toHaveBeenCalledWith('m-1');
    expect(spies.touch).toHaveBeenCalledWith(CONV_ID);
    expect(spies.logEvent).toHaveBeenCalledWith(CONV_ID, 'message_received', { kind: 'text' });
    expect(spies.build).toHaveBeenCalledWith(
      expect.objectContaining({ language: 'ru', clientName: 'Айгерим' }),
    );
    expect(spies.run).toHaveBeenCalledWith(
      expect.objectContaining({
        userMessage: 'Есть тонометр?',
        systemPrompt: 'SYSTEM PROMPT',
        history: [],
        tools: [],
      }),
    );
    const input = spies.run.mock.calls[0]?.[0] as AgentRunInput;
    expect(input.context.conversationId).toBe(CONV_ID);
    expect(input.context.clientId).toBe(CLIENT_ID);
    expect(input.context.language).toBe('ru');
    expect(spies.sendText).toHaveBeenCalledWith(FROM, 'Здравствуйте, чем помочь?');
    expect(spies.append).toHaveBeenCalledWith(
      CONV_ID,
      expect.objectContaining({ sender: 'client', kind: 'text', text: 'Есть тонометр?' }),
    );
    expect(spies.append).toHaveBeenCalledWith(
      CONV_ID,
      expect.objectContaining({ sender: 'bot', kind: 'text', text: 'Здравствуйте, чем помочь?' }),
    );
  });

  it('история памяти маппится в ходы модели (client→user, bot→assistant)', async () => {
    // Свежие метки: история подаётся модели только для ТЕКУЩЕЙ сессии (core/sessionWindow.ts —
    // прошлая сессия старше SESSION_GAP_MS отсекается). Без свежих меток фильтр их бы отбросил.
    const recentMessages = [
      makeMessage({ sender: 'client', text: 'привет', createdAt: new Date(Date.now() - 120_000).toISOString() }),
      makeMessage({ sender: 'bot', text: 'здравствуйте', createdAt: new Date(Date.now() - 60_000).toISOString() }),
    ];
    const { orchestrator, spies } = setup({ recentMessages });

    await orchestrator.handle(makeIncoming({ kind: 'text', text: 'нужен корсет' }));

    expect(spies.run).toHaveBeenCalledWith(
      expect.objectContaining({
        history: [
          { role: 'user', content: 'привет' },
          { role: 'assistant', content: 'здравствуйте' },
        ],
      }),
    );
  });

  it('голос → downloadMedia → transcribe → агент (язык из расшифровки)', async () => {
    const { orchestrator, spies } = setup({ transcript: 'нужен глюкометр', transcriptLang: 'kz' });

    await orchestrator.handle(makeIncoming({ kind: 'voice', id: 'm-v' }));

    expect(spies.downloadMedia).toHaveBeenCalledTimes(1);
    expect(spies.transcribe).toHaveBeenCalledTimes(1);
    expect(spies.build).toHaveBeenCalledWith(expect.objectContaining({ language: 'kz' }));
    expect(spies.run).toHaveBeenCalledWith(
      expect.objectContaining({ userMessage: 'нужен глюкометр' }),
    );
    const input = spies.run.mock.calls[0]?.[0] as AgentRunInput;
    expect(input.context.language).toBe('kz');
    expect(spies.append).toHaveBeenCalledWith(
      CONV_ID,
      expect.objectContaining({ sender: 'client', kind: 'voice', transcript: 'нужен глюкометр' }),
    );
    expect(spies.sendText).toHaveBeenCalledTimes(1);
  });

  it('сбой Whisper → честная передача консультанту с причиной (аудио), агент не вызывается', async () => {
    const { orchestrator, spies } = setup();
    spies.transcribe.mockRejectedValueOnce(new Error('whisper down'));

    await orchestrator.handle(makeIncoming({ kind: 'voice', id: 'm-v2' }));

    expect(spies.run).not.toHaveBeenCalled();
    // Аудио не обработать → не сухое «напишите текстом», а понятная причина + передача консультанту.
    expect(spies.sendText).toHaveBeenCalledWith(FROM, expect.stringContaining('консультант'));
    expect(spies.escalate).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: CONV_ID, reason: 'out_of_scope' }),
    );
  });

  it('пустая расшифровка голоса (тишина/шум) → мягкая просьба написать текстом, без эскалации', async () => {
    const { orchestrator, spies } = setup({ transcript: '   ' });

    await orchestrator.handle(makeIncoming({ kind: 'voice', id: 'm-v3' }));

    expect(spies.run).not.toHaveBeenCalled();
    expect(spies.sendText).toHaveBeenCalledWith(FROM, expect.stringContaining('текстом'));
    expect(spies.escalate).not.toHaveBeenCalled();
  });

  it('стикер → позитивная реакция, агент не вызывается', async () => {
    const { orchestrator, spies } = setup();

    await orchestrator.handle(makeIncoming({ kind: 'sticker', id: 'm-s' }));

    expect(spies.sendReaction).toHaveBeenCalledWith(FROM, 'm-s', '👍');
    expect(spies.run).not.toHaveBeenCalled();
    expect(spies.sendText).not.toHaveBeenCalled();
  });

  it('gif без sendReaction → фолбэк позитивным эмодзи через sendText', async () => {
    const { orchestrator, spies } = setup({ withReaction: false });

    await orchestrator.handle(makeIncoming({ kind: 'gif', id: 'm-g' }));

    expect(spies.sendText).toHaveBeenCalledWith(FROM, '👍');
    expect(spies.run).not.toHaveBeenCalled();
  });

  it('фото → принудительная передача консультанту (escalate), агент НЕ вызывается', async () => {
    const { orchestrator, spies } = setup();

    await orchestrator.handle(makeIncoming({ kind: 'image', id: 'm-i' }));

    expect(spies.escalate).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: CONV_ID, reason: 'out_of_scope' }),
    );
    expect(spies.run).not.toHaveBeenCalled();
    // Входящее фото записано в историю.
    expect(spies.append).toHaveBeenCalledWith(
      CONV_ID,
      expect.objectContaining({ sender: 'client', kind: 'image' }),
    );
    // Клиент получает уведомление о передаче (НЕ ответ агента).
    expect(spies.sendText).toHaveBeenCalledWith(FROM, expect.stringContaining('консультант'));
  });

  it('фото при сбое эскалации → клиент всё равно получает уведомление о передаче', async () => {
    const { orchestrator, spies } = setup();
    spies.escalate.mockRejectedValueOnce(new Error('supabase down'));

    await orchestrator.handle(makeIncoming({ kind: 'image', id: 'm-i-err' }));

    expect(spies.run).not.toHaveBeenCalled();
    expect(spies.sendText).toHaveBeenCalledWith(FROM, expect.stringContaining('консультант'));
  });

  it('видео (kind image, video/mp4) → передача с причиной «видео»', async () => {
    const { orchestrator, spies } = setup();

    await orchestrator.handle(
      makeIncoming({ kind: 'image', id: 'm-vid', attachment: { mimeType: 'video/mp4' } }),
    );

    expect(spies.run).not.toHaveBeenCalled();
    expect(spies.sendText).toHaveBeenCalledWith(FROM, expect.stringContaining('видео'));
    expect(spies.sendText).toHaveBeenCalledWith(FROM, expect.stringContaining('консультант'));
  });

  it('изображение (image/jpeg) → причина «изображение»', async () => {
    const { orchestrator, spies } = setup();

    await orchestrator.handle(
      makeIncoming({ kind: 'image', id: 'm-img', attachment: { mimeType: 'image/jpeg' } }),
    );

    expect(spies.sendText).toHaveBeenCalledWith(FROM, expect.stringContaining('изображение'));
  });

  it('документ (application/pdf) → нейтральная причина «вложение»', async () => {
    const { orchestrator, spies } = setup();

    await orchestrator.handle(
      makeIncoming({ kind: 'image', id: 'm-doc', attachment: { mimeType: 'application/pdf' } }),
    );

    expect(spies.sendText).toHaveBeenCalledWith(FROM, expect.stringContaining('вложение'));
  });

  it('первый контакт + медиа → БЕЗ каталог-приветствия, только передача с причиной', async () => {
    const { orchestrator, spies } = setup();
    mockLastClientMessage(null); // диалог пуст → был бы первый контакт, но медиа приветствие подавляет

    await orchestrator.handle(
      makeIncoming({ kind: 'image', id: 'm-first-media', attachment: { mimeType: 'video/mp4' } }),
    );

    // Каталог-приветствие НЕ отправлено (ни ru, ни kz) — иначе клиент видит «приветствие + сухую передачу».
    expect(spies.sendText).not.toHaveBeenCalledWith(FROM, GREETING_RU);
    expect(spies.sendText).not.toHaveBeenCalledWith(FROM, GREETING_KZ);
    // Только одно сообщение клиенту — передача с причиной.
    expect(spies.sendText).toHaveBeenCalledTimes(1);
    expect(spies.sendText).toHaveBeenCalledWith(FROM, expect.stringContaining('консультант'));
    expect(spies.run).not.toHaveBeenCalled();
  });
});

describe('MessageOrchestrator.handle — жёсткие правила потока', () => {
  it('bot_enabled=false → бот молчит (нет ответа/реакции/агента), входящее записано', async () => {
    const { orchestrator, spies } = setup({ botEnabled: false });

    await orchestrator.handle(makeIncoming({ kind: 'text', text: 'привет' }));

    expect(spies.isBotEnabled).toHaveBeenCalledWith(CONV_ID);
    expect(spies.run).not.toHaveBeenCalled();
    expect(spies.sendText).not.toHaveBeenCalled();
    expect(spies.append).toHaveBeenCalledWith(
      CONV_ID,
      expect.objectContaining({ sender: 'client', kind: 'text', text: 'привет' }),
    );
  });

  it('пауза эскалации истекла → автовключение на этом же сообщении и обычный ответ агента', async () => {
    const { orchestrator, spies } = setup({ botEnabled: false });
    const dueIso = new Date(Date.now() - 60_000).toISOString(); // окно истекло минуту назад
    const { calls } = mockReactivationDb(dueIso);

    await orchestrator.handle(
      makeIncoming({ kind: 'text', text: 'Вы тут?', timestamp: Date.now() }),
    );

    // Бот включён атомарным UPDATE: bot_enabled=true, watermark = метке, метка снята.
    const enable = calls.find((c) => c.table === 'conversations' && c.op === 'update');
    expect(enable?.values).toMatchObject({
      bot_enabled: true,
      bot_enabled_at: dueIso,
      bot_reactivate_at: null,
    });
    // Активная эскалация закрыта — следующая передача снова уведомит консультанта.
    expect(calls.some((c) => c.table === 'escalations' && c.op === 'update')).toBe(true);
    // Это же входящее получило обычный ответ (бот «работает как обычно»).
    expect(spies.run).toHaveBeenCalledTimes(1);
    expect(spies.sendText).toHaveBeenCalledWith(FROM, 'Здравствуйте, чем помочь?');
  });

  it('пауза эскалации ещё идёт → бот молчит, метка и эскалация не тронуты', async () => {
    const { orchestrator, spies } = setup({ botEnabled: false });
    const dueIso = new Date(Date.now() + 3_600_000).toISOString(); // окно истечёт через час
    const { calls } = mockReactivationDb(dueIso);

    await orchestrator.handle(
      makeIncoming({ kind: 'text', text: 'Вы тут?', timestamp: Date.now() }),
    );

    expect(calls).toHaveLength(0); // никаких update/insert — только чтение метки
    expect(spies.run).not.toHaveBeenCalled();
    expect(spies.sendText).not.toHaveBeenCalled();
    expect(spies.append).toHaveBeenCalledWith(
      CONV_ID,
      expect.objectContaining({ sender: 'client', kind: 'text', text: 'Вы тут?' }),
    );
  });

  it('вне белого списка → ничего не делаем (даже resolve)', async () => {
    const { orchestrator, spies } = setup({ allowed: false });

    await orchestrator.handle(makeIncoming({ kind: 'text', text: 'привет' }));

    expect(spies.resolve).not.toHaveBeenCalled();
    expect(spies.sendText).not.toHaveBeenCalled();
  });

  it('дубликат сообщения → игнор', async () => {
    const { orchestrator, spies } = setup({ isDuplicate: true });

    await orchestrator.handle(makeIncoming({ kind: 'text', text: 'привет' }));

    expect(spies.resolve).not.toHaveBeenCalled();
    expect(spies.remember).not.toHaveBeenCalled();
  });

  it('пустой текст → входящее записано, агент не вызывается, ответа нет', async () => {
    const { orchestrator, spies } = setup();

    await orchestrator.handle(makeIncoming({ kind: 'text', text: '   ' }));

    expect(spies.run).not.toHaveBeenCalled();
    expect(spies.sendText).not.toHaveBeenCalled();
    expect(spies.append).toHaveBeenCalledWith(
      CONV_ID,
      expect.objectContaining({ sender: 'client', kind: 'text' }),
    );
  });

  it('пустой ответ агента → мягкий фолбэк + эскалация, не молчим', async () => {
    const { orchestrator, spies } = setup({ reply: '   ' });

    await orchestrator.handle(makeIncoming({ kind: 'text', text: 'привет' }));

    expect(spies.run).toHaveBeenCalledTimes(1);
    expect(spies.sendText).toHaveBeenCalledWith(FROM, expect.stringContaining('консультант'));
    expect(spies.escalate).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: CONV_ID, reason: 'out_of_scope' }),
    );
  });

  it('сериализация по диалогу: второе сообщение ждёт завершения первого (без двойных ответов)', async () => {
    const { orchestrator, spies } = setup();

    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    spies.resolve.mockReset();
    spies.resolve
      .mockImplementationOnce(async () => {
        await gate;
        return makeResolved(true);
      })
      .mockResolvedValue(makeResolved(true));

    const p1 = orchestrator.handle(makeIncoming({ kind: 'text', text: 'a', id: 'm-a' }));
    const p2 = orchestrator.handle(makeIncoming({ kind: 'text', text: 'b', id: 'm-b' }));

    await tick();
    // Первое сообщение «висит» на resolve → второе ещё не начало обработку.
    expect(spies.resolve).toHaveBeenCalledTimes(1);

    release();
    await Promise.all([p1, p2]);

    expect(spies.resolve).toHaveBeenCalledTimes(2);
    expect(spies.sendText).toHaveBeenCalledTimes(2);
  });
});

describe('MessageOrchestrator.handle — отказоустойчивость (аудит §5)', () => {
  it('сбой агента → мягкий фолбэк клиенту + эскалация менеджеру, не молчим (§5.3)', async () => {
    const { orchestrator, spies } = setup();
    spies.run.mockRejectedValueOnce(new Error('openai down'));

    await orchestrator.handle(makeIncoming({ kind: 'text', text: 'есть тонометр?' }));

    expect(spies.sendText).toHaveBeenCalledWith(FROM, expect.stringContaining('консультант'));
    expect(spies.escalate).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: CONV_ID, reason: 'out_of_scope' }),
    );
  });

  it('B2: сбой loadContext → входящее записано, мягкий фолбэк + эскалация (не теряем ход)', async () => {
    const { orchestrator, spies } = setup();
    spies.loadContext.mockRejectedValueOnce(new Error('supabase down'));

    await orchestrator.handle(makeIncoming({ kind: 'text', text: 'есть тонометр?' }));

    // входящее записано ДО loadContext — не потеряно при сбое БД/модели
    expect(spies.append).toHaveBeenCalledWith(
      CONV_ID,
      expect.objectContaining({ sender: 'client', kind: 'text', text: 'есть тонометр?' }),
    );
    // клиент не молчит
    expect(spies.sendText).toHaveBeenCalledWith(FROM, expect.stringContaining('консультант'));
    // эскалация создана
    expect(spies.escalate).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: CONV_ID, reason: 'out_of_scope' }),
    );
  });

  it('B2: сбой resolve → клиент получает фолбэк (не молчим)', async () => {
    const { orchestrator, spies } = setup();
    spies.resolve.mockRejectedValueOnce(new Error('supabase down'));

    await orchestrator.handle(makeIncoming({ kind: 'text', text: 'привет' }));

    expect(spies.sendText).toHaveBeenCalledWith(FROM, expect.stringContaining('консультант'));
  });
});

describe('MessageOrchestrator.handle — индикатор «печатает…»', () => {
  it('текст → «печатает…» стартует сразу при получении', async () => {
    const { orchestrator, spies } = setup();

    await orchestrator.handle(makeIncoming({ kind: 'text', text: 'есть тонометр?' }));

    expect(spies.sendTyping).toHaveBeenCalledTimes(1);
    expect(spies.sendTyping).toHaveBeenCalledWith(FROM);
  });

  it('голос → «печатает…» стартует до распознавания (на время Whisper)', async () => {
    const { orchestrator, spies } = setup();

    await orchestrator.handle(makeIncoming({ kind: 'voice', id: 'm-v-typ' }));

    expect(spies.sendTyping).toHaveBeenCalledWith(FROM);
    // индикатор поднят раньше скачивания/расшифровки медиа
    const typingOrder = spies.sendTyping.mock.invocationCallOrder[0] ?? Infinity;
    const downloadOrder = spies.downloadMedia.mock.invocationCallOrder[0] ?? -Infinity;
    expect(typingOrder).toBeLessThan(downloadOrder);
  });

  it('фото → «печатает…» НЕ показываем (идёт передача консультанту, не набор)', async () => {
    const { orchestrator, spies } = setup();

    await orchestrator.handle(makeIncoming({ kind: 'image', id: 'm-i-typ' }));

    expect(spies.sendTyping).not.toHaveBeenCalled();
  });

  it('стикер → «печатает…» НЕ показываем (идёт реакция, не набор)', async () => {
    const { orchestrator, spies } = setup();

    await orchestrator.handle(makeIncoming({ kind: 'sticker', id: 'm-s-typ' }));

    expect(spies.sendTyping).not.toHaveBeenCalled();
  });

  it('пустой текст → «печатает…» НЕ показываем (ответа не будет)', async () => {
    const { orchestrator, spies } = setup();

    await orchestrator.handle(makeIncoming({ kind: 'text', text: '   ' }));

    expect(spies.sendTyping).not.toHaveBeenCalled();
  });

  it('bot_enabled=false → «печатает…» НЕ показываем (бот молчит)', async () => {
    const { orchestrator, spies } = setup({ botEnabled: false });

    await orchestrator.handle(makeIncoming({ kind: 'text', text: 'привет' }));

    expect(spies.sendTyping).not.toHaveBeenCalled();
  });
});

describe('MessageOrchestrator.handle — агрегация (debounce)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const AGG = { enabled: true, windowMs: 25000, maxMs: 90000, recoverySweepMs: 0 } as const;

  it('4 быстрых сообщения в окне → РОВНО 1 вызов агента и 1 исходящий', async () => {
    const { orchestrator, spies } = setup({ aggregation: AGG });

    await orchestrator.handle(makeIncoming({ kind: 'text', text: 'Привет', id: 'm1' }));
    await vi.advanceTimersByTimeAsync(5000);
    await orchestrator.handle(
      makeIncoming({ kind: 'text', text: 'меня зовут Рамазан, тебя как?', id: 'm2' }),
    );
    await vi.advanceTimersByTimeAsync(5000);
    await orchestrator.handle(
      makeIncoming({ kind: 'text', text: 'у вас есть корсет медицинский?', id: 'm3' }),
    );
    await vi.advanceTimersByTimeAsync(5000);
    await orchestrator.handle(makeIncoming({ kind: 'text', text: 'ещё размер L нужен', id: 'm4' }));

    // Окно ещё не истекло (сбрасывалось на каждом сообщении) — агент не вызван.
    expect(spies.run).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(25000);

    expect(spies.run).toHaveBeenCalledTimes(1);
    const input = spies.run.mock.calls[0]?.[0] as AgentRunInput;
    expect(input.userMessage).toBe(
      'Привет\nменя зовут Рамазан, тебя как?\nу вас есть корсет медицинский?\nещё размер L нужен',
    );
    expect(spies.sendText).toHaveBeenCalledTimes(1);
    // Все входящие записаны в историю сразу при поступлении.
    expect(spies.append).toHaveBeenCalledWith(
      CONV_ID,
      expect.objectContaining({ sender: 'client', text: 'Привет' }),
    );
    expect(spies.append).toHaveBeenCalledWith(
      CONV_ID,
      expect.objectContaining({ sender: 'client', text: 'ещё размер L нужен' }),
    );
  });

  it('сообщения с интервалом больше окна → отдельные ответы', async () => {
    const { orchestrator, spies } = setup({ aggregation: AGG });

    await orchestrator.handle(makeIncoming({ kind: 'text', text: 'a', id: 'm1' }));
    await vi.advanceTimersByTimeAsync(25000);
    expect(spies.run).toHaveBeenCalledTimes(1);

    await orchestrator.handle(makeIncoming({ kind: 'text', text: 'b', id: 'm2' }));
    await vi.advanceTimersByTimeAsync(25000);
    expect(spies.run).toHaveBeenCalledTimes(2);
    expect(spies.sendText).toHaveBeenCalledTimes(2);
    expect((spies.run.mock.calls[0]?.[0] as AgentRunInput).userMessage).toBe('a');
    expect((spies.run.mock.calls[1]?.[0] as AgentRunInput).userMessage).toBe('b');
  });

  it('голосовое в пачке → транскрипт попадает в объединённый ввод', async () => {
    const { orchestrator, spies } = setup({
      aggregation: AGG,
      transcript: 'нужен ингалятор',
      transcriptLang: 'ru',
    });

    await orchestrator.handle(makeIncoming({ kind: 'text', text: 'здравствуйте', id: 'm1' }));
    await vi.advanceTimersByTimeAsync(5000);
    await orchestrator.handle(makeIncoming({ kind: 'voice', id: 'm2' }));
    await vi.advanceTimersByTimeAsync(25000);

    expect(spies.run).toHaveBeenCalledTimes(1);
    expect((spies.run.mock.calls[0]?.[0] as AgentRunInput).userMessage).toBe(
      'здравствуйте\nнужен ингалятор',
    );
  });

  it('bot_enabled=false на момент flush → ни одного исходящего (пачка отброшена)', async () => {
    const { orchestrator, spies } = setup({ aggregation: AGG });
    // На ингесте бот включён (сообщение буферизуется), на flush — уже выключен (менеджер забрал).
    spies.isBotEnabled.mockReset();
    spies.isBotEnabled.mockResolvedValueOnce(true).mockResolvedValue(false);

    await orchestrator.handle(makeIncoming({ kind: 'text', text: 'привет', id: 'm1' }));
    await vi.advanceTimersByTimeAsync(25000);

    expect(spies.run).not.toHaveBeenCalled();
    expect(spies.sendText).not.toHaveBeenCalled();
    // Входящее всё равно записано в историю.
    expect(spies.append).toHaveBeenCalledWith(
      CONV_ID,
      expect.objectContaining({ sender: 'client', text: 'привет' }),
    );
  });

  it('непрерывный поток сообщений → принудительный flush по AGGREGATION_MAX_MS', async () => {
    const { orchestrator, spies } = setup({ aggregation: AGG });

    // Сообщения каждые 20с (< окна 25с) — окно никогда не истекает само, срабатывает потолок 90с.
    await orchestrator.handle(makeIncoming({ kind: 'text', text: 'm0', id: 'i0' }));
    for (let i = 1; i <= 4; i++) {
      await vi.advanceTimersByTimeAsync(20000);
      await orchestrator.handle(makeIncoming({ kind: 'text', text: `m${i}`, id: `i${i}` }));
    }
    // Последнее сообщение в t=80000 взвело таймер на потолок t=90000.
    await vi.advanceTimersByTimeAsync(10000);

    expect(spies.run).toHaveBeenCalledTimes(1);
    expect((spies.run.mock.calls[0]?.[0] as AgentRunInput).userMessage).toBe(
      'm0\nm1\nm2\nm3\nm4',
    );
  });

  it('фото во время активного окна → эскалация, таймер отменён, ответа агента НЕТ', async () => {
    const { orchestrator, spies } = setup({ aggregation: AGG });

    // Текст в буфере (пачка активна).
    await orchestrator.handle(makeIncoming({ kind: 'text', text: 'привет', id: 'm1' }));
    // Фото → принудительная эскалация + отмена таймера/буфера пачки.
    await orchestrator.handle(makeIncoming({ kind: 'image', id: 'm-img' }));

    expect(spies.escalate).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: CONV_ID, reason: 'out_of_scope' }),
    );
    expect(spies.run).not.toHaveBeenCalled();

    // Таймер пачки отменён → даже после окна агент не вызывается.
    await vi.advanceTimersByTimeAsync(30000);
    expect(spies.run).not.toHaveBeenCalled();
  });

  it('самолечение: осиротевшая пачка старше окна → sweep отвечает РОВНО раз', async () => {
    vi.setSystemTime(new Date('2026-06-17T06:00:00.000Z'));
    mockRecoveryCandidates([
      {
        id: 'orphan-2',
        conversation_id: CONV_ID,
        sender: 'client',
        kind: 'text',
        text: 'у вас есть корсет медицинский?',
        transcript: null,
        created_at: '2026-06-17T05:59:10.000Z',
      },
    ]);
    const orphanMessages = [
      makeMessage({
        id: 'orphan-1',
        sender: 'client',
        kind: 'text',
        text: 'Привет',
        createdAt: '2026-06-17T05:59:00.000Z',
      }),
      makeMessage({
        id: 'orphan-2',
        sender: 'client',
        kind: 'text',
        text: 'у вас есть корсет медицинский?',
        createdAt: '2026-06-17T05:59:10.000Z',
      }),
    ];
    const answeredMessages = [
      ...orphanMessages,
      makeMessage({
        id: 'bot-1',
        sender: 'bot',
        kind: 'text',
        text: 'Здравствуйте, чем помочь?',
        createdAt: '2026-06-17T06:00:01.000Z',
      }),
    ];
    const { spies } = setup({
      aggregation: { ...AGG, recoverySweepMs: 30000 },
      recentMessages: orphanMessages,
    });
    spies.loadContext
      .mockResolvedValueOnce({ recentMessages: orphanMessages, summary: null, relevant: [] })
      .mockResolvedValueOnce({ recentMessages: orphanMessages, summary: null, relevant: [] })
      .mockResolvedValue({ recentMessages: answeredMessages, summary: null, relevant: [] });

    await vi.advanceTimersByTimeAsync(1000);

    expect(spies.run).toHaveBeenCalledTimes(1);
    expect((spies.run.mock.calls[0]?.[0] as AgentRunInput).userMessage).toBe(
      'Привет\nу вас есть корсет медицинский?',
    );
    expect(spies.sendText).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(30000);
    expect(spies.run).toHaveBeenCalledTimes(1);
    expect(spies.sendText).toHaveBeenCalledTimes(1);
  });
});

describe('MessageOrchestrator.handle — меню формата и отключение дублирующего автоприветствия', () => {
  it('чистое приветствие (ru) при undecided → интерактивное меню /1 /2 /3 без дубля GREETING_RU', async () => {
    clearDialogFormat([FROM, CONV_ID, CLIENT_ID]);
    const { orchestrator, spies } = setup();
    mockLastClientMessage(null);

    await orchestrator.handle(makeIncoming({ kind: 'text', text: 'Привет' }));

    const expectedMenu = buildFormatMenuReply('ru');
    expect(spies.sendText).toHaveBeenCalledTimes(1);
    expect(spies.sendText).toHaveBeenCalledWith(FROM, expectedMenu);
    expect(spies.sendText).not.toHaveBeenCalledWith(FROM, GREETING_RU);
    expect(spies.run).not.toHaveBeenCalled();
  });

  it('предметный первый вопрос (ru) → сразу ответ агента без дублирующего автоприветствия', async () => {
    clearDialogFormat([FROM, CONV_ID, CLIENT_ID]);
    const { orchestrator, spies } = setup();
    mockLastClientMessage(null);

    await orchestrator.handle(makeIncoming({ kind: 'text', text: 'Есть тонометр?' }));

    expect(spies.sendText).not.toHaveBeenCalledWith(FROM, GREETING_RU);
    expect(spies.append).toHaveBeenCalledWith(
      CONV_ID,
      expect.objectContaining({ sender: 'client', kind: 'text', text: 'Есть тонометр?' }),
    );
    expect(spies.run).toHaveBeenCalledTimes(1);
    expect(spies.sendText).toHaveBeenCalledWith(FROM, 'Здравствуйте, чем помочь?');
    expect(spies.sendText).toHaveBeenCalledTimes(1);
  });

  it('предметный первый вопрос (kz) → сразу ответ агента без дублирующего GREETING_KZ', async () => {
    clearDialogFormat([FROM, CONV_ID, CLIENT_ID]);
    const { orchestrator, spies } = setup();
    mockLastClientMessage(null);

    await orchestrator.handle(
      makeIncoming({ kind: 'text', text: 'Қайырлы күн, маған тонометр керек' }),
    );

    expect(spies.sendText).not.toHaveBeenCalledWith(FROM, GREETING_KZ);
    expect(spies.run).toHaveBeenCalledTimes(1);
    expect(spies.sendText).toHaveBeenCalledTimes(1);
  });

  it('> 24 ч с последнего сообщения клиента → без дубля автоприветствия, сразу ответ агента', async () => {
    clearDialogFormat([FROM, CONV_ID, CLIENT_ID]);
    const { orchestrator, spies } = setup();
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    mockLastClientMessage(old);

    await orchestrator.handle(makeIncoming({ kind: 'text', text: 'А цена?' }));

    expect(spies.sendText).not.toHaveBeenCalledWith(FROM, GREETING_RU);
    expect(spies.run).toHaveBeenCalledTimes(1);
    expect(spies.sendText).toHaveBeenCalledWith(FROM, 'Здравствуйте, чем помочь?');
  });

  it('≤ 24 ч с последнего сообщения клиента → без приветствия, сразу ответ агента', async () => {
    const { orchestrator, spies } = setup();
    const recent = new Date(Date.now() - 60 * 1000).toISOString();
    mockLastClientMessage(recent);

    await orchestrator.handle(makeIncoming({ kind: 'text', text: 'А цена?' }));

    expect(spies.sendText).not.toHaveBeenCalledWith(FROM, GREETING_RU);
    expect(spies.sendText).not.toHaveBeenCalledWith(FROM, GREETING_KZ);
    expect(spies.run).toHaveBeenCalledTimes(1);
    expect(spies.sendText).toHaveBeenCalledWith(FROM, 'Здравствуйте, чем помочь?');
  });

  it('сбой проверки приветствия → поток не падает, ответ агента есть, приветствия нет', async () => {
    const { orchestrator, spies } = setup();
    // getSupabase бросает → блок приветствия ловит и продолжает (best-effort).
    vi.mocked(getSupabase).mockImplementation(() => {
      throw new Error('db down');
    });

    await orchestrator.handle(makeIncoming({ kind: 'text', text: 'Есть тонометр?' }));

    expect(spies.sendText).not.toHaveBeenCalledWith(FROM, GREETING_RU);
    expect(spies.run).toHaveBeenCalledTimes(1);
    expect(spies.sendText).toHaveBeenCalledWith(FROM, 'Здравствуйте, чем помочь?');
  });
});

describe('MessageOrchestrator.handle — анти-дедлок watchdog лока диалога', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('зависшая обработка одного сообщения не блокирует следующее навсегда (lock watchdog)', async () => {
    const { orchestrator, spies } = setup();
    // Первое сообщение «зависает» на resolve и НИКОГДА не завершается; второе — штатно.
    spies.resolve.mockReset();
    spies.resolve
      .mockReturnValueOnce(new Promise(() => {}))
      .mockResolvedValue(makeResolved(true));

    void orchestrator.handle(makeIncoming({ kind: 'text', text: 'a', id: 'm-a' }));
    void orchestrator.handle(makeIncoming({ kind: 'text', text: 'b', id: 'm-b' }));

    // Пока первое висит — второе заблокировано локом диалога (resolve вызван только раз).
    await Promise.resolve();
    await Promise.resolve();
    expect(spies.resolve).toHaveBeenCalledTimes(1);
    expect(spies.sendText).not.toHaveBeenCalled();

    // Watchdog освобождает лок по таймауту → второе сообщение обрабатывается и получает ответ.
    // (На коде без watchdog хвост заблокирован навсегда — этот ассерт упадёт.)
    await vi.advanceTimersByTimeAsync(LOCK_WATCHDOG_MS + 1000);

    expect(spies.resolve).toHaveBeenCalledTimes(2);
    expect(spies.sendText).toHaveBeenCalledTimes(1);
    expect(spies.sendText).toHaveBeenCalledWith(FROM, 'Здравствуйте, чем помочь?');
  });
});

describe('детерминированная передача «цены нет» (фича 2026-07-02, политика владельца «всегда»)', () => {
  const missingInvocation = {
    name: 'check_availability' as const,
    args: { query: 'ингалятор' },
    result: {
      found: true,
      disposition: 'in_stock',
      priceMissing: true,
      product: { productRef: 'p1', name: 'Ингалятор B.Well WN-118' },
    },
  };
  const pricedInvocation = {
    name: 'check_availability' as const,
    args: { query: 'ингалятор' },
    result: {
      found: true,
      disposition: 'in_stock',
      retailPrice: 25900,
      pricePhrase: '25 900 тенге',
      product: { productRef: 'p1', name: 'Ингалятор B.Well WN-118' },
    },
  };

  it('вопрос цены + priceMissing → фиксированная фраза (не ответ агента) + эскалация с причиной', async () => {
    const { orchestrator, spies } = setup();
    spies.run.mockResolvedValue({
      reply: 'Есть в наличии, помогу подобрать.',
      toolInvocations: [missingInvocation],
    });

    await orchestrator.handle(makeIncoming({ kind: 'text', text: 'Сколько стоит ингалятор?' }));

    expect(spies.escalate).toHaveBeenCalledTimes(1);
    const escalateArg = spies.escalate.mock.calls[0]?.[0] as {
      conversationId: string;
      reason: string;
      note: string;
      context: { phone?: string };
    };
    expect(escalateArg.conversationId).toBe(CONV_ID);
    expect(escalateArg.reason).toBe('out_of_scope');
    expect(escalateArg.note).toContain('Ингалятор B.Well WN-118');
    expect(escalateArg.context.phone).toBe(FROM);
    const sent = spies.sendText.mock.calls.map((call) => call[1] as string);
    expect(sent.some((text) => text.includes('не могу назвать цену'))).toBe(true);
    expect(sent).not.toContain('Есть в наличии, помогу подобрать.');
    const appended = spies.append.mock.calls
      .map((call) => call[1] as { sender: string; text?: string })
      .filter((entry) => entry.sender === 'bot');
    expect(appended.some((entry) => entry.text?.includes('не могу назвать цену'))).toBe(true);
  });

  it('вопрос наличия + priceMissing → тоже передача (решение владельца «всегда»)', async () => {
    const { orchestrator, spies } = setup();
    spies.run.mockResolvedValue({ reply: 'Есть в наличии.', toolInvocations: [missingInvocation] });

    await orchestrator.handle(makeIncoming({ kind: 'text', text: 'Есть ингалятор в наличии?' }));

    expect(spies.escalate).toHaveBeenCalledTimes(1);
    const sent = spies.sendText.mock.calls.map((call) => call[1] as string);
    expect(sent.some((text) => text.includes('не могу назвать цену'))).toBe(true);
  });

  it('подбор без интента цены/наличия + priceMissing → обычный ответ, БЕЗ передачи', async () => {
    const { orchestrator, spies } = setup();
    spies.run.mockResolvedValue({
      reply: 'Помогу подобрать: для дома или с собой?',
      toolInvocations: [missingInvocation],
    });

    await orchestrator.handle(
      makeIncoming({ kind: 'text', text: 'Нужен ингалятор для мамы, посоветуйте' }),
    );

    expect(spies.escalate).not.toHaveBeenCalled();
    expect(spies.sendText).toHaveBeenCalledWith(FROM, 'Помогу подобрать: для дома или с собой?');
  });

  it('вопрос цены + цена есть в результате → обычный ответ, БЕЗ передачи', async () => {
    const { orchestrator, spies } = setup();
    spies.run.mockResolvedValue({
      reply: 'Есть в наличии, 25 900 тенге.',
      toolInvocations: [pricedInvocation],
    });

    await orchestrator.handle(makeIncoming({ kind: 'text', text: 'Сколько стоит ингалятор?' }));

    expect(spies.escalate).not.toHaveBeenCalled();
    expect(spies.sendText).toHaveBeenCalledWith(FROM, 'Есть в наличии, 25 900 тенге.');
  });

  it('казахский вопрос цены → казахская фраза передачи', async () => {
    const { orchestrator, spies } = setup();
    spies.run.mockResolvedValue({ reply: 'Бар.', toolInvocations: [missingInvocation] });

    await orchestrator.handle(
      makeIncoming({ kind: 'text', text: 'Ингалятор қанша тұрады?' }),
    );

    const sent = spies.sendText.mock.calls.map((call) => call[1] as string);
    expect(sent.some((text) => text.includes('бағасын айта алмаймын'))).toBe(true);
    expect(spies.escalate).toHaveBeenCalledTimes(1);
  });

  it('сбой эскалации → фраза клиенту всё равно уходит (best-effort, без второго фолбэка)', async () => {
    const { orchestrator, spies } = setup();
    spies.run.mockResolvedValue({ reply: 'Есть.', toolInvocations: [missingInvocation] });
    spies.escalate.mockRejectedValue(new Error('supabase down'));

    await orchestrator.handle(makeIncoming({ kind: 'text', text: 'Сколько стоит ингалятор?' }));

    const sent = spies.sendText.mock.calls.map((call) => call[1] as string);
    expect(sent.some((text) => text.includes('не могу назвать цену'))).toBe(true);
    // Внешний catch НЕ сработал: второй (другой) фразы-фолбэка нет.
    expect(sent.some((text) => text.includes('не получилось ответить'))).toBe(false);
  });
});
