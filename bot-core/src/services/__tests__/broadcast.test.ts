// OWNER: Модуль Instagram-рассылок — тесты сервиса. In-memory Supabase (несколько таблиц),
// инъекция времени/паузы. Проверяют: комплаентную выборку аудитории (окно 24ч, активный
// диалог, канал, фильтры), темп (последовательность + пауза), state machine получателей,
// «одна рассылка за раз», ответ→стоп (engaged/responded), окно закрылось, статистику.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createLogger } from '../../config/logger.js';
import type { BroadcastSender } from '../../domain/broadcast.js';
import { BroadcastBusyError, createBroadcastService } from '../broadcast.js';
import { createDryRunSender } from '../broadcastSender.js';

const NOW_MS = Date.parse('2026-06-16T12:00:00.000Z');
const HOUR = 3_600_000;
const iso = (ms: number): string => new Date(ms).toISOString();

/** Безопасная строковая проекция значения колонки (для сортировки/сравнения в моке). */
const cmp = (v: unknown): string => {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return String(v);
  return JSON.stringify(v);
};

type Row = Record<string, unknown>;
interface QueryResult {
  data: unknown;
  error: { message: string; code?: string } | null;
}

/** Дефолтные nullable-колонки, чтобы прочитанные строки имели стабильную форму. */
const TEMPLATES: Record<string, Row> = {
  broadcast_campaigns: {
    language: null,
    image_url: null,
    link_url: null,
    audience_filter: null,
    scheduled_at: null,
    started_at: null,
    completed_at: null,
    created_by: null,
  },
  broadcast_recipients: {
    error: null,
    channel_message_id: null,
    sent_at: null,
    read_at: null,
    responded_at: null,
  },
};

interface Fake {
  client: SupabaseClient;
  store: Record<string, Row[]>;
  setErrorMode(on: boolean): void;
}

