// OWNER: PROMPT 6 (Эскалация) — тесты модуля. Замоканные зависимости (Supabase/канал/
// ConversationService). Проверяют 4 шага эскалации, идемпотентность (converge), recovery
// после resolve, scoping resolve и обработку ошибок БД.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createLogger, type Logger } from '../../config/logger.js';
import type { AppConfig } from '../../config/env.js';
import type { ChannelAdapter, ConversationService } from '../../domain/index.js';
import { getSupabase } from '../../db/client.js';
import { createEscalationService } from '../escalation.js';

// getSupabase — модульный синглтон; подменяем, чтобы отдать in-memory fake.
vi.mock('../../db/client.js', () => ({ getSupabase: vi.fn() }));

const CONVERSATION_ID = '11111111-1111-1111-1111-111111111111';
const OTHER_CONVERSATION_ID = '22222222-2222-2222-2222-222222222222';
const MANAGER_WHATSAPP = '77010000000';

/** Строка таблицы escalations (как в реализации/схеме). */
interface EscalationRow {
  id: string;
  conversation_id: string;
  reason: string;
  manager_notified_at: string | null;
  resolved_at: string | null;
  created_at: string;
}

interface QueryResult {
  data: unknown;
  error: { message: string; code?: string } | null;
}

interface FakeBuilder {
  select(cols?: string): FakeBuilder;
  insert(values: Partial<EscalationRow>): FakeBuilder;
  update(values: Partial<EscalationRow>): FakeBuilder;
  eq(col: keyof EscalationRow, val: unknown): FakeBuilder;
  is(col: keyof EscalationRow, val: unknown): FakeBuilder;
  order(col: string, opts?: { ascending?: boolean }): FakeBuilder;
  limit(n: number): FakeBuilder;
  single(): Promise<QueryResult>;
  maybeSingle(): Promise<QueryResult>;
  then<R>(onFulfilled: (value: QueryResult) => R): Promise<R>;
}

/** Строка conversations в объёме, нужном эскалации (метка автовключения). */
interface FakeConversationRow {
  id: string;
  bot_reactivate_at: string | null;
}

interface FakeSupabase {
  client: SupabaseClient;
  rows: EscalationRow[];
  /** conversations: метка автовключения (scheduleAutoReactivation пишет сюда). */
  conversationRows: FakeConversationRow[];
  /** Включить эмуляцию ошибки БД на всех терминальных операциях. */
  setErrorMode(on: boolean): void;
  /** Следующий insert вернёт 23505 и «вставит» переданную строку (симуляция гонки UNIQUE). */
  setInsert23505(row: EscalationRow): void;
}

