// OWNER: PROMPT 2 (Каналы + Ingress + HTTP-сервер ядра).
//
// Дедупликация входящих по id сообщения. Cloud API повторяет доставку вебхуков, Baileys —
// при переподключении/ретраях. In-memory store с TTL + ограничением размера (LRU-ish):
// без БД, не течёт по памяти. Идемпотентен с дедупом оркестратора (двойная проверка безвредна).

import type { Logger } from '../config/logger.js';
import type { DedupStore } from './types.js';

// TTL записи о виденном id (мс). TTL — скользящий: продлевается при каждом обнаружении дубля
// (см. isDuplicate/remember), поэтому окно «живёт» пока повторы идут. Meta WhatsApp Cloud
// ретраит неподтверждённые доставки до ~7 дней, так что in-memory store с ограниченным TTL —
// лишь страховка от близких повторов. Надёжная долговременная идемпотентность — на уровне БД
// по id сообщения канала (UNIQUE), а не в памяти процесса. TODO(durable-idempotency): БД-ключ.
const DEFAULT_TTL_MS = 10 * 60 * 1000;
/** Максимум хранимых id; при превышении вытесняем самые старые. */
const DEFAULT_MAX_ENTRIES = 10_000;

export interface DedupStoreDeps {
  logger: Logger;
  ttlMs?: number;
  maxEntries?: number;
}

export function createDedupStore(deps: DedupStoreDeps): DedupStore {
  const log = deps.logger.child({ ingress: 'dedup' });
  const ttlMs = deps.ttlMs ?? DEFAULT_TTL_MS;
  const maxEntries = deps.maxEntries ?? DEFAULT_MAX_ENTRIES;
  // Map сохраняет порядок вставки → вытеснение «самых старых» = удаление первых ключей.
  const seen = new Map<string, number>();

  const evictIfNeeded = (): void => {
    while (seen.size > maxEntries) {
      const oldest = seen.keys().next().value;
      if (oldest === undefined) break;
      seen.delete(oldest);
    }
  };

  return {
    isDuplicate(messageId: string): boolean {
      const expiry = seen.get(messageId);
      if (expiry === undefined) return false;
      if (Date.now() >= expiry) {
        seen.delete(messageId);
        return false;
      }
      // Скользящий TTL: каждый замеченный повтор сдвигает срок жизни записи вперёд (и в конец
      // очереди вставки), чтобы запись не протухла раньше, чем канал перестанет ретраить.
      seen.delete(messageId);
      seen.set(messageId, Date.now() + ttlMs);
      return true;
    },
    remember(messageId: string): void {
      // Переустановка ключа двигает его в конец очереди вставки (свежий).
      seen.delete(messageId);
      seen.set(messageId, Date.now() + ttlMs);
      if (seen.size > maxEntries) {
        evictIfNeeded();
        log.debug('dedup eviction', { size: seen.size });
      }
    },
  };
}
