// OWNER: PROMPT 1 (фундамент) — ЗАМОРОЖЕНО. Не менять в промтах 2–12.
//
// Порт базы ЗНАНИЙ о товарах и компании. Тонкий HTTP-клиент к Python-сервису LightRAG
// (http://localhost:9621). Отвечает на смысловые вопросы (что подходит, аналоги, факты
// о компании). НЕ хранит остатки и цены — это 1С (ARCHITECTURE §3.4).

/** Режим запроса LightRAG. По умолчанию реализация выбирает `mix`. */
export type KnowledgeQueryMode = 'naive' | 'local' | 'global' | 'hybrid' | 'mix';

export interface KnowledgeQueryOptions {
  mode?: KnowledgeQueryMode;
  /** Ограничение длины/числа источников — на усмотрение реализации. */
  topK?: number;
  /** Порог сходства retrieval, если конкретный адаптер его поддерживает. */
  cosineThreshold?: number;
}

export interface KnowledgeAnswer {
  /** Содержательный ответ LightRAG (смысл, не наличие). */
  answer: string;
  /** Источники/цитаты, если сервис их возвращает. */
  sources?: string[];
  /** Сырые чанки retrieval для grounding/evidence текущего хода. */
  chunks?: string[];
}

export interface KnowledgeService {
  query(question: string, options?: KnowledgeQueryOptions): Promise<KnowledgeAnswer>;
}
