// OWNER: ACT (вкл/выкл бота) — тесты автопаузы при вмешательстве живого менеджера
// (core/managerPause.ts): расчёт «10:00 следующего дня» по таймзоне, идемпотентная установка паузы
// (не продлевать повтором), поиск диалога по каналу без создания и страховка от самопаузы по тексту.

import { describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  computeManagerResumeAt,
  pauseForManagerReply,
  findConversationByChannelUser,
  handleManagerIntervention,
} from '../managerPause.js';

const CONV_ID = '11111111-1111-1111-1111-111111111111';
const CLIENT_ID = 'aaaa1111-1111-1111-1111-111111111111';
const noopLog = { info: () => {}, warn: () => {}, error: () => {} };

type Row = Record<string, unknown>;

interface Seed {
  conversations?: Row[];
  clients?: Row[];
  messages?: Row[];
}

/** In-memory Supabase c реальной фильтрацией цепочек (расширение фейка из reactivation.test.ts). */
function makeFakeDb(seed: Seed = {}) {
  const tables: Record<string, Row[]> = {
    conversations: seed.conversations ?? [],
    clients: seed.clients ?? [],
    messages: seed.messages ?? [],
    events: [],
  };

  function from(table: string) {
    const rows = tables[table] ?? [];
    let op: 'select' | 'update' | 'insert' = 'select';
    let values: Row = {};
    const filters: Array<(r: Row) => boolean> = [];
    let max: number | undefined;
    let orderCol: string | undefined;
    let orderAsc = true;

    const exec = (): Row[] => {
      if (op === 'insert') {
        rows.push(values);
        return [values];
      }
      let matched = rows.filter((r) => filters.every((f) => f(r)));
      if (op === 'update') {
        for (const r of matched) Object.assign(r, values);
        return matched;
      }
      if (orderCol) {
        const col = orderCol;
        matched = [...matched].sort((a, b) => {
          const av = String(a[col] ?? '');
          const bv = String(b[col] ?? '');
          return orderAsc ? av.localeCompare(bv) : bv.localeCompare(av);
        });
      }
      return max === undefined ? matched : matched.slice(0, max);
    };

    const builder: Record<string, unknown> = {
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
      in: (col: string, arr: unknown[]) => {
        filters.push((r) => arr.includes(r[col]));
        return builder;
      },
      gte: (col: string, val: string) => {
        filters.push((r) => typeof r[col] === 'string' && (r[col] as string) >= val);
        return builder;
      },
      order: (col: string, opts?: { ascending?: boolean }) => {
        orderCol = col;
        orderAsc = opts?.ascending ?? true;
        return builder;
      },
      limit: (n: number) => {
        max = n;
        return builder;
      },
      maybeSingle: () => Promise.resolve({ data: exec()[0] ?? null, error: null }),
      then: <R>(onFulfilled: (v: { data: Row[] | null; error: null }) => R) =>
        Promise.resolve({ data: exec(), error: null }).then(onFulfilled),
    };
    return builder;
  }

  return { client: { from } as unknown as SupabaseClient, tables };
}

describe('computeManagerResumeAt — 10:00 следующего дня по таймзоне', () => {
  it('Almaty (UTC+5), 14:32 местного → 10:00 следующего дня = 05:00 UTC', () => {
    // 2026-07-09 14:32 Almaty = 2026-07-09T09:32:00Z
    const now = Date.parse('2026-07-09T09:32:00.000Z');
    const iso = computeManagerResumeAt(now, 'Asia/Almaty', 10);
    expect(iso).toBe('2026-07-10T05:00:00.000Z'); // 2026-07-10 10:00 Almaty
  });

  it('ночной кейс: 02:00 местного → 10:00 СЛЕДУЮЩЕГО календарного дня (буквально по правилу)', () => {
    // 2026-07-10 02:00 Almaty = 2026-07-09T21:00:00Z
    const now = Date.parse('2026-07-09T21:00:00.000Z');
    const iso = computeManagerResumeAt(now, 'Asia/Almaty', 10);
    expect(iso).toBe('2026-07-11T05:00:00.000Z'); // 2026-07-11 10:00 Almaty
  });

  it('переход через месяц: 31 июля местного → 1 августа 10:00', () => {
    // 2026-07-31 12:00 Almaty = 2026-07-31T07:00:00Z
    const now = Date.parse('2026-07-31T07:00:00.000Z');
    const iso = computeManagerResumeAt(now, 'Asia/Almaty', 10);
    expect(iso).toBe('2026-08-01T05:00:00.000Z');
  });

  it('настраиваемый час автоснятия (9:00) уважается', () => {
    const now = Date.parse('2026-07-09T09:32:00.000Z');
    const iso = computeManagerResumeAt(now, 'Asia/Almaty', 9);
    expect(iso).toBe('2026-07-10T04:00:00.000Z'); // 09:00 Almaty
  });

  it('другая таймзона (UTC): 10:00 следующего дня = 10:00 UTC', () => {
    const now = Date.parse('2026-07-09T14:32:00.000Z');
    const iso = computeManagerResumeAt(now, 'UTC', 10);
    expect(iso).toBe('2026-07-10T10:00:00.000Z');
  });
});

