// OWNER: PROMPT 10 — тесты createTools. Замоканы все сервисы. Ключевое: knowledge_search НЕ
// отдаёт sources, но отдаёт kbChunks для grounding; цена только при qty>0, find_analog ограничен.

import { describe, expect, it, vi } from 'vitest';
import { createLogger, type Logger } from '../../config/logger.js';
import {
  TOOL_NAMES,
  type ConversationService,
  type Stock,
  type Tool,
  type ToolContext,
} from '../../domain/index.js';
import { createTools, type ToolsDeps } from '../tools.js';

const CONV_ID = 'cv-1';
const CLIENT_ID = 'c-1';

function stock(price: number, available = true, qty = 5): Stock {
  return { productId: 'p', available, qty, price, checkedAt: 0 };
}

const emptyCart = () => ({ conversationId: CONV_ID, items: [], total: 0 });

/** Замоканные сервисы. mocks — отдельные Mock-значения для assert (минует unbound-method). */
function makeDeps(over: Partial<ToolsDeps> = {}) {
  const logger = createLogger({ sink: () => {} });
  const knowledgeQuery = vi.fn();
  const cartAddItem = vi.fn().mockResolvedValue(emptyCart());
  const cartViewCart = vi.fn().mockResolvedValue(emptyCart());
  const cartUpdateItem = vi.fn().mockResolvedValue(emptyCart());
  const escalate = vi.fn().mockResolvedValue({});
  const updateClient = vi.fn().mockResolvedValue({});
  const logEvent = vi.fn().mockResolvedValue(undefined);

  const deps: ToolsDeps = {
    knowledge: { query: knowledgeQuery },
    inventory: {
      findProducts: vi.fn().mockResolvedValue([]),
      getStock: vi.fn().mockResolvedValue(stock(0)),
      listByCategory: vi.fn().mockResolvedValue([]),
      getProduct: vi.fn().mockResolvedValue(null),
      getStockByWarehouse: vi.fn().mockResolvedValue([]),
      isAvailable: vi.fn().mockResolvedValue(false),
      checkAvailability: vi.fn().mockResolvedValue({ status: 'out_of_stock' }),
      getRetailPrice: vi.fn().mockResolvedValue(null),
      getCategoryPriceRange: vi.fn().mockResolvedValue(null),
    },
    productSearch: { resolve: vi.fn().mockResolvedValue({ status: 'none', top: null, candidates: [] }) },
    cart: {
      addItem: cartAddItem,
      viewCart: cartViewCart,
      updateItem: cartUpdateItem,
      buildOrderSummary: vi.fn(),
    },
    escalation: { escalate, resolve: vi.fn() },
    conversations: { updateClient, logEvent } as unknown as ConversationService,
    logger,
    ...over,
  };
  const mocks = { knowledgeQuery, cartAddItem, cartViewCart, cartUpdateItem, escalate, updateClient, logEvent };
  return { deps, logger, mocks };
}

function makeCtx(logger: Logger): ToolContext {
  return {
    conversationId: CONV_ID,
    clientId: CLIENT_ID,
    channel: 'baileys',
    from: '77010000001',
    language: 'ru',
    logger,
  };
}

function byName(tools: Tool[], name: string): Tool {
  const tool = tools.find((t) => t.name === name);
  if (!tool) throw new Error(`нет инструмента ${name}`);
  return tool;
}

describe('createTools — состав', () => {
  it('ровно 9 инструментов с каноническими именами', () => {
    const { deps } = makeDeps();
    const tools = createTools(deps);
    expect(tools).toHaveLength(9);
    expect(tools.map((t) => t.name).sort()).toEqual([...TOOL_NAMES].sort());
  });
});

describe('knowledge_search — sources не утекают, chunks идут в evidence', () => {
  it('возвращает {answer,kbChunks}, sources логирует, но НЕ отдаёт модели', async () => {
    const { deps, logger, mocks } = makeDeps();
    mocks.knowledgeQuery.mockResolvedValue({
      answer: 'Подходит ингалятор X',
      sources: ['secret/internal.md', 'doc2.md'],
      chunks: ['сырой чанк ### References\nsecret.docx'],
    });
    const infoSpy = vi.spyOn(logger, 'info');
    const ctx = makeCtx(logger);

    const result = (await byName(createTools(deps), 'knowledge_search').execute(
      { query: 'что подойдёт?' },
      ctx,
    )) as Record<string, unknown>;

    expect(mocks.knowledgeQuery).toHaveBeenCalledWith('что подойдёт?', {
      topK: 6,
      cosineThreshold: 0.2,
    });
    expect(result).toEqual({ found: true, answer: 'Подходит ингалятор X', kbChunks: ['сырой чанк'] });
    expect('sources' in result).toBe(false);
    expect(infoSpy).toHaveBeenCalled(); // источники ушли в лог
  });
});