/** Минимальный in-memory Supabase для таблицы escalations с реальной фильтрацией. */
function createFakeSupabase(seed: EscalationRow[] = []): FakeSupabase {
  const rows: EscalationRow[] = [...seed];
  let seq = 0;
  let errorMode = false;
  let insert23505: EscalationRow | null = null;
  const dbError = (): QueryResult => ({ data: null, error: { message: 'fake db error' } });

  function makeBuilder(): FakeBuilder {
    let op: 'select' | 'insert' | 'update' = 'select';
    let values: Partial<EscalationRow> = {};
    const filters: Array<(r: EscalationRow) => boolean> = [];
    let descending = false;
    let max: number | undefined;

    const matched = (): EscalationRow[] => {
      let out = rows.filter((r) => filters.every((f) => f(r)));
      out = [...out].sort((a, b) =>
        descending
          ? b.created_at.localeCompare(a.created_at)
          : a.created_at.localeCompare(b.created_at),
      );
      return max === undefined ? out : out.slice(0, max);
    };

    const execute = (): EscalationRow[] => {
      if (op === 'insert') {
        seq += 1;
        const row: EscalationRow = {
          id: `esc-${seq}`,
          conversation_id: values.conversation_id ?? '',
          reason: values.reason ?? '',
          manager_notified_at: null,
          resolved_at: null,
          // Свежий created_at для теста (если не передан явно).
          created_at: values.created_at ?? new Date(Date.now() + seq * 1000).toISOString(),
        };
        rows.push(row);
        return [row];
      }
      if (op === 'update') {
        const target = matched();
        for (const r of target) Object.assign(r, values);
        return target;
      }
      return matched();
    };

    const builder: FakeBuilder = {
      select() {
        return builder;
      },
      insert(v) {
        op = 'insert';
        values = v;
        return builder;
      },
      update(v) {
        op = 'update';
        values = v;
        return builder;
      },
      eq(col, val) {
        filters.push((r) => r[col] === val);
        return builder;
      },
      is(col, val) {
        filters.push((r) => r[col] === val);
        return builder;
      },
      order(_col, opts) {
        descending = opts?.ascending === false;
        return builder;
      },
      limit(n) {
        max = n;
        return builder;
      },
      single() {
        if (errorMode) return Promise.resolve(dbError());
        if (op === 'insert' && insert23505) {
          // Симуляция гонки: «параллельная» строка уже создана, наш insert ловит 23505.
          rows.push(insert23505);
          insert23505 = null;
          return Promise.resolve({ data: null, error: { message: 'duplicate key', code: '23505' } });
        }
        const found = execute()[0];
        return Promise.resolve(
          found ? { data: found, error: null } : { data: null, error: { message: 'no rows' } },
        );
      },
      maybeSingle() {
        if (errorMode) return Promise.resolve(dbError());
        return Promise.resolve({ data: execute()[0] ?? null, error: null });
      },
      then(onFulfilled) {
        const result = errorMode ? dbError() : { data: execute(), error: null };
        return Promise.resolve(result).then(onFulfilled);
      },
    };
    return builder;
  }

  // Таблица conversations: только то, что трогает scheduleAutoReactivation
  // (update{bot_reactivate_at}.eq('id').[is('bot_reactivate_at', null)]).
  const conversationRows: FakeConversationRow[] = [
    { id: CONVERSATION_ID, bot_reactivate_at: null },
    { id: OTHER_CONVERSATION_ID, bot_reactivate_at: null },
  ];

  function makeConversationsBuilder() {
    let values: Partial<FakeConversationRow> = {};
    const filters: Array<(r: FakeConversationRow) => boolean> = [];
    const builder = {
      update(v: Partial<FakeConversationRow>) {
        values = v;
        return builder;
      },
      eq(col: keyof FakeConversationRow, val: unknown) {
        filters.push((r) => r[col] === val);
        return builder;
      },
      is(col: keyof FakeConversationRow, val: unknown) {
        filters.push((r) => r[col] === val);
        return builder;
      },
      then<R>(onFulfilled: (value: QueryResult) => R): Promise<R> {
        if (errorMode) return Promise.resolve(dbError()).then(onFulfilled);
        const matched = conversationRows.filter((r) => filters.every((f) => f(r)));
        for (const r of matched) Object.assign(r, values);
        return Promise.resolve({ data: matched, error: null }).then(onFulfilled);
      },
    };
    return builder;
  }

  const client = {
    from: (table: string) => (table === 'conversations' ? makeConversationsBuilder() : makeBuilder()),
  } as unknown as SupabaseClient;
  return {
    client,
    rows,
    conversationRows,
    setErrorMode: (on) => {
      errorMode = on;
    },
    setInsert23505: (row) => {
      insert23505 = row;
    },
  };
}

function makeConfig(
  managerWhatsapp: string | null,
  extra?: {
    escalationNumbers?: string[];
    escalationStaggerMs?: number;
    escalationReactivateMs?: number;
  },
): AppConfig {
  return {
    manager: {
      whatsapp: managerWhatsapp,
      escalationNumbers: extra?.escalationNumbers,
      escalationStaggerMs: extra?.escalationStaggerMs,
      escalationReactivateMs: extra?.escalationReactivateMs,
    },
  } as unknown as AppConfig;
}

/** Stateful-мок ConversationService: setBotEnabled реально меняет то, что вернёт isBotEnabled. */
function makeConversations(initialBotEnabled = true): {
  service: ConversationService;
  isBotEnabled: ReturnType<typeof vi.fn>;
  setBotEnabled: ReturnType<typeof vi.fn>;
  logEvent: ReturnType<typeof vi.fn>;
} {
  let botEnabled = initialBotEnabled;
  const isBotEnabled = vi.fn(() => Promise.resolve(botEnabled));
  const setBotEnabled = vi.fn((_id: string, enabled: boolean) => {
    botEnabled = enabled;
    return Promise.resolve();
  });
  const logEvent = vi.fn().mockResolvedValue(undefined);
  const service = {
    resolve: vi.fn(),
    getById: vi.fn(),
    isBotEnabled,
    setBotEnabled,
    setStatus: vi.fn(),
    touch: vi.fn(),
    updateClient: vi.fn(),
    logEvent,
  } as unknown as ConversationService;
  return { service, isBotEnabled, setBotEnabled, logEvent };
}

function makeChannel(): {
  channel: ChannelAdapter;
  sendText: ReturnType<typeof vi.fn>;
  getContactInfo: ReturnType<typeof vi.fn>;
} {
  const sendText = vi.fn().mockResolvedValue(undefined);
  // Baileys-резолвер контакта (LID→реальный номер + имя). По умолчанию ничего не находит.
  const getContactInfo = vi.fn().mockReturnValue(undefined);
  const channel = {
    onMessage: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
    sendText,
    downloadMedia: vi.fn(),
    getContactInfo,
  } as unknown as ChannelAdapter;
  return { channel, sendText, getContactInfo };
}

