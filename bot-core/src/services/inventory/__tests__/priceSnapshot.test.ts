// OWNER: фича «розничная цена» — тесты снимка цен: срез последних, агрегация остатков,
// диапазон по категории, TTL-кэш/single-flight/stale-while-error.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLogger } from '../../../config/logger.js';
import {
  aggregateRetailStockByProduct,
  buildPriceSnapshot,
  computeCategoryRange,
  computeRetailPriceSlice,
  createPriceSnapshotProvider,
  isPriceFeatureEnabled,
  roundToThousands,
} from '../priceSnapshot.js';
import {
  ALLOWED_WAREHOUSE_KEYS,
  ONEC_ENTITY,
  RETAIL_PRICE_TYPE_KEY,
} from '../onec.constants.js';

const RETAIL = RETAIL_PRICE_TYPE_KEY;
const OTHER_TYPE = '60a44e8c-d4a1-11e6-92bd-00e04c2723c2'; // «Оптовая» из live-диагностики
const ITEM_A = 'a0d377fb-17d6-11ea-a299-00e04c2723c2';
const ITEM_B = 'eec685cc-a53f-11ee-ba7f-00e04c2723c2';
const WH = ALLOWED_WAREHOUSE_KEYS[0];

function priceRow(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    Period: '2026-05-05T00:00:00',
    Active: true,
    Номенклатура_Key: ITEM_A,
    ТипЦен_Key: RETAIL,
    Цена: 25000,
    ...over,
  };
}

