// OWNER: PROMPT 7 — тесты CartService. Замоканы Supabase (in-memory fake) и InventoryProvider.
// Ключевое: цена ТОЛЬКО из 1С (getStock), qty=0 удаляет, сверка цен в сводке, сбой 1С не выдумывает цену.

import { describe, expect, it, vi } from 'vitest';
import { createLogger } from '../../config/logger.js';
import type { InventoryProvider, Stock } from '../../domain/index.js';
import { createCartService, ItemUnavailableError } from '../cart.js';
import { createFakeSupabase, type Tables } from './fakeSupabase.js';

const CONV_ID = 'cv-1';
const CLIENT_ID = 'c-1';

function stock(price: number, available = true, qty = 5): Stock {
  return { productId: 'p', available, qty, price, checkedAt: 0 };
}

function makeInventory(over: Partial<InventoryProvider>): InventoryProvider {
  return {
    findProducts: vi.fn().mockResolvedValue([]),
    getStock: vi.fn().mockResolvedValue(stock(0)),
    listByCategory: vi.fn().mockResolvedValue([]),
    getProduct: vi.fn().mockResolvedValue(null),
    ...over,
  };
}

function baseSeed(extra: Tables = {}): Tables {
  return {
    conversations: [{ id: CONV_ID, client_id: CLIENT_ID }],
    ...extra,
  };
}

function setup(inventory: InventoryProvider, seed: Tables = baseSeed()) {
  const fake = createFakeSupabase(seed);
  const service = createCartService({
    db: fake.client,
    inventory,
    logger: createLogger({ sink: () => {} }),
  });
  return { service, fake, tables: fake.tables };
}

describe('CartService.addItem', () => {
  it('создаёт черновик заказа и позицию, цена — из getStock (1С)', async () => {
    const inventory = makeInventory({
      getStock: vi.fn().mockResolvedValue(stock(18900)),
      getProduct: vi.fn().mockResolvedValue({ id: 'p1', name: 'Тонометр Omron', category: 'tonometers' }),
    });
    const { service, tables } = setup(inventory);

    const cart = await service.addItem(CONV_ID, { productRef: 'p1', qty: 2 });

    expect(cart.items).toHaveLength(1);
    expect(cart.items[0]?.price).toBe(18900); // строго из getStock
    expect(cart.items[0]?.name).toBe('Тонометр Omron');
    expect(cart.total).toBe(37800);
    expect(tables['orders']).toHaveLength(1);
    expect(tables['order_items']).toHaveLength(1);
  });

  it('повторное добавление того же товара увеличивает qty в одной строке', async () => {
    const inventory = makeInventory({ getStock: vi.fn().mockResolvedValue(stock(100)) });
    const { service, tables } = setup(inventory);

    await service.addItem(CONV_ID, { productRef: 'p1', qty: 1 });
    const cart = await service.addItem(CONV_ID, { productRef: 'p1', qty: 2 });

    expect(tables['order_items']).toHaveLength(1);
    expect(cart.items[0]?.qty).toBe(3);
    expect(cart.total).toBe(300);
  });

  it('getProduct отсутствует → имя позиции = артикул', async () => {
    const inventory = makeInventory({ getStock: vi.fn().mockResolvedValue(stock(500)), getProduct: undefined });
    const { service } = setup(inventory);

    const cart = await service.addItem(CONV_ID, { productRef: 'art-77', qty: 1 });
    expect(cart.items[0]?.name).toBe('art-77');
  });

  it('сбой 1С (getStock бросает) → позиция не создаётся, цена не выдумывается', async () => {
    const inventory = makeInventory({ getStock: vi.fn().mockRejectedValue(new Error('1С недоступна')) });
    const { service, tables } = setup(inventory);

    await expect(service.addItem(CONV_ID, { productRef: 'p1', qty: 1 })).rejects.toThrow(/1С/);
    expect(tables['order_items'] ?? []).toHaveLength(0);
  });

  it('два параллельных addItem одного диалога → ОДИН draft, обе позиции сохранены (мьютекс)', async () => {
    // Симуляция agent.ts: tool_calls одного хода модели идут через Promise.all. Без мьютекса
    // getOrCreateDraft (check-then-act) создал бы ДВА черновика, findDraft вернул бы лишь новейший,
    // позиции старого молча пропали бы. Мьютекс сериализует создание draft → один черновик.
    const inventory = makeInventory({ getStock: vi.fn().mockResolvedValue(stock(100)) });
    const { service, tables } = setup(inventory);

    await Promise.all([
      service.addItem(CONV_ID, { productRef: 'p1', qty: 1 }),
      service.addItem(CONV_ID, { productRef: 'p2', qty: 1 }),
    ]);

    expect(tables['orders']).toHaveLength(1); // единственный draft
    expect(tables['order_items']).toHaveLength(2); // обе позиции

    const cart = await service.viewCart(CONV_ID);
    expect(cart.items.map((i) => i.productRef).sort()).toEqual(['p1', 'p2']);
    expect(cart.total).toBe(200); // обе попали в Итого
  });

  it('B6: недоступный товар не добавляется (ItemUnavailableError), Итого без него', async () => {
    const inventory = makeInventory({
      getStock: vi.fn().mockResolvedValue(stock(5000, false, 0)), // нет в наличии
    });
    const seed = baseSeed({
      orders: [{ id: 'o1', conversation_id: CONV_ID, client_id: CLIENT_ID, status: 'draft', total: 1000 }],
      order_items: [
        { id: 'oi1', order_id: 'o1', product_ref: 'p1', name: 'Тонометр', qty: 1, params_json: null, price: 1000 },
      ],
    });
    const { service, tables } = setup(inventory, seed);

    await expect(
      service.addItem(CONV_ID, { productRef: 'BP-OMRON-M2', qty: 1 }),
    ).rejects.toBeInstanceOf(ItemUnavailableError);

    // позиция не добавлена, Итого не изменилось
    expect(tables['order_items']).toHaveLength(1);
    expect(tables['order_items']?.[0]?.['product_ref']).toBe('p1');
    expect(tables['orders']?.[0]?.['total']).toBe(1000);
  });
});

