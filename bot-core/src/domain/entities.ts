// OWNER: PROMPT 1 (фундамент) — ЗАМОРОЖЕНО. Не менять в промтах 2–12.
//
// Доменные сущности. Поля и их имена — зеркало таблиц в db/schema.sql (camelCase здесь ↔
// snake_case в Postgres). Сервисы маппят строки БД в эти типы и обратно.

import type { Uuid, IsoDateString, Tenge } from './ids.js';
import type {
  Channel,
  ConversationStatus,
  EscalationReason,
  EventType,
  MessageKind,
  MessageSender,
  OrderStatus,
} from './enums.js';

/** Клиент (физлицо, B2C). Данные собираются ботом по ходу диалога (TZ §19). */
export interface Client {
  id: Uuid;
  channel: Channel;
  /** Идентификатор пользователя в канале (например, WhatsApp JID/номер). */
  channelUserId: string;
  name: string | null;
  phone: string | null;
  city: string | null;
  createdAt: IsoDateString;
}

/** Диалог с клиентом. `botEnabled=false` → бот по диалогу молчит (TZ §11). */
export interface Conversation {
  id: Uuid;
  clientId: Uuid;
  channel: Channel;
  status: ConversationStatus;
  botEnabled: boolean;
  /**
   * Момент последнего ВКЛЮЧЕНИЯ бота («водяной знак»). null — бот никогда явно не переключался
   * (диалог по умолчанию включён) → ограничения по времени нет. При повторном включении бот
   * отвечает ТОЛЬКО на сообщения позже этой метки и не «догоняет» накопившийся хвост (см. watermark.ts).
   */
  botEnabledAt?: IsoDateString | null;
  createdAt: IsoDateString;
  lastMessageAt: IsoDateString;
}

/** Сообщение в истории диалога (краткосрочная память + аудит). */
export interface Message {
  id: Uuid;
  conversationId: Uuid;
  sender: MessageSender;
  kind: MessageKind;
  /** Текст сообщения (для kind=text или ответ бота). */
  text: string | null;
  /** Расшифровка голосового через Whisper (для kind=voice). */
  transcript: string | null;
  /** Ссылка на медиа во внешнем хранилище (для sticker/gif/image/voice). */
  mediaRef: string | null;
  createdAt: IsoDateString;
}

/** Свёрнутый кусок долговременной памяти с эмбеддингом (pgvector). */
export interface MemoryChunk {
  id: Uuid;
  conversationId: Uuid;
  summary: string;
  /** Эмбеддинг summary (text-embedding-3-small, 1536-мерный). null до индексации. */
  embedding: number[] | null;
  createdAt: IsoDateString;
}

/** Заказ. На выходе формируется сводка и передаётся менеджеру (TZ §9). */
export interface Order {
  id: Uuid;
  conversationId: Uuid;
  clientId: Uuid;
  status: OrderStatus;
  /** Итоговая сумма в тенге. */
  total: Tenge;
  createdAt: IsoDateString;
}

/** Позиция заказа/корзины. */
export interface OrderItem {
  id: Uuid;
  orderId: Uuid;
  /** Ссылка на товар в 1С (id/артикул). */
  productRef: string;
  name: string;
  qty: number;
  /** Уточнённые параметры позиции (размер корсета и т.п.), сверены с 1С. */
  paramsJson: Record<string, unknown> | null;
  /** Цена за единицу на момент сборки, в тенге. */
  price: Tenge;
}

/** Запись об эскалации менеджеру. */
export interface Escalation {
  id: Uuid;
  conversationId: Uuid;
  reason: EscalationReason;
  managerNotifiedAt: IsoDateString | null;
  resolvedAt: IsoDateString | null;
  createdAt: IsoDateString;
}

/** Событие воронки для CRM-аналитики (ARCHITECTURE §5). */
export interface Event {
  id: Uuid;
  conversationId: Uuid;
  type: EventType;
  payloadJson: Record<string, unknown> | null;
  createdAt: IsoDateString;
}
