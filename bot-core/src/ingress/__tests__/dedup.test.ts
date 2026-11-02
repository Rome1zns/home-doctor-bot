// OWNER: PROMPT 2 — тесты дедупликации входящих. TTL-протухание и вытеснение (LRU-ish) под бурст.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLogger } from '../../config/logger.js';
import { createDedupStore } from '../dedup.js';

const logger = createLogger({ sink: () => {} });

describe('createDedupStore', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('isDuplicate: false для нового, true после remember', () => {
    const dedup = createDedupStore({ logger, ttlMs: 1000 });
    expect(dedup.isDuplicate('a')).toBe(false);
    dedup.remember('a');
    expect(dedup.isDuplicate('a')).toBe(true);
  });

  it('TTL: запись протухает по времени', () => {
    const dedup = createDedupStore({ logger, ttlMs: 1000 });
    dedup.remember('a');
    vi.advanceTimersByTime(1001);
    expect(dedup.isDuplicate('a')).toBe(false);
  });

  it('скользящий TTL: обнаружение дубля продлевает срок жизни записи', () => {
    const dedup = createDedupStore({ logger, ttlMs: 1000 });
    dedup.remember('a');
    vi.advanceTimersByTime(700); // ещё в окне
    expect(dedup.isDuplicate('a')).toBe(true); // повтор → TTL сдвинут на +1000 от now
    vi.advanceTimersByTime(700); // 1400 от remember, но лишь 700 от последнего повтора
    expect(dedup.isDuplicate('a')).toBe(true); // без скольжения здесь было бы протухание
    vi.advanceTimersByTime(1001); // тишина дольше TTL
    expect(dedup.isDuplicate('a')).toBe(false);
  });

  it('вытеснение самых старых при превышении maxEntries', () => {
    const dedup = createDedupStore({ logger, ttlMs: 60_000, maxEntries: 2 });
    dedup.remember('a');
    dedup.remember('b');
    dedup.remember('c'); // 'a' вытеснен как самый старый
    expect(dedup.isDuplicate('a')).toBe(false);
    expect(dedup.isDuplicate('b')).toBe(true);
    expect(dedup.isDuplicate('c')).toBe(true);
  });
});
