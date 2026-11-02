// OWNER: PROMPT 3 — тесты MockInventory.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLogger } from '../../../config/logger.js';
import { createMockInventory } from '../mock.js';

function makeInventory() {
  const logger = createLogger({ sink: () => {} });
  return createMockInventory({ logger });
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('MockInventory.findProducts', () => {
  it('находит товар по названию модели (Omron M3 — первым)', async () => {
    const inv = makeInventory();
    const found = await inv.findProducts('Omron M3');
    expect(found.length).toBeGreaterThan(0);
    expect(found[0]?.id).toBe('BP-OMRON-M3');
  });

  it('находит все товары категории по слову «тонометр»', async () => {
    const inv = makeInventory();
    const found = await inv.findProducts('тонометр');
    expect(found).toHaveLength(5);
    expect(found.every((product) => product.category === 'тонометр')).toBe(true);
  });

  it('находит ингаляторы по слову «ингалятор»', async () => {
    const inv = makeInventory();
    const found = await inv.findProducts('ингалятор');
    expect(found).toHaveLength(3);
    expect(found.every((product) => product.category === 'небулайзер')).toBe(true);
  });

  it('пустой запрос → пустой результат', async () => {
    const inv = makeInventory();
    expect(await inv.findProducts('   ')).toEqual([]);
  });

  it('карточка не содержит остаток/цену (они только в getStock)', async () => {
    const inv = makeInventory();
    const [product] = await inv.findProducts('Contour TS');
    expect(product).toBeDefined();
    expect(product).not.toHaveProperty('price');
    expect(product).not.toHaveProperty('qty');
  });
});

describe('MockInventory.getStock', () => {
  it('товар в наличии → available=true, qty/price > 0, есть checkedAt', async () => {
    const inv = makeInventory();
    const stock = await inv.getStock('BP-OMRON-M3');
    expect(stock.available).toBe(true);
    expect(stock.qty).toBe(9);
    expect(stock.price).toBe(27500);
    expect(typeof stock.checkedAt).toBe('number');
    expect(stock.checkedAt).toBeGreaterThan(0);
  });

  it('товара нет (Omron M2) → available=false, qty=0', async () => {
    const inv = makeInventory();
    const stock = await inv.getStock('BP-OMRON-M2');
    expect(stock.available).toBe(false);
    expect(stock.qty).toBe(0);
  });

  it('неизвестный товар → ошибка (не выдумываем наличие)', async () => {
    const inv = makeInventory();
    await expect(inv.getStock('NO-SUCH-ID')).rejects.toThrow(/неизвестный товар/);
  });
});

describe('MockInventory.listByCategory', () => {
  it('возвращает все 5 тонометров', async () => {
    const inv = makeInventory();
    const items = await inv.listByCategory('тонометр');
    expect(items).toHaveLength(5);
  });

  it('регистронезависимо', async () => {
    const inv = makeInventory();
    expect(await inv.listByCategory('Тонометр')).toHaveLength(5);
  });

  it('неизвестная категория → []', async () => {
    const inv = makeInventory();
    expect(await inv.listByCategory('корсеты')).toEqual([]);
  });
});

describe('MockInventory.getProduct', () => {
  it('возвращает карточку по id', async () => {
    const inv = makeInventory();
    const product = await inv.getProduct?.('GLU-CONTOUR-TS');
    expect(product?.name).toBe('Глюкометр Contour TS');
  });

  it('неизвестный id → null', async () => {
    const inv = makeInventory();
    expect(await inv.getProduct?.('NO-SUCH-ID')).toBeNull();
  });
});

describe('MockInventory: розничные цены (getRetailPrice / getCategoryPriceRange)', () => {
  it('точная цена по id с округлением до тысяч; неизвестный id → null', async () => {
    const inv = makeInventory();
    const price = await inv.getRetailPrice('BP-OMRON-M3');
    expect(price).toMatchObject({ price: 27500, priceThousands: 28, stale: false });
    expect(await inv.getRetailPrice('NO-SUCH-ID')).toBeNull();
  });

  it('диапазон «тонометр» исключает Omron M2 (qty=0): 16 900–27 500', async () => {
    const inv = makeInventory();
    const range = await inv.getCategoryPriceRange('тонометр');
    expect(range).toMatchObject({
      min: 16900,
      max: 27500,
      minThousands: 17,
      maxThousands: 28,
      count: 4,
      inStockMatched: 4,
    });
  });

  it('синоним: «небулайзер» находит ингаляторы mock-каталога', async () => {
    const inv = makeInventory();
    const range = await inv.getCategoryPriceRange('небулайзер');
    expect(range).toMatchObject({ min: 15900, max: 28900, count: 3 });
  });

  it('неизвестная категория → null', async () => {
    const inv = makeInventory();
    expect(await inv.getCategoryPriceRange('ходунки')).toBeNull();
  });

  it('прод-гард: APP_ENV=production → mock-цены не отдаются', async () => {
    vi.stubEnv('APP_ENV', 'production');
    const inv = makeInventory();
    expect(await inv.getRetailPrice('BP-OMRON-M3')).toBeNull();
    expect(await inv.getCategoryPriceRange('тонометр')).toBeNull();
  });

  it('PRICE_ENABLED=false → цены выключены и на mock', async () => {
    vi.stubEnv('PRICE_ENABLED', 'false');
    const inv = makeInventory();
    expect(await inv.getRetailPrice('BP-OMRON-M3')).toBeNull();
    expect(await inv.getCategoryPriceRange('тонометр')).toBeNull();
  });
});

describe('сценарий «нет → аналог той же категории» (TZ §8.5)', () => {
  it('Omron M2 отсутствует, а в категории «тонометр» есть доступные аналоги (A&D, Microlife)', async () => {
    const inv = makeInventory();

    const m2 = await inv.getStock('BP-OMRON-M2');
    expect(m2.available).toBe(false);

    const tonometers = await inv.listByCategory('тонометр');
    const withStock = await Promise.all(
      tonometers.map(async (product) => ({
        id: product.id,
        stock: await inv.getStock(product.id),
      })),
    );
    const availableAnalogIds = withStock
      .filter((row) => row.stock.available && row.id !== 'BP-OMRON-M2')
      .map((row) => row.id);

    expect(availableAnalogIds).toContain('BP-AND-UA777');
    expect(availableAnalogIds).toContain('BP-MICROLIFE-B3AFIB');
  });
});
