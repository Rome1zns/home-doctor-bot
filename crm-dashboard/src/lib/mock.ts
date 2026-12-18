// Детерминированный набор демо-данных. Используется, когда Supabase не настроен,
// чтобы дашборд рендерился (валидация, превью, локальная разработка) с реалистичной
// воронкой и каналами. Без Math.random — данные стабильны и «свежие» относительно now.

import {
  DEFAULT_CONSULTANT_ID,
  type Channel,
  type ConversationRow,
  type ConversationStatus,
  type EscalationReason,
  type EscalationRow,
  type EventRow,
  type MessageRow,
  type OrderRow,
  type SalesDailyRow,
} from './types';

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

const NAMES = [
  'Айгерим',
  'Данияр',
  'Мария',
  'Нурлан',
  'Светлана',
  'Ерлан',
  'Ольга',
  'Асель',
  'Виктор',
  'Гульнара',
  'Тимур',
  'Жанна',
];
const CITIES = ['Алматы', 'Астана', 'Шымкент', 'Караганда', 'Актобе'];
// Взвешенный список каналов (преобладают WhatsApp Cloud и Baileys).
const CHANNELS_WEIGHTED: Channel[] = [
  'whatsapp_cloud',
  'whatsapp_cloud',
  'baileys',
  'baileys',
  'instagram',
];
const REASONS: EscalationReason[] = [
  'checkout',
  'real_photo',
  'aggression',
  'out_of_scope',
  'manual',
];

export interface MockData {
  conversations: ConversationRow[];
  events: EventRow[];
  escalations: EscalationRow[];
  orders: OrderRow[];
  salesDaily: SalesDailyRow[];
}

export function buildMockData(now: Date, days = 30): MockData {
  const conversations: ConversationRow[] = [];
  const events: EventRow[] = [];
  const escalations: EscalationRow[] = [];
  const orders: OrderRow[] = [];
  const salesDaily: SalesDailyRow[] = [];
  let seq = 0;

  for (let d = days - 1; d >= 0; d--) {
    const base = 3 + ((d * 7 + 5) % 5); // 3..7 обращений в день
    const perDay = d === 0 ? Math.max(2, base - 2) : base; // сегодня — неполный день
    for (let k = 0; k < perDay; k++) {
      seq++;
      const channel = CHANNELS_WEIGHTED[(seq + d) % CHANNELS_WEIGHTED.length];
      // Смещаем НАЗАД от now (чтобы все события были в прошлом).
      const createdMs = now.getTime() - d * DAY_MS - ((k * 53) % 9) * HOUR_MS - 7 * 60 * 1000;
      const createdAt = new Date(createdMs);
      const name = NAMES[seq % NAMES.length];
      const city = CITIES[seq % CITIES.length];
      const phone = '7708' + String(1_000_000 + ((seq * 13) % 9_000_000));
      const convId = `mock-${String(seq).padStart(4, '0')}`;

      // Демо-события: старт диалога и (для части) подтверждённая продажа — этого достаточно
      // для конверсии/каналов/счётчика «дошёл до заказа». Промежуточные этапы воронки убраны.
      const r = (seq * 37) % 100;
      const stages = ['conversation_started'];
      if (r < 18) stages.push('sale_confirmed');
      stages.forEach((type, i) => {
        events.push({
          conversation_id: convId,
          type,
          created_at: new Date(createdMs + i * 60_000).toISOString(),
        });
      });

      // Заказы: дошёл до продажи → handed_off; собрана сводка, но без продажи → draft.
      if (r < 18) {
        orders.push({
          conversation_id: convId,
          status: 'handed_off',
          created_at: new Date(createdMs + 4 * 60_000).toISOString(),
        });
      } else if (r < 30) {
        orders.push({
          conversation_id: convId,
          status: 'draft',
          created_at: new Date(createdMs + 4 * 60_000).toISOString(),
        });
      }

      let botEnabled = true;
      let status: ConversationStatus = 'open';

      const escalate = seq % 8 === 0; // ~12.5% диалогов эскалированы
      if (escalate) {
        const reason = REASONS[seq % REASONS.length];
        const active = seq % 3 !== 0; // часть активна, часть закрыта
        botEnabled = !active; // активная эскалация → бот выключен
        status = active ? 'handed_off' : 'closed';
        const escCreated = new Date(createdMs + 90_000);
        escalations.push({
          id: `esc-${convId}`,
          conversation_id: convId,
          reason,
          manager_notified_at: new Date(createdMs + 120_000).toISOString(),
          resolved_at: active ? null : new Date(createdMs + HOUR_MS).toISOString(),
          created_at: escCreated.toISOString(),
          channel,
          client_name: name,
        });
        events.push({
          conversation_id: convId,
          type: 'escalated',
          created_at: escCreated.toISOString(),
        });
      }

      const lastMs = Math.min(now.getTime() - 60_000, createdMs + 5 * 60_000);
      conversations.push({
        id: convId,
        channel,
        status,
        bot_enabled: botEnabled,
        created_at: createdAt.toISOString(),
        last_message_at: new Date(lastMs).toISOString(),
        client: { name, phone, city },
      });
    }

    // Одна запись продаж за день (демо), детерминированно по d; часть дней — без суммы.
    const salesDate = new Date(now.getTime() - d * DAY_MS).toISOString().slice(0, 10);
    const salesAt = new Date(now.getTime() - d * DAY_MS + 17 * HOUR_MS).toISOString();
    const dailyCount = 4 + ((d * 3 + 2) % 9); // 4..12
    salesDaily.push({
      id: `sales-${salesDate}`,
      consultant_id: DEFAULT_CONSULTANT_ID,
      date: salesDate,
      sales_count: dailyCount,
      amount_tenge: d % 4 === 0 ? null : dailyCount * (45_000 + ((d * 7) % 40_000)),
      channel: 'whatsapp',
      created_at: salesAt,
      updated_at: salesAt,
    });
  }

  return { conversations, events, escalations, orders, salesDaily };
}

