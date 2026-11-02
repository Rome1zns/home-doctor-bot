// OWNER: Модуль Instagram-рассылок — сервис (реализация порта BroadcastService).
//
// BroadcastService — владелец комплаенс-логики и темпа рассылки:
//   • Аудитория: только клиенты канала с ОТКРЫТЫМ окном (последнее ВХОДЯЩЕЕ сообщение клиента
//     не старше windowHours; для Instagram = 24ч — единственный легальный сценарий). Диалог
//     должен быть активным (status='open', bot_enabled=true) и не вестись менеджером.
//   • Темп: последовательная отправка с паузой sendIntervalSeconds (≥60, по умолчанию 180);
//     «одна активная рассылка за раз» (защита аккаунта от спам-паттерна).
//   • Перед каждой отправкой — ПОВТОРНАЯ проверка комплаенса (окно могло закрыться; клиент мог
//     написать сам — тогда не вторгаемся в живой диалог, помечаем skipped).
//   • Ответ клиента после получения обрабатывает обычный конвейер (бот включён, отвечает,
//     сообщения сохраняются); здесь — лишь reconcileResponses: пометить responded для статистики
//     и исключения из следующих циклов. Оркестратор НЕ трогаем.
//
// Конвенции зеркалят services/escalation.ts / services/conversation.ts: нетипизированный клиент
// Supabase → DbResult<T> через runQuery, snake_case-строки + map в домен. Время/пауза
// инъектируются (now/sleep) для детерминированных тестов.

import type { SupabaseClient } from '@supabase/supabase-js';
import type { Logger } from '../config/logger.js';
import type { Channel, IsoDateString, Uuid } from '../domain/index.js';
import type {
  BroadcastAudienceFilter,
  BroadcastCampaign,
  BroadcastCampaignStatus,
  BroadcastSender,
  BroadcastSendResult,
  BroadcastService,
  BroadcastType,
  CampaignStats,
  CreateCampaignInput,
  RunCampaignResult,
} from '../domain/broadcast.js';

export interface BroadcastServiceDeps {
  db: SupabaseClient;
  /** Отправитель (dry-run сейчас, живой Instagram позже). */
  sender: BroadcastSender;
  logger: Logger;
  /** Текущее время в мс (DI для тестов). По умолчанию Date.now. */
  now?: () => number;
  /** Пауза между отправками (DI для тестов). По умолчанию setTimeout. */
  sleep?: (ms: number) => Promise<void>;
}

/** Бросается, когда уже идёт другая рассылка по тому же каналу (одна за раз). */
export class BroadcastBusyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BroadcastBusyError';
  }
}

const CAMPAIGNS_TABLE = 'broadcast_campaigns';
const RECIPIENTS_TABLE = 'broadcast_recipients';
const CONVERSATIONS_TABLE = 'conversations';
const CLIENTS_TABLE = 'clients';
const MESSAGES_TABLE = 'messages';

export const DEFAULT_SEND_INTERVAL_SECONDS = 180;
export const MIN_SEND_INTERVAL_SECONDS = 60;
export const DEFAULT_INSTAGRAM_WINDOW_HOURS = 24;

const HOUR_MS = 3_600_000;

/** Статусы кампании, из которых разрешён запуск (новый прогон или возобновление). */
const RUNNABLE_STATUSES: ReadonlySet<BroadcastCampaignStatus> = new Set([
  'draft',
  'scheduled',
  'sending',
]);

interface CampaignRow {
  id: Uuid;
  name: string;
  channel: Channel;
  language: 'ru' | 'kz' | null;
  body: string;
  image_url: string | null;
  link_url: string | null;
  type: BroadcastType;
  status: BroadcastCampaignStatus;
  audience_filter: BroadcastAudienceFilter | null;
  scheduled_at: IsoDateString | null;
  send_interval_seconds: number;
  started_at: IsoDateString | null;
  completed_at: IsoDateString | null;
  created_by: string | null;
  created_at: IsoDateString;
  updated_at: IsoDateString;
}

interface RecipientRow {
  id: Uuid;
  campaign_id: Uuid;
  client_id: Uuid;
  conversation_id: Uuid;
  status: string;
  error: string | null;
  channel_message_id: string | null;
  queued_at: IsoDateString;
  sent_at: IsoDateString | null;
  read_at: IsoDateString | null;
  responded_at: IsoDateString | null;
  created_at: IsoDateString;
  updated_at: IsoDateString;
}

