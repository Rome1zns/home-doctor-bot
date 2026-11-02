// Адаптер Vertex AI (Gemini) c OpenAI-совместимой поверхностью `chat.completions.create`.
// Ядро (agent/memory/vision) продолжает говорить на языке OpenAI-типов — адаптер конвертирует
// запрос в REST `:generateContent` и ответ обратно в форму ChatCompletion. Бизнес-логика,
// промпты и инструменты не меняются (требование миграции). Работает на чистом fetch — один код
// для Node (VPS) и Cloudflare Workers (nodejs_compat).
//
// Фолбэк: при недоступности основной модели (сеть/таймаут/429/5xx/404/пустой ответ) — ОДИН
// повтор тем же запросом на config.vertex.fallbackModel (gemini-2.5-flash). Ошибки авторизации
// (401/403) фолбэком не лечатся — пробрасываются сразу. Сбой обеих моделей → исключение, которое
// ловят существующие контуры (orchestrator generateAndSend → мягкий фолбэк; circuit-breaker
// сводки в memory.ts).
//
// ВАЖНО (стоимость/латентность): у Gemini 2.5 thinking-токены входят в maxOutputTokens, поэтому
// лимит ответа = max_completion_tokens вызова + thinkingBudget. Для gemini-2.5-pro бюджет
// отключить нельзя (минимум 128) — см. VERTEX_THINKING_BUDGET в .env.example.

import type OpenAI from 'openai';
import type { AppConfig } from '../config/env.js';
import type { Logger } from '../config/logger.js';
import type { LlmChatCompletions } from './types.js';
import type { TokenProvider } from './googleAuth.js';

/** Таймаут одного запроса к Vertex (мс) — как у клиента OpenAI (config/openai.ts). */
const VERTEX_TIMEOUT_MS = 30_000;
/** Потолок ответа, если вызывающий не передал max_completion_tokens (страховка). */
const DEFAULT_MAX_TOKENS = 800;
/** HTTP-статусы, при которых имеет смысл повтор на фолбэк-модели. */
const RETRIABLE_STATUS = new Set([404, 408, 429, 500, 502, 503, 504]);

/** Ошибка вызова Vertex AI. retriable=true → допустим повтор на фолбэк-модели. */
export class VertexError extends Error {
  readonly status: number | undefined;
  readonly retriable: boolean;
  constructor(
    message: string,
    options: { status?: number; retriable?: boolean; cause?: unknown } = {},
  ) {
    super(message, { cause: options.cause });
    this.name = 'VertexError';
    this.status = options.status;
    this.retriable = options.retriable ?? false;
  }
}

// ---------- Минимальные типы REST Gemini (только используемые поля) ----------

interface GeminiPart {
  text?: string;
  inlineData?: { mimeType: string; data: string };
  functionCall?: { name: string; args?: Record<string, unknown> };
  functionResponse?: { name: string; response: Record<string, unknown> };
  /** Служебные «мысли» модели (thinking) — в текст ответа не попадают. */
  thought?: boolean;
}

interface GeminiContent {
  role: 'user' | 'model';
  parts: GeminiPart[];
}

export interface GeminiRequest {
  systemInstruction?: { parts: Array<{ text: string }> };
  contents: GeminiContent[];
  tools?: Array<{
    functionDeclarations: Array<{
      name: string;
      description?: string;
      parameters?: Record<string, unknown>;
    }>;
  }>;
  toolConfig?: {
    functionCallingConfig: { mode: 'AUTO' | 'NONE' | 'ANY'; allowedFunctionNames?: string[] };
  };
  generationConfig: {
    maxOutputTokens: number;
    temperature?: number;
    thinkingConfig?: { thinkingBudget: number };
  };
}

export interface GeminiResponse {
  candidates?: Array<{
    content?: { role?: string; parts?: GeminiPart[] };
    finishReason?: string;
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
    totalTokenCount?: number;
  };
}

// ---------- Конвертация OpenAI → Gemini ----------

