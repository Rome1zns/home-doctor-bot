// OWNER: PROMPT 1 (фундамент) — ЗАМОРОЖЕНО. Не менять в промтах 2–12.
//
// Порт агента: цикл function calling вокруг модели gpt-5.4-nano (одна модель, без
// маршрутизации). Оркестратор зависит только от AgentRunner и не знает про OpenAI SDK.

import type { ToolContext, ToolName, Tool } from './tools.js';

/**
 * Ход истории диалога, переданный модели как контекст.
 * Маппинг из MemoryContext.recentMessages (Message) делает оркестратор (PROMPT 11):
 *   sender 'client' → 'user'; sender 'bot' → 'assistant'; sender 'manager' → 'assistant';
 *   content: для kind='voice' — transcript, иначе — text (пустые/медиа без текста — пропускать).
 */
export interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface AgentRunInput {
  /** Системный промпт (правила, тон, медграница, язык) — от PromptBuilder. */
  systemPrompt: string;
  /** Свёрнутая сводка старого диалога, если есть (из MemoryContext.summary). */
  summary?: string;
  /** Релевантные детали из векторной памяти (из MemoryContext.relevant) — слоёная память (TZ §13). */
  relevant?: string[];
  /** Краткосрочная история (последние сообщения). */
  history: ChatTurn[];
  /** Текущее сообщение клиента (текст либо расшифровка голоса). */
  userMessage: string;
  /** Доступные инструменты (привязаны к сервисам через замыкание). */
  tools: Tool[];
  /** Контекст вызова, прокидывается в каждый Tool.execute. */
  context: ToolContext;
}

/** Запись об одном вызове инструмента в ходе прогона. */
export interface ToolInvocation {
  name: ToolName;
  args: Record<string, unknown>;
  result: unknown;
  /** Текст ошибки, если инструмент бросил исключение. */
  error?: string;
}

export interface AgentRunResult {
  /** Финальный текстовый ответ модели клиенту. */
  reply: string;
  /** Все вызовы инструментов за прогон (для логирования/событий). */
  toolInvocations: ToolInvocation[];
}

export interface AgentRunner {
  run(input: AgentRunInput): Promise<AgentRunResult>;
}