describe('CartService.viewCart', () => {
  it('пустая корзина → items:[], total:0 (не ошибка)', async () => {
    const { service } = setup(makeInventory({}));
    const cart = await service.viewCart(CONV_ID);
    expect(cart.items).toEqual([]);
    expect(cart.total).toBe(0);
  });
});

describe('CartService.updateItem', () => {
  const seedWithItem = (): Tables =>
    baseSeed({
      orders: [{ id: 'o1', conversation_id: CONV_ID, client_id: CLIENT_ID, status: 'draft', total: 200 }],
      order_items: [
        { id: 'oi1', order_id: 'o1', product_ref: 'p1', name: 'Тонометр', qty: 2, params_json: null, price: 100 },
      ],
    });

  it('qty=0 удаляет позицию и пересчитывает сумму', async () => {
    const { service, tables } = setup(makeInventory({}), seedWithItem());
    const cart = await service.updateItem(CONV_ID, { productRef: 'p1', qty: 0 });
    expect(cart.items).toHaveLength(0);
    expect(cart.total).toBe(0);
    expect(tables['order_items']).toHaveLength(0);
  });

  it('qty=3 обновляет количество и сумму', async () => {
    const { service } = setup(makeInventory({}), seedWithItem());
    const cart = await service.updateItem(CONV_ID, { productRef: 'p1', qty: 3 });
    expect(cart.items[0]?.qty).toBe(3);
    expect(cart.total).toBe(300);
  });
});

describe('CartService.buildOrderSummary', () => {
  it('сверяет НАЛИЧИЕ с 1С и формирует текст для консультанта без цен', async () => {
    const getStock = vi.fn().mockResolvedValue(stock(120));
    const inventory = makeInventory({ getStock });
    const seed = baseSeed({
      orders: [{ id: 'o1', conversation_id: CONV_ID, client_id: CLIENT_ID, status: 'draft', total: 100 }],
      order_items: [
        { id: 'oi1', order_id: 'o1', product_ref: 'p1', name: 'Тонометр', qty: 2, params_json: null, price: 100 },
      ],
    });
    const { service } = setup(inventory, seed);

    const summary = await service.buildOrderSummary(CONV_ID);

    expect(getStock).toHaveBeenCalledWith('p1'); // сверка наличия с 1С
    expect(summary.text).toContain('Тонометр');
    expect(summary.text).toContain('×2');
    expect(summary.text).not.toMatch(/₸|Итого/); // цены/сумма не показываются (бот цену не называет)
  });

  it('распроданная позиция помечается «нет в наличии» и не входит в Итого (сверка наличия с 1С)', async () => {
    // p1 — в наличии (1000 ₸), p2 — распродан после добавления. Сводка должна пометить p2 и
    // НЕ включать его в Итого, чтобы консультант видел распроданный товар и верную сумму.
    const getStock = vi.fn((ref: string) =>
      Promise.resolve(ref === 'p2' ? stock(5000, false, 0) : stock(1000)),
    );
    const inventory = makeInventory({ getStock });
    const seed = baseSeed({
      orders: [{ id: 'o1', conversation_id: CONV_ID, client_id: CLIENT_ID, status: 'draft', total: 6000 }],
      order_items: [
        { id: 'oi1', order_id: 'o1', product_ref: 'p1', name: 'Тонометр', qty: 1, params_json: null, price: 1000 },
        { id: 'oi2', order_id: 'o1', product_ref: 'p2', name: 'Ингалятор', qty: 1, params_json: null, price: 5000 },
      ],
    });
    const { service } = setup(inventory, seed);

    const summary = await service.buildOrderSummary(CONV_ID);

    expect(summary.total).toBe(1000); // распроданный p2 исключён из суммы (сверка наличия с 1С)
    expect(summary.text).toContain('Ингалятор'); // позиция всё ещё в сводке
    expect(summary.text).toMatch(/Ингалятор.*нет в наличии/); // помечена для консультанта
    expect(summary.text).not.toMatch(/₸|Итого/); // цены/сумма в тексте не показываются
  });

  it('пустая корзина → ошибка (нечего оформлять)', async () => {
    const { service } = setup(makeInventory({}));
    await expect(service.buildOrderSummary(CONV_ID)).rejects.toThrow(/пуст|нет/);
  });

  it('B3: после сводки заказ → handed_off; новая позиция создаёт отдельный draft', async () => {
    const inventory = makeInventory({ getStock: vi.fn().mockResolvedValue(stock(1000)) });
    const { service, tables } = setup(inventory);

    // Сессия 1: позиция + сводка (передача менеджеру)
    await service.addItem(CONV_ID, { productRef: 'p1', qty: 1 });
    const first = await service.buildOrderSummary(CONV_ID);
    expect(first.total).toBe(1000);

    // Сессия 2: тот же диалог, новая позиция — не должна дописаться в переданный заказ
    await service.addItem(CONV_ID, { productRef: 'p2', qty: 1 });
    const second = await service.buildOrderSummary(CONV_ID);

    expect(second.items).toHaveLength(1); // только новая позиция
    expect(second.total).toBe(1000); // не 2000
    expect(second.orderId).not.toBe(first.orderId); // новый draft
    expect(tables['orders']).toHaveLength(2);
  });
});