describe('pauseForManagerReply — установка паузы', () => {
  it('бот включён → пауза (bot_enabled=false, метка = resumeAt), событие записано', async () => {
    const { client, tables } = makeFakeDb({
      conversations: [{ id: CONV_ID, bot_enabled: true, bot_enabled_at: null, bot_reactivate_at: null }],
    });
    const res = await pauseForManagerReply(client, CONV_ID, '2026-07-10T05:00:00.000Z', noopLog);
    expect(res).toEqual({ paused: true, alreadyPaused: false });
    const conv = tables.conversations?.[0] as Row;
    expect(conv.bot_enabled).toBe(false);
    expect(conv.bot_reactivate_at).toBe('2026-07-10T05:00:00.000Z');
    expect(conv.bot_enabled_at).toBeNull(); // watermark прошлого включения НЕ трогаем
    expect(tables.events).toHaveLength(1);
    expect(tables.events?.[0]).toMatchObject({
      type: 'bot_disabled',
      payload_json: { source: 'manager_intervention', resumeAt: '2026-07-10T05:00:00.000Z' },
    });
  });

  it('бот уже выключен → НЕ трогаем метку (граничный случай: повтор не продлевает)', async () => {
    const { client, tables } = makeFakeDb({
      conversations: [
        { id: CONV_ID, bot_enabled: false, bot_enabled_at: null, bot_reactivate_at: '2026-07-10T05:00:00.000Z' },
      ],
    });
    const res = await pauseForManagerReply(client, CONV_ID, '2026-07-11T05:00:00.000Z', noopLog);
    expect(res).toEqual({ paused: true, alreadyPaused: true });
    const conv = tables.conversations?.[0] as Row;
    expect(conv.bot_reactivate_at).toBe('2026-07-10T05:00:00.000Z'); // исходная метка сохранена
    expect(tables.events).toHaveLength(0);
  });

  it('диалог не найден → пауза не поставлена', async () => {
    const { client } = makeFakeDb({ conversations: [] });
    const res = await pauseForManagerReply(client, CONV_ID, '2026-07-10T05:00:00.000Z', noopLog);
    expect(res).toEqual({ paused: false, alreadyPaused: false });
  });
});

describe('findConversationByChannelUser — read-only поиск', () => {
  it('находит новейший диалог клиента по (канал, id)', async () => {
    const { client } = makeFakeDb({
      clients: [{ id: CLIENT_ID, channel: 'instagram', channel_user_id: 'igsid-1' }],
      conversations: [
        { id: 'old-conv', client_id: CLIENT_ID, bot_enabled: true, created_at: '2026-06-01T00:00:00Z' },
        { id: CONV_ID, client_id: CLIENT_ID, bot_enabled: true, created_at: '2026-07-01T00:00:00Z' },
      ],
    });
    const res = await findConversationByChannelUser(client, 'instagram', 'igsid-1', noopLog);
    expect(res).toEqual({ conversationId: CONV_ID, botEnabled: true });
  });

  it('нет клиента → null (исходящее не порождает диалог)', async () => {
    const { client, tables } = makeFakeDb({ clients: [], conversations: [] });
    const res = await findConversationByChannelUser(client, 'instagram', 'stranger', noopLog);
    expect(res).toBeNull();
    expect(tables.clients).toHaveLength(0); // ничего не создали
    expect(tables.conversations).toHaveLength(0);
  });
});