interface DbResult<T> {
  data: T;
  error: { message: string; code?: string } | null;
}

/** Один член аудитории (комплаентный): кому и в какой диалог отправлять. */
interface AudienceMember {
  clientId: Uuid;
  conversationId: Uuid;
  channelUserId: string;
  name: string | null;
  city: string | null;
}

async function runQuery<T>(query: PromiseLike<unknown>): Promise<DbResult<T>> {
  return (await query) as DbResult<T>;
}

function mapCampaign(row: CampaignRow): BroadcastCampaign {
  return {
    id: row.id,
    name: row.name,
    channel: row.channel,
    language: row.language,
    body: row.body,
    imageUrl: row.image_url,
    linkUrl: row.link_url,
    type: row.type,
    status: row.status,
    audienceFilter: row.audience_filter,
    scheduledAt: row.scheduled_at,
    sendIntervalSeconds: row.send_interval_seconds,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Окно для канала: для Instagram всегда применяем (24ч по умолчанию). */
function resolveWindowHours(channel: Channel, filter: BroadcastAudienceFilter | null): number | undefined {
  if (filter?.windowHours !== undefined) return filter.windowHours;
  return channel === 'instagram' ? DEFAULT_INSTAGRAM_WINDOW_HOURS : undefined;
}

export function createBroadcastService(deps: BroadcastServiceDeps): BroadcastService {
  const log = deps.logger.child({ service: 'broadcast' });
  const db = deps.db;
  const now = deps.now ?? ((): number => Date.now());
  const sleep =
    deps.sleep ?? ((ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms)));

  // «Одна рассылка за раз» в рамках процесса (страховка поверх DB-проверки).
  const running = new Set<Uuid>();

  function nowIso(): IsoDateString {
    return new Date(now()).toISOString();
  }

  async function getCampaignRow(id: Uuid): Promise<CampaignRow | null> {
    const { data, error } = await runQuery<CampaignRow | null>(
      db.from(CAMPAIGNS_TABLE).select('*').eq('id', id).maybeSingle(),
    );
    if (error) throw new Error(`broadcast_campaigns: не удалось прочитать кампанию: ${error.message}`);
    return data ?? null;
  }

  async function updateCampaign(id: Uuid, patch: Partial<CampaignRow>): Promise<void> {
    const { error } = await runQuery<unknown>(
      db
        .from(CAMPAIGNS_TABLE)
        .update({ ...patch, updated_at: nowIso() })
        .eq('id', id),
    );
    if (error) throw new Error(`broadcast_campaigns: не удалось обновить кампанию: ${error.message}`);
  }

  async function updateRecipient(id: Uuid, patch: Partial<RecipientRow>): Promise<void> {
    const { error } = await runQuery<unknown>(
      db
        .from(RECIPIENTS_TABLE)
        .update({ ...patch, updated_at: nowIso() })
        .eq('id', id),
    );
    if (error) throw new Error(`broadcast_recipients: не удалось обновить получателя: ${error.message}`);
  }

  /**
   * Атомарно «захватить» получателя на отправку: перевести queued→sending ТОЛЬКО если он ещё
   * queued (UPDATE ... WHERE id=? AND status='queued' RETURNING). Отправляем лишь тому, кого
   * захватили (вернулась строка) — параллельные циклы/инстансы не задвоят одну и ту же отправку.
   */
  async function claimRecipientForSend(id: Uuid): Promise<boolean> {
    const { data, error } = await runQuery<RecipientRow[] | null>(
      db
        .from(RECIPIENTS_TABLE)
        .update({ status: 'sending', updated_at: nowIso() })
        .eq('id', id)
        .eq('status', 'queued')
        .select('*'),
    );
    if (error) {
      throw new Error(`broadcast_recipients: не удалось захватить получателя: ${error.message}`);
    }
    return Array.isArray(data) && data.length > 0;
  }

  /**
   * Возобновление: вернуть в очередь «зависшие» в sending строки (краш процесса между захватом
   * и финальным статусом оставил бы их в sending навсегда — resume выбирает только queued).
   * Возвращаем queued, чтобы следующий цикл их перезахватил и переотправил.
   */
  async function reclaimStaleSending(campaignId: Uuid): Promise<number> {
    const { data, error } = await runQuery<RecipientRow[] | null>(
      db
        .from(RECIPIENTS_TABLE)
        .update({ status: 'queued', updated_at: nowIso() })
        .eq('campaign_id', campaignId)
        .eq('status', 'sending')
        .select('*'),
    );
    if (error) {
      throw new Error(`broadcast_recipients: не удалось вернуть зависших в очередь: ${error.message}`);
    }
    const count = Array.isArray(data) ? data.length : 0;
    if (count > 0) log.warn('возвращены зависшие в sending получатели', { campaignId, count });
    return count;
  }

  /** Время последнего ВХОДЯЩЕГО сообщения клиента в диалоге (для проверки окна). */
  async function latestClientMessageAt(conversationId: Uuid): Promise<IsoDateString | null> {
    const { data, error } = await runQuery<{ created_at: IsoDateString } | null>(
      db
        .from(MESSAGES_TABLE)
        .select('created_at')
        .eq('conversation_id', conversationId)
        .eq('sender', 'client')
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle(),
    );
    if (error) throw new Error(`messages: не удалось прочитать сообщения: ${error.message}`);
    return data?.created_at ?? null;
  }

  /**
   * Комплаентная аудитория канала: активные диалоги (open + bot_enabled) с открытым окном
   * (последнее сообщение клиента не старше windowHours) + опц. фильтры (имя, города).
   * Возвращает по одному члену на клиента.
   */
  async function resolveAudience(
    channel: Channel,
    filter: BroadcastAudienceFilter | null,
  ): Promise<AudienceMember[]> {
    // (1) кандидаты: активные диалоги канала, где бот включён (диалог не ведёт менеджер).
    const { data: convRows, error: convErr } = await runQuery<
      Array<{ id: Uuid; client_id: Uuid }>
    >(
      db
        .from(CONVERSATIONS_TABLE)
        .select('id, client_id')
        .eq('channel', channel)
        .eq('status', 'open')
        .eq('bot_enabled', true),
    );
    if (convErr) throw new Error(`conversations: не удалось выбрать диалоги: ${convErr.message}`);
    const candidates = convRows ?? [];
    if (candidates.length === 0) return [];

    const convIds = candidates.map((r) => r.id);

    // (2) окно: оставить диалоги с входящим сообщением клиента не старше windowHours.
    const windowHours = resolveWindowHours(channel, filter);
    let openConvIds: Set<Uuid>;
    if (windowHours === undefined) {
      openConvIds = new Set(convIds);
    } else {
      const cutoffIso = new Date(now() - windowHours * HOUR_MS).toISOString();
      const { data: msgRows, error: msgErr } = await runQuery<Array<{ conversation_id: Uuid }>>(
        db
          .from(MESSAGES_TABLE)
          .select('conversation_id')
          .eq('sender', 'client')
          .gt('created_at', cutoffIso)
          .in('conversation_id', convIds),
      );
      if (msgErr) throw new Error(`messages: не удалось проверить окно: ${msgErr.message}`);
      openConvIds = new Set((msgRows ?? []).map((m) => m.conversation_id));
    }

    // По одному диалогу на клиента (resolve ведёт одну катящуюся беседу).
    const convByClient = new Map<Uuid, Uuid>();
    for (const row of candidates) {
      if (!openConvIds.has(row.id)) continue;
      if (!convByClient.has(row.client_id)) convByClient.set(row.client_id, row.id);
    }
    if (convByClient.size === 0) return [];

    // (3) данные клиентов для отправки + фильтры имени/городов.
    const clientIds = [...convByClient.keys()];
    const { data: clientRows, error: clientErr } = await runQuery<
      Array<{ id: Uuid; channel_user_id: string; name: string | null; city: string | null }>
    >(db.from(CLIENTS_TABLE).select('id, channel_user_id, name, city').in('id', clientIds));
    if (clientErr) throw new Error(`clients: не удалось прочитать клиентов: ${clientErr.message}`);

    const cities = filter?.cities && filter.cities.length > 0 ? new Set(filter.cities) : null;
    const members: AudienceMember[] = [];
    for (const c of clientRows ?? []) {
      if (filter?.requireName && !c.name) continue;
      if (cities && (!c.city || !cities.has(c.city))) continue;
      const conversationId = convByClient.get(c.id);
      if (!conversationId) continue;
      members.push({
        clientId: c.id,
        conversationId,
        channelUserId: c.channel_user_id,
        name: c.name,
        city: c.city,
      });
    }
    return members;
  }

  /** Решение по одному получателю перед отправкой (повторная проверка комплаенса). */
  async function checkSendable(
    recipient: RecipientRow,
    windowHours: number | undefined,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const { data: conv, error } = await runQuery<{
      status: string;
      bot_enabled: boolean;
    } | null>(
      db
        .from(CONVERSATIONS_TABLE)
        .select('status, bot_enabled')
        .eq('id', recipient.conversation_id)
        .maybeSingle(),
    );
    if (error) throw new Error(`conversations: не удалось прочитать диалог: ${error.message}`);
    if (!conv || conv.status !== 'open' || !conv.bot_enabled) {
      return { ok: false, reason: 'inactive' };
    }
    const lastAt = await latestClientMessageAt(recipient.conversation_id);
    if (!lastAt) return { ok: false, reason: 'no_inbound' };
    if (windowHours !== undefined && now() - Date.parse(lastAt) > windowHours * HOUR_MS) {
      return { ok: false, reason: 'window_closed' };
    }
    // Клиент написал сам уже после постановки в очередь — не вторгаемся в живой диалог.
    if (Date.parse(lastAt) > Date.parse(recipient.queued_at)) {
      return { ok: false, reason: 'engaged' };
    }
    return { ok: true };
  }

  /** Вычислить комплаентную аудиторию и поставить в очередь (идемпотентно). Число в очереди. */
  async function doMaterialize(campaignId: Uuid): Promise<number> {
    const campaign = await getCampaignRow(campaignId);
    if (!campaign) throw new Error(`broadcast: кампания ${campaignId} не найдена`);

    const members = await resolveAudience(campaign.channel, campaign.audience_filter);
    if (members.length > 0) {
      const queuedAt = nowIso();
      const rows = members.map((m) => ({
        campaign_id: campaignId,
        client_id: m.clientId,
        conversation_id: m.conversationId,
        status: 'queued',
        queued_at: queuedAt,
      }));
      // Идемпотентно: повтор не плодит дубли (UNIQUE campaign_id, client_id).
      const { error } = await runQuery<unknown>(
        db
          .from(RECIPIENTS_TABLE)
          .upsert(rows, { onConflict: 'campaign_id,client_id', ignoreDuplicates: true }),
      );
      if (error) {
        throw new Error(`broadcast_recipients: не удалось поставить в очередь: ${error.message}`);
      }
    }

    // Фактическое число в очереди (с учётом ранее поставленных).
    const { data: queuedRows, error: countErr } = await runQuery<Array<{ id: Uuid }>>(
      db.from(RECIPIENTS_TABLE).select('id').eq('campaign_id', campaignId).eq('status', 'queued'),
    );
    if (countErr) {
      throw new Error(`broadcast_recipients: не удалось посчитать очередь: ${countErr.message}`);
    }
    const count = (queuedRows ?? []).length;
    log.info('получатели материализованы', { campaignId, queued: count });
    return count;
  }

  return {
    async createCampaign(input: CreateCampaignInput): Promise<BroadcastCampaign> {
      const channel: Channel = input.channel ?? 'instagram';
      const interval = input.sendIntervalSeconds ?? DEFAULT_SEND_INTERVAL_SECONDS;
      if (interval < MIN_SEND_INTERVAL_SECONDS) {
        throw new Error(
          `broadcast: интервал отправки ${interval}s меньше минимально допустимого ${MIN_SEND_INTERVAL_SECONDS}s`,
        );
      }
      if (input.body.trim().length === 0) {
        throw new Error('broadcast: текст рассылки не может быть пустым');
      }
      const insert: Partial<CampaignRow> = {
        name: input.name,
        channel,
        language: input.language ?? null,
        body: input.body,
        image_url: input.imageUrl ?? null,
        link_url: input.linkUrl ?? null,
        type: input.type ?? 'one_time',
        status: 'draft',
        audience_filter: input.audienceFilter ?? null,
        scheduled_at: input.scheduledAt ?? null,
        send_interval_seconds: interval,
        created_by: input.createdBy ?? null,
      };
      const { data, error } = await runQuery<CampaignRow | null>(
        db.from(CAMPAIGNS_TABLE).insert(insert).select('*').single(),
      );
      if (error || !data) {
        throw new Error(`broadcast_campaigns: не удалось создать кампанию: ${error?.message ?? 'пустой ответ'}`);
      }
      log.info('кампания создана (черновик)', { campaignId: data.id, channel });
      return mapCampaign(data);
    },

    async getCampaign(id: Uuid): Promise<BroadcastCampaign | null> {
      const row = await getCampaignRow(id);
      return row ? mapCampaign(row) : null;
    },

    async cancelCampaign(id: Uuid): Promise<void> {
      const row = await getCampaignRow(id);
      if (!row) throw new Error(`broadcast: кампания ${id} не найдена`);
      if (row.status !== 'draft' && row.status !== 'scheduled') {
        throw new Error(`broadcast: отменить можно только до старта (текущий статус: ${row.status})`);
      }
      await updateCampaign(id, { status: 'cancelled' });
      log.info('кампания отменена', { campaignId: id });
    },

    async countEligibleAudience(
      channel: Channel,
      filter?: BroadcastAudienceFilter | null,
    ): Promise<number> {
      const members = await resolveAudience(channel, filter ?? null);
      return members.length;
    },

    async materializeRecipients(campaignId: Uuid): Promise<number> {
      return doMaterialize(campaignId);
    },

    async runCampaign(campaignId: Uuid): Promise<RunCampaignResult> {
      // Та же кампания уже выполняется в этом процессе — повторный запуск (re-entry) задвоил бы
      // отправки: in-process guard блокировал лишь ДРУГУЮ кампанию. Отвергаем явно.
      if (running.has(campaignId)) {
        throw new BroadcastBusyError('broadcast: эта рассылка уже выполняется');
      }
      if (running.size > 0) {
        throw new BroadcastBusyError('broadcast: уже идёт другая рассылка (одна за раз)');
      }
      const campaign = await getCampaignRow(campaignId);
      if (!campaign) throw new Error(`broadcast: кампания ${campaignId} не найдена`);
      if (!RUNNABLE_STATUSES.has(campaign.status)) {
        throw new Error(`broadcast: запуск недоступен из статуса ${campaign.status}`);
      }

      // DB-проверка «одна за раз»: другая кампания того же канала уже в статусе sending.
      const { data: sendingRows, error: sendingErr } = await runQuery<Array<{ id: Uuid }>>(
        db.from(CAMPAIGNS_TABLE).select('id').eq('channel', campaign.channel).eq('status', 'sending'),
      );
      if (sendingErr) {
        throw new Error(`broadcast_campaigns: не удалось проверить активные рассылки: ${sendingErr.message}`);
      }
      const otherSending = (sendingRows ?? []).filter((r) => r.id !== campaignId);
      if (otherSending.length > 0) {
        throw new BroadcastBusyError('broadcast: уже идёт другая рассылка по каналу (одна за раз)');
      }

      running.add(campaignId);
      const intervalMs = campaign.send_interval_seconds * 1000;
      const windowHours = resolveWindowHours(campaign.channel, campaign.audience_filter);
      const summary = { attempted: 0, sent: 0, failed: 0, skipped: 0 };
      try {
        await updateCampaign(campaignId, {
          status: 'sending',
          started_at: campaign.started_at ?? nowIso(),
        });
        // Возобновление: вернуть в очередь зависших в sending (краш прошлого прогона), иначе они
        // навсегда выпали бы из отправки — resume выбирает только queued.
        await reclaimStaleSending(campaignId);
        await doMaterialize(campaignId);

        const { data: queued, error: queuedErr } = await runQuery<RecipientRow[]>(
          db
            .from(RECIPIENTS_TABLE)
            .select('*')
            .eq('campaign_id', campaignId)
            .eq('status', 'queued')
            .order('queued_at', { ascending: true }),
        );
        if (queuedErr) {
          throw new Error(`broadcast_recipients: не удалось прочитать очередь: ${queuedErr.message}`);
        }

        const recipients = queued ?? [];

        // Идентификаторы получателей в канале (для отправки) — одним запросом по client_id.
        const clientIds = [...new Set(recipients.map((r) => r.client_id))];
        const channelUserById = new Map<Uuid, string>();
        if (clientIds.length > 0) {
          const { data: clientRows, error: clientErr } = await runQuery<
            Array<{ id: Uuid; channel_user_id: string }>
          >(db.from(CLIENTS_TABLE).select('id, channel_user_id').in('id', clientIds));
          if (clientErr) {
            throw new Error(`clients: не удалось прочитать получателей: ${clientErr.message}`);
          }
          for (const c of clientRows ?? []) channelUserById.set(c.id, c.channel_user_id);
        }

        let isFirst = true;
        for (const recipient of recipients) {
          // Темп: пауза ПЕРЕД каждой отправкой, кроме первой (имитация естественного темпа +
          // защита аккаунта). При skip паузу не тратим.
          const decision = await checkSendable(recipient, windowHours);
          if (!decision.ok) {
            await updateRecipient(recipient.id, { status: 'skipped', error: decision.reason });
            summary.skipped += 1;
            continue;
          }
          const to = channelUserById.get(recipient.client_id);
          if (!to) {
            await updateRecipient(recipient.id, { status: 'failed', error: 'no_channel_user_id' });
            summary.failed += 1;
            continue;
          }
          if (!isFirst) await sleep(intervalMs);
          isFirst = false;

          // Атомарный захват queued→sending: отправляем ТОЛЬКО если строка ещё была queued.
          // Иначе её уже забрал параллельный цикл/инстанс — не задваиваем отправку.
          const claimed = await claimRecipientForSend(recipient.id);
          if (!claimed) {
            log.info('получатель уже захвачен другим циклом — пропуск', { recipientId: recipient.id });
            continue;
          }

          summary.attempted += 1;
          let result: BroadcastSendResult;
          try {
            result = await deps.sender.send({
              to,
              channel: campaign.channel,
              body: campaign.body,
              imageUrl: campaign.image_url ?? undefined,
              linkUrl: campaign.link_url ?? undefined,
            });
          } catch (error) {
            result = { ok: false, error: error instanceof Error ? error.message : String(error) };
          }
          if (result.ok) {
            await updateRecipient(recipient.id, {
              status: 'sent',
              sent_at: nowIso(),
              channel_message_id: result.channelMessageId ?? null,
              error: null,
            });
            summary.sent += 1;
          } else {
            await updateRecipient(recipient.id, { status: 'failed', error: result.error ?? 'send failed' });
            summary.failed += 1;
          }
        }

        await updateCampaign(campaignId, { status: 'completed', completed_at: nowIso() });
        log.info('кампания завершена', { campaignId, ...summary });
        return { campaignId, ...summary, status: 'completed' };
      } catch (error) {
        await updateCampaign(campaignId, { status: 'failed' }).catch(() => {});
        log.error('кампания завершилась с ошибкой', { campaignId, error });
        throw error;
      } finally {
        running.delete(campaignId);
      }
    },

    async reconcileResponses(campaignId: Uuid): Promise<number> {
      const { data: rows, error } = await runQuery<RecipientRow[]>(
        db
          .from(RECIPIENTS_TABLE)
          .select('*')
          .eq('campaign_id', campaignId)
          .in('status', ['sent', 'read']),
      );
      if (error) throw new Error(`broadcast_recipients: не удалось прочитать получателей: ${error.message}`);
      let responded = 0;
      for (const r of rows ?? []) {
        if (!r.sent_at) continue;
        const lastAt = await latestClientMessageAt(r.conversation_id);
        if (lastAt && Date.parse(lastAt) > Date.parse(r.sent_at)) {
          await updateRecipient(r.id, { status: 'responded', responded_at: lastAt });
          responded += 1;
        }
      }
      if (responded > 0) log.info('ответы учтены', { campaignId, responded });
      return responded;
    },

    async getStats(campaignId: Uuid): Promise<CampaignStats> {
      const { data: rows, error } = await runQuery<Array<{ status: string }>>(
        db.from(RECIPIENTS_TABLE).select('status').eq('campaign_id', campaignId),
      );
      if (error) throw new Error(`broadcast_recipients: не удалось прочитать статистику: ${error.message}`);
      const counts = { queued: 0, sending: 0, sent: 0, read: 0, responded: 0, failed: 0, skipped: 0 };
      for (const r of rows ?? []) {
        if (r.status in counts) counts[r.status as keyof typeof counts] += 1;
      }
      const received = counts.sent + counts.read + counts.responded;
      const responseRate = received > 0 ? counts.responded / received : 0;
      return {
        campaignId,
        total: (rows ?? []).length,
        ...counts,
        responseRate,
      };
    },
  };
}