/** Минимальный многотабличный in-memory Supabase с реальной фильтрацией нужных операторов. */
function createFakeSupabase(seed: Record<string, Row[]> = {}): Fake {
  const store: Record<string, Row[]> = {};
  for (const [t, rows] of Object.entries(seed)) store[t] = rows.map((r) => ({ ...r }));
  let seq = 0;
  let errorMode = false;
  const dbError = (): QueryResult => ({ data: null, error: { message: 'fake db error' } });

  const tableRows = (name: string): Row[] => {
    store[name] ??= [];
    return store[name];
  };

  function makeBuilder(name: string) {
    let op: 'select' | 'insert' | 'update' | 'upsert' = 'select';
    let values: Row | Row[] = {};
    let upsertOpts: { onConflict?: string; ignoreDuplicates?: boolean } = {};
    const filters: Array<(r: Row) => boolean> = [];
    let orderCol: string | null = null;
    let asc = true;
    let max: number | undefined;

    const buildRow = (base: Row): Row => {
      seq += 1;
      const ts = iso(1_700_000_000_000 + seq * 1000);
      const row: Row = { ...(TEMPLATES[name] ?? {}), ...base };
      if (row.id === undefined) row.id = `gen-${seq}`;
      if (row.created_at === undefined) row.created_at = ts;
      if (row.updated_at === undefined) row.updated_at = ts;
      return row;
    };

    const matched = (): Row[] => {
      let out = tableRows(name).filter((r) => filters.every((f) => f(r)));
      if (orderCol) {
        const col = orderCol;
        out = [...out].sort((a, b) => {
          const av = cmp(a[col]);
          const bv = cmp(b[col]);
          return asc ? av.localeCompare(bv) : bv.localeCompare(av);
        });
      }
      if (max !== undefined) out = out.slice(0, max);
      return out;
    };

    const execute = (): Row[] => {
      if (op === 'insert') {
        const arr = Array.isArray(values) ? values : [values];
        return arr.map((v) => {
          const row = buildRow(v);
          tableRows(name).push(row);
          return row;
        });
      }
      if (op === 'upsert') {
        const arr = Array.isArray(values) ? values : [values];
        const keys = (upsertOpts.onConflict ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        const out: Row[] = [];
        for (const v of arr) {
          const existing =
            keys.length > 0 ? tableRows(name).find((r) => keys.every((k) => r[k] === v[k])) : undefined;
          if (existing) {
            if (upsertOpts.ignoreDuplicates) continue;
            Object.assign(existing, v);
            out.push(existing);
            continue;
          }
          const row = buildRow(v);
          tableRows(name).push(row);
          out.push(row);
        }
        return out;
      }
      if (op === 'update') {
        const target = matched();
        for (const r of target) Object.assign(r, values);
        return target;
      }
      return matched();
    };

    const builder = {
      select() {
        return builder;
      },
      insert(v: Row | Row[]) {
        op = 'insert';
        values = v;
        return builder;
      },
      upsert(v: Row | Row[], opts?: { onConflict?: string; ignoreDuplicates?: boolean }) {
        op = 'upsert';
        values = v;
        upsertOpts = opts ?? {};
        return builder;
      },
      update(v: Row) {
        op = 'update';
        values = v;
        return builder;
      },
      eq(col: string, val: unknown) {
        filters.push((r) => r[col] === val);
        return builder;
      },
      is(col: string, val: unknown) {
        filters.push((r) => r[col] === val);
        return builder;
      },
      in(col: string, arr: unknown[]) {
        filters.push((r) => arr.includes(r[col]));
        return builder;
      },
      gt(col: string, val: unknown) {
        filters.push((r) => r[col] != null && cmp(r[col]).localeCompare(cmp(val)) > 0);
        return builder;
      },
      order(col: string, opts?: { ascending?: boolean }) {
        orderCol = col;
        asc = opts?.ascending !== false;
        return builder;
      },
      limit(n: number) {
        max = n;
        return builder;
      },
      single(): Promise<QueryResult> {
        if (errorMode) return Promise.resolve(dbError());
        const row = execute()[0];
        return Promise.resolve(
          row ? { data: row, error: null } : { data: null, error: { message: 'no rows' } },
        );
      },
      maybeSingle(): Promise<QueryResult> {
        if (errorMode) return Promise.resolve(dbError());
        return Promise.resolve({ data: execute()[0] ?? null, error: null });
      },
      then<R>(onFulfilled: (value: QueryResult) => R): Promise<R> {
        const result = errorMode ? dbError() : { data: execute(), error: null };
        return Promise.resolve(result).then(onFulfilled);
      },
    };
    return builder;
  }

  const client = { from: (name: string) => makeBuilder(name) } as unknown as SupabaseClient;
  return {
    client,
    store,
    setErrorMode: (on) => {
      errorMode = on;
    },
  };
}

// --- Сиды -------------------------------------------------------------------

const mkClient = (id: string, over: Row = {}): Row => ({
  id,
  channel: 'instagram',
  channel_user_id: `ig_${id}`,
  name: `name_${id}`,
  city: 'Алматы',
  created_at: iso(NOW_MS - 100 * HOUR),
  ...over,
});

const mkConv = (id: string, clientId: string, over: Row = {}): Row => ({
  id,
  client_id: clientId,
  channel: 'instagram',
  status: 'open',
  bot_enabled: true,
  created_at: iso(NOW_MS - 100 * HOUR),
  last_message_at: iso(NOW_MS - HOUR),
  ...over,
});

const mkMsg = (id: string, convId: string, over: Row = {}): Row => ({
  id,
  conversation_id: convId,
  sender: 'client',
  kind: 'text',
  text: 'hi',
  created_at: iso(NOW_MS - HOUR),
  ...over,
});

/** Полная матрица: C1 и C6 — комплаентны; C2 (окно), C3 (бот off), C4 (handed_off), C5 (канал) — нет. */
function fullSeed(): Record<string, Row[]> {
  return {
    clients: [
      mkClient('C1'),
      mkClient('C2'),
      mkClient('C3'),
      mkClient('C4'),
      mkClient('C5', { channel: 'baileys' }),
      mkClient('C6', { name: null, city: 'Астана' }),
    ],
    conversations: [
      mkConv('V1', 'C1'),
      mkConv('V2', 'C2'),
      mkConv('V3', 'C3', { bot_enabled: false }),
      mkConv('V4', 'C4', { status: 'handed_off' }),
      mkConv('V5', 'C5', { channel: 'baileys' }),
      mkConv('V6', 'C6'),
    ],
    messages: [
      mkMsg('M1', 'V1'),
      mkMsg('M2', 'V2', { created_at: iso(NOW_MS - 48 * HOUR) }), // окно закрыто
      mkMsg('M3', 'V3'),
      mkMsg('M4', 'V4'),
      mkMsg('M5', 'V5'),
      mkMsg('M6', 'V6'),
    ],
  };
}

function setup(seed: Record<string, Row[]> = fullSeed()) {
  const fake = createFakeSupabase(seed);
  const send = vi.fn().mockResolvedValue({ ok: true, channelMessageId: 'cmid' });
  const sender = { channel: 'instagram', send } as unknown as BroadcastSender;
  const sleep = vi.fn().mockResolvedValue(undefined);
  let nowMs = NOW_MS;
  const service = createBroadcastService({
    db: fake.client,
    sender,
    logger: createLogger({ sink: () => {} }),
    now: () => nowMs,
    sleep,
  });
  return {
    service,
    fake,
    store: fake.store,
    send,
    sleep,
    setNow: (ms: number) => {
      nowMs = ms;
    },
  };
}

async function makeCampaign(
  service: ReturnType<typeof setup>['service'],
  over: Partial<Parameters<typeof service.createCampaign>[0]> = {},
) {
  return service.createCampaign({ name: 'Акция', body: 'Здравствуйте! Новинки уже у нас.', ...over });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('BroadcastService — комплаентная выборка аудитории', () => {
  it('берёт только активные Instagram-диалоги с открытым окном 24ч (C1, C6)', async () => {
    const { service } = setup();
    const count = await service.countEligibleAudience('instagram', null);
    expect(count).toBe(2);
  });

  it('исключает закрытое окно, выключенного бота, handed_off и чужой канал', async () => {
    const { service, store } = setup();
    const campaign = await makeCampaign(service);
    await service.materializeRecipients(campaign.id);

    const queued = (store.broadcast_recipients ?? []).map((r) => r.client_id).sort();
    expect(queued).toEqual(['C1', 'C6']);
  });

  it('requireName исключает клиентов без имени (остаётся только C1)', async () => {
    const { service } = setup();
    const count = await service.countEligibleAudience('instagram', { requireName: true });
    expect(count).toBe(1);
  });

  it('фильтр по городам сужает аудиторию (Алматы → только C1)', async () => {
    const { service } = setup();
    const count = await service.countEligibleAudience('instagram', { cities: ['Алматы'] });
    expect(count).toBe(1);
  });

  it('materialize идемпотентен — повтор не плодит дубли', async () => {
    const { service, store } = setup();
    const campaign = await makeCampaign(service);
    await service.materializeRecipients(campaign.id);
    const second = await service.materializeRecipients(campaign.id);
    expect(second).toBe(2);
    expect(store.broadcast_recipients).toHaveLength(2);
  });
});

describe('BroadcastService.runCampaign — отправка и темп', () => {
  it('последовательно отправляет, помечает sent и completed; пауза между отправками', async () => {
    const { service, send, sleep, store } = setup();
    const campaign = await makeCampaign(service);

    const result = await service.runCampaign(campaign.id);

    expect(result.status).toBe('completed');
    expect(result.sent).toBe(2);
    expect(send).toHaveBeenCalledTimes(2);
    // Получатели в канале — channel_user_id, а не client_id.
    expect(send.mock.calls[0]?.[0]).toMatchObject({ to: 'ig_C1', channel: 'instagram' });
    // Пауза ровно между отправками (attempted - 1), с интервалом по умолчанию 180с.
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(180_000);

    const statuses = (store.broadcast_recipients ?? []).map((r) => r.status);
    expect(statuses).toEqual(['sent', 'sent']);
    expect(store.broadcast_campaigns?.[0]?.status).toBe('completed');
  });

  it('сбой отправки → получатель failed, кампания всё равно completed', async () => {
    const { service, send, store } = setup();
    send.mockResolvedValue({ ok: false, error: 'network down' });
    const campaign = await makeCampaign(service);

    const result = await service.runCampaign(campaign.id);

    expect(result.status).toBe('completed');
    expect(result.failed).toBe(2);
    expect(result.sent).toBe(0);
    const statuses = (store.broadcast_recipients ?? []).map((r) => r.status);
    expect(statuses).toEqual(['failed', 'failed']);
  });

  it('кастомный интервал отправки соблюдается', async () => {
    const { service, sleep } = setup();
    const campaign = await makeCampaign(service, { sendIntervalSeconds: 300 });
    await service.runCampaign(campaign.id);
    expect(sleep).toHaveBeenCalledWith(300_000);
  });
});

describe('BroadcastService.runCampaign — комплаенс и ответ→стоп', () => {
  it('клиент написал после постановки в очередь → skipped (engaged), без отправки', async () => {
    const seed = {
      clients: [mkClient('C1')],
      conversations: [mkConv('V1', 'C1')],
      messages: [mkMsg('M1', 'V1')],
    };
    const { service, send, store, setNow } = setup(seed);
    const campaign = await makeCampaign(service);
    await service.materializeRecipients(campaign.id); // queued_at = NOW

    // Клиент пишет сам уже после постановки в очередь; время «сейчас» сдвигаем вперёд.
    (store.messages ??= []).push(mkMsg('M2', 'V1', { created_at: iso(NOW_MS + 60_000) }));
    setNow(NOW_MS + 5 * 60_000);

    const result = await service.runCampaign(campaign.id);

    expect(send).not.toHaveBeenCalled();
    expect(result.skipped).toBe(1);
    expect(store.broadcast_recipients?.[0]).toMatchObject({ status: 'skipped', error: 'engaged' });
  });

  it('окно закрылось к моменту отправки → skipped (window_closed)', async () => {
    const seed = {
      clients: [mkClient('C1')],
      conversations: [mkConv('V1', 'C1')],
      messages: [mkMsg('M1', 'V1')],
    };
    const { service, send, store, setNow } = setup(seed);
    const campaign = await makeCampaign(service);
    await service.materializeRecipients(campaign.id);

    setNow(NOW_MS + 25 * HOUR); // последнее сообщение клиента теперь старше 24ч

    const result = await service.runCampaign(campaign.id);

    expect(send).not.toHaveBeenCalled();
    expect(result.skipped).toBe(1);
    expect(store.broadcast_recipients?.[0]).toMatchObject({ status: 'skipped', error: 'window_closed' });
  });

  it('одна рассылка за раз: при активной sending по каналу → BroadcastBusyError', async () => {
    const seed = fullSeed();
    seed.broadcast_campaigns = [{ id: 'OTHER', channel: 'instagram', status: 'sending' }];
    const { service } = setup(seed);
    const campaign = await makeCampaign(service);

    await expect(service.runCampaign(campaign.id)).rejects.toBeInstanceOf(BroadcastBusyError);
  });

  it('re-entry той же кампании во время выполнения → BroadcastBusyError (без двойной отправки)', async () => {
    const seed = {
      clients: [mkClient('C1'), mkClient('C2')],
      conversations: [mkConv('V1', 'C1'), mkConv('V2', 'C2')],
      messages: [mkMsg('M1', 'V1'), mkMsg('M2', 'V2')],
    };
    const { service, sleep } = setup(seed);
    const campaign = await makeCampaign(service);

    // Заморозим первый прогон на паузе между отправками, чтобы повторный запуск пришёлся «в полёте».
    let release!: () => void;
    let sleepReached!: () => void;
    const atSleep = new Promise<void>((r) => (sleepReached = r));
    sleep.mockImplementation(() => {
      sleepReached();
      return new Promise<void>((r) => (release = r));
    });

    const first = service.runCampaign(campaign.id);
    await atSleep; // первый прогон точно «в полёте» на паузе

    await expect(service.runCampaign(campaign.id)).rejects.toBeInstanceOf(BroadcastBusyError);

    release(); // дать первому завершиться
    await first;
  });

  it('resume: зависший в sending получатель возвращается в очередь и отправляется', async () => {
    const seed = {
      clients: [mkClient('C1')],
      conversations: [mkConv('V1', 'C1')],
      messages: [mkMsg('M1', 'V1')],
      broadcast_campaigns: [
        { id: 'CMP', name: 'A', channel: 'instagram', body: 'hi', status: 'sending', send_interval_seconds: 180 },
      ],
      // Краш прошлого прогона оставил получателя в sending — resume должен его вернуть и отправить.
      broadcast_recipients: [
        {
          id: 'r1',
          campaign_id: 'CMP',
          client_id: 'C1',
          conversation_id: 'V1',
          status: 'sending',
          queued_at: iso(NOW_MS - HOUR),
        },
      ],
    };
    const { service, send, store } = setup(seed);

    const result = await service.runCampaign('CMP');

    expect(send).toHaveBeenCalledTimes(1); // зависший переотправлен, не потерян
    expect(result.sent).toBe(1);
    expect(store.broadcast_recipients?.[0]?.status).toBe('sent');
  });

  it('атомарный захват: уже не-queued получатель (забран параллельно) не отправляется повторно', async () => {
    const seed = {
      clients: [mkClient('C1'), mkClient('C2')],
      conversations: [mkConv('V1', 'C1'), mkConv('V2', 'C2')],
      messages: [mkMsg('M1', 'V1'), mkMsg('M2', 'V2')],
    };
    const { service, send, store, sleep } = setup(seed);
    const campaign = await makeCampaign(service);
    await service.materializeRecipients(campaign.id);

    // Симуляция параллельного инстанса: пока идёт пауза перед 2-й отправкой, «другой» цикл
    // забирает оставшегося queued-получателя (status → sent). Наш атомарный claim (WHERE
    // status='queued') не должен его переотправить.
    sleep.mockImplementation(() => {
      for (const r of store.broadcast_recipients ?? []) {
        if (r.status === 'queued') r.status = 'sent'; // «забран» параллельно
      }
      return Promise.resolve();
    });

    const result = await service.runCampaign(campaign.id);

    expect(send).toHaveBeenCalledTimes(1); // отправлен только первый; второй уже забран
    expect(result.attempted).toBe(1);
  });
});

describe('BroadcastService — статистика и ответы', () => {
  it('getStats считает по статусам и долю ответивших', async () => {
    const seed: Record<string, Row[]> = {
      broadcast_recipients: [
        { id: 'r1', campaign_id: 'CMP', status: 'sent' },
        { id: 'r2', campaign_id: 'CMP', status: 'sent' },
        { id: 'r3', campaign_id: 'CMP', status: 'read' },
        { id: 'r4', campaign_id: 'CMP', status: 'responded' },
        { id: 'r5', campaign_id: 'CMP', status: 'failed' },
        { id: 'r6', campaign_id: 'CMP', status: 'skipped' },
        { id: 'r7', campaign_id: 'CMP', status: 'queued' },
        { id: 'r8', campaign_id: 'OTHER', status: 'sent' },
      ],
    };
    const { service } = setup(seed);

    const stats = await service.getStats('CMP');

    expect(stats.total).toBe(7);
    expect(stats.sent).toBe(2);
    expect(stats.read).toBe(1);
    expect(stats.responded).toBe(1);
    expect(stats.failed).toBe(1);
    expect(stats.skipped).toBe(1);
    expect(stats.queued).toBe(1);
    // received = sent(2)+read(1)+responded(1)=4 → responseRate 0.25
    expect(stats.responseRate).toBeCloseTo(0.25, 5);
  });

  it('reconcileResponses помечает ответивших после получения (sent → responded)', async () => {
    const seed: Record<string, Row[]> = {
      conversations: [mkConv('V1', 'C1')],
      messages: [mkMsg('M1', 'V1', { created_at: iso(NOW_MS - HOUR) })], // ответ после sent
      broadcast_recipients: [
        {
          id: 'r1',
          campaign_id: 'CMP',
          client_id: 'C1',
          conversation_id: 'V1',
          status: 'sent',
          sent_at: iso(NOW_MS - 2 * HOUR),
        },
      ],
    };
    const { service, store } = setup(seed);

    const responded = await service.reconcileResponses('CMP');

    expect(responded).toBe(1);
    expect(store.broadcast_recipients?.[0]).toMatchObject({ status: 'responded' });
  });
});

describe('BroadcastService — создание и отмена', () => {
  it('createCampaign: интервал меньше минимального → ошибка', async () => {
    const { service } = setup();
    await expect(makeCampaign(service, { sendIntervalSeconds: 30 })).rejects.toThrow(/интервал/);
  });

  it('createCampaign: пустой текст → ошибка', async () => {
    const { service } = setup();
    await expect(makeCampaign(service, { body: '   ' })).rejects.toThrow(/текст/);
  });

  it('createCampaign: по умолчанию канал instagram и статус draft', async () => {
    const { service } = setup();
    const campaign = await makeCampaign(service);
    expect(campaign.channel).toBe('instagram');
    expect(campaign.status).toBe('draft');
    expect(campaign.sendIntervalSeconds).toBe(180);
  });

  it('cancelCampaign: черновик → cancelled; запущенную нельзя', async () => {
    const { service, store } = setup();
    const campaign = await makeCampaign(service);
    await service.cancelCampaign(campaign.id);
    expect(store.broadcast_campaigns?.[0]?.status).toBe('cancelled');

    store.broadcast_campaigns![0]!.status = 'sending';
    await expect(service.cancelCampaign(campaign.id)).rejects.toThrow(/до старта/);
  });
});

describe('createDryRunSender', () => {
  it('возвращает ok и channelMessageId, не шлёт в сеть', async () => {
    const sender = createDryRunSender({ logger: createLogger({ sink: () => {} }) });
    const result = await sender.send({ to: 'ig_1', channel: 'instagram', body: 'привет' });
    expect(result.ok).toBe(true);
    expect(result.channelMessageId).toContain('dryrun-ig_1');
    expect(sender.channel).toBe('instagram');
  });
});