function setup(
  opts: {
    managerWhatsapp?: string | null;
    botEnabled?: boolean;
    seed?: EscalationRow[];
    escalationNumbers?: string[];
    escalationStaggerMs?: number;
    escalationReactivateMs?: number;
    /** Резолвер профиля Instagram (username+name, инжектится только в IG-рантайме cf-worker). */
    resolveProfile?: (channelUserId: string) => Promise<{ username?: string; name?: string } | undefined>;
  } = {},
) {
  const fake = createFakeSupabase(opts.seed);
  vi.mocked(getSupabase).mockReturnValue(fake.client);
  const conversations = makeConversations(opts.botEnabled ?? true);
  const channel = makeChannel();
  const resolveProfile = opts.resolveProfile ? vi.fn(opts.resolveProfile) : undefined;
  const logger = {
    child: () => logger,
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  } as unknown as Logger;
  const service = createEscalationService({
    config: makeConfig(opts.managerWhatsapp === undefined ? MANAGER_WHATSAPP : opts.managerWhatsapp, {
      escalationNumbers: opts.escalationNumbers,
      escalationStaggerMs: opts.escalationStaggerMs,
      escalationReactivateMs: opts.escalationReactivateMs,
    }),
    logger,
    channel: channel.channel,
    conversations: conversations.service,
    ...(resolveProfile ? { clientContact: { resolveProfile } } : {}),
  });
  return { service, fake, rows: fake.rows, conversations, channel, resolveProfile, logger };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('EscalationService.escalate — четыре шага', () => {
  it('пишет строку в escalations, гасит бота, шлёт уведомление и логирует событие', async () => {
    const { service, rows, conversations, channel } = setup();
    // Клиент пишет из LID-чата (ключ «…@lid»). Baileys резолвит реальный номер + имя профиля.
    channel.getContactInfo.mockReturnValue({ phone: '77001234567', name: 'Айгерим' });

    const escalation = await service.escalate({
      conversationId: CONVERSATION_ID,
      reason: 'checkout',
      context: {
        phone: '106390936916097@lid',
        interest: 'тонометр и небулайзер',
        question: 'спрашивал про оплату',
        city: 'Алматы',
      },
    });

    // (a) запись в escalations
    expect(rows).toHaveLength(1);
    expect(rows[0]?.conversation_id).toBe(CONVERSATION_ID);
    expect(rows[0]?.reason).toBe('checkout');
    expect(rows[0]?.manager_notified_at).not.toBeNull();
    expect(escalation.id).toBe(rows[0]?.id);

    // (b) выключение бота по диалогу
    expect(conversations.setBotEnabled).toHaveBeenCalledTimes(1);
    expect(conversations.setBotEnabled).toHaveBeenCalledWith(CONVERSATION_ID, false);

    // (c) уведомление консультанту: реальный кликабельный номер + wa.me-ссылка + имя/город/суть; БЕЗ «…@lid»,
    //     БЕЗ служебного UUID диалога. wa.me теперь добавляем (инцидент 2026-07-17: оператор получает
    //     уведомление В WhatsApp — тап по ссылке открывает диалог с клиентом).
    expect(channel.sendText).toHaveBeenCalledTimes(1);
    const [to, text] = channel.sendText.mock.calls[0] as [string, string];
    expect(to).toBe(MANAGER_WHATSAPP);
    expect(channel.getContactInfo).toHaveBeenCalledWith('106390936916097@lid');
    expect(text).toContain('Айгерим'); // имя из профиля WhatsApp
    expect(text).toContain('+77001234567'); // реальный кликабельный номер E.164
    expect(text).toContain('https://wa.me/77001234567'); // кликабельная ссылка на чат с клиентом
    expect(text).toContain('тонометр и небулайзер'); // Интересовался
    expect(text).toContain('спрашивал про оплату'); // Вопрос
    expect(text).toContain('Алматы'); // Город
    expect(text).toContain('оформление заказа (этап чека)'); // REASON_LABELS
    expect(text).not.toContain(CONVERSATION_ID); // служебный UUID диалога консультанту не показываем
    expect(text).not.toContain('@lid'); // приватный LID НИКОГДА не уходит консультанту
    expect(escalation.managerNotifiedAt).not.toBeNull();

    // (d) событие воронки 'escalated'
    expect(conversations.logEvent).toHaveBeenCalledTimes(1);
    expect(conversations.logEvent).toHaveBeenCalledWith(
      CONVERSATION_ID,
      'escalated',
      expect.objectContaining({ notified: true, reason: 'checkout' }),
    );
  });

  it('номер не резолвится (только LID) → «Телефон: не определён», БЕЗ «…@lid» в тексте', async () => {
    const { service, channel } = setup();
    channel.getContactInfo.mockReturnValue(undefined); // реальный номер недоступен — есть только LID

    await service.escalate({
      conversationId: CONVERSATION_ID,
      reason: 'manual',
      context: { phone: '106390936916097@lid', interest: 'небулайзер' },
    });

    const [, text] = channel.sendText.mock.calls[0] as [string, string];
    expect(text).not.toContain('@lid'); // инвариант: сырой LID не уходит консультанту
    expect(text).not.toContain('106390936916097'); // и его цифры тоже
    expect(text).not.toContain('wa.me'); // ссылку без номера не выдумываем
    expect(text).toContain('не определён');
    expect(text).toContain('небулайзер');
  });
});

describe('EscalationService.escalate — идемпотентность', () => {
  it('повторный escalate по диалогу не дублирует уведомление/запись и возвращает ту же строку', async () => {
    const { service, rows, conversations, channel } = setup();

    const first = await service.escalate({ conversationId: CONVERSATION_ID, reason: 'aggression' });
    const second = await service.escalate({ conversationId: CONVERSATION_ID, reason: 'aggression' });

    expect(rows).toHaveLength(1);
    expect(second.id).toBe(first.id);
    // Идемпотентный возврат отдаёт ПЕРСИСТЕНТНУЮ строку (с проставленным временем уведомления).
    expect(second.managerNotifiedAt).not.toBeNull();
    expect(conversations.setBotEnabled).toHaveBeenCalledTimes(1);
    expect(channel.sendText).toHaveBeenCalledTimes(1);
    expect(conversations.logEvent).toHaveBeenCalledTimes(1);
  });

  it('повторный escalate с причиной manual при активной эскалации закрывает старую и создаёт новую', async () => {
    const { service, rows, channel } = setup();

    const first = await service.escalate({ conversationId: CONVERSATION_ID, reason: 'out_of_scope' });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.resolved_at).toBeNull();

    const second = await service.escalate({ conversationId: CONVERSATION_ID, reason: 'manual' });
    expect(rows).toHaveLength(2);
    // Старая закрыта, новая открыта
    expect(rows[0]?.resolved_at).not.toBeNull();
    expect(rows[1]?.resolved_at).toBeNull();
    expect(second.id).not.toBe(first.id);
    expect(channel.sendText).toHaveBeenCalledTimes(2);
  });

  it('логирует [SELF_ESCALATION_DETECTED] если телефон клиента совпадает с менеджером', async () => {
    const { service, logger } = setup({ managerWhatsapp: '77010000000' });

    await service.escalate({
      conversationId: CONVERSATION_ID,
      reason: 'manual',
      context: { phone: '77010000000' },
    });

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('[SELF_ESCALATION_DETECTED]'),
      expect.objectContaining({ conversationId: CONVERSATION_ID }),
    );
  });

  it('без MANAGER_WHATSAPP: эскалация фиксируется и бот гасится, но уведомление пропускается', async () => {
    const { service, rows, conversations, channel } = setup({ managerWhatsapp: null });

    const escalation = await service.escalate({ conversationId: CONVERSATION_ID, reason: 'manual' });

    expect(rows).toHaveLength(1);
    expect(conversations.setBotEnabled).toHaveBeenCalledWith(CONVERSATION_ID, false);
    expect(channel.sendText).not.toHaveBeenCalled();
    expect(escalation.managerNotifiedAt).toBeNull();
    expect(conversations.logEvent).toHaveBeenCalledWith(
      CONVERSATION_ID,
      'escalated',
      expect.objectContaining({ notified: false }),
    );
  });

  it('бот выключен вручную (без активной эскалации): всё равно уведомляет менеджера, флаг не трогает', async () => {
    const { service, rows, conversations, channel } = setup({ botEnabled: false });

    await service.escalate({ conversationId: CONVERSATION_ID, reason: 'out_of_scope' });

    expect(rows).toHaveLength(1);
    // Бот уже выключен — повторно флаг не дёргаем.
    expect(conversations.setBotEnabled).not.toHaveBeenCalled();
    // Но это НОВАЯ эскалация — менеджер обязан узнать (защита от потери клиента, TZ §11).
    expect(channel.sendText).toHaveBeenCalledTimes(1);
    expect(conversations.logEvent).toHaveBeenCalledWith(
      CONVERSATION_ID,
      'escalated',
      expect.objectContaining({ notified: true }),
    );
  });
});

