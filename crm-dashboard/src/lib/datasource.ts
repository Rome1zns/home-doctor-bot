// Источник данных дашборда: читает «сырые» строки из Supabase, а при отсутствии
// конфигурации (или ошибке чтения) — отдаёт детерминированные демо-данные (мок).
// Реальные и мок-строки имеют одинаковую форму и идут через одну агрегацию.

import { getSupabaseClient } from './supabase';
import { monthStartIso } from './aggregate';
import { buildMockConversationDetail, buildMockData } from './mock';
import {
  CHANNELS,
  ESCALATION_REASONS,
  MESSAGE_KINDS,
  MESSAGE_SENDERS,
  type Channel,
  type ConversationRow,
  type ConversationStatus,
  type DataSource,
  type EscalationReason,
  type EscalationRow,
  type EventRow,
  type MessageKind,
  type MessageRow,
  type MessageSender,
  type OrderRow,
  type OrderStatus,
  type SalesDailyRow,
} from './types';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface RawData {
  conversations: ConversationRow[];
  events: EventRow[];
  escalations: EscalationRow[];
  orders: OrderRow[];
  salesDaily: SalesDailyRow[];
  // Полная карта conversation_id → channel для атрибуции продаж по каналам. Покрывает
  // все диалоги, на которые ссылаются события за окно — включая диалоги старше окна
  // (их нет в conversations). Без неё продажа из «старого» диалога терялась бы в разрезе
  // каналов, расходясь с общей конверсией. См. buildChannels.
  channelByConv: Map<string, Channel>;
  source: DataSource;
}

export interface ConversationDetail {
  conversation: ConversationRow;
  messages: MessageRow[];
  activeEscalation: EscalationRow | null;
  source: DataSource;
}

const DEFAULT_WINDOW_DAYS = 30;

function warnIfTruncated(table: string, got: number, limit: number): void {
  if (got >= limit) {
    console.warn(
      `[crm] выборка ${table} достигла лимита ${limit} — метрики за окно могут быть неполными; перенесите агрегацию в SQL-вью/RPC.`,
    );
  }
}

/** Карта conversation_id → channel из набора диалогов (для атрибуции продаж по каналам). */
function channelMapFromConversations(conversations: ConversationRow[]): Map<string, Channel> {
  const map = new Map<string, Channel>();
  for (const c of conversations) map.set(c.id, c.channel);
  return map;
}

