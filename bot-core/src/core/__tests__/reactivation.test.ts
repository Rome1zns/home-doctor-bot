// OWNER: ACT (вкл/выкл бота) — тесты автовключения после эскалации (core/reactivation.ts).
// In-memory мульти-табличный fake Supabase (conversations/escalations/events) с реальной
// фильтрацией: проверяем атомарность включения (guard по метке), закрытие активной эскалации,
// watermark = метке автовключения и фоновый sweep.

import { describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import { autoReactivateIfDue, sweepDueReactivations } from '../reactivation.js';

const CONV_ID = '11111111-1111-1111-1111-111111111111';
const OTHER_CONV_ID = '22222222-2222-2222-2222-222222222222';
const THIRD_CONV_ID = '33333333-3333-3333-3333-333333333333';

const NOW_MS = Date.parse('2026-07-02T12:00:00.000Z');
const PAST_ISO = '2026-07-01T10:00:00.000Z'; // метка истекла (сутки+ назад относительно NOW_MS)
const FUTURE_ISO = '2026-07-03T10:00:00.000Z'; // метка ещё в будущем

interface ConvRow {
  id: string;
  bot_enabled: boolean;
  bot_enabled_at: string | null;
  bot_reactivate_at: string | null;
}

interface EscRow {
  id: string;
  conversation_id: string;
  resolved_at: string | null;
}

type Row = Record<string, unknown>;

/** Минимальный in-memory Supabase c таблицами и реальной фильтрацией цепочек запроса. */
function makeFakeDb(
  seed: { conversations?: ConvRow[]; escalations?: EscRow[] } = {},
  opts: { failUpdateOn?: string[] } = {},
) {
  const failUpdateOn = new Set(opts.failUpdateOn ?? []);
  const tables: Record<string, Row[]> = {
    conversations: (seed.conversations ?? []) as unknown as Row[],
    escalations: (seed.escalations ?? []) as unknown as Row[],
    events: [],
  };

  function from(table: string) {
    const rows = tables[table] ?? [];
    let op: 'select' | 'update' | 'insert' = 'select';
    let values: Row = {};
    const filters: Array<(r: Row) => boolean> = [];
    let max: number | undefined;

    const exec = (): Row[] => {
      if (op === 'insert') {
        rows.push(values);
        return [values];
      }
      const matched = rows.filter((r) => filters.every((f) => f(r)));
      if (op === 'update') {
        for (const r of matched) Object.assign(r, values);
        return matched;
      }
      return max === undefined ? matched : matched.slice(0, max);
    };

    const builder = {
      select: () => builder,
      update: (v: Row) => {
        op = 'update';
        values = v;
        return builder;
      },
      insert: (v: Row) => {
        op = 'insert';
        values = v;
        return builder;
      },
      eq: (col: string, val: unknown) => {
        filters.push((r) => r[col] === val);
        return builder;
      },
      is: (col: string, val: unknown) => {
        filters.push((r) => r[col] === val);
        return builder;
      },
      not: (col: string, _operator: string, val: unknown) => {
        filters.push((r) => r[col] !== val);
        return builder;
      },
      lte: (col: string, val: string) => {
        filters.push((r) => typeof r[col] === 'string' && r[col] <= val);
        return builder;
      },
      limit: (n: number) => {
        max = n;
        return builder;
      },
      maybeSingle: () => Promise.resolve({ data: exec()[0] ?? null, error: null }),
      then: <R>(onFulfilled: (v: { data: Row[] | null; error: { message: string } | null }) => R) => {
        if (op === 'update' && failUpdateOn.has(table)) {
          return Promise.resolve({ data: null, error: { message: 'fake db error' } }).then(onFulfilled);
        }
        return Promise.resolve({ data: exec(), error: null }).then(onFulfilled);
      },
    };
    return builder;
  }

  return { client: { from } as unknown as SupabaseClient, tables };
}

const noopLog = { info: () => {}, warn: () => {}, error: () => {} };

function pausedConv(id: string, reactivateAt: string | null): ConvRow {
  return { id, bot_enabled: false, bot_enabled_at: '2026-06-30T00:00:00.000Z', bot_reactivate_at: reactivateAt };
}

describe('autoReactivateIfDue — атомарное снятие истёкшей паузы', () => {
  it('истёкшая пауза → бот включён, watermark = метке, метка снята, эскалация закрыта, событие записано', async () => {
    const { client, tables } = makeFakeDb({
      conversations: [pausedConv(CONV_ID, PAST_ISO)],
      escalations: [{ id: 'esc-1', conversation_id: CONV_ID, resolved_at: null }],
    });

    const res = await autoReactivateIfDue(client, CONV_ID, NOW_MS, noopLog);

    expect(res).toEqual({ botEnabled: true, watermark: PAST_ISO, reactivatedNow: true });
    const conv = tables.conversations?.[0] as unknown as ConvRow;
    expect(conv.bot_enabled).toBe(true);
    expect(conv.bot_enabled_at).toBe(PAST_ISO); // watermark: не «догоняем» сообщения паузы
    expect(conv.bot_reactivate_at).toBeNull();
    // Активная эскалация закрыта → следующая передача создаст новую строку и снова уведомит.
    expect((tables.escalations?.[0] as unknown as EscRow).resolved_at).toBe(
      new Date(NOW_MS).toISOString(),
    );
    // Воронка CRM: событие включения с источником-автоматом.
    expect(tables.events).toHaveLength(1);
    expect(tables.events?.[0]).toMatchObject({
      conversation_id: CONV_ID,
      type: 'bot_enabled',
      payload_json: { source: 'auto_reactivation', dueAt: PAST_ISO },
    });
  });

  it('пауза ещё не истекла → бот остаётся выключен, ничего не изменено', async () => {
    const { client, tables } = makeFakeDb({
      conversations: [pausedConv(CONV_ID, FUTURE_ISO)],
      escalations: [{ id: 'esc-1', conversation_id: CONV_ID, resolved_at: null }],
    });

    const res = await autoReactivateIfDue(client, CONV_ID, NOW_MS, noopLog);

    expect(res.botEnabled).toBe(false);
    const conv = tables.conversations?.[0] as unknown as ConvRow;
    expect(conv.bot_enabled).toBe(false);
    expect(conv.bot_reactivate_at).toBe(FUTURE_ISO); // метка не потеряна
    expect((tables.escalations?.[0] as unknown as EscRow).resolved_at).toBeNull();
    expect(tables.events).toHaveLength(0);
  });

  it('метки нет (обычное ручное выключение) → пауза бессрочная, автовключения нет', async () => {
    const { client, tables } = makeFakeDb({ conversations: [pausedConv(CONV_ID, null)] });

    expect((await autoReactivateIfDue(client, CONV_ID, NOW_MS, noopLog)).botEnabled).toBe(false);
    expect((tables.conversations?.[0] as unknown as ConvRow).bot_enabled).toBe(false);
  });

  it('бот уже включён (параллельный вызов успел) → botEnabled=true с фактическим watermark, без дублей', async () => {
    const { client, tables } = makeFakeDb({
      conversations: [{ id: CONV_ID, bot_enabled: true, bot_enabled_at: PAST_ISO, bot_reactivate_at: null }],
    });

    const res = await autoReactivateIfDue(client, CONV_ID, NOW_MS, noopLog);

    // Гейт не должен глушить живое сообщение: бот фактически включён.
    expect(res).toEqual({ botEnabled: true, watermark: PAST_ISO, reactivatedNow: false });
    expect(tables.events).toHaveLength(0); // включал не этот вызов — событий/эскалаций не трогаем
  });

  it('гонка (гейт + sweep): включает ровно один вызов, второй видит уже включённого бота', async () => {
    const { client, tables } = makeFakeDb({ conversations: [pausedConv(CONV_ID, PAST_ISO)] });

    const first = await autoReactivateIfDue(client, CONV_ID, NOW_MS, noopLog);
    const second = await autoReactivateIfDue(client, CONV_ID, NOW_MS, noopLog);

    expect(first).toEqual({ botEnabled: true, watermark: PAST_ISO, reactivatedNow: true });
    // Проигравший не «молчит»: honestly сообщает, что бот включён (сообщение будет обработано).
    expect(second).toEqual({ botEnabled: true, watermark: PAST_ISO, reactivatedNow: false });
    expect(tables.events).toHaveLength(1); // без двойных событий
  });

  it('сбой закрытия эскалации → включение ОТЛОЖЕНО (метка цела, sweep повторит)', async () => {
    const { client, tables } = makeFakeDb(
      {
        conversations: [pausedConv(CONV_ID, PAST_ISO)],
        escalations: [{ id: 'esc-1', conversation_id: CONV_ID, resolved_at: null }],
      },
      { failUpdateOn: ['escalations'] },
    );

    const res = await autoReactivateIfDue(client, CONV_ID, NOW_MS, noopLog);

    // Иначе открытая «уведомлённая» эскалация проглотила бы уведомление следующей передачи.
    expect(res.botEnabled).toBe(false);
    const conv = tables.conversations?.[0] as unknown as ConvRow;
    expect(conv.bot_enabled).toBe(false);
    expect(conv.bot_reactivate_at).toBe(PAST_ISO); // метка не потеряна — ретрай возможен
    expect(tables.events).toHaveLength(0);
  });

  it('невалидная метка → fail-safe: молчим, запись не тронута', async () => {
    const { client, tables } = makeFakeDb({ conversations: [pausedConv(CONV_ID, 'мусор')] });

    expect((await autoReactivateIfDue(client, CONV_ID, NOW_MS, noopLog)).botEnabled).toBe(false);
    expect((tables.conversations?.[0] as unknown as ConvRow).bot_enabled).toBe(false);
  });

  it('сбой БД (from бросает) → «пауза продолжается», не пробрасывает наружу', async () => {
    const broken = {
      from: () => {
        throw new Error('db down');
      },
    } as unknown as SupabaseClient;

    await expect(autoReactivateIfDue(broken, CONV_ID, NOW_MS, noopLog)).resolves.toEqual({
      botEnabled: false,
      watermark: null,
      reactivatedNow: false,
    });
  });
});

describe('sweepDueReactivations — фоновое снятие пауз без сообщения клиента', () => {
  it('включает только диалоги с истёкшей меткой; будущие и включённые не трогает', async () => {
    const { client, tables } = makeFakeDb({
      conversations: [
        pausedConv(CONV_ID, PAST_ISO), // истекла → включить
        pausedConv(OTHER_CONV_ID, FUTURE_ISO), // ещё идёт → не трогать
        { id: THIRD_CONV_ID, bot_enabled: true, bot_enabled_at: null, bot_reactivate_at: null }, // включён
      ],
    });

    const reactivated = await sweepDueReactivations(client, NOW_MS, noopLog);

    expect(reactivated).toBe(1);
    const rows = tables.conversations as unknown as ConvRow[];
    expect(rows[0]?.bot_enabled).toBe(true);
    expect(rows[0]?.bot_reactivate_at).toBeNull();
    expect(rows[1]?.bot_enabled).toBe(false);
    expect(rows[1]?.bot_reactivate_at).toBe(FUTURE_ISO);
    expect(rows[2]?.bot_enabled).toBe(true);
  });

  it('нет диалогов на паузе → 0, без побочных эффектов', async () => {
    const { client, tables } = makeFakeDb();

    expect(await sweepDueReactivations(client, NOW_MS, noopLog)).toBe(0);
    expect(tables.events).toHaveLength(0);
  });

  it('сбой БД → 0, не пробрасывает наружу', async () => {
    const broken = {
      from: () => {
        throw new Error('db down');
      },
    } as unknown as SupabaseClient;

    await expect(sweepDueReactivations(broken, NOW_MS, noopLog)).resolves.toBe(0);
  });
});