function recordset(rows: unknown[]): Record<string, unknown> {
  return { Recorder: 'doc-guid', RecordSet: rows };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('computeRetailPriceSlice', () => {
  it('срез последних: побеждает максимальный Period по товару', () => {
    const slice = computeRetailPriceSlice([
      recordset([priceRow({ Цена: 20000, Period: '2026-01-01T00:00:00' })]),
      recordset([priceRow({ Цена: 25000, Period: '2026-05-05T00:00:00' })]),
      recordset([priceRow({ Цена: 22000, Period: '2026-03-01T00:00:00' })]),
    ]);
    expect(slice.get(ITEM_A)?.price).toBe(25000);
  });

  it('нерозничные типы цен игнорируются; GUID типа матчится регистронезависимо', () => {
    const slice = computeRetailPriceSlice([
      recordset([
        priceRow({ ТипЦен_Key: OTHER_TYPE, Цена: 1000 }),
        priceRow({ ТипЦен_Key: RETAIL.toUpperCase(), Цена: 25000 }),
      ]),
    ]);
    expect(slice.get(ITEM_A)?.price).toBe(25000);
  });

  it('Active:false и Цена<=0 игнорируются', () => {
    const slice = computeRetailPriceSlice([
      recordset([
        priceRow({ Active: false, Цена: 99000, Period: '2027-01-01T00:00:00' }),
        priceRow({ Цена: 0 }),
        priceRow({ Цена: 25000 }),
      ]),
    ]);
    expect(slice.get(ITEM_A)?.price).toBe(25000);
  });

  it('читает оба написания поля периода (Period и Период)', () => {
    const slice = computeRetailPriceSlice([
      recordset([
        { Период: '2026-06-01T00:00:00', Active: true, Номенклатура_Key: ITEM_A, ТипЦен_Key: RETAIL, Цена: 30000 },
        priceRow({ Цена: 25000, Period: '2026-05-05T00:00:00' }),
      ]),
    ]);
    expect(slice.get(ITEM_A)?.price).toBe(30000);
  });

  it('ничья по Period → детерминированно последняя строка выгрузки', () => {
    const slice = computeRetailPriceSlice([
      recordset([priceRow({ Цена: 20000 }), priceRow({ Цена: 21000 })]),
    ]);
    expect(slice.get(ITEM_A)?.price).toBe(21000);
  });

  it('мусор (не-объекты, recordset без RecordSet) пропускается без исключений', () => {
    const slice = computeRetailPriceSlice([null, 42, {}, { RecordSet: 'oops' }, recordset([priceRow()])]);
    expect(slice.get(ITEM_A)?.price).toBe(25000);
  });
});

describe('aggregateRetailStockByProduct', () => {
  it('суммирует строки ГТД по товару; чужой склад отфильтрован; GUID регистронезависим', () => {
    const rows = [
      { Товар_Key: ITEM_A, Склад_Key: WH, КоличествоBalance: 2 },
      { Товар_Key: ITEM_A.toUpperCase(), Склад_Key: WH.toUpperCase(), КоличествоBalance: 3 },
      { Товар_Key: ITEM_A, Склад_Key: 'deadbeef-0000-0000-0000-000000000000', КоличествоBalance: 100 },
      { Товар_Key: ITEM_B, Склад_Key: WH, КоличествоBalance: 1 },
      'мусор',
    ];
    const byProduct = aggregateRetailStockByProduct(rows);
    expect(byProduct.get(ITEM_A)).toBe(5);
    expect(byProduct.get(ITEM_B)).toBe(1);
  });
});

describe('buildPriceSnapshot / roundToThousands', () => {
  it('каталог — база: без остатка qty=0, без цены null; чужие refKey отброшены; counts верны', () => {
    const snap = buildPriceSnapshot(
      [
        { refKey: ITEM_A.toUpperCase(), name: 'Тонометр LD2' },
        { refKey: ITEM_B, name: 'Корсет брюшной' },
      ],
      new Map([
        [ITEM_A, 5],
        ['0000-не-из-каталога', 7],
      ]),
      new Map([[ITEM_A, { price: 25000, period: '2026-05-05T00:00:00' }]]),
      1_000,
    );
    expect(snap.byRefKey.size).toBe(2);
    expect(snap.byRefKey.get(ITEM_A)).toMatchObject({ retailPrice: 25000, retailQty: 5 });
    expect(snap.byRefKey.get(ITEM_B)).toMatchObject({ retailPrice: null, retailQty: 0 });
    expect(snap.counts).toEqual({ products: 2, withPrice: 1, inStock: 1 });
  });

  it('округление до тысяч', () => {
    expect(roundToThousands(12_499)).toBe(12);
    expect(roundToThousands(12_500)).toBe(13);
    expect(roundToThousands(500)).toBe(1);
  });
});

describe('computeCategoryRange', () => {
  function snapWith(items: { name: string; qty: number; price: number | null }[]) {
    return buildPriceSnapshot(
      items.map((item, index) => ({ refKey: `item-${index}`, name: item.name })),
      new Map(items.map((item, index) => [`item-${index}`, item.qty])),
      new Map(
        items.flatMap((item, index) =>
          item.price === null ? [] : [[`item-${index}`, { price: item.price, period: '' }] as const],
        ),
      ),
      1_000,
    );
  }

  it('в диапазон входят только товары в наличии и с валидной ценой', () => {
    const snap = snapWith([
      { name: 'Тонометр LD2', qty: 3, price: 12000 },
      { name: 'Тонометр Omron M1', qty: 1, price: 44000 },
      { name: 'Тонометр без цены', qty: 2, price: null },
      { name: 'Тонометр не в наличии', qty: 0, price: 99000 },
      { name: 'Тонометр с мусорной ценой', qty: 1, price: 1 },
      { name: 'Фильтр для небулайзера', qty: 5, price: 2000 },
    ]);
    const range = computeCategoryRange(snap, 'тонометр', false);
    expect(range).toMatchObject({
      min: 12000,
      max: 44000,
      minThousands: 12,
      maxThousands: 44,
      count: 2,
      inStockMatched: 4,
      stale: false,
    });
  });

  it('в наличии есть, но цен нет → count 0 при inStockMatched > 0 (маркер «цены нет»)', () => {
    const snap = snapWith([{ name: 'Глюкометр без цены', qty: 2, price: null }]);
    const range = computeCategoryRange(snap, 'глюкометр', false);
    expect(range).toMatchObject({ count: 0, inStockMatched: 1, min: 0, max: 0 });
  });

  it('категория не найдена или всё не в наличии → null', () => {
    const snap = snapWith([{ name: 'Тонометр LD2', qty: 0, price: 12000 }]);
    expect(computeCategoryRange(snap, 'тонометр', false)).toBeNull();
    expect(computeCategoryRange(snap, 'ходунки', false)).toBeNull();
  });

  it('одна позиция → min == max', () => {
    const snap = snapWith([{ name: 'Ходунки складные', qty: 1, price: 26000 }]);
    const range = computeCategoryRange(snap, 'ходунки', false);
    expect(range).toMatchObject({ min: 26000, max: 26000, count: 1 });
  });
});

describe('createPriceSnapshotProvider (кэш)', () => {
  function makeProvider(opts: { now?: () => number; fail?: boolean } = {}) {
    const logger = createLogger({ sink: () => {} });
    const get = vi.fn(async (entity: string): Promise<unknown[]> => {
      if (opts.fail === true) throw new Error('1С недоступна');
      if (entity === ONEC_ENTITY.product) {
        return [{ Ref_Key: ITEM_A, Description: 'Тонометр LD2' }];
      }
      if (entity === ONEC_ENTITY.stockBalance) {
        return [{ Товар_Key: ITEM_A, Склад_Key: WH, КоличествоBalance: 2 }];
      }
      return [recordset([priceRow({ Цена: 25000 })])];
    });
    const odata = { get, getOnce: vi.fn() };
    return {
      get,
      provider: createPriceSnapshotProvider({ odata, logger, now: opts.now }),
    };
  }

  it('первый вызов делает 3 запроса; повторный в пределах TTL — 0 новых; данные корректны', async () => {
    const { get, provider } = makeProvider();
    const price = await provider.getRetailPrice(ITEM_A.toUpperCase());
    expect(price).toMatchObject({ price: 25000, priceThousands: 25, stale: false });
    expect(get).toHaveBeenCalledTimes(3);

    const range = await provider.getCategoryPriceRange('тонометр');
    expect(range).toMatchObject({ min: 25000, max: 25000, count: 1 });
    expect(get).toHaveBeenCalledTimes(3);
  });

  it('single-flight: параллельные вызовы → одна выгрузка', async () => {
    const { get, provider } = makeProvider();
    await Promise.all([
      provider.getRetailPrice(ITEM_A),
      provider.getCategoryPriceRange('тонометр'),
      provider.getRetailPrice(ITEM_A),
    ]);
    expect(get).toHaveBeenCalledTimes(3);
  });

  it('TTL истёк → перевыгрузка; сбой обновления → stale-снимок (stale:true)', async () => {
    let nowMs = 0;
    let fail = false;
    const logger = createLogger({ sink: () => {} });
    const get = vi.fn(async (entity: string): Promise<unknown[]> => {
      if (fail) throw new Error('1С недоступна');
      if (entity === ONEC_ENTITY.product) return [{ Ref_Key: ITEM_A, Description: 'Тонометр LD2' }];
      if (entity === ONEC_ENTITY.stockBalance)
        return [{ Товар_Key: ITEM_A, Склад_Key: WH, КоличествоBalance: 2 }];
      return [recordset([priceRow({ Цена: 25000 })])];
    });
    const provider = createPriceSnapshotProvider({
      odata: { get, getOnce: vi.fn() },
      logger,
      now: () => nowMs,
    });

    expect(await provider.getRetailPrice(ITEM_A)).toMatchObject({ stale: false });
    expect(get).toHaveBeenCalledTimes(3);

    // TTL истёк, 1С упала → отдаётся протухший снимок с stale:true.
    nowMs = 700_000;
    fail = true;
    expect(await provider.getRetailPrice(ITEM_A)).toMatchObject({ price: 25000, stale: true });
    expect(get.mock.calls.length).toBeGreaterThan(3);

    // Протух сильнее STALE_MAX → null.
    nowMs = 22_000_000;
    expect(await provider.getRetailPrice(ITEM_A)).toBeNull();
  });

  it('сбой без снимка → оба метода null, не бросают', async () => {
    const { provider } = makeProvider({ fail: true });
    expect(await provider.getRetailPrice(ITEM_A)).toBeNull();
    expect(await provider.getCategoryPriceRange('тонометр')).toBeNull();
  });

  it('PRICE_ENABLED=false → null и ноль запросов к 1С', async () => {
    vi.stubEnv('PRICE_ENABLED', 'false');
    expect(isPriceFeatureEnabled()).toBe(false);
    const { get, provider } = makeProvider();
    expect(await provider.getRetailPrice(ITEM_A)).toBeNull();
    expect(await provider.getCategoryPriceRange('тонометр')).toBeNull();
    expect(get).not.toHaveBeenCalled();
  });

  it('пустые аргументы → null без запросов', async () => {
    const { get, provider } = makeProvider();
    expect(await provider.getRetailPrice('  ')).toBeNull();
    expect(await provider.getCategoryPriceRange('')).toBeNull();
    expect(get).not.toHaveBeenCalled();
  });
});

describe('computeRetailPriceSlice — дробные цены округляются до целого тенге (баг 2026-07-02)', () => {
  it('дробная цена из 1С (копейки/тиыны) округляется единожды на входе', () => {
    const slice = computeRetailPriceSlice([recordset([priceRow({ Цена: 1526.85 })])]);
    expect(slice.get(ITEM_A)?.price).toBe(1527);
    expect(Number.isInteger(slice.get(ITEM_A)?.price)).toBe(true);
  });

  it('округление до 0 (совсем малая дробная цена) отбрасывается как мусор', () => {
    const slice = computeRetailPriceSlice([recordset([priceRow({ Цена: 0.4 })])]);
    expect(slice.has(ITEM_A)).toBe(false);
  });
});
