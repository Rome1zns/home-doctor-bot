// OWNER: PROMPT 1 (фундамент) — ЗАМОРОЖЕНО. Не менять в промтах 2–12.
//
// Контракт инструментов модели (function calling). Имена инструментов — ARCHITECTURE §4.
// Реализация инструментов — core/tools.ts (PROMPT 10), но ТИПЫ здесь заморожены.
// Сервисы инструменты получают через замыкание фабрики createTools(), а НЕ через ToolContext.

import type { Channel, Language } from './enums.js';
import type { Uuid } from './ids.js';
import type { Logger } from '../config/logger.js';

/** Канонический список имён инструментов. */
export const TOOL_NAMES = [
  'knowledge_search',
  'check_availability',
  'find_analog',
  'cart_add',
  'cart_view',
  'cart_update',
  'build_order_summary',
  'save_client_info',
  'escalate_to_manager',
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

/**
 * Ожидаемые аргументы по имени инструмента (ориентир для JSON-схем PROMPT 10; формы DTO
 * уже заморожены в domain/cart.ts, memory.ts, escalation.ts — execute валидирует args в них):
 *   knowledge_search:    { query: string }
 *   check_availability:  { query: string }
 *   find_analog:         { product: string }
 *   cart_add:            { productRef: string; qty: number; params?: object }   → AddItemInput
 *   cart_update:         { productRef: string; qty?: number; params?: object }  → UpdateItemInput
 *   cart_view:           {}
 *   build_order_summary: {}
 *   save_client_info:    { name?: string; phone?: string; city?: string }       → ClientInfoPatch
 *   escalate_to_manager: { reason: EscalationReason; note?: string }            → EscalateInput
 *
 * ПРИМЕЧАНИЕ: имени клиента в ToolContext нет намеренно — при необходимости его берут из
 * ConversationService по ctx.clientId (сервис доступен в замыкании createTools).
 */

/**
 * Упрощённое JSON-Schema-описание параметров инструмента (формат OpenAI function calling).
 * Реализации заполняют конкретные properties/required.
 */
export interface JsonSchema {
  type: string;
  properties?: Record<string, JsonSchema | Record<string, unknown>>;
  items?: JsonSchema | Record<string, unknown>;
  required?: string[];
  enum?: unknown[];
  description?: string;
  [key: string]: unknown;
}

/**
 * Контекст вызова инструмента: данные, привязанные к текущему сообщению/диалогу.
 * Сервисы (inventory, knowledge, cart, ...) сюда НЕ кладутся — они в замыкании createTools.
 */
export interface ToolContext {
  conversationId: Uuid;
  clientId: Uuid;
  channel: Channel;
  /** Идентификатор отправителя в канале. */
  from: string;
  /** Язык клиента на момент сообщения. */
  language: Language;
  logger: Logger;
}

/** Результат работы инструмента — любое JSON-сериализуемое значение для модели. */
export type ToolResult = unknown;

export interface Tool {
  name: ToolName;
  /** Описание для модели: когда и зачем вызывать инструмент. */
  description: string;
  /** JSON-схема параметров. */
  parameters: JsonSchema;
  /** Исполнение инструмента. Бросать осмысленные ошибки — их перехватит агент. */
  execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>;
}