describe('check_availability — резолвер (findProductMatches) + наличие по 4 складам (checkAvailability)', () => {
  const oneMatch = (name = 'Тонометр') => ({
    status: 'confident' as const,
    top: { ref_key: 'p1', name, score: 1 },
    candidates: [{ ref_key: 'p1', name, score: 1 }],
  });

  it('confident + in_stock → «Есть в наличии»; наружу только статус (без цены/остатка/склада)', async () => {
    const checkAvailability = vi.fn().mockResolvedValue({ status: 'in_stock' });
    const { deps, logger } = makeDeps({
      productSearch: { resolve: vi.fn().mockResolvedValue(oneMatch()) },
      inventory: { checkAvailability } as unknown as ToolsDeps['inventory'],
    });
    const result = (await byName(createTools(deps), 'check_availability').execute(
      { query: 'тонометр' },
      makeCtx(logger),
    )) as { disposition: string; clientHint: string; found: boolean; product: Record<string, unknown> };

    expect(checkAvailability).toHaveBeenCalledWith('p1'); // наличие из 1С по ref_key, НЕ getStock
    expect(result.found).toBe(true);
    expect(result.disposition).toBe('in_stock');
    expect(result.clientHint).toMatch(/есть в наличии/i);
    // приватность: продукт несёт МОДЕЛИ только ref_key+name (для cart_add); ни цены/остатка/склада.
    expect(Object.keys(result.product).sort()).toEqual(['name', 'productRef']);
    expect(result).not.toHaveProperty('items');
  });

  it('confident + out_of_stock → «Сейчас нет в наличии»', async () => {
    const { deps, logger } = makeDeps({
      productSearch: { resolve: vi.fn().mockResolvedValue(oneMatch('Тонометр Omron M2')) },
      inventory: { checkAvailability: vi.fn().mockResolvedValue({ status: 'out_of_stock' }) } as unknown as ToolsDeps['inventory'],
    });
    const result = (await byName(createTools(deps), 'check_availability').execute(
      { query: 'omron m2' },
      makeCtx(logger),
    )) as { disposition: string; clientHint: string };
    expect(result.disposition).toBe('out_of_stock');
    expect(result.clientHint).toMatch(/Сейчас нет в наличии/i);
  });

  it('confident + unknown (1С недоступна/таймаут) → НЕ передаёт, отвечает по сути о товаре, found=false', async () => {
    const { deps, logger } = makeDeps({
      productSearch: { resolve: vi.fn().mockResolvedValue(oneMatch()) },
      inventory: { checkAvailability: vi.fn().mockResolvedValue({ status: 'unknown' }) } as unknown as ToolsDeps['inventory'],
    });
    const result = (await byName(createTools(deps), 'check_availability').execute(
      { query: 'тонометр' },
      makeCtx(logger),
    )) as { disposition: string; clientHint: string; found: boolean };
    expect(result.disposition).toBe('unknown');
    // Правило 2 случаев для МОДЕЛИ сохраняется: 1С недоступна — модель сама НЕ передаёт и отвечает
    // по сути; детерминированную передачу «цены нет» (если клиент спрашивал цену/наличие) делает
    // оркестратор по маркеру priceMissing.
    expect(result.clientHint).not.toMatch(/передам ваш запрос консультанту/i);
    expect(result.clientHint).toMatch(/САМ консультанту НЕ передавай/i);
    expect(result.clientHint).toMatch(/по сути о товаре/i);
    expect(result.found).toBe(false);
  });

  it('none → not_found: уточняющий вопрос, БЕЗ фраз «не нашёл в базе/системе»', async () => {
    const { deps, logger } = makeDeps({
      productSearch: { resolve: vi.fn().mockResolvedValue({ status: 'none', top: null, candidates: [] }) },
    });
    const result = (await byName(createTools(deps), 'check_availability').execute(
      { query: 'нет такого' },
      makeCtx(logger),
    )) as { found: boolean; disposition: string; clientHint: string };
    expect(result.found).toBe(false);
    expect(result.disposition).toBe('not_found');
    expect(result.clientHint).toMatch(/уточняющий вопрос/i);
  });

  it('ambiguous → уточняющий вопрос со списком названий (без кода/цены/склада)', async () => {
    const { deps, logger } = makeDeps({
      productSearch: {
        resolve: vi.fn().mockResolvedValue({
          status: 'ambiguous',
          top: { ref_key: 'p1', name: 'Тонометр Omron M2', score: 1 },
          candidates: [
            { ref_key: 'p1', name: 'Тонометр Omron M2', score: 1 },
            { ref_key: 'p2', name: 'Тонометр Omron M3', score: 1 },
          ],
        }),
      },
    });
    const result = (await byName(createTools(deps), 'check_availability').execute(
      { query: 'тонометр omron' },
      makeCtx(logger),
    )) as { disposition: string; candidates: string[]; clientHint: string };
    expect(result.disposition).toBe('ambiguous');
    expect(result.candidates).toHaveLength(2);
    expect(result.clientHint).toMatch(/уточняющий вопрос/i);
  });

  it('сбой резолвера (Supabase недоступна) → unknown: НЕ передаёт, отвечает по сути, found не выставлен', async () => {
    const { deps, logger } = makeDeps({
      productSearch: { resolve: vi.fn().mockRejectedValue(new Error('Supabase недоступна')) },
    });
    const result = (await byName(createTools(deps), 'check_availability').execute(
      { query: 'тонометр' },
      makeCtx(logger),
    )) as { disposition: string; clientHint: string; found?: boolean };
    expect(result.disposition).toBe('unknown');
    // Правило 2 случаев для МОДЕЛИ: сбой резолвера — модель сама НЕ передаёт, отвечает по сути
    // (маркер priceMissing здесь НЕ ставится — консервативно, см. priceHandoff.ts).
    expect(result.clientHint).not.toMatch(/передам ваш запрос консультанту/i);
    expect(result.clientHint).toMatch(/САМ консультанту НЕ передавай/i);
    expect(result.found).toBeUndefined();
  });
});

