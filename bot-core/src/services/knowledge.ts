// OWNER: PROMPT 4 (Knowledge: LightRAG) — реализация. Сигнатура фабрики сохранена.
//
// KnowledgeService — тонкий HTTP-клиент к Python-сервису LightRAG (config.lightrag.url, :9621).
// Смысловые вопросы о товарах/компании и аналоги (ARCHITECTURE §3.4). НЕ хранит остатки/цены —
// это 1С. Ответ LightRAG возвращается КАК ЕСТЬ (без сокращения/переформулирования) — короткую
// человеческую реплику собирает агент (PROMPT 9/10), не этот слой.
//
// Контракт подтверждён по http://localhost:9621/openapi.json:
//   POST /query  (НЕ потоковый — единый JSON-ответ; стрим живёт на /query/stream)
//   запрос:  { query: string, mode: 'naive'|'local'|'global'|'hybrid'|'mix',
//             top_k?: number, cosine_threshold?: number, include_references: true }
//   ответ:   { response: string,
//             references?: Array<{ reference_id: string; file_path: string;
//             content?: string[] | null }> | null }
//   auth:    опциональный заголовок X-API-Key (только если сервер сконфигурирован с ключом).

import type { AppConfig } from '../config/env.js';
import type { Logger } from '../config/logger.js';
import type {
  KnowledgeAnswer,
  KnowledgeQueryMode,
  KnowledgeQueryOptions,
  KnowledgeService,
} from '../domain/index.js';
import {
  DEFAULT_KNOWLEDGE_COSINE_THRESHOLD,
  DEFAULT_KNOWLEDGE_TOP_K,
  isEmptyRetrievalText,
} from '../core/guardrails.js';

/** Режим по умолчанию (контракт домена / ARCHITECTURE §3.4): mix = граф знаний + векторные чанки. */
const DEFAULT_MODE: KnowledgeQueryMode = 'mix';

/** Таймаут одного HTTP-запроса (RAG + LLM на стороне LightRAG может отвечать небыстро). */
const REQUEST_TIMEOUT_MS = 30_000;

/** Всего попыток (1 основная + ретраи) на временных сбоях: сеть, таймаут, 5xx, 429. */
const MAX_ATTEMPTS = 3;

/** Базовая задержка экспоненциального бэкоффа между попытками. */
const RETRY_BASE_DELAY_MS = 300;

/** Лимит символов тела ответа в диагностическом сообщении/логе об ошибке. */
const ERROR_BODY_LIMIT = 300;

export interface KnowledgeServiceDeps {
  config: AppConfig;
  logger: Logger;
}

/** Ошибка обращения к LightRAG. `status` — HTTP-код (если был ответ), `cause` — исходная ошибка. */
export class KnowledgeServiceError extends Error {
  readonly code = 'KNOWLEDGE_SERVICE_ERROR';
  readonly status?: number;
  override readonly cause?: unknown;

  constructor(message: string, details: { status?: number; cause?: unknown } = {}) {
    super(message);
    this.name = 'KnowledgeServiceError';
    this.status = details.status;
    this.cause = details.cause;
  }
}

interface LightRagRequest {
  query: string;
  mode: KnowledgeQueryMode;
  include_references: true;
  top_k: number;
  cosine_threshold: number;
}

/** Результат одной попытки после полного потребления ответа под таймаутом. */
type QueryOutcome =
  | { kind: 'answer'; answer: KnowledgeAnswer }
  | { kind: 'http'; status: number; snippet: string };

export function createKnowledgeService(deps: KnowledgeServiceDeps): KnowledgeService {
  const { url, apiKey } = deps.config.lightrag;
  const endpoint = `${url.replace(/\/+$/, '')}/query`;
  const log = deps.logger.child({ service: 'knowledge', url });

  return {
    async query(question: string, options?: KnowledgeQueryOptions): Promise<KnowledgeAnswer> {
      const text = question.trim();
      if (text.length === 0) {
        throw new KnowledgeServiceError('Пустой вопрос к базе знаний');
      }

      const mode = options?.mode ?? DEFAULT_MODE;
      const payload: LightRagRequest = {
        query: text,
        mode,
        include_references: true,
        top_k: isPositiveInteger(options?.topK) ? options.topK : DEFAULT_KNOWLEDGE_TOP_K,
        cosine_threshold: isPositiveNumber(options?.cosineThreshold)
          ? options.cosineThreshold
          : DEFAULT_KNOWLEDGE_COSINE_THRESHOLD,
      };
      const body = JSON.stringify(payload);

      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...(apiKey ? { 'X-API-Key': apiKey } : {}),
      };

      log.debug('query', {
        mode,
        topK: payload.top_k,
        cosineThreshold: payload.cosine_threshold,
        queryLen: text.length,
      });

      let lastError: unknown;
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        let outcome: QueryOutcome;
        try {
          // Таймаут охватывает И соединение, И чтение тела: undici-fetch резолвится уже на
          // заголовках, поэтому тело потребляем под тем же signal (см. requestWithTimeout).
          outcome = await requestWithTimeout(
            endpoint,
            { method: 'POST', headers, body },
            readOutcome,
          );
        } catch (error) {
          // Терминальная ошибка содержимого (пустой/нечитаемый ответ) — не ретраим.
          if (error instanceof KnowledgeServiceError) throw error;
          // Прочие отклонения fetch — сеть, таймаут (abort), обрыв тела — трактуем как временные.
          // url и заголовки валидируются на старте (loadConfig), поэтому перманентный TypeError
          // здесь практически исключён; ретраим best-effort.
          lastError = error;
          log.warn('query attempt failed (network/timeout)', {
            attempt,
            error: describeError(error),
          });
          if (attempt < MAX_ATTEMPTS) {
            await sleep(backoffDelay(attempt));
            continue;
          }
          break;
        }

        if (outcome.kind === 'answer') {
          log.debug('query ok', {
            mode,
            answerLen: outcome.answer.answer.length,
            sources: outcome.answer.sources?.length ?? 0,
          });
          return outcome.answer;
        }

        // Не-2xx: 5xx/429 — временно (ретраим), прочие 4xx — окончательная ошибка.
        if (isRetryableStatus(outcome.status) && attempt < MAX_ATTEMPTS) {
          lastError = new KnowledgeServiceError(`LightRAG ответил ${outcome.status}`, {
            status: outcome.status,
          });
          log.warn('query attempt failed (http)', {
            attempt,
            status: outcome.status,
            body: outcome.snippet,
          });
          await sleep(backoffDelay(attempt));
          continue;
        }
        log.error('query failed (http)', { status: outcome.status, body: outcome.snippet });
        throw new KnowledgeServiceError(`LightRAG вернул ошибку ${outcome.status}`, {
          status: outcome.status,
        });
      }

      log.error('query failed (exhausted retries)', {
        attempts: MAX_ATTEMPTS,
        error: describeError(lastError),
      });
      throw new KnowledgeServiceError('LightRAG недоступен', { cause: lastError });
    },
  };
}