export async function getRawData(now: Date, windowDays = DEFAULT_WINDOW_DAYS): Promise<RawData> {
  const sb = getSupabaseClient();
  if (!sb) {
    const mock = buildMockData(now, windowDays);
    return { ...mock, channelByConv: channelMapFromConversations(mock.conversations), source: 'mock' };
  }

  const sinceIso = new Date(now.getTime() - windowDays * DAY_MS).toISOString();
  const sinceDate = sinceIso.slice(0, 10); // YYYY-MM-DD для sales_daily.date (тип date)
  // Лимиты-предохранители. Выборки согласованы по окну created_at (диалоги тоже сортируем
  // по created_at — так набор диалогов соответствует событиям воронки за то же окно).
  const CONV_LIMIT = 5000;
  const EVENT_LIMIT = 100000;
  const ESC_LIMIT = 2000;
  const ORDER_LIMIT = 5000;
  const SALES_LIMIT = 5000;
  try {
    const [convRes, evRes, escRes, ordRes, salesRes] = await Promise.all([
      sb
        .from('conversations')
        .select('id, channel, status, bot_enabled, created_at, last_message_at, clients(name, phone, city)')
        .gte('created_at', sinceIso)
        .order('created_at', { ascending: false })
        .limit(CONV_LIMIT),
      sb
        .from('events')
        .select('conversation_id, type, created_at')
        .gte('created_at', sinceIso)
        .limit(EVENT_LIMIT),
      sb
        .from('escalations')
        .select('id, conversation_id, reason, manager_notified_at, resolved_at, created_at, conversations(channel, clients(name))')
        .gte('created_at', sinceIso)
        .order('created_at', { ascending: false })
        .limit(ESC_LIMIT),
      sb
        .from('orders')
        .select('conversation_id, status, created_at')
        .gte('created_at', sinceIso)
        .limit(ORDER_LIMIT),
      sb
        .from('sales_daily')
        .select('id, consultant_id, date, sales_count, amount_tenge, channel, created_at, updated_at')
        .gte('date', sinceDate)
        .order('date', { ascending: false })
        .limit(SALES_LIMIT),
    ]);

    if (convRes.error) throw convRes.error;
    if (evRes.error) throw evRes.error;
    if (escRes.error) throw escRes.error;
    if (ordRes.error) throw ordRes.error;
    if (salesRes.error) throw salesRes.error;

    // Предупреждаем об усечении: на больших объёмах метрики надо переносить в SQL-вью/RPC
    // (агрегация в БД), иначе воронка/каналы считаются по неполному набору. TODO §scale.
    warnIfTruncated('conversations', convRes.data?.length ?? 0, CONV_LIMIT);
    warnIfTruncated('events', evRes.data?.length ?? 0, EVENT_LIMIT);
    warnIfTruncated('escalations', escRes.data?.length ?? 0, ESC_LIMIT);
    warnIfTruncated('orders', ordRes.data?.length ?? 0, ORDER_LIMIT);
    warnIfTruncated('sales_daily', salesRes.data?.length ?? 0, SALES_LIMIT);

    const conversations = (convRes.data ?? []).map(mapConversation);
    const events = (evRes.data ?? []).map(mapEvent);

    // Атрибуция продаж по каналам должна покрывать ВСЕ диалоги, на которые ссылаются
    // события воронки за окно. Диалог продажи может быть старше окна (его нет в
    // conversations) — дотягиваем недостающие channel отдельным запросом, чтобы продажа
    // не выпала из разреза каналов (расхождение с общей конверсией).
    const channelByConv = channelMapFromConversations(conversations);
    const missingIds = new Set<string>();
    for (const e of events) {
      if (!channelByConv.has(e.conversation_id)) missingIds.add(e.conversation_id);
    }
    if (missingIds.size > 0) {
      const { data: extraConv, error: extraErr } = await sb
        .from('conversations')
        .select('id, channel')
        .in('id', [...missingIds]);
      if (extraErr) throw extraErr;
      for (const row of extraConv ?? []) {
        channelByConv.set(String(row.id), asChannel(row.channel));
      }
    }

    return {
      conversations,
      events,
      escalations: (escRes.data ?? []).map(mapEscalation),
      orders: (ordRes.data ?? []).map(mapOrder),
      salesDaily: (salesRes.data ?? []).map(mapSalesDaily),
      channelByConv,
      source: 'supabase',
    };
  } catch (error) {
    // Supabase НАСТРОЕН (иначе бы не вошли в try по `!sb` выше), но запрос упал. На операторской
    // поверхности НЕ подменяем реальные данные выдуманным моком (инвариант «не выдумывать данные»,
    // как в getConversationDetail): отдаём ПУСТОЙ набор — метрики честно нулевые, причину логируем.
    // Демо-мок остаётся только для случая «Supabase не настроен» (локальная разработка) — ветка !sb.
    console.error('[crm] чтение Supabase не удалось — отдаю пустой набор (без демо-подмены):', error);
    return {
      conversations: [],
      events: [],
      escalations: [],
      orders: [],
      salesDaily: [],
      channelByConv: new Map<string, Channel>(),
      source: 'supabase',
    };
  }
}

/**
 * Число обращений (диалогов) за текущий календарный месяц — с 1-го числа (00:00 в tz)
 * по now. Та же сущность и то же поле, что «Обращения сегодня» (conversations.created_at),
 * только окно — месяц. Отдельный COUNT-запрос (head: true, строки не тянем): к концу
 * месяца 1-е число выходит за 30-дневное окно getRawData и за лимит CONV_LIMIT, поэтому
 * считать по уже выбранным диалогам было бы неполно.
 *
 * Политика данных — как у getRawData: Supabase не настроен → демо-набор (локалка/превью);
 * Supabase настроен, но запрос упал → честный 0 (не выдумываем), причину логируем.
 */
