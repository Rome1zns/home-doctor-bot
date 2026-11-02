// OWNER: PROMPT 1 (фундамент) — ЗАМОРОЖЕНО. Не менять в промтах 2–12.
//
// Перечисления домена. Значения совпадают со значениями колонок в db/schema.sql —
// при изменении любого из них синхронизировать CHECK-констрейнты в схеме.

/** Канал связи. Совпадает с переменной окружения CHANNEL. */
export const CHANNELS = ['baileys', 'whatsapp_cloud', 'instagram'] as const;
export type Channel = (typeof CHANNELS)[number];

/**
 * Тип входящего/исходящего сообщения. Определяется по типу вложения БЕЗ vision-затрат
 * (TZ §8.3): стикер/gif → позитивная реакция; image (реальное фото) → принудительная
 * эскалация менеджеру.
 */
export const MESSAGE_KINDS = ['text', 'voice', 'sticker', 'gif', 'image'] as const;
export type MessageKind = (typeof MESSAGE_KINDS)[number];

/** Автор сообщения в истории диалога. */
export const MESSAGE_SENDERS = ['client', 'bot', 'manager'] as const;
export type MessageSender = (typeof MESSAGE_SENDERS)[number];

/** Состояние диалога. `handed_off` — диалог передан менеджеру (bot_enabled=false). */
export const CONVERSATION_STATUSES = ['open', 'handed_off', 'closed'] as const;
export type ConversationStatus = (typeof CONVERSATION_STATUSES)[number];

/** Состояние заказа (ARCHITECTURE §5). */
export const ORDER_STATUSES = ['draft', 'handed_off'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

/** Причина эскалации менеджеру (TZ §11, четыре триггера + ручная из CRM). */
export const ESCALATION_REASONS = [
  'checkout',
  'real_photo',
  'aggression',
  'out_of_scope',
  'manual',
] as const;
export type EscalationReason = (typeof ESCALATION_REASONS)[number];

/** Точки воронки для CRM (ARCHITECTURE §5). */
export const EVENT_TYPES = [
  'conversation_started',
  'message_received',
  'knowledge_queried',
  'availability_checked',
  'analog_offered',
  'cart_created',
  'cart_updated',
  'order_summary_built',
  'client_info_saved',
  'escalated',
  'bot_disabled',
  'bot_enabled',
  'sale_confirmed',
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

/**
 * Язык клиента. Русский — приоритет, казахский — обязателен (TZ §7).
 * `unknown` — язык ещё не определён.
 */
export const LANGUAGES = ['ru', 'kz', 'unknown'] as const;
export type Language = (typeof LANGUAGES)[number];

/** Режим работы провайдера 1С. Совпадает с переменной окружения ONE_C_MODE. */
export const ONE_C_MODES = ['mock', 'live'] as const;
export type OneCMode = (typeof ONE_C_MODES)[number];
