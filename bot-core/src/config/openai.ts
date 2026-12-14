// OWNER: PROMPT 1 (фундамент). Сигнатура createOpenAIClient(config) сохранена (заморозка),
// возвращаемый тип сужен до порта LlmClient (структурное подмножество клиента OpenAI — оба
// рантайма и тесты совместимы без правок).
//
// Роутер LLM-провайдера (миграция на Gemini, 2026-07):
//  - LLM_PROVIDER=openai (дефолт) → настоящий клиент OpenAI, как раньше. Это же — путь ОТКАТА.
//  - LLM_PROVIDER=vertex → фасад: chat.completions → Vertex AI (Gemini, llm/vertex.ts);
//    embeddings и baseURL → настоящий OpenAI (эмбеддинги pgvector и Whisper НЕ мигрируют —
//    смена эмбеддинг-модели сломала бы сохранённые векторы memory_chunks).
// Один ключ OPENAI_API_KEY на Whisper/эмбеддинги остаётся обязательным при любом провайдере.

import OpenAI from 'openai';
import type { AppConfig } from './env.js';
import { createLogger } from './logger.js';
import type { LlmClient } from '../llm/types.js';
import { createTokenProvider } from '../llm/googleAuth.js';
import { createVertexChatCompletions } from '../llm/vertex.js';

let cached: LlmClient | null = null;

/** Таймаут одного запроса к OpenAI (мс). Дефолт SDK — 10 минут: слишком долго держит лок диалога. */
const OPENAI_TIMEOUT_MS = 30_000;
/** Сколько раз SDK повторит запрос при сетевых/5xx ошибках. */
const OPENAI_MAX_RETRIES = 2;

/**
 * Обёртка над chat.completions.create для OpenRouter: отключает reasoning по умолчанию
 * (`reasoning: { effort: 'none' }`), чтобы thinking-модели (например, Qwen 3.7) не сжигали
 * бюджет `max_completion_tokens` в рассуждениях и не возвращали пустой `content`.
 */
export function createOpenRouterChatCompletions(
  completions: LlmClient['chat']['completions'],
): LlmClient['chat']['completions'] {
  return {
    create: (params) => {
      const record = params as unknown as Record<string, unknown>;
      const body = 'reasoning' in record ? record : { ...record, reasoning: { effort: 'none' } };
      return completions.create(body as unknown as OpenAI.ChatCompletionCreateParamsNonStreaming);
    },
  };
}

/**
 * Получить общий LLM-клиент (ленивый синглтон). Провайдер chat-вызовов выбирает
 * config.llm.provider; эмбеддинги/Whisper всегда обслуживает OpenAI.
 */
export function createOpenAIClient(config: AppConfig): LlmClient {
  if (cached) return cached;
  const openai = new OpenAI({
    apiKey: config.openai.apiKey,
    timeout: OPENAI_TIMEOUT_MS,
    maxRetries: OPENAI_MAX_RETRIES,
    // Нативный undici-fetch (Node 18+) вместо встроенного в SDK node-fetch: на Node 24 node-fetch
    // рвёт gzip-поток ответа («Invalid response body … Premature close»), из-за чего падал весь
    // конвейер агента. Прямой запрос/undici работают стабильно. Каст — из-за номинального расхождения
    // типов undici `fetch` и SDK-типа `Fetch` (рантайм-совместимы).
    fetch: globalThis.fetch as unknown as NonNullable<
      ConstructorParameters<typeof OpenAI>[0]
    >['fetch'],
  });

  const openrouterKey = process.env.OPENROUTER_API_KEY?.trim();
  const embeddingsClient = openrouterKey
    ? new OpenAI({
        apiKey: openrouterKey,
        baseURL: 'https://openrouter.ai/api/v1',
        timeout: OPENAI_TIMEOUT_MS,
        maxRetries: 1,
        fetch: globalThis.fetch as unknown as NonNullable<
          ConstructorParameters<typeof OpenAI>[0]
        >['fetch'],
      })
    : openai;

  if (config.llm.provider === 'openrouter') {
    const openrouterApiKey = process.env.OPENROUTER_API_KEY?.trim() || config.openai.apiKey;
    const openrouterClient = new OpenAI({
      apiKey: openrouterApiKey,
      baseURL: 'https://openrouter.ai/api/v1',
      timeout: OPENAI_TIMEOUT_MS,
      maxRetries: OPENAI_MAX_RETRIES,
      fetch: globalThis.fetch as unknown as NonNullable<
        ConstructorParameters<typeof OpenAI>[0]
      >['fetch'],
    });
    cached = {
      baseURL: openrouterClient.baseURL,
      chat: {
        completions: createOpenRouterChatCompletions({
          create: (params) => openrouterClient.chat.completions.create(params),
        }),
      },
      embeddings: {
        create: (params) => openrouterClient.embeddings.create(params),
      },
    };
    return cached;
  }

  if (config.llm.provider === 'vertex') {
    // Валидация env гарантирует наличие ключа при provider=vertex (config/env.ts).
    const serviceAccountJson = config.vertex.serviceAccountJson ?? '';
    const logger = createLogger({ bindings: { component: 'llm' } });
    const tokens = createTokenProvider({ serviceAccountJson, logger });
    const vertexChat = createVertexChatCompletions({ config, logger, tokens });
    cached = {
      baseURL: openai.baseURL,
      chat: { completions: vertexChat },
      embeddings: {
        create: (params) => embeddingsClient.embeddings.create(params),
      },
    };
    return cached;
  }

  cached = openai;
  return cached;
}