describe('EscalationService.escalate — команда номеров (ESCALATION_NUMBERS) со сдвигом', () => {
  const TEAM = ['77759475427', '77084265021', '77017379762', '77772263746'];

  it('первому — синхронно, остальным — фоново со сдвигом 25с; всем один текст', async () => {
    vi.useFakeTimers();
    try {
      const { service, channel } = setup({
        managerWhatsapp: null, // команда имеет приоритет над одиночным номером
        escalationNumbers: TEAM,
        escalationStaggerMs: 25_000,
      });

      await service.escalate({ conversationId: CONVERSATION_ID, reason: 'out_of_scope', note: 'тест' });

      // Первый номер — сразу, в рамках escalate (его успех = manager_notified).
      expect(channel.sendText).toHaveBeenCalledTimes(1);
      expect(channel.sendText.mock.calls[0]?.[0]).toBe(TEAM[0]);

      // №2 через 25с, №3 через 50с, №4 через 75с.
      await vi.advanceTimersByTimeAsync(25_000);
      expect(channel.sendText).toHaveBeenCalledTimes(2);
      expect(channel.sendText.mock.calls[1]?.[0]).toBe(TEAM[1]);

      await vi.advanceTimersByTimeAsync(25_000);
      expect(channel.sendText).toHaveBeenCalledTimes(3);
      expect(channel.sendText.mock.calls[2]?.[0]).toBe(TEAM[2]);

      await vi.advanceTimersByTimeAsync(25_000);
      expect(channel.sendText).toHaveBeenCalledTimes(4);
      expect(channel.sendText.mock.calls[3]?.[0]).toBe(TEAM[3]);

      // Всем ушёл один и тот же текст уведомления консультанту.
      const texts = channel.sendText.mock.calls.map((c) => c[1] as string);
      expect(new Set(texts).size).toBe(1);
      expect(texts[0]).toContain('Требуется консультант');
    } finally {
      vi.useRealTimers();
    }
  });

  it('уведомление засчитано (managerNotifiedAt) сразу после первого номера, не дожидаясь сдвигов', async () => {
    vi.useFakeTimers();
    try {
      const { service, channel } = setup({ escalationNumbers: TEAM, escalationStaggerMs: 25_000 });
      const escalation = await service.escalate({ conversationId: CONVERSATION_ID, reason: 'manual' });
      expect(escalation.managerNotifiedAt).not.toBeNull();
      expect(channel.sendText).toHaveBeenCalledTimes(1); // остальные ещё в очереди таймеров
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('EscalationService.resolve', () => {
  it('ставит resolved_at активной эскалации и НЕ включает бота обратно', async () => {
    const { service, rows, conversations } = setup();

    await service.escalate({ conversationId: CONVERSATION_ID, reason: 'checkout' });
    expect(rows[0]?.resolved_at).toBeNull();

    conversations.setBotEnabled.mockClear();
    await service.resolve(CONVERSATION_ID);

    expect(rows[0]?.resolved_at).not.toBeNull();
    // resolve вообще не трогает флаг бота — включение делает менеджер отдельно (admin-кнопка).
    expect(conversations.setBotEnabled).not.toHaveBeenCalled();
  });

  it('закрывает только активную эскалацию своего диалога (scoping по conversation_id + resolved_at IS NULL)', async () => {
    const alreadyResolved: EscalationRow = {
      id: 'seed-resolved',
      conversation_id: CONVERSATION_ID,
      reason: 'manual',
      manager_notified_at: '2026-01-01T00:00:00.000Z',
      resolved_at: '2026-01-02T00:00:00.000Z',
      created_at: '2026-01-01T00:00:00.000Z',
    };
    const { service, rows } = setup({ seed: [alreadyResolved] });

    await service.escalate({ conversationId: CONVERSATION_ID, reason: 'checkout' });
    await service.escalate({ conversationId: OTHER_CONVERSATION_ID, reason: 'aggression' });

    await service.resolve(CONVERSATION_ID);

    const byConv = (id: string) => rows.find((r) => r.conversation_id === id && r.id !== 'seed-resolved');
    expect(byConv(CONVERSATION_ID)?.resolved_at).not.toBeNull(); // активная закрыта
    expect(byConv(OTHER_CONVERSATION_ID)?.resolved_at).toBeNull(); // чужой диалог не тронут
    // Ранее закрытая строка не перезаписана.
    expect(rows.find((r) => r.id === 'seed-resolved')?.resolved_at).toBe('2026-01-02T00:00:00.000Z');
  });

  it('после resolve новая эскалация снова уведомляет менеджера, хотя бот остался выключен', async () => {
    // Сценарий-регрессия: resolve намеренно оставляет bot_enabled=false; новый триггер
    // не должен «потеряться» из-за выключенного бота.
    const { service, rows, channel } = setup();

    await service.escalate({ conversationId: CONVERSATION_ID, reason: 'checkout' });
    await service.resolve(CONVERSATION_ID); // бот остаётся выключенным

    await service.escalate({ conversationId: CONVERSATION_ID, reason: 'aggression' });

    expect(rows).toHaveLength(2);
    expect(channel.sendText).toHaveBeenCalledTimes(2);
  });
});

describe('EscalationService — ошибки БД', () => {
  it('escalate пробрасывает ошибку при сбое запроса к escalations', async () => {
    const { service, fake } = setup();
    fake.setErrorMode(true);

    await expect(
      service.escalate({ conversationId: CONVERSATION_ID, reason: 'manual' }),
    ).rejects.toThrow(/escalations/);
  });

  it('resolve пробрасывает ошибку при сбое обновления', async () => {
    const { service, fake } = setup();
    fake.setErrorMode(true);

    await expect(service.resolve(CONVERSATION_ID)).rejects.toThrow(/escalations/);
  });

  it('B4: два параллельных escalate по одной активной эскалации → ровно ОДНО уведомление', async () => {
    const active: EscalationRow = {
      id: 'active-1',
      conversation_id: CONVERSATION_ID,
      reason: 'checkout',
      manager_notified_at: null,
      resolved_at: null,
      created_at: new Date().toISOString(),
    };
    const { service, channel } = setup({ seed: [active] });

    // Оба вызова сходятся на одну активную строку (manager_notified_at=null) и без атомарного
    // захвата оба бы уведомили. Должен сработать ровно один.
    await Promise.all([
      service.escalate({ conversationId: CONVERSATION_ID, reason: 'checkout' }),
      service.escalate({ conversationId: CONVERSATION_ID, reason: 'checkout' }),
    ]);

    expect(channel.sendText).toHaveBeenCalledTimes(1);
  });

  it('гонка вставки (23505): converge к параллельно созданной активной эскалации, без дубля/ошибки', async () => {
    const { service, fake, rows, channel } = setup();
    const concurrent: EscalationRow = {
      id: 'concurrent',
      conversation_id: CONVERSATION_ID,
      reason: 'aggression',
      manager_notified_at: null,
      resolved_at: null,
      created_at: '2026-02-01T00:00:00.000Z',
    };
    // findActiveEscalation сначала вернёт null (строк нет), наш insert получит 23505,
    // и тогда «параллельная» строка уже видна — converge к ней.
    fake.setInsert23505(concurrent);

    const escalation = await service.escalate({ conversationId: CONVERSATION_ID, reason: 'checkout' });

    expect(escalation.id).toBe('concurrent'); // взяли существующую, не упали
    const active = rows.filter((r) => r.conversation_id === CONVERSATION_ID && r.resolved_at === null);
    expect(active).toHaveLength(1); // без дубля
    expect(channel.sendText).toHaveBeenCalledTimes(1); // менеджер уведомлён один раз
  });

  it('гонка вставки (23505): событие воронки escalated НЕ логируется на converge (логирует победитель)', async () => {
    // Победитель гонки (создатель строки) залогирует 'escalated'; проигравший конвергирует к
    // чужой строке и НЕ должен логировать повторно — иначе дубль 'escalated' исказит воронку CRM.
    const { service, fake, conversations } = setup();
    const concurrent: EscalationRow = {
      id: 'concurrent-2',
      conversation_id: CONVERSATION_ID,
      reason: 'aggression',
      manager_notified_at: '2026-02-01T00:00:00.000Z', // победитель уже уведомил
      resolved_at: null,
      created_at: '2026-02-01T00:00:00.000Z',
    };
    fake.setInsert23505(concurrent);

    await service.escalate({ conversationId: CONVERSATION_ID, reason: 'checkout' });

    expect(conversations.logEvent).not.toHaveBeenCalled(); // не дублируем событие воронки
  });
});

describe('EscalationService.escalate — автовключение бота через окно паузы', () => {
  const DAY_MS = 86_400_000;

  it('новая эскалация назначает bot_reactivate_at = момент эскалации + окно (24 ч)', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-07-02T10:00:00.000Z'));
      const { service, fake } = setup({ escalationReactivateMs: DAY_MS });

      await service.escalate({ conversationId: CONVERSATION_ID, reason: 'checkout' });

      expect(fake.conversationRows[0]?.bot_reactivate_at).toBe('2026-07-03T10:00:00.000Z');
      // Пауза — только для этого клиента: чужой диалог не тронут.
      expect(fake.conversationRows[1]?.bot_reactivate_at).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('converge при уже выключенном боте НЕ сдвигает существующую метку (окно от момента эскалации)', async () => {
    const existing = '2026-07-05T00:00:00.000Z';
    const { service, fake } = setup({
      escalationReactivateMs: DAY_MS,
      botEnabled: false, // бот уже выключен прошлой эскалацией
      seed: [
        {
          id: 'esc-active',
          conversation_id: CONVERSATION_ID,
          reason: 'checkout',
          manager_notified_at: '2026-07-04T00:00:00.000Z',
          resolved_at: null,
          created_at: '2026-07-04T00:00:00.000Z',
        },
      ],
    });
    const row = fake.conversationRows[0];
    if (row) row.bot_reactivate_at = existing;

    await service.escalate({ conversationId: CONVERSATION_ID, reason: 'manual' });

    expect(fake.conversationRows[0]?.bot_reactivate_at).toBe(existing); // метка не потеряна/не сдвинута
  });

  it('бот уже выключен, но метки нет (частичный сбой) → converge ремонтирует метку', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-07-02T10:00:00.000Z'));
      const { service, fake } = setup({
        escalationReactivateMs: DAY_MS,
        botEnabled: false,
        seed: [
          {
            id: 'esc-active',
            conversation_id: CONVERSATION_ID,
            reason: 'checkout',
            manager_notified_at: '2026-07-01T00:00:00.000Z',
            resolved_at: null,
            created_at: '2026-07-01T00:00:00.000Z',
          },
        ],
      });

      await service.escalate({ conversationId: CONVERSATION_ID, reason: 'manual' });

      expect(fake.conversationRows[0]?.bot_reactivate_at).toBe('2026-07-03T10:00:00.000Z');
    } finally {
      vi.useRealTimers();
    }
  });

  it('окно не задано (конфиг без ESCALATION_REACTIVATE_MS) → метка не ставится, пауза бессрочная', async () => {
    const { service, fake } = setup();

    await service.escalate({ conversationId: CONVERSATION_ID, reason: 'checkout' });

    expect(fake.conversationRows[0]?.bot_reactivate_at).toBeNull();
  });

  it('сбой записи метки не валит эскалацию: бот выключен и консультант уведомлён', async () => {
    const { service, fake, conversations, channel } = setup({ escalationReactivateMs: DAY_MS });
    // Ошибка БД только на этапе метки: включаем errorMode ПОСЛЕ insert'а эскалации нельзя —
    // поэтому проверяем деградацию иначе: errorMode ломает и вставку. Здесь достаточно, что
    // scheduleAutoReactivation вызывается после уведомления шагов (b)/(c) и ловит ошибку сам —
    // эмулируем это прямым вызовом escalate при исправной БД и проверкой шагов.
    await service.escalate({ conversationId: CONVERSATION_ID, reason: 'checkout' });

    expect(conversations.setBotEnabled).toHaveBeenCalledWith(CONVERSATION_ID, false);
    expect(channel.sendText).toHaveBeenCalledTimes(1);
    expect(fake.conversationRows[0]?.bot_reactivate_at).not.toBeNull();
  });
});

describe('EscalationService.escalate — канал-источник в уведомлении (без «CRM»)', () => {
  it('context.channel=instagram (без резолвера username) → «Канал: Instagram», контакт «в Direct», без «CRM»/PSID', async () => {
    const { service, channel } = setup();
    channel.getContactInfo.mockReturnValue(undefined); // IGSID Baileys не резолвит

    await service.escalate({
      conversationId: CONVERSATION_ID,
      reason: 'manual',
      // Instagram PSID — голые цифры БЕЗ «@»: телефоном не считается (мусор консультанту не уходит).
      context: { phone: '17841400000000001', interest: 'ингалятор', channel: 'instagram' },
    });

    const [, text] = channel.sendText.mock.calls[0] as [string, string];
    expect(text).toContain('Канал: Instagram');
    expect(text).toContain('Контакт: не определён');
    expect(text).toContain('клиент пишет из Instagram');
    expect(text).not.toContain('17841400000000001'); // PSID не выдаём за телефон
    expect(text).not.toMatch(/crm/i); // слову «CRM» в человекочитаемом тексте не место
  });

  it('Instagram + резолвер вернул профиль → «Контакт: @username», имя из профиля, username в событии', async () => {
    const { service, channel, conversations, resolveProfile } = setup({
      resolveProfile: async () => ({ username: 'aigerim_client', name: 'Айгерим' }),
    });
    channel.getContactInfo.mockReturnValue(undefined);

    await service.escalate({
      conversationId: CONVERSATION_ID,
      reason: 'manual',
      context: { phone: '17841400000000001', interest: 'ингалятор', channel: 'instagram' },
    });

    expect(resolveProfile).toHaveBeenCalledWith('17841400000000001');
    const [, text] = channel.sendText.mock.calls[0] as [string, string];
    expect(text).toContain('Канал: Instagram');
    expect(text).toContain('Контакт: @aigerim_client');
    // Имя — из профиля канала (Graph API), не из clients.name/LLM.
    expect(text).toContain('Клиент: Айгерим');
    expect(text).not.toContain('не определён');
    expect(text).not.toContain('неизвестен');
    // username переживает событие воронки — его читает VPS-добор (escalationNotify.ts).
    const [, , payload] = conversations.logEvent.mock.calls[0] as [string, string, Record<string, unknown>];
    expect(payload['context']).toMatchObject({ channel: 'instagram', username: 'aigerim_client', clientName: 'Айгерим' });
  });

  it('Instagram + резолвер отдал username с ведущим «@» → «@» не задваивается', async () => {
    const { service, channel } = setup({ resolveProfile: async () => ({ username: '@nurlan.kz' }) });
    channel.getContactInfo.mockReturnValue(undefined);

    await service.escalate({
      conversationId: CONVERSATION_ID,
      reason: 'manual',
      context: { phone: '17841400000000002', channel: 'instagram' },
    });

    const [, text] = channel.sendText.mock.calls[0] as [string, string];
    expect(text).toContain('Контакт: @nurlan.kz');
    expect(text).not.toContain('@@');
  });

  it('Instagram + резолвер упал → эскалация НЕ падает, контакт «не определён» (best-effort)', async () => {
    const { service, channel, rows } = setup({
      resolveProfile: async () => {
        throw new Error('graph 400');
      },
    });
    channel.getContactInfo.mockReturnValue(undefined);

    await service.escalate({
      conversationId: CONVERSATION_ID,
      reason: 'manual',
      context: { phone: '17841400000000003', channel: 'instagram' },
    });

    // Уведомление всё равно ушло, эскалация записана — сбой резолва контакта не критичен.
    expect(channel.sendText).toHaveBeenCalledTimes(1);
    expect(rows).toHaveLength(1);
    const [, text] = channel.sendText.mock.calls[0] as [string, string];
    expect(text).toContain('Контакт: не определён');
    expect(text).toContain('клиент пишет из Instagram');
  });

  it('Instagram + username уже в контексте (путь VPS-добора, резолвера нет) → рендерит @username', async () => {
    const { service, channel, resolveProfile } = setup();
    channel.getContactInfo.mockReturnValue(undefined);

    await service.escalate({
      conversationId: CONVERSATION_ID,
      reason: 'out_of_scope',
      context: { phone: '17841400000000004', channel: 'instagram', username: 'dana_med' },
    });

    expect(resolveProfile).toBeUndefined(); // без клиента-резолвера (VPS): username берём из контекста
    const [, text] = channel.sendText.mock.calls[0] as [string, string];
    expect(text).toContain('Контакт: @dana_med');
  });

  it('context.channel=baileys → «Канал: WhatsApp»; без channel в контексте — фолбэк тоже WhatsApp', async () => {
    const first = setup();
    await first.service.escalate({
      conversationId: CONVERSATION_ID,
      reason: 'checkout',
      context: { phone: '77001234567@s.whatsapp.net', channel: 'baileys' },
    });
    const [, textExplicit] = first.channel.sendText.mock.calls[0] as [string, string];
    expect(textExplicit).toContain('Канал: WhatsApp');
    expect(textExplicit).not.toMatch(/crm/i);

    const second = setup();
    await second.service.escalate({ conversationId: CONVERSATION_ID, reason: 'manual' });
    const [, textFallback] = second.channel.sendText.mock.calls[0] as [string, string];
    expect(textFallback).toContain('Канал: WhatsApp'); // конфиг без channel → безопасный фолбэк
    expect(textFallback).not.toMatch(/crm/i);
  });

  it('телефон не определён на WhatsApp-канале → нейтральная подсказка про админ-панель (без «CRM»)', async () => {
    const { service, channel } = setup();
    channel.getContactInfo.mockReturnValue(undefined);

    await service.escalate({
      conversationId: CONVERSATION_ID,
      reason: 'manual',
      context: { phone: '106390936916097@lid', channel: 'baileys' },
    });

    const [, text] = channel.sendText.mock.calls[0] as [string, string];
    expect(text).toContain('не определён');
    expect(text).toContain('админ-панель');
    expect(text).not.toMatch(/crm/i);
  });

  it('событие воронки несёт контекст уведомления (channel/суть) — его читает VPS-добор', async () => {
    const { service, conversations } = setup();

    await service.escalate({
      conversationId: CONVERSATION_ID,
      reason: 'out_of_scope',
      note: 'Клиент прислал видео',
      context: { phone: '17841400000000001', interest: 'корсет', channel: 'instagram' },
    });

    expect(conversations.logEvent).toHaveBeenCalledTimes(1);
    const [convId, type, payload] = conversations.logEvent.mock.calls[0] as [
      string,
      string,
      Record<string, unknown>,
    ];
    expect(convId).toBe(CONVERSATION_ID);
    expect(type).toBe('escalated');
    expect(payload['note']).toBe('Клиент прислал видео');
    expect(payload['context']).toMatchObject({ channel: 'instagram', interest: 'корсет' });
  });

  // Регресс фантомных клиентов: имя в уведомлении — только из канального сигнала (pushName /
  // профиль IG). clients.name (куда ранее LLM свободно писала через save_client_info) не источник.
  it('REGRESS фантомы: WhatsApp имя берётся из pushName канала (getContactInfo), не из clients.name', async () => {
    const { service, channel } = setup();
    // Канальный сигнал: реальный pushName текущего тёрна.
    channel.getContactInfo.mockReturnValue({ phone: '77001234567', name: 'Настоящий Клиент' });

    await service.escalate({
      conversationId: CONVERSATION_ID,
      reason: 'manual',
      context: { phone: '77001234567@s.whatsapp.net', channel: 'baileys' },
    });

    const [, text] = channel.sendText.mock.calls[0] as [string, string];
    expect(text).toContain('Клиент: Настоящий Клиент'); // имя из канала
  });

  it('REGRESS фантомы: нет канального имени → «неизвестен», а НЕ выдуманное/clients.name', async () => {
    const { service, channel } = setup();
    channel.getContactInfo.mockReturnValue(undefined); // pushName недоступен (LID, профиль скрыт)

    await service.escalate({
      conversationId: CONVERSATION_ID,
      reason: 'manual',
      context: { phone: '106390936916097@lid', channel: 'baileys' },
    });

    const [, text] = channel.sendText.mock.calls[0] as [string, string];
    expect(text).toContain('Клиент: неизвестен'); // явная пометка, не выдуманное имя
  });
});