describe('find_analog — та же категория, только доступные в рознице (без цены)', () => {
  it('исключает недоступные в рознице и отдаёт максимум 2 аналога', async () => {
    const avail: Record<string, 'in_stock' | 'out_of_stock'> = {
      p2: 'in_stock',
      p3: 'in_stock',
      p4: 'out_of_stock', // нет в рознице — исключить
      p5: 'in_stock',
    };
    const { deps, logger } = makeDeps({
      inventory: {
        findProducts: vi.fn().mockResolvedValue([{ id: 'p1', name: 'База', category: 'cat' }]),
        listByCategory: vi.fn().mockResolvedValue([
          { id: 'p1', name: 'База', category: 'cat' },
          { id: 'p2', name: 'Аналог-1', category: 'cat' },
          { id: 'p3', name: 'Аналог-2', category: 'cat' },
          { id: 'p4', name: 'Нет в наличии', category: 'cat' },
          { id: 'p5', name: 'Третий лишний', category: 'cat' },
        ]),
        checkAvailability: vi
          .fn()
          .mockImplementation((id: string) => Promise.resolve({ status: avail[id] ?? 'out_of_stock' })),
        getProduct: vi.fn(),
      } as unknown as ToolsDeps['inventory'],
    });

    const result = (await byName(createTools(deps), 'find_analog').execute(
      { product: 'база' },
      makeCtx(logger),
    )) as { analogs: { productRef: string }[] };

    expect(result.analogs.map((a) => a.productRef)).toEqual(['p2', 'p3']); // доступные, без базы/p4; максимум 2
    // цена в аналогах не возвращается (бот цену не называет)
    expect(result.analogs.every((a) => !('price' in a))).toBe(true);
  });
});

