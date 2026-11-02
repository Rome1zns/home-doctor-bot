// OWNER: PROMPT 5 (Память + слой данных Supabase) — реализация. Сигнатуры фабрики/портов заморожены.
//
// MemoryService — слоёная память диалога (TZ §13): свежие сообщения как есть + сжатая сводка
// старого + векторный recall (pgvector). Эмбеддинги — через общий клиент OpenAI
// (text-embedding-3-small, 1536). Сворачивание — gpt-5.4-nano.
//
// ВЛАДЕНИЕ ДАННЫМИ (CLAUDE.md, ARCHITECTURE §3.4): остатки/цены НИКОГДА не попадают в
// memory_chunks. Гарантия в КОДЕ (а не только в промпте): summary прогоняется через
// stripStockPrice() перед записью — модель может «протечь» цену/бренд/стоп-слова, скраб удалит.

import type { SupabaseClient } from '@supabase/supabase-js';
import type { LlmClient } from '../llm/types.js';
import type { AppConfig } from '../config/env.js';
import type { Logger } from '../config/logger.js';
import type {
  IsoDateString,
  MemoryContext,
  MemoryService,
  Message,
  MessageKind,
  MessageSender,
  NewMessage,
  Uuid,
} from '../domain/index.js';
import { sanitizeMemoryText } from '../core/guardrails.js';

export interface MemoryServiceDeps {
  db: SupabaseClient;
  /** LLM-клиент: сводка идёт через провайдер по LLM_PROVIDER, эмбеддинги — всегда OpenAI. */
  openai: LlmClient;
  config: AppConfig;
  logger: Logger;
}

const MESSAGES_TABLE = 'messages';
const MEMORY_CHUNKS_TABLE = 'memory_chunks';

/** Сколько последних сообщений отдаём модели «как есть» (краткосрочная память). */
const RECENT_WINDOW = 12;
/** Порог несвёрнутых сообщений, после которого сворачиваем диалог в новую сводку. */
const SUMMARIZE_TRIGGER = 20;
/**
 * Safety-предел чтения несвёрнутого хвоста (loadContext и свёртка). В норме хвост держится
 * между RECENT_WINDOW и SUMMARIZE_TRIGGER, лимит не задевается; backstop от безлимитного
 * чтения при устойчивом сбое свёртки (B9). ≥ SUMMARIZE_TRIGGER с запасом.
 */
const MAX_CONTEXT_MESSAGES = 60;
/** Граница «всё свёрнуто» по умолчанию (нет ни одной сводки). */
const EPOCH_ISO = '1970-01-01T00:00:00.000Z';
/**
 * Кулдаун circuit-breaker’а свёртки: после сбоя не пытаемся сворачивать снова на каждом
 * append (10 минут), чтобы не дёргать падающую модель/БД и не перечитывать хвост (B9).
 */
const SUMMARIZE_FAIL_COOLDOWN_MS = 10 * 60_000;
/** Размерность эмбеддинга: 3072 для text-embedding-3-large, иначе 1536. */
function resolveEmbedDim(model: string | undefined): number {
  return model && (model.includes('large') || model.includes('3072')) ? 3072 : 1536;
}
/** Сколько свежих чанков подтягиваем для in-TS косинус-поиска (чанков на диалог — единицы). */
const RECALL_FETCH = 50;
/** Сколько релевантных сводок возвращает recall. */
const RECALL_TOP = 3;

/** Ошибка сервиса памяти (сбой OpenAI/эмбеддингов). */
export class MemoryServiceError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'MemoryServiceError';
  }
}

interface MessageRow {
  id: Uuid;
  conversation_id: Uuid;
  sender: MessageSender;
  kind: MessageKind;
  text: string | null;
  transcript: string | null;
  media_ref: string | null;
  created_at: IsoDateString;
}

interface ChunkRow {
  summary: string;
  embedding: number[] | string | null;
  created_at: IsoDateString;
}

interface DbResult<T> {
  data: T;
  error: { message: string } | null;
}

async function runQuery<T>(query: PromiseLike<unknown>): Promise<DbResult<T>> {
  return (await query) as DbResult<T>;
}