/**
 * Выполнить запрос и ПОТРЕБИТЬ ответ под ЕДИНЫМ жёстким таймаутом. AbortController прерывает
 * и установление соединения, и чтение тела (undici-fetch резолвится на заголовках, а тело —
 * ленивый поток). Таймер снимается только после того, как `consume` полностью прочитал ответ,
 * поэтому зависший на середине тела сервер тоже будет прерван и отдан в ретрай.
 */
async function requestWithTimeout<T>(
  input: string,
  init: RequestInit,
  consume: (res: Response) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(input, { ...init, signal: controller.signal });
    return await consume(res);
  } finally {
    clearTimeout(timer);
  }
}

/** Потребить ответ: 2xx → разбор в KnowledgeAnswer, иначе — статус + срез тела для диагностики. */
async function readOutcome(res: Response): Promise<QueryOutcome> {
  if (res.ok) return { kind: 'answer', answer: await parseAnswer(res) };
  return { kind: 'http', status: res.status, snippet: await safeBodySnippet(res) };
}

/** Разобрать успешный ответ LightRAG в KnowledgeAnswer. Текст — КАК ЕСТЬ, без сокращения. */
async function parseAnswer(res: Response): Promise<KnowledgeAnswer> {
  let payload: unknown;
  try {
    payload = await res.json();
  } catch (error) {
    // Битый JSON (SyntaxError) — терминальная ошибка содержимого, ретраить бессмысленно.
    if (error instanceof SyntaxError) {
      throw new KnowledgeServiceError('LightRAG вернул нечитаемый ответ (не JSON)', {
        cause: error,
      });
    }
    // Прочее (abort по таймауту, обрыв тела на середине) — временный сбой: пробрасываем как есть,
    // чтобы цикл квалифицировал его как сеть/таймаут и ушёл в ретрай.
    throw error;
  }

  if (!isRecord(payload) || typeof payload['response'] !== 'string') {
    throw new KnowledgeServiceError('LightRAG вернул ответ без поля response');
  }

  const answer = payload['response'];
  if (isEmptyRetrievalText(answer)) {
    throw new KnowledgeServiceError('LightRAG вернул пустой контекст');
  }

  const sources = mapSources(payload['references']);
  const chunks = mapChunks(payload['references']);
  return {
    answer,
    ...(sources ? { sources } : {}),
    ...(chunks ? { chunks } : {}),
  };
}

/** references[] → плоский список источников (file_path, иначе reference_id), без дублей и пустых. */
function mapSources(value: unknown): string[] | undefined {
  const items = toArray(value);
  if (!items) return undefined;

  const seen = new Set<string>();
  const sources: string[] = [];
  for (const raw of items) {
    if (!isRecord(raw)) continue;
    const filePath = raw['file_path'];
    const referenceId = raw['reference_id'];
    const source =
      typeof filePath === 'string' && filePath.trim().length > 0
        ? filePath
        : typeof referenceId === 'string'
          ? referenceId
          : undefined;
    if (source === undefined) continue;
    const trimmed = source.trim();
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      sources.push(trimmed);
    }
  }
  return sources.length > 0 ? sources : undefined;
}

/** references[].content → сырые retrieval-чанки для grounding/evidence текущего хода. */
function mapChunks(value: unknown): string[] | undefined {
  const items = toArray(value);
  if (!items) return undefined;

  const chunks: string[] = [];
  for (const raw of items) {
    if (!isRecord(raw)) continue;
    const content = raw['content'];
    if (typeof content === 'string' && content.trim().length > 0) {
      chunks.push(content.trim());
      continue;
    }
    const list = toArray(content);
    if (!list) continue;
    for (const item of list) {
      if (typeof item === 'string' && item.trim().length > 0) {
        chunks.push(item.trim());
      }
    }
  }
  return chunks.length > 0 ? [...new Set(chunks)] : undefined;
}

async function safeBodySnippet(res: Response): Promise<string> {
  try {
    const text = await res.text();
    return text.length > ERROR_BODY_LIMIT ? `${text.slice(0, ERROR_BODY_LIMIT)}…` : text;
  } catch {
    return '';
  }
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

function backoffDelay(attempt: number): number {
  return RETRY_BASE_DELAY_MS * 2 ** (attempt - 1);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function toArray(value: unknown): unknown[] | undefined {
  return Array.isArray(value) ? (value as unknown[]) : undefined;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function isPositiveNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function describeError(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  if (typeof error === 'string') return error;
  return 'unknown error';
}