describe('cart_* — делегирование с ctx.conversationId', () => {
  it('cart_add передаёт conversationId и аргументы в CartService', async () => {
    const { deps, logger, mocks } = makeDeps();
    const result = (await byName(createTools(deps), 'cart_add').execute(
      { productRef: 'p1', qty: 2 },
      makeCtx(logger),
    )) as { pricingHidden: boolean };
    expect(mocks.cartAddItem).toHaveBeenCalledWith(CONV_ID, { productRef: 'p1', qty: 2 });
    expect(result.pricingHidden).toBe(true);
  });

  it('cart_update принимает qty=0 (удаление)', async () => {
    const { deps, logger, mocks } = makeDeps();
    await byName(createTools(deps), 'cart_update').execute({ productRef: 'p1', qty: 0 }, makeCtx(logger));
    expect(mocks.cartUpdateItem).toHaveBeenCalledWith(CONV_ID, { productRef: 'p1', qty: 0 });
  });

  it('cart_view читает корзину диалога', async () => {
    const { deps, logger, mocks } = makeDeps();
    const result = (await byName(createTools(deps), 'cart_view').execute(
      {},
      makeCtx(logger),
    )) as { pricingHidden: boolean };
    expect(mocks.cartViewCart).toHaveBeenCalledWith(CONV_ID);
    expect(result.pricingHidden).toBe(true);
  });
});

describe('save_client_info', () => {
  it('сохраняет телефон/город по ctx.clientId и пишет событие', async () => {
    const { deps, logger, mocks } = makeDeps();
    const result = (await byName(createTools(deps), 'save_client_info').execute(
      { city: 'Алматы' },
      makeCtx(logger),
    )) as { saved: boolean; fields: string[] };

    expect(mocks.updateClient).toHaveBeenCalledWith(CLIENT_ID, { city: 'Алматы' });
    expect(mocks.logEvent).toHaveBeenCalledWith(
      CONV_ID,
      'client_info_saved',
      expect.objectContaining({ fields: ['city'] }),
    );
    expect(result.saved).toBe(true);
  });

  it('имя клиента через инструмент ЗАПРЕЩЕНО (первопричина фантомных клиентов) — name игнорируется схемой', async () => {
    const { deps, logger, mocks } = makeDeps();
    // name не входит в схему — zod его отбрасывает; нужно хотя бы phone/city, иначе валидация падает.
    await expect(
      byName(createTools(deps), 'save_client_info').execute(
        { name: 'Фантом' },
        makeCtx(logger),
      ),
    ).rejects.toThrow(/неверные аргументы/);
    expect(mocks.updateClient).not.toHaveBeenCalled();
  });

  it('пустой патч → ошибка валидации', async () => {
    const { deps, logger } = makeDeps();
    await expect(
      byName(createTools(deps), 'save_client_info').execute({}, makeCtx(logger)),
    ).rejects.toThrow(/неверные аргументы/);
  });
});

describe('escalate_to_manager', () => {
  it('валидирует reason и делегирует с conversationId', async () => {
    const { deps, logger, mocks } = makeDeps();
    await byName(createTools(deps), 'escalate_to_manager').execute(
      { reason: 'checkout', interest: 'тонометр', question: 'оплата', city: 'Алматы' },
      makeCtx(logger),
    );
    expect(mocks.escalate).toHaveBeenCalledWith({
      conversationId: CONV_ID,
      reason: 'checkout',
      // ctx.from — ключ резолва: консультанту уходит реальный номер (Baileys достанет из senderPn),
      // а не «…@lid»; суть/город собирает модель (interest/question/city); ctx.channel —
      // канал-источник клиента для строки «Канал: WhatsApp/Instagram» в уведомлении.
      context: {
        phone: '77010000001',
        interest: 'тонометр',
        question: 'оплата',
        city: 'Алматы',
        channel: 'baileys',
      },
    });
  });

  it('недопустимый reason → ошибка валидации', async () => {
    const { deps, logger } = makeDeps();
    await expect(
      byName(createTools(deps), 'escalate_to_manager').execute({ reason: 'bad' }, makeCtx(logger)),
    ).rejects.toThrow(/неверные аргументы/);
  });

  it('принимает null в опциональных аргументах от Gemini (interest: null, city: null)', async () => {
    const { deps, logger, mocks } = makeDeps();
    await byName(createTools(deps), 'escalate_to_manager').execute(
      { reason: 'manual', interest: null, question: null, city: null },
      makeCtx(logger),
    );
    expect(mocks.escalate).toHaveBeenCalledWith({
      conversationId: CONV_ID,
      reason: 'manual',
      context: {
        phone: '77010000001',
        interest: undefined,
        question: undefined,
        city: undefined,
        channel: 'baileys',
      },
    });
  });
});

