// Тесты добора неуведомлённых эскалаций (escalationNotify.ts): выборка по окну давности,
// атомарный захват, текст с «Канал: Instagram», контекст из события воронки, откат захвата
// при сбое отправки. Supabase — in-memory fake на три таблицы (escalations/events/active_consultant).

import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createLogger } from '../../config/logger.js';
import type { AppConfig } from '../../config/env.js';
import type { ChannelAdapter, Client, ConversationService } from '../../domain/index.js';
import { sweepUnnotifiedEscalations } from '../escalationNotify.js';

const NOW = Date.parse('2026-07-04T12:00:00.000Z');
const CONVERSATION_ID = '11111111-1111-1111-1111-111111111111';

interface EscRow {
  id: string;
  conversation_id: string;
  reason: string;
  manager_notified_at: string | null;
  resolved_at: string | null;
  created_at: string;
}

interface EventRow {
  conversation_id: string;
  type: string;
  payload_json: unknown;
  created_at: string;
}

interface FakeState {
  escalations: EscRow[];
  events: EventRow[];
  consultantPhone: string | null;
}

/** Мини-фейк Supabase под запросы добора (фильтры eq/is/gte/lte, update+select, maybeSingle). */
function fakeDb(state: FakeState): SupabaseClient {
  function builder(table: string) {
    let op: 'select' | 'update' = 'select';
    let values: Record<string, unknown> = {};
    const preds: Array<(r: Record<string, unknown>) => boolean> = [];
    let max: number | undefined;

    const rowsOf = (): Array<Record<string, unknown>> => {
      if (table === 'escalations') return state.escalations as unknown as Array<Record<string, unknown>>;
      if (table === 'events') return state.events as unknown as Array<Record<string, unknown>>;
      if (table === 'active_consultant') {
        return state.consultantPhone !== null ? [{ id: true, phone: state.consultantPhone }] : [];
      }
      return [];
    };

    const asStr = (v: unknown): string => (typeof v === 'string' ? v : '');

    const matched = (): Array<Record<string, unknown>> => {
      let out = rowsOf().filter((r) => preds.every((p) => p(r)));
      out = [...out].sort((a, b) => asStr(a['created_at']).localeCompare(asStr(b['created_at'])));
      return max === undefined ? out : out.slice(0, max);
    };

    const run = (): Array<Record<string, unknown>> => {
      const target = matched();
      if (op === 'update') for (const r of target) Object.assign(r, values);
      return target;
    };

    const b = {
      select: () => b,
      update: (v: Record<string, unknown>) => {
        op = 'update';
        values = v;
        return b;
      },
      eq: (col: string, val: unknown) => {
        preds.push((r) => r[col] === val);
        return b;
      },
      is: (col: string, val: unknown) => {
        preds.push((r) => r[col] === val);
        return b;
      },
      gte: (col: string, val: string) => {
        preds.push((r) => asStr(r[col]) >= val);
        return b;
      },
      lte: (col: string, val: string) => {
        preds.push((r) => asStr(r[col]) <= val);
        return b;
      },
      order: (_col: string, opts?: { ascending?: boolean }) => {
        void opts;
        return b;
      },
      limit: (n: number) => {
        max = n;
        return b;
      },
      maybeSingle: () => Promise.resolve({ data: run()[0] ?? null, error: null }),
      then: <R>(onFulfilled: (v: { data: unknown; error: null }) => R): Promise<R> =>
        Promise.resolve({ data: run(), error: null }).then(onFulfilled),
    };
    return b;
  }
  return { from: (table: string) => builder(table) } as unknown as SupabaseClient;
}

function makeDeps(opts: {
  client?: Partial<Client> | null;
  escalationNumbers?: string[];
  sendFail?: boolean;
}) {
  const config = {
    manager: {
      whatsapp: '77010000000',
      escalationNumbers: opts.escalationNumbers,
      escalationStaggerMs: 25_000,
    },
    channel: 'baileys',
  } as unknown as AppConfig;

  const sendText = opts.sendFail
    ? vi.fn().mockRejectedValue(new Error('baileys down'))
    : vi.fn().mockResolvedValue(undefined);
  const channel = { sendText, getContactInfo: vi.fn().mockReturnValue(undefined) } as unknown as ChannelAdapter;

  const client: Client | null =
    opts.client === null
      ? null
      : ({
          id: 'client-1',
          channel: 'instagram',
          channelUserId: '17841400000000001',
          name: 'aigerim_kz',
          phone: null,
          city: null,
          createdAt: new Date(NOW).toISOString(),
          ...opts.client,
        });
  const conversations = {
    getClientByConversation: vi.fn().mockResolvedValue(client),
  } as unknown as ConversationService;

  const logger = createLogger({ sink: () => {} });
  return { config, logger, channel, conversations, sendText };
}

function unnotifiedRow(overrides: Partial<EscRow> = {}): EscRow {
  return {
    id: 'esc-1',
    conversation_id: CONVERSATION_ID,
    reason: 'out_of_scope',
    manager_notified_at: null,
    resolved_at: null,
    created_at: new Date(NOW - 10 * 60_000).toISOString(), // 10 минут назад
    ...overrides,
  };
}

