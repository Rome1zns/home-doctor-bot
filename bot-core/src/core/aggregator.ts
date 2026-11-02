// OWNER: ACT (агрегация входящих) — debounce-буфер сообщений по conversationId.
//
// Назначение: на серию быстрых сообщений одного клиента бот должен отвечать ОДНИМ ответом, а
// не на каждое отдельно. Aggregator — чистый механизм тайминга/буфера: копит сообщения пачки,
// держит debounce-окно (сброс на каждом новом сообщении) с жёстким потолком от первого
// сообщения, и ровно один раз на пачку вызывает onFlush. Никакой бизнес-логики (агент, БД,
// канал) здесь нет — её делает оркестратор в onFlush.
//
// Хранилище IN-MEMORY и рассчитано на ОДИН инстанс ядра.
// TODO(multi-instance): для нескольких инстансов нужен общий стор pending-триггера (например
// Redis с TTL/блокировкой по conversationId). Данные сообщений уже персистятся в БД до
// буферизации, поэтому при рестарте теряется pending-таймер; orchestrator подметает такие
// осиротевшие входящие recovery sweep'ом.

import type { Logger } from '../config/logger.js';
import type { Channel, Language } from '../domain/index.js';

/** Один буферизованный пользовательский ввод (текст или расшифровка голоса). */
export interface AggregationEntry {
  text: string;
  /** id записанного в историю сообщения — чтобы исключить его из history при flush. */
  messageId?: string;
  language: Language;
}

/** Идентификация диалога/клиента для flush (last-wins: имя клиента/refs могли уточниться). */
export interface AggregationContext {
  conversationId: string;
  clientId: string;
  clientName: string | null;
  channel: Channel;
  from: string;
}

/** Полезная нагрузка одного срабатывания debounce — вся пачка по порядку. */
export interface FlushPayload {
  context: AggregationContext;
  entries: AggregationEntry[];
  firstAt: number;
}

export interface AggregatorOptions {
  /** Пауза тишины до ответа (мс); сбрасывается на каждом новом сообщении. */
  windowMs: number;
  /** Жёсткий потолок ожидания (мс) от первого сообщения пачки. */
  maxMs: number;
  /** Вызывается РОВНО один раз на пачку при срабатывании таймера. */
  onFlush: (payload: FlushPayload) => Promise<void>;
  /** Backstop на исключение из onFlush (onFlush обычно ловит ошибки сам). */
  onError?: (error: unknown, conversationId: string) => void;
  logger?: Logger;
}

export interface Aggregator {
  /** Добавить сообщение в пачку диалога и (пере)взвести debounce-таймер. */
  add(context: AggregationContext, entry: AggregationEntry): void;
  /** Отменить пачку диалога (таймер + буфер) без flush. */
  cancel(conversationId: string): void;
  /** Принудительно сбросить пачку диалога сейчас (если есть). */
  flush(conversationId: string): Promise<void>;
  /** Есть ли активная (ожидающая) пачка по диалогу. */
  pending(conversationId: string): boolean;
  /** Кол-во активных пачек (диагностика/тесты). */
  size(): number;
}

interface Batch {
  entries: AggregationEntry[];
  context: AggregationContext;
  firstAt: number;
  timer: ReturnType<typeof setTimeout> | null;
}

export function createAggregator(options: AggregatorOptions): Aggregator {
  const { windowMs, maxMs, onFlush, onError } = options;
  const log = options.logger?.child({ component: 'aggregator' });
  const batches = new Map<string, Batch>();

  function clearTimer(batch: Batch): void {
    if (batch.timer) {
      clearTimeout(batch.timer);
      batch.timer = null;
    }
  }

  /** Взвести таймер: окно тишины, но не позже потолка maxMs от первого сообщения пачки. */
  function schedule(conversationId: string): void {
    const batch = batches.get(conversationId);
    if (!batch) return;
    clearTimer(batch);
    const elapsed = Date.now() - batch.firstAt;
    const delay = Math.max(0, Math.min(windowMs, maxMs - elapsed));
    batch.timer = setTimeout(() => {
      void runFlush(conversationId);
    }, delay);
    if (typeof batch.timer === 'object' && typeof batch.timer.unref === 'function') {
      batch.timer.unref();
    }
    log?.debug('schedule', {
      conversationId,
      size: batch.entries.length,
      delayMs: delay,
      elapsedMs: elapsed,
    });
  }

  async function runFlush(conversationId: string): Promise<void> {
    const batch = batches.get(conversationId);
    if (!batch) return;
    // ДЕТАЧ ДО await: снимаем пачку с карты, чтобы сообщения, пришедшие во время прогона onFlush,
    // стартовали НОВУЮ пачку и ответились в следующем цикле (без двойных ответов и гонок).
    batches.delete(conversationId);
    clearTimer(batch);
    if (batch.entries.length === 0) return;
    const ageMs = Date.now() - batch.firstAt;
    log?.info('flush', { conversationId, size: batch.entries.length, ageMs });
    try {
      await onFlush({ context: batch.context, entries: batch.entries, firstAt: batch.firstAt });
    } catch (error) {
      log?.error('onFlush threw', { conversationId, error });
      onError?.(error, conversationId);
    }
  }

  return {
    add(context, entry) {
      let batch = batches.get(context.conversationId);
      if (!batch) {
        batch = { entries: [], context, firstAt: Date.now(), timer: null };
        batches.set(context.conversationId, batch);
        log?.info('batch started', { conversationId: context.conversationId });
      }
      batch.context = context; // last-wins (имя клиента/refs могли уточниться между сообщениями)
      batch.entries.push(entry);
      schedule(context.conversationId);
      log?.info('add', { conversationId: context.conversationId, size: batch.entries.length });
    },
    cancel(conversationId) {
      const batch = batches.get(conversationId);
      if (!batch) return;
      clearTimer(batch);
      batches.delete(conversationId);
      log?.debug('cancel', { conversationId });
    },
    flush(conversationId) {
      return runFlush(conversationId);
    },
    pending(conversationId) {
      return batches.has(conversationId);
    },
    size() {
      return batches.size;
    },
  };
}
