// OWNER: PROMPT 3 — структурные тесты маппинга OneCInventory на фикстурах OData (без реального 1С).

import { describe, expect, it } from 'vitest';
import {
  aggregateWarehouseStock,
  buildODataUrl,
  combineStock,
  extractODataValue,
  isInStockForClient,
  mapNomenclatureToProduct,
} from '../onec.js';
import { ALLOWED_WAREHOUSE_KEYS, ONEC_FIELD } from '../onec.constants.js';

describe('mapNomenclatureToProduct', () => {
  it('маппит строку номенклатуры 1С в Product', () => {
    const row = {
      [ONEC_FIELD.product.id]: 'a1b2-guid',
      [ONEC_FIELD.product.code]: '000123',
      [ONEC_FIELD.product.name]: 'Тонометр Omron M3',
      [ONEC_FIELD.product.category]: 'тонометр',
      [ONEC_FIELD.product.brand]: 'Omron',
    };
    expect(mapNomenclatureToProduct(row)).toEqual({
      id: 'a1b2-guid',
      name: 'Тонометр Omron M3',
      category: 'тонометр',
      brand: 'Omron',
    });
  });

  it('берёт Code, если Ref_Key отсутствует', () => {
    const row = {
      [ONEC_FIELD.product.code]: '000123',
      [ONEC_FIELD.product.name]: 'Глюкометр Contour TS',
    };
    expect(mapNomenclatureToProduct(row)?.id).toBe('000123');
  });

  it('подставляет «без категории», если категория не задана', () => {
    const row = {
      [ONEC_FIELD.product.id]: 'g1',
      [ONEC_FIELD.product.name]: 'Пульсоксиметр Little Doctor MD300',
    };
    expect(mapNomenclatureToProduct(row)?.category).toBe('без категории');
  });

  it('возвращает null без имени', () => {
    const row = { [ONEC_FIELD.product.id]: 'g1' };
    expect(mapNomenclatureToProduct(row)).toBeNull();
  });

  it('возвращает null для помеченной на удаление позиции', () => {
    const row = {
      [ONEC_FIELD.product.id]: 'g1',
      [ONEC_FIELD.product.name]: 'Старый товар',
      [ONEC_FIELD.product.deletionMark]: true,
    };
    expect(mapNomenclatureToProduct(row)).toBeNull();
  });

  it('возвращает null для не-объекта', () => {
    expect(mapNomenclatureToProduct('строка')).toBeNull();
    expect(mapNomenclatureToProduct(null)).toBeNull();
    expect(mapNomenclatureToProduct(42)).toBeNull();
  });
});