function mapMessage(row: MessageRow): Message {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    sender: row.sender,
    kind: row.kind,
    text: row.text,
    transcript: row.transcript,
    mediaRef: row.media_ref,
    createdAt: row.created_at,
  };
}

function scrubMessage(message: Message): Message {
  return {
    ...message,
    text: message.text === null ? null : sanitizeMemoryText(message.text),
    transcript: message.transcript === null ? null : sanitizeMemoryText(message.transcript),
  };
}

function scrubNewMessage(message: NewMessage): NewMessage {
  return {
    ...message,
    text: message.text === undefined ? undefined : sanitizeMemoryText(message.text),
    transcript: message.transcript === undefined ? undefined : sanitizeMemoryText(message.transcript),
  };
}

/**
 * Удалить из текста цены и числовые остатки (защита владения данными в коде, а не только в
 * промпте). Консервативно: редактирует число ТОЛЬКО рядом с валютой/единицей наличия, чтобы
 * не задеть дозировки вроде «2 раза в день». Экспортируется для прямого юнит-теста.
 */
export function stripStockPrice(text: string): string {
  return sanitizeMemoryText(text);
}

/** Эмбеддинг pgvector через PostgREST читается строкой "[..]" — приводим к number[]. */
function parseEmbedding(value: number[] | string | null): number[] | null {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) ? (parsed as number[]) : null;
    } catch {
      return null;
    }
  }
  return null;
}

/** Записать вектор в текстовом формате pgvector. */
function formatVector(vec: number[]): string {
  return `[${vec.join(',')}]`;
}

function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length) return -1;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  if (na === 0 || nb === 0) return -1;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

const SENDER_LABELS: Record<MessageSender, string> = {
  client: 'Клиент',
  bot: 'Бот',
  manager: 'Консультант',
};

/** Системный промпт сворачивания. Жёстко запрещает цены/остатки (вместе с code-скрабом). */
const SUMMARIZE_SYSTEM_PROMPT =
  'Ты сворачиваешь историю диалога аптеки медицинских изделий в краткую сводку для памяти бота. ' +
  'Сохрани: намерения и потребности клиента, выбранные/обсуждённые товары и категории, ' +
  'уточнённые параметры (размер и т.п.), договорённости и открытые вопросы. ' +
  'СТРОГО ЗАПРЕЩЕНО включать любые цены, суммы в тенге (₸/тг/тенге), ценовые ДИАПАЗОНЫ ' +
  '(«от N до M») и числовые остатки/наличие (они живут только в 1С и устаревают): если в ' +
  'диалоге звучала цена, диапазон цен или остаток — опусти число, оставь только факт интереса ' +
  'к товару. Пиши по-русски, сжато, без воды.';