/** Текст из content OpenAI-сообщения (строка или массив text-частей). */
function textFromContent(
  content: string | null | undefined | ReadonlyArray<{ type?: string; text?: string }>,
): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  // Каст после Array.isArray: TS сужает union с ReadonlyArray до any[] — типизируем явно.
  const parts = content as ReadonlyArray<{ type?: string; text?: string }>;
  const texts: string[] = [];
  for (const part of parts) {
    if (part.type === 'text' && typeof part.text === 'string') texts.push(part.text);
  }
  return texts.join('\n');
}

/** Аргументы tool-call: модель шлёт строку JSON — назад в объект для functionCall.args. */
function parseArgs(raw: string | undefined): Record<string, unknown> {
  if (!raw || raw.trim().length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // невалидный JSON аргументов — отдаём пустой объект (модель переспросит)
  }
  return {};
}

/** Результат инструмента (строка из tool-сообщения) → JSON-объект для functionResponse. */
function toResponseObject(text: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { result: parsed };
  } catch {
    return { result: text };
  }
}

/** user-content OpenAI (строка или мультимодальные части) → части Gemini. */
function userParts(content: OpenAI.ChatCompletionUserMessageParam['content']): GeminiPart[] {
  if (typeof content === 'string') {
    return content.length > 0 ? [{ text: content }] : [];
  }
  const parts: GeminiPart[] = [];
  for (const part of content) {
    if (part.type === 'text') {
      if (part.text.length > 0) parts.push({ text: part.text });
    } else if (part.type === 'image_url') {
      // vision шлёт data-URL (core/vision.ts). Внешние URL Gemini REST не принимает.
      const match = /^data:([^;,]+);base64,(.+)$/s.exec(part.image_url.url);
      if (!match) {
        throw new VertexError('image_url: поддерживается только data-URL (base64)');
      }
      parts.push({ inlineData: { mimeType: match[1]!, data: match[2]! } });
    }
  }
  return parts;
}

/**
 * Полная конвертация параметров ChatCompletion в запрос `:generateContent`.
 * Экспортирована отдельно для юнит-тестов. params.model игнорируется — модель Vertex задаёт
 * конфиг (VERTEX_MODEL/VERTEX_FALLBACK_MODEL): единый маршрут текста, как и раньше.
 */
export function toGeminiRequest(
  params: OpenAI.ChatCompletionCreateParamsNonStreaming,
  thinkingBudget: number,
): GeminiRequest {
  const systemTexts: string[] = [];
  const contents: GeminiContent[] = [];
  // Карта id → имя инструмента: OpenAI связывает результат с вызовом по tool_call_id, Gemini —
  // по имени функции. Сообщения идут по порядку (assistant с tool_calls раньше своих tool-ответов),
  // поэтому карта, наполняемая по ходу обхода, корректна даже при повторе id между итерациями.
  const callIdToName = new Map<string, string>();

  // Gemini чувствителен к чередованию ролей: соседние части одной роли склеиваем в один content
  // (несколько tool-ответов подряд → один user-ход с несколькими functionResponse).
  const push = (role: 'user' | 'model', parts: GeminiPart[]): void => {
    if (parts.length === 0) return;
    const last = contents[contents.length - 1];
    if (last && last.role === role) {
      last.parts.push(...parts);
    } else {
      contents.push({ role, parts });
    }
  };

  for (const message of params.messages) {
    switch (message.role) {
      case 'system': {
        const text = textFromContent(message.content).trim();
        if (text.length > 0) systemTexts.push(text);
        break;
      }
      case 'user': {
        push('user', userParts(message.content));
        break;
      }
      case 'assistant': {
        const parts: GeminiPart[] = [];
        const text = textFromContent(message.content);
        if (text.length > 0) parts.push({ text });
        for (const toolCall of message.tool_calls ?? []) {
          callIdToName.set(toolCall.id, toolCall.function.name);
          parts.push({
            functionCall: { name: toolCall.function.name, args: parseArgs(toolCall.function.arguments) },
          });
        }
        push('model', parts);
        break;
      }
      case 'tool': {
        const name = callIdToName.get(message.tool_call_id) ?? 'unknown_tool';
        push('user', [
          { functionResponse: { name, response: toResponseObject(textFromContent(message.content)) } },
        ]);
        break;
      }
      default:
        // 'function' (legacy) и прочие роли в проекте не используются.
        break;
    }
  }

  const maxTokens = params.max_completion_tokens ?? params.max_tokens ?? DEFAULT_MAX_TOKENS;
  const request: GeminiRequest = {
    contents,
    generationConfig: {
      // thinking-токены Gemini 2.5 входят в maxOutputTokens — добавляем бюджет, иначе «мысли»
      // съедят лимит и ответ придёт пустым.
      maxOutputTokens: maxTokens + thinkingBudget,
      thinkingConfig: { thinkingBudget },
    },
  };
  if (typeof params.temperature === 'number') {
    request.generationConfig.temperature = params.temperature;
  }
  if (systemTexts.length > 0) {
    request.systemInstruction = { parts: [{ text: systemTexts.join('\n\n') }] };
  }

  if (params.tools && params.tools.length > 0) {
    request.tools = [
      {
        functionDeclarations: params.tools.map((tool) => {
          const decl: { name: string; description?: string; parameters?: Record<string, unknown> } =
            { name: tool.function.name };
          if (tool.function.description) decl.description = tool.function.description;
          if (tool.function.parameters) {
            decl.parameters = tool.function.parameters;
          }
          return decl;
        }),
      },
    ];
    const choice = params.tool_choice;
    if (choice === 'none') {
      request.toolConfig = { functionCallingConfig: { mode: 'NONE' } };
    } else if (choice === 'required') {
      request.toolConfig = { functionCallingConfig: { mode: 'ANY' } };
    } else if (typeof choice === 'object' && choice.type === 'function') {
      // Кодовый force-tool барьер guardrails (nextForcedToolChoice): принудить конкретный инструмент.
      request.toolConfig = {
        functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [choice.function.name] },
      };
    } else {
      request.toolConfig = { functionCallingConfig: { mode: 'AUTO' } };
    }
  }

  return request;
}