describe('sweepUnnotifiedEscalations', () => {
  it('Instagram-эскалация без уведомления → консультант получает текст с «Канал: Instagram», строка помечена', async () => {
    const state: FakeState = {
      escalations: [unnotifiedRow()],
      events: [
        {
          conversation_id: CONVERSATION_ID,
          type: 'escalated',
          payload_json: {
            escalationId: 'esc-1',
            note: 'Клиент прислал видео',
            // clientName — канальный сигнал (имя профиля), захваченный в момент эскалации и
            // переживший в событии; НЕ clients.name (туда ранее LLM могла записать фантома).
            context: { interest: 'ингалятор', channel: 'instagram', clientName: 'Айгерим' },
          },
          created_at: new Date(NOW - 10 * 60_000).toISOString(),
        },
      ],
      consultantPhone: null,
    };
    const deps = makeDeps({});
    const log = deps.logger;

    const notified = await sweepUnnotifiedEscalations(fakeDb(state), deps, log, NOW);

    expect(notified).toBe(1);
    expect(deps.sendText).toHaveBeenCalledTimes(1);
    const [to, text] = (deps.sendText).mock.calls[0] as [string, string];
    expect(to).toBe('77010000000'); // fallback MANAGER_WHATSAPP
    expect(text).toContain('Канал: Instagram');
    expect(text).toContain('Клиент: Айгерим'); // имя из канального сигнала события, не clients.name
    expect(text).not.toContain('aigerim_kz'); // clients.name (потенциальный фантом) НЕ показываем
    expect(text).toContain('ингалятор'); // суть из события воронки
    expect(text).toContain('клиент пишет из Instagram');
    expect(text).not.toMatch(/crm/i);
    expect(state.escalations[0]?.manager_notified_at).not.toBeNull();
  });

  it('username из события воронки → «Контакт: @username» в тексте консультанту (IG-контакт пережил рантаймы)', async () => {
    const state: FakeState = {
      escalations: [unnotifiedRow()],
      events: [
        {
          conversation_id: CONVERSATION_ID,
          type: 'escalated',
          payload_json: {
            escalationId: 'esc-1',
            context: { interest: 'корсет', channel: 'instagram', username: 'aigerim_client' },
          },
          created_at: new Date(NOW - 10 * 60_000).toISOString(),
        },
      ],
      consultantPhone: null,
    };
    const deps = makeDeps({});

    const notified = await sweepUnnotifiedEscalations(fakeDb(state), deps, deps.logger, NOW);

    expect(notified).toBe(1);
    const [, text] = (deps.sendText).mock.calls[0] as [string, string];
    expect(text).toContain('Канал: Instagram');
    expect(text).toContain('Контакт: @aigerim_client');
    expect(text).not.toContain('не определён');
  });

  it('команда номеров: первому сразу, остальным по сдвигу — все с одним текстом', async () => {
    vi.useFakeTimers();
    try {
      const team = ['77011111111', '77022222222', '77033333333'];
      const state: FakeState = { escalations: [unnotifiedRow()], events: [], consultantPhone: null };
      const deps = makeDeps({ escalationNumbers: team });

      await sweepUnnotifiedEscalations(fakeDb(state), deps, deps.logger, NOW);

      expect(deps.sendText).toHaveBeenCalledTimes(1);
      expect((deps.sendText).mock.calls[0]?.[0]).toBe(team[0]);

      await vi.advanceTimersByTimeAsync(25_000);
      expect(deps.sendText).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(25_000);
      expect(deps.sendText).toHaveBeenCalledTimes(3);
      const texts = (deps.sendText).mock.calls.map((c) => c[1] as string);
      expect(new Set(texts).size).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('уже уведомлённые, свежее MIN_AGE и старше LOOKBACK строки не трогаются', async () => {
    const state: FakeState = {
      escalations: [
        unnotifiedRow({ id: 'esc-done', manager_notified_at: new Date(NOW - 60_000).toISOString() }),
        unnotifiedRow({ id: 'esc-fresh', created_at: new Date(NOW - 30_000).toISOString() }),
        unnotifiedRow({ id: 'esc-old', created_at: new Date(NOW - 3 * 24 * 60 * 60_000).toISOString() }),
      ],
      events: [],
      consultantPhone: null,
    };
    const deps = makeDeps({});

    const notified = await sweepUnnotifiedEscalations(fakeDb(state), deps, deps.logger, NOW);

    expect(notified).toBe(0);
    expect(deps.sendText).not.toHaveBeenCalled();
  });

  it('сбой отправки первому номеру → захват освобождён (ретрай следующим проходом)', async () => {
    const state: FakeState = { escalations: [unnotifiedRow()], events: [], consultantPhone: null };
    const deps = makeDeps({ sendFail: true });

    const notified = await sweepUnnotifiedEscalations(fakeDb(state), deps, deps.logger, NOW);

    expect(notified).toBe(0);
    expect(state.escalations[0]?.manager_notified_at).toBeNull(); // released — попробуем ещё раз
  });

  it('диалог без клиента → пропуск без падения и без захвата', async () => {
    const state: FakeState = { escalations: [unnotifiedRow()], events: [], consultantPhone: null };
    const deps = makeDeps({ client: null });

    const notified = await sweepUnnotifiedEscalations(fakeDb(state), deps, deps.logger, NOW);

    expect(notified).toBe(0);
    expect(deps.sendText).not.toHaveBeenCalled();
    expect(state.escalations[0]?.manager_notified_at).toBeNull();
  });
});