describe('extractODataValue', () => {
  it('достаёт массив из { value: [...] }', () => {
    expect(extractODataValue({ value: [{ a: 1 }, { b: 2 }] })).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it('пропускает голый массив', () => {
    expect(extractODataValue([1, 2, 3])).toEqual([1, 2, 3]);
  });

  it('пустой результат { value: [] } → [] (НЕ ошибка)', () => {
    expect(extractODataValue({ value: [] })).toEqual([]);
  });

  it('бросает на конверте без массива value (битый/ошибочный ответ под HTTP 200)', () => {
    // Раньше отдавал [] — это маскировало ошибку 1С под «ничего не нашли» и бот врал клиенту,
    // что товара нет в каталоге. Теперь — throw, чтобы включился retry/мягкий фолбэк.
    expect(() => extractODataValue({ foo: 'bar' })).toThrow();
  });

  it('бросает на конверте odata.error (ошибка под HTTP 200) с текстом сообщения', () => {
    expect(() =>
      extractODataValue({ 'odata.error': { message: { value: 'Invalid query' } } }),
    ).toThrow(/Invalid query/);
  });

  it('бросает на не-объекте и не-массиве', () => {
    expect(() => extractODataValue(null)).toThrow();
    expect(() => extractODataValue('nope')).toThrow();
  });
});

describe('combineStock', () => {
  it('суммирует остатки по складам и берёт цену → available=true', () => {
    const balanceRows = [{ [ONEC_FIELD.stock.qty]: 3 }, { [ONEC_FIELD.stock.qty]: 2 }];
    const priceRows = [{ [ONEC_FIELD.price.price]: 27500 }];
    const stock = combineStock('g1', balanceRows, priceRows, 1_700_000_000_000);
    expect(stock).toEqual({
      productId: 'g1',
      available: true,
      qty: 5,
      price: 27500,
      checkedAt: 1_700_000_000_000,
    });
  });

  it('пустые остатки → available=false, qty=0', () => {
    const stock = combineStock('g1', [], [], 1_700_000_000_000);
    expect(stock.available).toBe(false);
    expect(stock.qty).toBe(0);
    expect(stock.price).toBe(0);
  });

  it('принимает числовой остаток в виде строки (как иногда отдаёт OData)', () => {
    const balanceRows = [{ [ONEC_FIELD.stock.qty]: '4' }];
    const priceRows = [{ [ONEC_FIELD.price.price]: 1990 }];
    const stock = combineStock('g1', balanceRows, priceRows, 1);
    expect(stock.qty).toBe(4);
    expect(stock.available).toBe(true);
  });

  it('товар с остатком → доступен независимо от цены (бот цену не использует)', () => {
    // Решение владельца 2026-06-22: бот отвечает только «есть/нет», цена не запрашивается и не
    // влияет на available. Есть остаток → available=true, price=0 (наружу не уходит).
    const balanceRows = [{ [ONEC_FIELD.stock.qty]: 7 }];
    const stock = combineStock('g1', balanceRows, [], 1);
    expect(stock.qty).toBe(7);
    expect(stock.available).toBe(true);
    expect(stock.price).toBe(0);
  });

  it('нечитаемая строка цены не влияет на доступность (наличие из остатка, price=0)', () => {
    const balanceRows = [{ [ONEC_FIELD.stock.qty]: 2 }];
    const priceRows = [{ [ONEC_FIELD.price.price]: 'не-число' }];
    const stock = combineStock('g1', balanceRows, priceRows, 1);
    expect(stock.available).toBe(true);
    expect(stock.price).toBe(0);
  });
});

describe('aggregateWarehouseStock', () => {
  const allowed = ALLOWED_WAREHOUSE_KEYS[0];
  const otherAllowed = ALLOWED_WAREHOUSE_KEYS[1];
  const foreign = 'ffffffff-0000-0000-0000-000000000000';

  it('суммирует строки ГТД по одному складу и помечает розничный склад', () => {
    const rows = [
      { [ONEC_FIELD.stock.warehouseId]: allowed, [ONEC_FIELD.stock.qty]: 2 },
      { [ONEC_FIELD.stock.warehouseId]: allowed, [ONEC_FIELD.stock.qty]: 3 },
    ];
    expect(aggregateWarehouseStock(rows)).toEqual([{ warehouseKey: allowed, qty: 5, allowed: true }]);
  });

  it('группирует по складам и различает розничные/прочие склады', () => {
    const rows = [
      { [ONEC_FIELD.stock.warehouseId]: allowed, [ONEC_FIELD.stock.qty]: 1 },
      { [ONEC_FIELD.stock.warehouseId]: otherAllowed, [ONEC_FIELD.stock.qty]: 4 },
      { [ONEC_FIELD.stock.warehouseId]: foreign, [ONEC_FIELD.stock.qty]: 9 },
    ];
    const result = aggregateWarehouseStock(rows);
    expect(result).toContainEqual({ warehouseKey: allowed, qty: 1, allowed: true });
    expect(result).toContainEqual({ warehouseKey: otherAllowed, qty: 4, allowed: true });
    expect(result).toContainEqual({ warehouseKey: foreign, qty: 9, allowed: false });
  });

  it('сопоставляет GUID склада регистронезависимо', () => {
    const rows = [{ [ONEC_FIELD.stock.warehouseId]: allowed.toUpperCase(), [ONEC_FIELD.stock.qty]: 1 }];
    expect(aggregateWarehouseStock(rows)[0]?.allowed).toBe(true);
  });

  it('принимает остаток строкой (как иногда отдаёт OData) и игнорирует мусорные строки', () => {
    const rows = [
      { [ONEC_FIELD.stock.warehouseId]: allowed, [ONEC_FIELD.stock.qty]: '6' },
      { [ONEC_FIELD.stock.qty]: 5 }, // нет склада → пропуск
      { [ONEC_FIELD.stock.warehouseId]: allowed }, // нет количества → пропуск
      'строка', // не объект → пропуск
    ];
    expect(aggregateWarehouseStock(rows)).toEqual([{ warehouseKey: allowed, qty: 6, allowed: true }]);
  });

  it('пустой ответ → пустая разбивка', () => {
    expect(aggregateWarehouseStock([])).toEqual([]);
  });
});

describe('isInStockForClient', () => {
  const allowed = ALLOWED_WAREHOUSE_KEYS[0];
  const foreign = 'ffffffff-0000-0000-0000-000000000000';

  it('true, когда остаток на розничном складе > 0', () => {
    expect(isInStockForClient([{ warehouseKey: allowed, qty: 2, allowed: true }])).toBe(true);
  });

  it('false, когда остаток есть ТОЛЬКО на нерозничных складах (опт/брак/транзит)', () => {
    expect(isInStockForClient([{ warehouseKey: foreign, qty: 100, allowed: false }])).toBe(false);
  });

  it('false при нулевом суммарном остатке по розничным складам', () => {
    expect(isInStockForClient([{ warehouseKey: allowed, qty: 0, allowed: true }])).toBe(false);
  });

  it('false на пустой разбивке', () => {
    expect(isInStockForClient([])).toBe(false);
  });
});

describe('buildODataUrl', () => {
  it('строит URL: убирает хвостовой слеш, добавляет $format=json, кодирует значения', () => {
    const url = buildODataUrl('http://1c.local/base/', '/odata/standard.odata', 'Catalog_Товар', {
      $filter: "Description eq 'a b'",
      $top: '1',
    });
    expect(url.startsWith('http://1c.local/base/odata/standard.odata/')).toBe(true);
    expect(url).toContain('$top=1');
    expect(url).toContain('$format=json');
    expect(url).toContain("Description%20eq%20'a%20b'");
    expect(url).not.toContain('base//odata');
  });

  it('сохраняет «/» внутри имени виртуальной таблицы (например /Balance)', () => {
    const url = buildODataUrl(
      'http://1c.local/base',
      '/odata/standard.odata',
      'AccumulationRegister_Остатки/Balance',
      {},
    );
    expect(url).toContain('/Balance?$format=json');
  });
});