export async function getConversationsThisMonth(now: Date, timeZone: string): Promise<number> {
  const sinceIso = monthStartIso(now, timeZone);
  const sb = getSupabaseClient();
  if (!sb) {
    const mock = buildMockData(now, DEFAULT_WINDOW_DAYS);
    return mock.conversations.filter((c) => c.created_at >= sinceIso).length;
  }
  try {
    const { count, error } = await sb
      .from('conversations')
      .select('id', { count: 'exact', head: true })
      .gte('created_at', sinceIso);
    if (error) throw error;
    return count ?? 0;
  } catch (error) {
    console.error('[crm] подсчёт обращений за месяц не удался — отдаю 0:', error);
    return 0;
  }
}

// ── Нормализация ответов Supabase (встроенные связи приходят объектом или массивом)

function firstOrSelf<T>(value: T | T[] | null | undefined): T | null {
  if (value == null) return null;
  return Array.isArray(value) ? (value[0] ?? null) : value;
}

function asChannel(value: unknown): Channel {
  return CHANNELS.includes(value as Channel) ? (value as Channel) : 'whatsapp_cloud';
}

function asStatus(value: unknown): ConversationStatus {
  return value === 'open' || value === 'handed_off' || value === 'closed' ? value : 'open';
}

function asReason(value: unknown): EscalationReason {
  return ESCALATION_REASONS.includes(value as EscalationReason)
    ? (value as EscalationReason)
    : 'manual';
}

interface RawConversation {
  id: string;
  channel: unknown;
  status: unknown;
  bot_enabled: boolean;
  created_at: string;
  last_message_at: string;
  clients?: { name?: string | null; phone?: string | null; city?: string | null } | Array<{ name?: string | null; phone?: string | null; city?: string | null }> | null;
}

function mapConversation(row: RawConversation): ConversationRow {
  const client = firstOrSelf(row.clients);
  return {
    id: row.id,
    channel: asChannel(row.channel),
    status: asStatus(row.status),
    bot_enabled: Boolean(row.bot_enabled),
    created_at: row.created_at,
    last_message_at: row.last_message_at,
    client: client
      ? { name: client.name ?? null, phone: client.phone ?? null, city: client.city ?? null }
      : null,
  };
}

function mapEvent(row: { conversation_id: string; type: string; created_at: string }): EventRow {
  return { conversation_id: row.conversation_id, type: row.type, created_at: row.created_at };
}

interface RawEscalation {
  id: string;
  conversation_id: string;
  reason: unknown;
  manager_notified_at: string | null;
  resolved_at: string | null;
  created_at: string;
  conversations?:
    | { channel?: unknown; clients?: { name?: string | null } | Array<{ name?: string | null }> | null }
    | Array<{ channel?: unknown; clients?: { name?: string | null } | Array<{ name?: string | null }> | null }>
    | null;
}

function mapEscalation(row: RawEscalation): EscalationRow {
  const conv = firstOrSelf(row.conversations);
  const client = firstOrSelf(conv?.clients);
  return {
    id: row.id,
    conversation_id: row.conversation_id,
    reason: asReason(row.reason),
    manager_notified_at: row.manager_notified_at,
    resolved_at: row.resolved_at,
    created_at: row.created_at,
    channel: conv ? asChannel(conv.channel) : null,
    client_name: client?.name ?? null,
  };
}

function asOrderStatus(value: unknown): OrderStatus {
  return value === 'handed_off' ? 'handed_off' : 'draft';
}

function mapOrder(row: { conversation_id: string; status: unknown; created_at: string }): OrderRow {
  return {
    conversation_id: row.conversation_id,
    status: asOrderStatus(row.status),
    created_at: row.created_at,
  };
}

interface RawSalesDaily {
  id: string;
  consultant_id: string;
  date: string;
  sales_count: number | string;
  amount_tenge: number | string | null;
  channel: string | null;
  created_at: string;
  updated_at: string;
}

