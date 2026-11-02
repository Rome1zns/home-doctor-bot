// Юнит-тесты Aggregator (debounce-буфер по conversationId) на fake timers:
// окно тишины и его сброс, потолок maxMs, отмена, и «детач» пачки во время flush (без гонок).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAggregator, type AggregationContext, type FlushPayload } from '../aggregator.js';

const CTX: AggregationContext = {
  conversationId: 'conv-1',
  clientId: 'cli-1',
  clientName: 'Айгерим',
  channel: 'baileys',
  from: '77010000001',
};

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function collector() {
  const flushed: FlushPayload[] = [];
  return { flushed, onFlush: async (p: FlushPayload) => void flushed.push(p) };
}

describe('createAggregator', () => {
  it('серия в окне → один flush со всеми сообщениями по порядку', async () => {
    const { flushed, onFlush } = collector();
    const agg = createAggregator({ windowMs: 25000, maxMs: 90000, onFlush });

    agg.add(CTX, { text: 'a', language: 'ru' });
    await vi.advanceTimersByTimeAsync(10000);
    agg.add(CTX, { text: 'b', language: 'ru' });
    await vi.advanceTimersByTimeAsync(10000);
    agg.add(CTX, { text: 'c', language: 'ru' });

    expect(flushed).toHaveLength(0); // окно сбрасывалось на каждом сообщении
    await vi.advanceTimersByTimeAsync(25000);

    expect(flushed).toHaveLength(1);
    expect(flushed[0]?.entries.map((e) => e.text)).toEqual(['a', 'b', 'c']);
    expect(agg.pending('conv-1')).toBe(false);
  });

  it('интервал больше окна → отдельные flush', async () => {
    const { flushed, onFlush } = collector();
    const agg = createAggregator({ windowMs: 25000, maxMs: 90000, onFlush });

    agg.add(CTX, { text: 'a', language: 'ru' });
    await vi.advanceTimersByTimeAsync(25000);
    agg.add(CTX, { text: 'b', language: 'ru' });
    await vi.advanceTimersByTimeAsync(25000);

    expect(flushed).toHaveLength(2);
    expect(flushed[0]?.entries.map((e) => e.text)).toEqual(['a']);
    expect(flushed[1]?.entries.map((e) => e.text)).toEqual(['b']);
  });

  it('непрерывный поток → принудительный flush по maxMs', async () => {
    const { flushed, onFlush } = collector();
    const agg = createAggregator({ windowMs: 25000, maxMs: 90000, onFlush });

    agg.add(CTX, { text: 'm0', language: 'ru' });
    for (let i = 1; i <= 4; i++) {
      await vi.advanceTimersByTimeAsync(20000); // < окна → окно само не истекает
      agg.add(CTX, { text: `m${i}`, language: 'ru' });
    }
    await vi.advanceTimersByTimeAsync(10000); // пересечь потолок t=90000

    expect(flushed).toHaveLength(1);
    expect(flushed[0]?.entries.map((e) => e.text)).toEqual(['m0', 'm1', 'm2', 'm3', 'm4']);
    expect(agg.pending('conv-1')).toBe(false);
  });

  it('cancel → ни одного flush, пачка снята', async () => {
    const { flushed, onFlush } = collector();
    const agg = createAggregator({ windowMs: 25000, maxMs: 90000, onFlush });

    agg.add(CTX, { text: 'a', language: 'ru' });
    expect(agg.pending('conv-1')).toBe(true);
    agg.cancel('conv-1');
    await vi.advanceTimersByTimeAsync(60000);

    expect(flushed).toHaveLength(0);
    expect(agg.pending('conv-1')).toBe(false);
  });

  it('сообщение во время flush стартует НОВУЮ пачку (детач, без гонок)', async () => {
    const flushed: FlushPayload[] = [];
    let release: () => void = () => {};
    const agg = createAggregator({
      windowMs: 25000,
      maxMs: 90000,
      onFlush: async (p) => {
        flushed.push(p);
        if (flushed.length === 1) await new Promise<void>((r) => (release = r));
      },
    });

    agg.add(CTX, { text: 'a', language: 'ru' });
    await vi.advanceTimersByTimeAsync(25000); // flush1 стартовал и «висит» внутри onFlush
    expect(flushed).toHaveLength(1);
    expect(agg.pending('conv-1')).toBe(false); // пачка снята с карты ДО await

    agg.add(CTX, { text: 'b', language: 'ru' }); // пришло во время flush1 → новая пачка
    expect(agg.pending('conv-1')).toBe(true);

    release();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(25000); // flush2 для новой пачки

    expect(flushed).toHaveLength(2);
    expect(flushed[1]?.entries.map((e) => e.text)).toEqual(['b']);
  });

  it('flush(conversationId) принудительно отвечает сейчас', async () => {
    const { flushed, onFlush } = collector();
    const agg = createAggregator({ windowMs: 25000, maxMs: 90000, onFlush });

    agg.add(CTX, { text: 'a', language: 'ru' });
    await agg.flush('conv-1');

    expect(flushed).toHaveLength(1);
    expect(agg.pending('conv-1')).toBe(false);
  });
});
