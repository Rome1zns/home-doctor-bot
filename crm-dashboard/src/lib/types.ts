// Типы read-модели дашборда. Значения union'ов совпадают с источником правды —
// bot-core/src/domain/enums.ts и bot-core/src/db/schema.sql (контракты заморожены).
// Здесь это локальные определения, потому что crm-dashboard — отдельный workspace
// (Next.js) и не импортирует доменные порты ядра.

export const CHANNELS = ['baileys', 'whatsapp_cloud', 'instagram'] as const;
export type Channel = (typeof CHANNELS)[number];

export const CHANNEL_LABELS: Record<Channel, string> = {
  baileys: 'WhatsApp (тест)',
  whatsapp_cloud: 'WhatsApp',
  instagram: 'Instagram',
};

export const CONVERSATION_STATUSES = ['open', 'handed_off', 'closed'] as const;
export type ConversationStatus = (typeof CONVERSATION_STATUSES)[number];

export const CONVERSATION_STATUS_LABELS: Record<ConversationStatus, string> = {
  open: 'Активен',
  handed_off: 'У менеджера',
  closed: 'Закрыт',
};

export const ESCALATION_REASONS = [
  'checkout',
  'real_photo',
  'aggression',
  'out_of_scope',
  'manual',
] as const;
export type EscalationReason = (typeof ESCALATION_REASONS)[number];

export const ESCALATION_REASON_LABELS: Record<EscalationReason, string> = {
  checkout: 'Оформление чека',
  real_photo: 'Реальное фото',
  aggression: 'Агрессия клиента',
  out_of_scope: 'Вне компетенции',
  manual: 'Вручную из админ-панели',
};

// ── Строки read-модели (то, что реально нужно дашборду) ─────────────────────

export interface ClientInfo {
  name: string | null;
  phone: string | null;
  city: string | null;
}

export interface ConversationRow {
  id: string;
  channel: Channel;
  status: ConversationStatus;
  bot_enabled: boolean;
  created_at: string;
  last_message_at: string;
  client: ClientInfo | null;
}

export interface EventRow {
  conversation_id: string;
  type: string;
  created_at: string;
}

export interface EscalationRow {
  id: string;
  conversation_id: string;
  reason: EscalationReason;
  manager_notified_at: string | null;
  resolved_at: string | null;
  created_at: string;
  channel: Channel | null;
  client_name: string | null;
}

// ── Сообщения (карточка диалога) ────────────────────────────────────────────
export const MESSAGE_SENDERS = ['client', 'bot', 'manager'] as const;
export type MessageSender = (typeof MESSAGE_SENDERS)[number];

export const MESSAGE_SENDER_LABELS: Record<MessageSender, string> = {
  client: 'Клиент',
  bot: 'Бот',
  manager: 'Менеджер',
};

export const MESSAGE_KINDS = ['text', 'voice', 'sticker', 'gif', 'image'] as const;
export type MessageKind = (typeof MESSAGE_KINDS)[number];

// Подпись типа для нетекстовых вложений (без проигрывания — только метка).
export const MESSAGE_KIND_LABELS: Record<MessageKind, string> = {
  text: 'Текст',
  voice: 'Голосовое',
  sticker: 'Стикер',
  gif: 'GIF',
  image: 'Фото',
};

export interface MessageRow {
  id: string;
  conversation_id: string;
  sender: MessageSender;
  kind: MessageKind;
  text: string | null;
  transcript: string | null;
  media_ref: string | null;
  created_at: string;
}

// ── Заказы (для «дошли до заказа») ──────────────────────────────────────────
export const ORDER_STATUSES = ['draft', 'handed_off'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export interface OrderRow {
  conversation_id: string;
  status: OrderStatus;
  created_at: string;
}

// ── Производный статус диалога для UI (бриф) ─────────────────────────────────
// Вычисляется из bot_enabled + активной эскалации + status. Приоритет:
// escalated > closed > manager > bot (см. deriveStatus в aggregate.ts).
export const DERIVED_STATUSES = ['escalated', 'closed', 'manager', 'bot'] as const;
export type DerivedStatus = (typeof DERIVED_STATUSES)[number];

export const DERIVED_STATUS_LABELS: Record<DerivedStatus, string> = {
  escalated: 'Нужен менеджер',
  closed: 'Закрыт',
  manager: 'Ведёт менеджер',
  bot: 'Ведёт бот',
};

// CSS-класс бейджа на каждый производный статус (переиспользуем существующие классы).
export const DERIVED_STATUS_BADGE: Record<DerivedStatus, string> = {
  escalated: 'badge--active', // красный
  closed: 'badge--closed', // серый
  manager: 'badge--handed_off', // янтарный
  bot: 'badge--open', // синий
};

// ── Ежедневные продажи (ручная веб-фиксация) ────────────────────────────────
// Один консультант сейчас; consultant_id — задел под нескольких (см. schema.sql).
export const DEFAULT_CONSULTANT_ID = 'default';

export interface SalesDailyRow {
  id: string;
  consultant_id: string;
  date: string; // YYYY-MM-DD
  sales_count: number;
  amount_tenge: number | null;
  channel: string;
  created_at: string;
  updated_at: string;
}

export type DataSource = 'supabase' | 'mock';