function mapSalesDaily(row: RawSalesDaily): SalesDailyRow {
  // bigint (amount_tenge) PostgREST может вернуть строкой — приводим через Number.
  const count = Number(row.sales_count);
  const amountRaw = row.amount_tenge;
  const amount = amountRaw === null || amountRaw === undefined ? null : Number(amountRaw);
  return {
    id: row.id,
    consultant_id: row.consultant_id,
    date: row.date,
    sales_count: Number.isFinite(count) ? count : 0,
    amount_tenge: amount !== null && Number.isFinite(amount) ? amount : null,
    channel: row.channel ?? 'whatsapp',
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function asSender(value: unknown): MessageSender {
  return MESSAGE_SENDERS.includes(value as MessageSender) ? (value as MessageSender) : 'client';
}

function asKind(value: unknown): MessageKind {
  return MESSAGE_KINDS.includes(value as MessageKind) ? (value as MessageKind) : 'text';
}

interface RawMessage {
  id: string;
  conversation_id: string;
  sender: unknown;
  kind: unknown;
  text: string | null;
  transcript: string | null;
  media_ref: string | null;
  created_at: string;
}

function mapMessage(row: RawMessage): MessageRow {
  return {
    id: row.id,
    conversation_id: row.conversation_id,
    sender: asSender(row.sender),
    kind: asKind(row.kind),
    text: row.text ?? null,
    transcript: row.transcript ?? null,
    media_ref: row.media_ref ?? null,
    created_at: row.created_at,
  };
}

const MSG_LIMIT = 2000;

/**
 * Одна карточка диалога: сам диалог (+клиент), вся переписка (хронологически),
 * активная (не решённая) эскалация.
 *
 * Демо-данные отдаём ТОЛЬКО когда Supabase не настроен (без него операторская
 * карточка не должна рендерить пустоту — это превью/локальная разработка). Если
 * Supabase настроен, но запрос упал (сеть/RLS/невалидный id), НЕ подменяем реальные
 * данные выдуманными (инвариант «не выдумывать данные на операторской поверхности»):
 * пробрасываем ошибку, и страница уходит в notFound()/error.
 *
 * Возвращает null, если диалог не найден (страница → notFound()).
 */
export async function getConversationDetail(id: string): Promise<ConversationDetail | null> {
  const sb = getSupabaseClient();
  if (!sb) {
    return { ...buildMockConversationDetail(id, new Date()), source: 'mock' };
  }
  const [convRes, msgRes, escRes] = await Promise.all([
    sb
      .from('conversations')
      .select('id, channel, status, bot_enabled, created_at, last_message_at, clients(name, phone, city)')
      .eq('id', id)
      .maybeSingle(),
    sb
      .from('messages')
      .select('id, conversation_id, sender, kind, text, transcript, media_ref, created_at')
      // Берём НОВЕЙШИЕ MSG_LIMIT (DESC + limit), затем разворачиваем для показа по
      // возрастанию. Иначе на диалоге >MSG_LIMIT терялся бы свежий хвост (включая
      // только что отправленные ответы менеджера), а карточка выглядела бы «живой».
      .eq('conversation_id', id)
      .order('created_at', { ascending: false })
      .limit(MSG_LIMIT),
    sb
      .from('escalations')
      .select('id, conversation_id, reason, manager_notified_at, resolved_at, created_at')
      .eq('conversation_id', id)
      .is('resolved_at', null)
      .order('created_at', { ascending: false })
      .limit(1),
  ]);

  if (convRes.error) throw convRes.error;
  if (msgRes.error) throw msgRes.error;
  if (escRes.error) throw escRes.error;
  if (!convRes.data) return null;

  const escRow = (escRes.data ?? [])[0];
  // DESC из БД → разворачиваем в хронологический порядок для отображения.
  const messages = (msgRes.data ?? [])
    .map((m) => mapMessage(m as unknown as RawMessage))
    .reverse();
  return {
    conversation: mapConversation(convRes.data as unknown as RawConversation),
    messages,
    activeEscalation: escRow ? mapEscalation(escRow as unknown as RawEscalation) : null,
    source: 'supabase',
  };
}