describe('валидация аргументов', () => {
  it('knowledge_search без query → execute бросает (агент вернёт {error})', async () => {
    const { deps, logger } = makeDeps();
    await expect(
      byName(createTools(deps), 'knowledge_search').execute({}, makeCtx(logger)),
    ).rejects.toThrow(/неверные аргументы/);
  });
});

describe('check_availability — розничная цена (фича 2026-07-02)', () => {
  const oneMatch = (name = 'Ингалятор B.Well WN-118') => ({
    status: 'confident' as const,
    top: { ref_key: 'p1', name, score: 1 },
    candidates: [{ ref_key: 'p1', name, score: 1 }],
  });
  const ambiguous = () => ({
    status: 'ambiguous' as const,
    top: { ref_key: 'p1', name: 'Тонометр Omron M2', score: 1 },
    candidates: [
      { ref_key: 'p1', name: 'Тонометр Omron M2', score: 1 },
      { ref_key: 'p2', name: 'Тонометр Omron M3', score: 1 },
    ],
  });
  const price = (value: number) => ({
    price: value,
    priceThousands: Math.round(value / 1000),
    fetchedAt: 0,
    stale: false,
  });
  const range = (min: number, max: number, count: number, inStockMatched = count) => ({
    min,
    max,
    minThousands: Math.round(min / 1000),
    maxThousands: Math.round(max / 1000),
    count,
    inStockMatched,
    fetchedAt: 0,
    stale: false,
  });

  it('in_stock + цена → retailPrice и pricePhrase в результате, hint велит назвать цену дословно', async () => {
    const { deps, logger } = makeDeps({
      productSearch: { resolve: vi.fn().mockResolvedValue(oneMatch()) },
      inventory: {
        checkAvailability: vi.fn().mockResolvedValue({ status: 'in_stock' }),
        getRetailPrice: vi.fn().mockResolvedValue(price(25900)),
      } as unknown as ToolsDeps['inventory'],
    });
    const result = (await byName(createTools(deps), 'check_availability').execute(
      { query: 'ингалятор b.well' },
      makeCtx(logger),
    )) as Record<string, unknown>;
    expect(result['retailPrice']).toBe(25900);
    expect(result['pricePhrase']).toBe('25 900 тенге');
    expect(result).not.toHaveProperty('priceMissing');
    expect(result['clientHint']).toMatch(/25 900 тенге/);
    expect(result['clientHint']).toMatch(/без скидок/);
  });

  it('in_stock без цены → priceMissing, hint: цену не называть, «система выполнит передачу»', async () => {
    const { deps, logger } = makeDeps({
      productSearch: { resolve: vi.fn().mockResolvedValue(oneMatch()) },
      inventory: {
        checkAvailability: vi.fn().mockResolvedValue({ status: 'in_stock' }),
        getRetailPrice: vi.fn().mockResolvedValue(null),
      } as unknown as ToolsDeps['inventory'],
    });
    const result = (await byName(createTools(deps), 'check_availability').execute(
      { query: 'ингалятор' },
      makeCtx(logger),
    )) as Record<string, unknown>;
    expect(result['priceMissing']).toBe(true);
    expect(result).not.toHaveProperty('retailPrice');
    expect(result).not.toHaveProperty('pricePhrase');
    expect(result['clientHint']).toMatch(/есть в наличии/i);
    expect(result['clientHint']).toMatch(/система выполнит передачу автоматически/i);
  });

  it('сбой getRetailPrice → как «цены нет» (инструмент не бросает)', async () => {
    const { deps, logger } = makeDeps({
      productSearch: { resolve: vi.fn().mockResolvedValue(oneMatch()) },
      inventory: {
        checkAvailability: vi.fn().mockResolvedValue({ status: 'in_stock' }),
        getRetailPrice: vi.fn().mockRejectedValue(new Error('снимок упал')),
      } as unknown as ToolsDeps['inventory'],
    });
    const result = (await byName(createTools(deps), 'check_availability').execute(
      { query: 'ингалятор' },
      makeCtx(logger),
    )) as Record<string, unknown>;
    expect(result['priceMissing']).toBe(true);
    expect(result).not.toHaveProperty('retailPrice');
  });

  it('out_of_stock → ни цены, ни priceMissing; getRetailPrice НЕ вызывается', async () => {
    const getRetailPrice = vi.fn();
    const { deps, logger } = makeDeps({
      productSearch: { resolve: vi.fn().mockResolvedValue(oneMatch()) },
      inventory: {
        checkAvailability: vi.fn().mockResolvedValue({ status: 'out_of_stock' }),
        getRetailPrice,
      } as unknown as ToolsDeps['inventory'],
    });
    const result = (await byName(createTools(deps), 'check_availability').execute(
      { query: 'ингалятор' },
      makeCtx(logger),
    )) as Record<string, unknown>;
    expect(getRetailPrice).not.toHaveBeenCalled();
    expect(result).not.toHaveProperty('priceMissing');
    expect(result).not.toHaveProperty('retailPrice');
  });

  it('unknown → priceMissing (цену не получили), getRetailPrice НЕ вызывается', async () => {
    const getRetailPrice = vi.fn();
    const { deps, logger } = makeDeps({
      productSearch: { resolve: vi.fn().mockResolvedValue(oneMatch()) },
      inventory: {
        checkAvailability: vi.fn().mockResolvedValue({ status: 'unknown' }),
        getRetailPrice,
      } as unknown as ToolsDeps['inventory'],
    });
    const result = (await byName(createTools(deps), 'check_availability').execute(
      { query: 'ингалятор' },
      makeCtx(logger),
    )) as Record<string, unknown>;
    expect(getRetailPrice).not.toHaveBeenCalled();
    expect(result['priceMissing']).toBe(true);
  });

  it('ambiguous + диапазон → categoryPriceRange, pricePhrase «примерно от … до … тысяч тенге», hint «есть в наличии»', async () => {
    const { deps, logger } = makeDeps({
      productSearch: { resolve: vi.fn().mockResolvedValue(ambiguous()) },
      inventory: {
        getCategoryPriceRange: vi.fn().mockResolvedValue(range(12000, 44000, 29)),
      } as unknown as ToolsDeps['inventory'],
    });
    const result = (await byName(createTools(deps), 'check_availability').execute(
      { query: 'тонометр' },
      makeCtx(logger),
    )) as Record<string, unknown>;
    expect(result['categoryPriceRange']).toEqual({ min: 12000, max: 44000, count: 29 });
    expect(result['pricePhrase']).toBe('примерно от 12 до 44 тысяч тенге');
    expect(result['clientHint']).toMatch(/есть в наличии/i);
    expect(result).not.toHaveProperty('priceMissing');
  });

  it('ambiguous + одна позиция в диапазоне → точная цена', async () => {
    const { deps, logger } = makeDeps({
      productSearch: { resolve: vi.fn().mockResolvedValue(ambiguous()) },
      inventory: {
        getCategoryPriceRange: vi.fn().mockResolvedValue(range(25900, 25900, 1)),
      } as unknown as ToolsDeps['inventory'],
    });
    const result = (await byName(createTools(deps), 'check_availability').execute(
      { query: 'тонометр' },
      makeCtx(logger),
    )) as Record<string, unknown>;
    expect(result['pricePhrase']).toBe('25 900 тенге');
  });

  it('ambiguous: в наличии есть, цен нет (count=0) → priceMissing + старый уточняющий hint', async () => {
    const { deps, logger } = makeDeps({
      productSearch: { resolve: vi.fn().mockResolvedValue(ambiguous()) },
      inventory: {
        getCategoryPriceRange: vi.fn().mockResolvedValue(range(0, 0, 0, 3)),
      } as unknown as ToolsDeps['inventory'],
    });
    const result = (await byName(createTools(deps), 'check_availability').execute(
      { query: 'глюкометр' },
      makeCtx(logger),
    )) as Record<string, unknown>;
    expect(result['priceMissing']).toBe(true);
    expect(result).not.toHaveProperty('categoryPriceRange');
    expect(result['clientHint']).toMatch(/уточняющий вопрос/i);
  });

  it('ambiguous: категория не распознана (null) → старое поведение, без маркера', async () => {
    const { deps, logger } = makeDeps({
      productSearch: { resolve: vi.fn().mockResolvedValue(ambiguous()) },
      inventory: {
        getCategoryPriceRange: vi.fn().mockResolvedValue(null),
      } as unknown as ToolsDeps['inventory'],
    });
    const result = (await byName(createTools(deps), 'check_availability').execute(
      { query: 'омрон' },
      makeCtx(logger),
    )) as Record<string, unknown>;
    expect(result).not.toHaveProperty('priceMissing');
    expect(result).not.toHaveProperty('categoryPriceRange');
    expect(result['clientHint']).toMatch(/уточняющий вопрос/i);
  });

  it('казахский язык контекста → pricePhrase на казахском', async () => {
    const { deps, logger } = makeDeps({
      productSearch: { resolve: vi.fn().mockResolvedValue(ambiguous()) },
      inventory: {
        getCategoryPriceRange: vi.fn().mockResolvedValue(range(12000, 44000, 29)),
      } as unknown as ToolsDeps['inventory'],
    });
    const ctx = { ...makeCtx(logger), language: 'kz' as const };
    const result = (await byName(createTools(deps), 'check_availability').execute(
      { query: 'тонометр' },
      ctx,
    )) as Record<string, unknown>;
    expect(result['pricePhrase']).toBe('шамамен 12 мың теңгеден 44 мың теңгеге дейін');
  });

  it('PRICE_ENABLED=false → маркер priceMissing НЕ ставится (полный возврат к старому поведению)', async () => {
    vi.stubEnv('PRICE_ENABLED', 'false');
    try {
      const { deps, logger } = makeDeps({
        productSearch: { resolve: vi.fn().mockResolvedValue(oneMatch()) },
        inventory: {
          checkAvailability: vi.fn().mockResolvedValue({ status: 'in_stock' }),
          getRetailPrice: vi.fn().mockResolvedValue(null),
        } as unknown as ToolsDeps['inventory'],
      });
      const result = (await byName(createTools(deps), 'check_availability').execute(
        { query: 'ингалятор' },
        makeCtx(logger),
      )) as Record<string, unknown>;
      expect(result).not.toHaveProperty('priceMissing');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('регресс: description escalate_to_manager по-прежнему «ТОЛЬКО в двух случаях»', () => {
    const { deps } = makeDeps();
    const tool = byName(createTools(deps), 'escalate_to_manager');
    expect(tool.description).toMatch(/ТОЛЬКО в двух случаях/);
  });
});

describe('check_availability — ambiguous при недоступном снимке цен (баг 2026-07-02)', () => {
  const ambiguous = () => ({
    status: 'ambiguous' as const,
    top: { ref_key: 'p1', name: 'Тонометр Omron M2', score: 1 },
    candidates: [
      { ref_key: 'p1', name: 'Тонометр Omron M2', score: 1 },
      { ref_key: 'p2', name: 'Тонометр Omron M3', score: 1 },
    ],
  });

  it('range=null И 1С реально недоступна (checkAvailability→unknown) → priceMissing=true (Instagram-сценарий)', async () => {
    const { deps, logger } = makeDeps({
      productSearch: { resolve: vi.fn().mockResolvedValue(ambiguous()) },
      inventory: {
        getCategoryPriceRange: vi.fn().mockResolvedValue(null),
        checkAvailability: vi.fn().mockResolvedValue({ status: 'unknown' }),
      } as unknown as ToolsDeps['inventory'],
    });
    const result = (await byName(createTools(deps), 'check_availability').execute(
      { query: 'тонометр' },
      makeCtx(logger),
    )) as Record<string, unknown>;
    expect(result['priceMissing']).toBe(true);
  });

  it('range=null, но 1С отвечает (checkAvailability→out_of_stock) → категория реально не распознана, БЕЗ priceMissing', async () => {
    const { deps, logger } = makeDeps({
      productSearch: { resolve: vi.fn().mockResolvedValue(ambiguous()) },
      inventory: {
        getCategoryPriceRange: vi.fn().mockResolvedValue(null),
        checkAvailability: vi.fn().mockResolvedValue({ status: 'out_of_stock' }),
      } as unknown as ToolsDeps['inventory'],
    });
    const result = (await byName(createTools(deps), 'check_availability').execute(
      { query: 'нечто странное' },
      makeCtx(logger),
    )) as Record<string, unknown>;
    expect(result).not.toHaveProperty('priceMissing');
  });
});
