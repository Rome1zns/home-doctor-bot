// Чистые функции агрегации метрик. На вход — «сырые» строки (из Supabase ИЛИ из мока),
// на выход — готовые числа для дашборда. Одна и та же логика для реальных и демо-данных.

import {
  CHANNELS,
  type Channel,
  type ConversationRow,
  type DerivedStatus,
  type EscalationRow,
  type EventRow,
  type OrderRow,
  type SalesDailyRow,
} from './types';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Производный статус диалога для UI (бриф) из нормализованной схемы.
 * Приоритет: escalated > closed > manager > bot.
 * - escalated — есть активная (не решённая) эскалация → «Нужен менеджер»;
 * - closed — диалог закрыт (status='closed'); выигрывает у manager, т.к. при закрытии
 *   bot_enabled может остаться false, и тогда manager неверно перебивал бы «Закрыт»;
 * - manager — бот выключен (bot_enabled=false), за диалог отвечает человек;
 * - bot — по умолчанию, диалог ведёт бот.
 */
export function deriveStatus(
  conversation: Pick<ConversationRow, 'status' | 'bot_enabled'>,
  hasActiveEscalation: boolean,
): DerivedStatus {
  if (hasActiveEscalation) return 'escalated';
  if (conversation.status === 'closed') return 'closed';
  if (!conversation.bot_enabled) return 'manager';
  return 'bot';
}

export interface TodayCounters {
  conversationsToday: number; // новых обращений за сегодня
  reachedOrderToday: number; // из них дошли до заказа
  conversionToday: number; // 0..1
}

/**
 * Два числа за сегодня для полосы над списком (без графиков).
 * «Дошёл до заказа» = есть заказ handed_off ИЛИ событие sale_confirmed по диалогу.
 * «Сегодня» — по created_at диалога в заданном tz (как в buildOverview).
 */
export function buildTodayCounters(
  conversations: ConversationRow[],
  events: EventRow[],
  orders: OrderRow[],
  now: Date,
  timeZone: string,
): TodayCounters {
  const todayKey = dayKey(now, timeZone);

  // conversation_id, дошедшие до заказа (handed_off-заказ или подтверждённая продажа).
  const reached = new Set<string>();
  for (const o of orders) if (o.status === 'handed_off') reached.add(o.conversation_id);
  for (const e of events) if (e.type === 'sale_confirmed') reached.add(e.conversation_id);

  let conversationsToday = 0;
  let reachedOrderToday = 0;
  for (const c of conversations) {
    if (dayKey(new Date(c.created_at), timeZone) !== todayKey) continue;
    conversationsToday++;
    if (reached.has(c.id)) reachedOrderToday++;
  }
  const conversionToday = conversationsToday > 0 ? reachedOrderToday / conversationsToday : 0;
  return { conversationsToday, reachedOrderToday, conversionToday };
}