// ── Демо-карточка диалога (когда Supabase не настроен) ──────────────────────
export interface MockConversationDetail {
  conversation: ConversationRow;
  messages: MessageRow[];
  activeEscalation: EscalationRow | null;
}

/** Детерминированный диалог с короткой перепиской — чтобы карточка рендерилась в демо-режиме. */
export function buildMockConversationDetail(id: string, now: Date): MockConversationDetail {
  const base = now.getTime() - 30 * 60 * 1000;
  const at = (offsetMin: number) => new Date(base + offsetMin * 60_000).toISOString();
  const conversation: ConversationRow = {
    id,
    channel: 'whatsapp_cloud',
    status: 'open',
    bot_enabled: true,
    created_at: at(0),
    last_message_at: new Date(now.getTime() - 60_000).toISOString(),
    client: { name: 'Айгерим', phone: '77081234567', city: 'Алматы' },
  };
  const messages: MessageRow[] = [
    {
      id: `${id}-m1`,
      conversation_id: id,
      sender: 'client',
      kind: 'text',
      text: 'Здравствуйте, нужен тонометр для пожилого человека',
      transcript: null,
      media_ref: null,
      created_at: at(1),
    },
    {
      id: `${id}-m2`,
      conversation_id: id,
      sender: 'bot',
      kind: 'text',
      text: 'Здравствуйте! Помогу подобрать под вашу задачу. Подскажите, нужен автоматический или полуавтоматический?',
      transcript: null,
      media_ref: null,
      created_at: at(2),
    },
    {
      id: `${id}-m3`,
      conversation_id: id,
      sender: 'client',
      kind: 'voice',
      text: null,
      transcript: 'Лучше автоматический, чтобы попроще в использовании',
      media_ref: 'mock://voice',
      created_at: at(3),
    },
    {
      id: `${id}-m4`,
      conversation_id: id,
      sender: 'manager',
      kind: 'text',
      text: 'Подключаюсь к диалогу, сейчас уточню наличие и помогу с выбором.',
      transcript: null,
      media_ref: null,
      created_at: at(4),
    },
  ];
  return { conversation, messages, activeEscalation: null };
}
