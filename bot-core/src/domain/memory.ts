// OWNER: PROMPT 1 (фундамент) — ЗАМОРОЖЕНО. Не менять в промтах 2–12.
//
// Порты слоя данных Supabase: MemoryService (слоёная память диалога) и
// ConversationService (состояние диалога/клиента + воронка событий CRM).
// Остатки/цены сюда НЕ кладутся (это 1С).

import type { Client, Conversation, Message } from './entities.js';
import type {
  Channel,
  ConversationStatus,
  EventType,
  MessageKind,
  MessageSender,
} from './enums.js';
import type { Uuid } from './ids.js';

/** Входной DTO для сохранения сообщения (без id/времени — их проставляет БД). */
export interface NewMessage {
  sender: MessageSender;
  kind: MessageKind;
  text?: string;
  transcript?: string;
  mediaRef?: string;
}

/**
 * Компактный, релевантный контекст для модели вместо «сырых 500 сообщений» (TZ §13):
 * свежие сообщения как есть + сжатая сводка старого + (опционально) релевантные детали.
 */
export interface MemoryContext {
  /** Краткосрочная память: последние сообщения как есть (хронологический порядок). */
  recentMessages: Message[];
  /** Сжатая сводка более старого диалога. null, если сворачивать ещё нечего. */
  summary: string | null;
  /** Релевантные детали из векторной памяти, если подгружены вместе с контекстом. */
  relevant?: string[];
}

export interface MemoryService {
  /** Собрать слоёный контекст диалога для передачи в модель. */
  loadContext(conversationId: Uuid): Promise<MemoryContext>;

  /** Сохранить сообщение (messages) и обновить слои памяти. Возвращает сохранённую запись. */
  append(conversationId: Uuid, message: NewMessage): Promise<Message>;

  /** Векторный поиск релевантных деталей прошлого по запросу (pgvector). */
  recall(conversationId: Uuid, query: string): Promise<string[]>;
}

/** Результат разрешения отправителя в клиента+диалог (get-or-create). */
export interface ResolvedConversation {
  client: Client;
  conversation: Conversation;
}

/** Частичное обновление данных клиента (инструмент save_client_info). */
export interface ClientInfoPatch {
  name?: string;
  phone?: string;
  city?: string;
}

/**
 * Состояние диалога/клиента и воронка CRM в Supabase. Отделено от MemoryService, чтобы
 * не смешивать «память для модели» и «состояние/аналитику».
 */
export interface ConversationService {
  /** Get-or-create клиента и диалога по идентификатору отправителя в канале. */
  resolve(params: { channel: Channel; channelUserId: string }): Promise<ResolvedConversation>;

  getById(conversationId: Uuid): Promise<Conversation | null>;

  /** Клиент диалога (канал + channelUserId) — для отправки сообщения менеджером из CRM. null если диалог/клиент не найден. */
  getClientByConversation(conversationId: Uuid): Promise<Client | null>;

  /** Флаг bot_enabled: false → бот по диалогу молчит (TZ §11). */
  isBotEnabled(conversationId: Uuid): Promise<boolean>;

  /** Включить/выключить бота по диалогу (эскалация и кнопка в CRM). */
  setBotEnabled(conversationId: Uuid, enabled: boolean): Promise<void>;

  /** Массово вкл/выкл бота во ВСЕХ диалогах (глобальная кнопка CRM). Возвращает число затронутых строк. */
  setAllBotEnabled(enabled: boolean): Promise<number>;

  setStatus(conversationId: Uuid, status: ConversationStatus): Promise<void>;

  /** Обновить last_message_at (вызывать на каждое сообщение). */
  touch(conversationId: Uuid): Promise<void>;

  /** Сохранить данные клиента (имя/телефон/город) — инструмент save_client_info. */
  updateClient(clientId: Uuid, patch: ClientInfoPatch): Promise<Client>;

  /** Записать событие воронки для CRM-аналитики. */
  logEvent(conversationId: Uuid, type: EventType, payload?: Record<string, unknown>): Promise<void>;
}