/** Ключ календарного дня (YYYY-MM-DD) в заданном часовом поясе. */
export function dayKey(date: Date, timeZone: string): string {
  // en-CA даёт формат YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

/**
 * Сдвиг ключа дня (YYYY-MM-DD) на deltaDays через UTC-арифметику. Чисто календарный —
 * не зависит от DST (в отличие от шага «ровно 24h»), поэтому корректен при любом tz.
 */
export function shiftDayKey(key: string, deltaDays: number): string {
  const [y, m, d] = key.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${dt.getUTCFullYear()}-${mm}-${dd}`;
}

/**
 * UTC-инстант начала текущего календарного месяца (1-е число, 00:00) в заданном tz —
 * как ISO-строка. Граница месяца считается по локальному времени (как «сегодня» в dayKey),
 * а сравнивается с conversations.created_at, который хранится в UTC. DST-безопасно:
 * смещение зоны берём на момент начала месяца. Для Almaty (UTC+5, без DST) — точно.
 */
export function monthStartIso(now: Date, timeZone: string): string {
  const [year, month] = dayKey(now, timeZone).split('-').map(Number); // YYYY-MM из локальной даты
  // Полночь 1-го числа как «наивный» UTC, затем сдвигаем на смещение зоны → реальный инстант.
  const naiveMidnightUtc = Date.UTC(year, month - 1, 1, 0, 0, 0);
  const offsetMs = tzOffsetMs(new Date(naiveMidnightUtc), timeZone);
  return new Date(naiveMidnightUtc - offsetMs).toISOString();
}

/** Смещение зоны (мс) относительно UTC на заданный момент: wallclock(tz) − UTC. */
function tzOffsetMs(date: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(date);
  const map: Record<string, number> = {};
  for (const p of parts) if (p.type !== 'literal') map[p.type] = Number(p.value);
  const hour = map.hour === 24 ? 0 : map.hour; // часть рантаймов отдаёт 24 вместо 0 для полуночи
  const asUtc = Date.UTC(map.year, map.month - 1, map.day, hour, map.minute, map.second);
  return asUtc - date.getTime();
}

export interface Overview {
  conversationsToday: number;
  conversationsYesterday: number;
  conversations7d: number;
  conversationsPeriod: number; // строк диалогов за окно (для общего числа обращений)
  startedPeriod: number; // уникальных диалогов с conversation_started (знаменатель конверсии)
  salesPeriod: number;
  conversionRate: number; // 0..1 = sale_confirmed / conversation_started (ARCHITECTURE §5)
  activeEscalations: number;
  botDisabled: number;
}

export function buildOverview(
  conversations: ConversationRow[],
  events: EventRow[],
  escalations: EscalationRow[],
  now: Date,
  timeZone: string,
): Overview {
  const todayKey = dayKey(now, timeZone);
  const yesterdayKey = shiftDayKey(todayKey, -1); // календарно, DST-безопасно
  const since7d = now.getTime() - 7 * DAY_MS;

  let conversationsToday = 0;
  let conversationsYesterday = 0;
  let conversations7d = 0;
  let botDisabled = 0;
  for (const c of conversations) {
    const k = dayKey(new Date(c.created_at), timeZone);
    if (k === todayKey) conversationsToday++;
    if (k === yesterdayKey) conversationsYesterday++;
    if (new Date(c.created_at).getTime() >= since7d) conversations7d++;
    if (!c.bot_enabled) botDisabled++;
  }

  const started = distinctConversations(events, 'conversation_started');
  const sales = distinctConversations(events, 'sale_confirmed');
  const conversionRate = started > 0 ? sales / started : 0;

  const activeEscalations = escalations.filter((e) => !e.resolved_at).length;

  return {
    conversationsToday,
    conversationsYesterday,
    conversations7d,
    conversationsPeriod: conversations.length,
    startedPeriod: started,
    salesPeriod: sales,
    conversionRate,
    activeEscalations,
    botDisabled,
  };
}

function distinctConversations(events: EventRow[], type: string): number {
  const set = new Set<string>();
  for (const e of events) if (e.type === type) set.add(e.conversation_id);
  return set.size;
}

export interface ChannelStat {
  channel: Channel;
  conversations: number;
  share: number; // 0..1
  sales: number;
}

export function buildChannels(
  conversations: ConversationRow[],
  events: EventRow[],
  // Полная карта conversation_id → channel для атрибуции продаж. Может содержать диалоги
  // вне окна (старше windowDays), на которые ссылаются in-window события sale_confirmed —
  // иначе такая продажа выпала бы из per-channel-атрибуции, расходясь с conversionRate.
  // Если не передана — строим из самих conversations (обратная совместимость / мок).
  channelByConvOverride?: ReadonlyMap<string, Channel>,
): ChannelStat[] {
  const total = conversations.length;
  // conversation_id → channel (для атрибуции продаж к каналу).
  const channelByConv = new Map<string, Channel>();
  for (const c of conversations) channelByConv.set(c.id, c.channel);
  if (channelByConvOverride) {
    for (const [convId, ch] of channelByConvOverride) {
      if (!channelByConv.has(convId)) channelByConv.set(convId, ch);
    }
  }

  const convCount = new Map<Channel, number>();
  const saleConvs = new Map<Channel, Set<string>>();
  for (const ch of CHANNELS) {
    convCount.set(ch, 0);
    saleConvs.set(ch, new Set());
  }
  for (const c of conversations) convCount.set(c.channel, (convCount.get(c.channel) ?? 0) + 1);
  for (const e of events) {
    if (e.type !== 'sale_confirmed') continue;
    const ch = channelByConv.get(e.conversation_id);
    if (ch) saleConvs.get(ch)?.add(e.conversation_id);
  }

  return CHANNELS.map((channel) => {
    const conversations = convCount.get(channel) ?? 0;
    return {
      channel,
      conversations,
      share: total > 0 ? conversations / total : 0,
      sales: saleConvs.get(channel)?.size ?? 0,
    };
  }).sort((a, b) => b.conversations - a.conversations);
}

export interface DynamicsPoint {
  day: string; // YYYY-MM-DD
  count: number;
}

/** Обращения по дням за последние `days` суток (включая сегодня). */
export function buildDynamics(
  conversations: ConversationRow[],
  now: Date,
  timeZone: string,
  days = 14,
): DynamicsPoint[] {
  const buckets = new Map<string, number>();
  const order: string[] = [];
  const todayKey = dayKey(now, timeZone);
  for (let i = days - 1; i >= 0; i--) {
    const key = shiftDayKey(todayKey, -i); // календарно, DST-безопасно
    buckets.set(key, 0);
    order.push(key);
  }
  for (const c of conversations) {
    const key = dayKey(new Date(c.created_at), timeZone);
    if (buckets.has(key)) buckets.set(key, (buckets.get(key) ?? 0) + 1);
  }
  return order.map((day) => ({ day, count: buckets.get(day) ?? 0 }));
}

export interface SalesSummary {
  byDay: SalesDailyRow[]; // по убыванию даты
  weekCount: number;
  weekAmount: number; // тенге
  monthCount: number;
  monthAmount: number; // тенге
}

/**
 * Сводка продаж для дашборда: список по дням + итоги за неделю (последние 7 дней включая
 * сегодня) и за текущий календарный месяц. Даты — строки YYYY-MM-DD (лексикографическое
 * сравнение корректно). «Сегодня»/границы — в заданном tz (reuse dayKey/shiftDayKey).
 */
export function buildSalesSummary(
  salesDaily: SalesDailyRow[],
  now: Date,
  timeZone: string,
): SalesSummary {
  const todayKey = dayKey(now, timeZone);
  const weekStartKey = shiftDayKey(todayKey, -6); // последние 7 дней включительно
  const monthPrefix = todayKey.slice(0, 7); // YYYY-MM

  const byDay = [...salesDaily].sort((a, b) => b.date.localeCompare(a.date));

  let weekCount = 0;
  let weekAmount = 0;
  let monthCount = 0;
  let monthAmount = 0;
  for (const r of salesDaily) {
    const amount = r.amount_tenge ?? 0;
    if (r.date >= weekStartKey && r.date <= todayKey) {
      weekCount += r.sales_count;
      weekAmount += amount;
    }
    if (r.date.startsWith(monthPrefix)) {
      monthCount += r.sales_count;
      monthAmount += amount;
    }
  }
  return { byDay, weekCount, weekAmount, monthCount, monthAmount };
}
