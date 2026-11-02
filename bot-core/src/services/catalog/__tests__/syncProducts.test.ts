// Тесты синка каталога в mock-режиме (без сети/живой 1С). Live-путь покрыт сквозным прогоном.

import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it } from 'vitest';

import type { AppConfig } from '../../../config/env.js';
import { createLogger } from '../../../config/logger.js';
import { fetchAllProducts, syncProductsToSupabase } from '../syncProducts.js';

const logger = createLogger({ sink: () => {} });

/** Минимальный конфиг: синку в mock-режиме нужен только oneC.mode (в сеть не ходит). */
function mockConfig(): AppConfig {
  return { oneC: { mode: 'mock', baseUrl: null, user: null, password: null } } as unknown as AppConfig;
}

/** Инлайновый фейк Supabase: upsert массива по ref_key в Map (моделирует onConflict=ref_key). */
function fakeProductsSupabase() {
  const store = new Map<string, Record<string, unknown>>();
  let failUpsert = false;
  const client = {
    from() {
      return {
        upsert(rows: Record<string, unknown>[]) {
          if (failUpsert) return Promise.resolve({ error: { message: 'boom' } });
          for (const row of rows) store.set(String(row['ref_key']), { ...row });
          return Promise.resolve({ error: null });
        },
      };
    },
  } as unknown as SupabaseClient;
  return {
    client,
    store,
    fail() {
      failUpsert = true;
    },
  };
}

describe('syncProductsToSupabase (mock)', () => {
  it('fetchAllProducts в mock-режиме отдаёт весь локальный каталог как {refKey,name,code}', async () => {
    const products = await fetchAllProducts({ config: mockConfig(), logger });
    expect(products.length).toBeGreaterThan(0);
    for (const product of products) {
      expect(typeof product.refKey).toBe('string');
      expect(product.refKey.length).toBeGreaterThan(0);
      expect(typeof product.name).toBe('string');
      expect(product.code).toBeNull();
    }
  });

  it('upsert по ref_key: счётчик верен, строки имеют нужную форму, повтор не дублирует', async () => {
    const fake = fakeProductsSupabase();
    const deps = { config: mockConfig(), logger, supabase: fake.client };

    const first = await syncProductsToSupabase(deps);
    expect(first.mode).toBe('mock');
    expect(first.fetched).toBeGreaterThan(0);
    expect(first.upserted).toBe(first.fetched);
    expect(fake.store.size).toBe(first.fetched);

    const sample = [...fake.store.values()][0];
    if (!sample) throw new Error('ожидалась хотя бы одна записанная строка');
    expect(typeof sample['ref_key']).toBe('string');
    expect(typeof sample['name']).toBe('string');
    expect(typeof sample['updated_at']).toBe('string');
    expect('code' in sample).toBe(true);

    // Идемпотентность: повторный прогон upsert-ит те же ключи — размер не растёт.
    const second = await syncProductsToSupabase(deps);
    expect(fake.store.size).toBe(second.fetched);
  });

  it('ошибка upsert пробрасывается наружу', async () => {
    const fake = fakeProductsSupabase();
    fake.fail();
    await expect(
      syncProductsToSupabase({ config: mockConfig(), logger, supabase: fake.client }),
    ).rejects.toThrow(/upsert/);
  });
});