// ---------- Конвертация Gemini → OpenAI ----------

/**
 * Ответ `:generateContent` → форма OpenAI ChatCompletion (ровно те поля, что читает ядро:
 * choices[0].message.{content,tool_calls}, usage). Экспортирована отдельно для юнит-тестов.
 */
export function fromGeminiResponse(body: GeminiResponse, model: string): OpenAI.ChatCompletion {
  const candidate = body.candidates?.[0];
  const parts = candidate?.content?.parts ?? [];

  const toolCalls: OpenAI.ChatCompletionMessageToolCall[] = parts
    .filter((part) => part.functionCall != null)
    .map((part, index) => ({
      id: `call_${index + 1}`,
      type: 'function' as const,
      function: {
        name: part.functionCall!.name,
        arguments: JSON.stringify(part.functionCall!.args ?? {}),
      },
    }));

  let text = parts
    .filter((part) => typeof part.text === 'string' && part.thought !== true)
    .map((part) => part.text)
    .join('');
  if (text.length === 0 && toolCalls.length === 0) {
    text = parts.filter((part) => typeof part.text === 'string').map((part) => part.text).join('');
  }

  const message: OpenAI.ChatCompletionMessage = {
    role: 'assistant',
    content: text.length > 0 ? text : null,
    refusal: null,
  };
  if (toolCalls.length > 0) message.tool_calls = toolCalls;

  const finishReason: OpenAI.ChatCompletion.Choice['finish_reason'] =
    toolCalls.length > 0 ? 'tool_calls' : candidate?.finishReason === 'MAX_TOKENS' ? 'length' : 'stop';

  const usage = body.usageMetadata;

  return {
    id: `vertex-${Date.now().toString(36)}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, finish_reason: finishReason, logprobs: null }],
    usage: {
      prompt_tokens: usage?.promptTokenCount ?? 0,
      completion_tokens: usage?.candidatesTokenCount ?? 0,
      total_tokens: usage?.totalTokenCount ?? 0,
      completion_tokens_details: { reasoning_tokens: usage?.thoughtsTokenCount ?? 0 },
    },
  };
}

// ---------- Клиент с фолбэком ----------

export interface VertexChatDeps {
  config: AppConfig;
  logger: Logger;
  tokens: TokenProvider;
  /** Подмена fetch для тестов. */
  fetchImpl?: typeof fetch;
}

/** Человекочитаемое сообщение произвольной ошибки для логов. */
function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export function createVertexChatCompletions(deps: VertexChatDeps): LlmChatCompletions {
  const vertex = deps.config.vertex;
  const log = deps.logger.child({ component: 'vertex', project: vertex.projectId });
  const doFetch = deps.fetchImpl ?? globalThis.fetch;
  const baseUrl = deps.config.vertex.endpointBase;

  const endpointFor = (model: string): string => {
    if (baseUrl) {
      return `${baseUrl.replace(/\/+$/, '')}/v1/projects/${vertex.projectId}/locations/${vertex.location}/publishers/google/models/${model}:generateContent`;
    }
    return (
      `https://${vertex.location}-aiplatform.googleapis.com/v1/projects/${vertex.projectId}` +
      `/locations/${vertex.location}/publishers/google/models/${model}:generateContent`
    );
  };

  async function callModel(model: string, request: GeminiRequest): Promise<OpenAI.ChatCompletion> {
    let token = 'proxy-dummy-token';
    if (!baseUrl) {
      token = await deps.tokens.getToken();
    } else {
      try {
        token = await deps.tokens.getToken();
      } catch {
        // Ignored when proxy handles auth
      }
    }
    const startedAt = Date.now();

    let response: Response;
    try {
      response = await doFetch(endpointFor(model), {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
        signal: AbortSignal.timeout(VERTEX_TIMEOUT_MS),
      });
    } catch (error) {
      throw new VertexError(`Vertex AI ${model}: сеть/таймаут`, { retriable: true, cause: error });
    }

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new VertexError(`Vertex AI ${model}: HTTP ${response.status}`, {
        status: response.status,
        retriable: RETRIABLE_STATUS.has(response.status),
        cause: detail.slice(0, 500),
      });
    }

    let body: GeminiResponse;
    try {
      body = (await response.json()) as GeminiResponse;
    } catch (error) {
      throw new VertexError(`Vertex AI ${model}: невалидный JSON ответа`, {
        retriable: true,
        cause: error,
      });
    }

    const completion = fromGeminiResponse(body, model);
    const message = completion.choices[0]?.message;
    const hasContent =
      (message?.content != null && message.content.length > 0) ||
      (message?.tool_calls?.length ?? 0) > 0;
    if (!hasContent) {
      // Пустой ответ (нет candidates/parts) — считаем сбоем модели, пригодным для фолбэка.
      throw new VertexError(`Vertex AI ${model}: пустой ответ модели`, { retriable: true });
    }

    // Наблюдаемость: латентность и токены каждого вызова (для проверки скорости/стоимости).
    log.info('llm вызов', {
      model,
      latencyMs: Date.now() - startedAt,
      promptTokens: body.usageMetadata?.promptTokenCount ?? 0,
      outputTokens: body.usageMetadata?.candidatesTokenCount ?? 0,
      thoughtsTokens: body.usageMetadata?.thoughtsTokenCount ?? 0,
      totalTokens: body.usageMetadata?.totalTokenCount ?? 0,
    });
    return completion;
  }

  return {
    async create(
      params: OpenAI.ChatCompletionCreateParamsNonStreaming,
    ): Promise<OpenAI.ChatCompletion> {
      const request = toGeminiRequest(params, vertex.thinkingBudget);
      const chain =
        vertex.fallbackModel && vertex.fallbackModel !== vertex.model
          ? [vertex.model, vertex.fallbackModel]
          : [vertex.model];

      let lastError: unknown;
      for (let i = 0; i < chain.length; i++) {
        const model = chain[i]!;
        try {
          return await callModel(model, request);
        } catch (error) {
          lastError = error;
          const retriable = error instanceof VertexError && error.retriable;
          if (retriable && i < chain.length - 1) {
            log.warn('модель недоступна — фолбэк на резервную', {
              model,
              next: chain[i + 1],
              error: describeError(error),
            });
            continue;
          }
          throw error;
        }
      }
      // Недостижимо (последняя итерация либо вернула, либо бросила) — страховка типов.
      throw lastError instanceof Error ? lastError : new VertexError('Vertex AI: сбой всех моделей');
    },
  };
}
