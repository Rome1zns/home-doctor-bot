// LLM-клиент как узкий порт. Ровно та поверхность клиента OpenAI, которой пользуется ядро:
// chat.completions.create (agent/memory/vision), embeddings.create (memory), baseURL (whisper
// строит из него endpoint /audio/transcriptions). Типы параметров/ответов — из пакета `openai`
// (он остаётся зависимостью: эмбеддинги и Whisper ВСЕГДА идут в OpenAI, см. CLAUDE.md — слой LLM
// переключаем, инфраструктуру памяти/речи нет). Благодаря узкому интерфейсу настоящий клиент
// OpenAI и фасад Vertex (config/openai.ts → llm/vertex.ts) взаимозаменяемы БЕЗ правок
// бизнес-логики: переключатель — env LLM_PROVIDER, это же механизм отката.

import type OpenAI from 'openai';

/** Chat-поверхность: только non-streaming вариант (streaming в проекте не используется). */
export interface LlmChatCompletions {
  create(params: OpenAI.ChatCompletionCreateParamsNonStreaming): Promise<OpenAI.ChatCompletion>;
}

export interface LlmClient {
  /** Базовый URL REST OpenAI (Whisper: `${baseURL}/audio/transcriptions`). */
  baseURL: string;
  chat: { completions: LlmChatCompletions };
  /** Эмбеддинги — всегда настоящий OpenAI (совместимость pgvector-векторов memory_chunks). */
  embeddings: {
    create(params: OpenAI.EmbeddingCreateParams): Promise<OpenAI.CreateEmbeddingResponse>;
  };
}