export function createMemoryService(deps: MemoryServiceDeps): MemoryService {
  const log = deps.logger.child({ service: 'memory' });
  const db = deps.db;

  // Время последнего сбоя свёртки по диалогу (circuit-breaker, B9). На уровне инстанса сервиса,
  // не модуля — изоляция между тестами и отсутствие глобального состояния.
  const summarizeFailedAt = new Map<Uuid, number>();

  // In-flight guard свёртки по диалогу: summarizeFailedAt стерёг ТОЛЬКО провалы, а не успешные
  // параллельные свёртки. Ответ менеджера (admin-путь — вне локов оркестратора) одновременно с
  // append оркестратора оба пересекали бы порог и оба вставили бы почти одинаковый чанк с одной
  // границей. Пока свёртка диалога в полёте — остальные пропускают её (одна за раз на диалог).
  const summarizeInFlight = new Map<Uuid, Promise<void>>();

  async function fetchLastChunk(conversationId: Uuid): Promise<ChunkRow | null> {
    const { data, error } = await runQuery<ChunkRow | null>(
      db
        .from(MEMORY_CHUNKS_TABLE)
        .select('summary, embedding, created_at')
        .eq('conversation_id', conversationId)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle(),
    );
    if (error) {
      throw new Error(`memory_chunks: не удалось прочитать сводку: ${error.message}`);
    }
    return data ?? null;
  }

  /**
   * Свернуть несвёрнутый «хвост» диалога в новую сводку, если он дорос до порога. In-flight guard:
   * пока свёртка диалога выполняется, параллельные вызовы её пропускают (одна за раз на диалог) —
   * иначе два параллельных append (оркестратор + admin-ответ менеджера) задвоили бы чанк границы.
   */
  function maybeSummarize(conversationId: Uuid): Promise<void> {
    const inFlight = summarizeInFlight.get(conversationId);
    if (inFlight) return inFlight;

    const promise = doSummarize(conversationId).finally(() => {
      summarizeInFlight.delete(conversationId);
    });
    summarizeInFlight.set(conversationId, promise);
    return promise;
  }

  /** Тело свёртки. Вызывается строго по одному на диалог через maybeSummarize (in-flight guard). */
  async function doSummarize(conversationId: Uuid): Promise<void> {
    // Circuit-breaker (B9): при недавнем сбое свёртки не зовём падающий OpenAI на каждом append
    // и не перечитываем хвост — ждём кулдаун.
    const failedAt = summarizeFailedAt.get(conversationId);
    if (failedAt !== undefined && Date.now() - failedAt < SUMMARIZE_FAIL_COOLDOWN_MS) {
      return;
    }

    const lastChunk = await fetchLastChunk(conversationId);
    const watermark = lastChunk?.created_at ?? EPOCH_ISO;

    const { data: newRows, error } = await runQuery<MessageRow[]>(
      db
        .from(MESSAGES_TABLE)
        .select('*')
        .eq('conversation_id', conversationId)
        .gt('created_at', watermark)
        .order('created_at', { ascending: true })
        .limit(MAX_CONTEXT_MESSAGES), // backstop от безлимитного перечитывания хвоста (B9)
    );
    if (error) {
      throw new Error(`messages: не удалось прочитать хвост для сводки: ${error.message}`);
    }
    const tail = newRows ?? [];
    if (tail.length < SUMMARIZE_TRIGGER) return;

    // Сворачиваем старую часть хвоста, ОСТАВЛЯЯ последние RECENT_WINDOW несвёрнутыми (окно
    // краткосрочной памяти). Граница (последнее свёрнутое сообщение) станет watermark’ом
    // следующего раунда и created_at сводки — детерминированно, без зазора и без зависимости
    // от времени вставки чанка (B8).
    let fold = tail.slice(0, tail.length - RECENT_WINDOW);
    if (fold.length === 0) return;
    const boundary = fold[fold.length - 1]!;
    // Коллизия границы: watermark следующего раунда — это .gt('created_at', boundary.created_at),
    // т.е. сообщения с РОВНО таким же created_at, что и граница, фильтр исключит. Если такое
    // сообщение осталось в RECENT_WINDOW (а не в fold), оно выпало бы и из хвоста (gt), и из
    // сводки → стало бы невидимым. Поэтому сворачиваем ВСЕ сообщения с created_at границы целиком
    // (positional split → split по значению created_at), чтобы хвост (gt) их не задевал.
    const foldedCount = fold.length;
    const sharingBoundary = tail
      .slice(foldedCount)
      .filter((row) => row.created_at === boundary.created_at);
    if (sharingBoundary.length > 0) {
      fold = tail.slice(0, foldedCount + sharingBoundary.length);
    }

    const transcript = fold
      .map((row) => {
        const content = row.kind === 'voice' ? (row.transcript ?? '') : (row.text ?? '');
        const scrubbed = sanitizeMemoryText(content);
        return scrubbed.length > 0 ? `${SENDER_LABELS[row.sender]}: ${scrubbed}` : '';
      })
      .filter((line) => line.length > 0)
      .join('\n');
    if (transcript.length === 0) return;

    const priorBlock = lastChunk?.summary
      ? `Прежняя сводка:\n${lastChunk.summary}\n\nНовые сообщения:\n`
      : 'Сообщения:\n';

    let raw: string;
    try {
      const completion = await deps.openai.chat.completions.create({
        model: deps.config.openai.model,
        messages: [
          { role: 'system', content: SUMMARIZE_SYSTEM_PROMPT },
          { role: 'user', content: `${priorBlock}${transcript}` },
        ],
      });
      raw = completion.choices[0]?.message?.content ?? '';
    } catch (error) {
      summarizeFailedAt.set(conversationId, Date.now()); // circuit-breaker: пауза перед повтором (B9)
      throw new MemoryServiceError('не удалось свернуть диалог в сводку', { cause: error });
    }

    const summary = sanitizeMemoryText(raw).trim();
    if (summary.length === 0) return;

    // Эмбеддинг сводки (для recall). Сводка уже очищена от цен/остатков.
    let embedding: number[];
    const embedDim = resolveEmbedDim(deps.config.openai.embeddingModel);
    try {
      const response = await deps.openai.embeddings.create({
        model: deps.config.openai.embeddingModel,
        input: summary,
        dimensions: embedDim,
      });
      const vec = response.data[0]?.embedding;
      if (!Array.isArray(vec) || vec.length !== embedDim) {
        throw new MemoryServiceError(
          `неожиданная размерность эмбеддинга: ${Array.isArray(vec) ? vec.length : 'нет вектора'} (ожидалось ${embedDim})`,
        );
      }
      embedding = vec;
    } catch (error) {
      summarizeFailedAt.set(conversationId, Date.now()); // circuit-breaker: пауза перед повтором (B9)
      if (error instanceof MemoryServiceError) throw error;
      throw new MemoryServiceError('не удалось получить эмбеддинг сводки', { cause: error });
    }

    // Получаем client_id диалога для валидной записи в memory_chunks (ограничение NOT NULL)
    const { data: convData } = await runQuery<{ client_id?: string | null } | null>(
      db.from('conversations').select('client_id').eq('id', conversationId).maybeSingle(),
    );
    const clientId = convData?.client_id;
    if (!clientId) {
      summarizeFailedAt.set(conversationId, Date.now());
      log.warn('memory_chunks: client_id не найден для диалога, пропуск сводки', { conversationId });
      return;
    }

    const { error: insertErr } = await runQuery<unknown>(
      db.from(MEMORY_CHUNKS_TABLE).insert({
        conversation_id: conversationId,
        client_id: clientId,
        kind: 'fact',
        content: summary,
        summary,
        confidence: 1.0,
        embedding: formatVector(embedding),
        // Граница = created_at последнего свёрнутого сообщения (не время вставки): следующая
        // свёртка/loadContext (gt watermark) стартует строго после неё — без зазора (B8).
        created_at: boundary.created_at,
        updated_at: new Date().toISOString(),
      }),
    );
    if (insertErr) {
      summarizeFailedAt.set(conversationId, Date.now());
      throw new Error(`memory_chunks: не удалось записать сводку: ${insertErr.message}`);
    }
    // Успешно записано в БД — сбрасываем circuit-breaker
    summarizeFailedAt.delete(conversationId);
    log.debug('сводка записана', { conversationId, folded: fold.length });
  }

  return {
    async loadContext(conversationId: Uuid): Promise<MemoryContext> {
      // Последняя катящаяся сводка старого диалога и её граница (watermark).
      const lastChunk = await fetchLastChunk(conversationId);
      const watermark = lastChunk?.created_at ?? EPOCH_ISO;

      // Свежие = ВСЕ несвёрнутые сообщения (после границы), а не фикс. RECENT_WINDOW: иначе при
      // 13–19 несвёрнутых старейшие выпадали бы из recent и ещё не были в сводке — зазор (B1).
      // Граница берётся из сводки, поэтому summary + recent покрывают диалог без разрыва.
      // .limit(MAX_CONTEXT_MESSAGES) — backstop от безлимитного чтения (B9).
      const { data: recentRows, error: recentErr } = await runQuery<MessageRow[]>(
        db
          .from(MESSAGES_TABLE)
          .select('*')
          .eq('conversation_id', conversationId)
          .gt('created_at', watermark)
          .order('created_at', { ascending: false })
          .limit(MAX_CONTEXT_MESSAGES),
      );
      if (recentErr) {
        throw new Error(`messages: не удалось загрузить свежие сообщения: ${recentErr.message}`);
      }
      const rows = recentRows ?? [];
      // Наблюдаемость деградации (B9): хвост упёрся в backstop и сводки нет — значит при
      // устойчивом сбое свёртки середина диалога молча выпадает из контекста. Не теряем тихо.
      if (rows.length === MAX_CONTEXT_MESSAGES && !lastChunk) {
        log.warn('контекст упёрся в MAX_CONTEXT_MESSAGES без сводки — середина диалога выпадает', {
          conversationId,
          limit: MAX_CONTEXT_MESSAGES,
        });
      }
      const recentMessages = rows.slice().reverse().map(mapMessage).map(scrubMessage);

      // relevant НЕ заполняем здесь: текста запроса на этапе загрузки нет; recall — по требованию.
      return { recentMessages, summary: lastChunk?.summary ?? null };
    },

    async append(conversationId: Uuid, message: NewMessage): Promise<Message> {
      log.debug('append', { conversationId, kind: message.kind, sender: message.sender });
      const safeMessage = scrubNewMessage(message);

      const { data, error } = await runQuery<MessageRow | null>(
        db
          .from(MESSAGES_TABLE)
          .insert({
            conversation_id: conversationId,
            sender: safeMessage.sender,
            kind: safeMessage.kind,
            text: safeMessage.text ?? safeMessage.transcript ?? '',
            transcript: safeMessage.transcript ?? null,
            media_ref: safeMessage.mediaRef ?? null,
          })
          .select('*')
          .single(),
      );
      if (error || !data) {
        throw new Error(`messages: не удалось сохранить сообщение: ${error?.message ?? 'пустой ответ'}`);
      }
      const saved = scrubMessage(mapMessage(data));

      // Сворачивание — best-effort: уже сохранённое сообщение не должно теряться из-за сбоя сводки.
      // Запускаем асинхронно без блокировки входящей очереди (non-blocking fire-and-forget).
      void maybeSummarize(conversationId).catch((summarizeErr) => {
        log.warn('сворачивание памяти не выполнено (сообщение сохранено)', {
          conversationId,
          error: summarizeErr,
        });
      });

      return saved;
    },

    async recall(conversationId: Uuid, query: string): Promise<string[]> {
      const trimmed = query.trim();
      if (trimmed.length === 0) return [];

      const { data: rows, error } = await runQuery<ChunkRow[]>(
        db
          .from(MEMORY_CHUNKS_TABLE)
          .select('summary, embedding, created_at')
          .eq('conversation_id', conversationId)
          .order('created_at', { ascending: false })
          .limit(RECALL_FETCH),
      );
      if (error) {
        throw new Error(`memory_chunks: не удалось прочитать чанки: ${error.message}`);
      }
      const chunks = rows ?? [];
      if (chunks.length === 0) return [];

      let queryVec: number[];
      const embedDim = resolveEmbedDim(deps.config.openai.embeddingModel);
      try {
        const response = await deps.openai.embeddings.create({
          model: deps.config.openai.embeddingModel,
          input: trimmed,
          dimensions: embedDim,
        });
        const vec = response.data[0]?.embedding;
        if (!Array.isArray(vec)) {
          throw new MemoryServiceError('пустой эмбеддинг запроса');
        }
        queryVec = vec;
      } catch (error) {
        if (error instanceof MemoryServiceError) throw error;
        throw new MemoryServiceError('не удалось получить эмбеддинг запроса', { cause: error });
      }

      // Косинус в TS: чанков на диалог — единицы, индекс HNSW здесь не нужен.
      return chunks
        .map((chunk) => {
          const vec = parseEmbedding(chunk.embedding);
          return { summary: chunk.summary, score: vec ? cosineSimilarity(queryVec, vec) : -1 };
        })
        .filter((item) => item.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, RECALL_TOP)
        .map((item) => sanitizeMemoryText(item.summary));
    },
  };
}