describe('handleManagerIntervention — косвенный путь', () => {
  const NOW = Date.parse('2026-07-09T09:32:00.000Z'); // 14:32 Almaty

  function seededDb(convOverrides: Row = {}, messages: Row[] = []) {
    return makeFakeDb({
      clients: [{ id: CLIENT_ID, channel: 'instagram', channel_user_id: 'igsid-1' }],
      conversations: [
        {
          id: CONV_ID,
          client_id: CLIENT_ID,
          bot_enabled: true,
          bot_enabled_at: null,
          bot_reactivate_at: null,
          created_at: '2026-07-01T00:00:00Z',
          ...convOverrides,
        },
      ],
      messages,
    });
  }

  it('менеджер написал (текст не совпадает со свежим исходящим) → пауза до 10:00 следующего дня', async () => {
    const { client, tables } = seededDb();
    const res = await handleManagerIntervention(
      client,
      { channel: 'instagram', channelUserId: 'igsid-1', text: 'Здравствуйте, это менеджер', nowMs: NOW, timeZone: 'Asia/Almaty', resumeHour: 10 },
      noopLog,
    );
    expect(res).toEqual({ matched: true, paused: true, alreadyPaused: false });
    const conv = tables.conversations?.[0] as Row;
    expect(conv.bot_enabled).toBe(false);
    expect(conv.bot_reactivate_at).toBe('2026-07-10T05:00:00.000Z');
  });

  it('текст совпал со свежим исходящим бота → это наше эхо, паузу НЕ ставим (страховка)', async () => {
    const echoText = 'Подобрали для вас тонометр Omron';
    const { client, tables } = seededDb({}, [
      { conversation_id: CONV_ID, sender: 'bot', text: echoText, created_at: new Date(NOW - 5_000).toISOString() },
    ]);
    const res = await handleManagerIntervention(
      client,
      { channel: 'instagram', channelUserId: 'igsid-1', text: echoText, nowMs: NOW, timeZone: 'Asia/Almaty', resumeHour: 10 },
      noopLog,
    );
    expect(res).toEqual({ matched: true, paused: false, alreadyPaused: false });
    expect((tables.conversations?.[0] as Row).bot_enabled).toBe(true); // бот НЕ заглушён на своё сообщение
  });

  it('диалога нет → matched=false (исходящее к не-клиенту бота)', async () => {
    const { client } = seededDb();
    const res = await handleManagerIntervention(
      client,
      { channel: 'instagram', channelUserId: 'other-igsid', text: 'привет', nowMs: NOW, timeZone: 'Asia/Almaty', resumeHour: 10 },
      noopLog,
    );
    expect(res.matched).toBe(false);
    expect(res.paused).toBe(false);
  });

  it('бот уже на паузе → alreadyPaused, метку не трогаем (повтор менеджера не продлевает)', async () => {
    const { client, tables } = seededDb({ bot_enabled: false, bot_reactivate_at: '2026-07-10T05:00:00.000Z' });
    const res = await handleManagerIntervention(
      client,
      { channel: 'instagram', channelUserId: 'igsid-1', text: 'ещё сообщение менеджера', nowMs: Date.parse('2026-07-09T15:00:00.000Z'), timeZone: 'Asia/Almaty', resumeHour: 10 },
      noopLog,
    );
    expect(res).toEqual({ matched: true, paused: true, alreadyPaused: true });
    expect((tables.conversations?.[0] as Row).bot_reactivate_at).toBe('2026-07-10T05:00:00.000Z');
  });

  it('медиа менеджера (без текста) → пауза (бот медиа не шлёт — это человек)', async () => {
    const { client, tables } = seededDb();
    const res = await handleManagerIntervention(
      client,
      { channel: 'instagram', channelUserId: 'igsid-1', nowMs: NOW, timeZone: 'Asia/Almaty', resumeHour: 10 },
      noopLog,
    );
    expect(res.paused).toBe(true);
    expect((tables.conversations?.[0] as Row).bot_enabled).toBe(false);
  });
});
