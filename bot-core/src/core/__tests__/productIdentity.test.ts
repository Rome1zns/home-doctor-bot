// OWNER: фикс production-инцидента 2026-07-02 «Omron M2 → ингалятор + чужая цена».
//
// Регресс-набор к гарду ЛИЧНОСТИ ТОВАРА (core/productIdentity.ts) и его связке в трёх слоях:
//   A) check_availability (tools.ts) — не отдаёт наличие/цену ЧУЖОГО товара (→ not_found);
//   C) groundingGate (guardrails.ts) — не пропускает чужую цену/наличие в ответ клиенту;
//   D) detectPriceHandoff (priceHandoff.ts) — передаёт консультанту (цену дать не смогли).
// Покрывает запросы из ТЗ: Omron M2/M3/RS, B.Well, Little Doctor, Microlife, Beurer, коляски,
// костыли, ходунки, ортезы, бандажи, компрессионный трикотаж, небулайзеры, тонометры (ru+kz).

import { describe, expect, it, vi } from 'vitest';

import { createLogger, type Logger } from '../../config/logger.js';
import type { Tool, ToolContext, ToolInvocation } from '../../domain/index.js';
import { createTools, type ToolsDeps } from '../tools.js';
import { classifyIntent, groundingGate } from '../guardrails.js';
import { detectPriceHandoff } from '../priceHandoff.js';
import {
  anyCandidateMatchesModel,
  extractModelTokens,
  productIdentityMatches,
  queryNamesSpecificModel,
} from '../productIdentity.js';

// ─────────────────────────── чистые функции гарда личности ───────────────────────────

describe('productIdentity — extractModelTokens', () => {
  it('вытаскивает латино-цифровые токены модели, склеивает «BM 27»', () => {
    expect(extractModelTokens('тонометр Omron M2')).toEqual(['m2']);
    expect(extractModelTokens('Omron M3')).toEqual(['m3']);
    expect(extractModelTokens('тонометр Beurer BM 27')).toEqual(['bm27']);
    expect(extractModelTokens('ингалятор Omron NE-C102')).toEqual(['nec102']);
    expect(extractModelTokens('B.Well WA-33')).toEqual(['wa33']);
  });

  it('цену и голые числа/кириллицу токеном модели НЕ считает', () => {
    expect(extractModelTokens('сколько стоит 25 900 тенге')).toEqual([]);
    expect(extractModelTokens('тонометр автоматический')).toEqual([]);
    expect(queryNamesSpecificModel('тонометр')).toBe(false);
    expect(queryNamesSpecificModel('тонометр Omron M2')).toBe(true);
  });
});

describe('productIdentity — productIdentityMatches', () => {
  it('верный товар (та же модель/категория) → true', () => {
    expect(productIdentityMatches('тонометр Omron M2', 'Тонометр Omron M2 автоматический')).toBe(true);
    expect(productIdentityMatches('Omron M2', 'Тонометр Omron M2 basic')).toBe(true);
    expect(productIdentityMatches('тонометр Beurer BM 27', 'Тонометр Beurer BM 27')).toBe(true);
  });

  it('кросс-категория при общем бренде (тонометр→ингалятор) → false', () => {
    expect(productIdentityMatches('тонометр Omron M2', 'Ингалятор компрессорный Omron NE-C102')).toBe(false);
    expect(productIdentityMatches('Omron M2', 'Ингалятор компрессорный Omron NE-C102')).toBe(false);
    expect(productIdentityMatches('тонометр Microlife', 'Небулайзер компрессорный Microlife NEB 10')).toBe(false);
  });

  it('чужая модель в верной категории → false', () => {
    expect(productIdentityMatches('тонометр Omron M2', 'Тонометр Omron M3')).toBe(false);
    expect(productIdentityMatches('тонометр Beurer BM 27', 'Тонометр Beurer BM 28 автомат')).toBe(false);
    expect(productIdentityMatches('тонометр B.Well WA-33', 'Тонометр B.Well MED-53')).toBe(false);
  });

  it('бренд-первое название («Omron CompAir») не считается конфликтом категории (консервативно)', () => {
    expect(productIdentityMatches('есть ингалятор Omron?', 'Omron CompAir')).toBe(true);
  });

  it('мобильность: костыли ≠ коляска; роллатор == ходунки', () => {
    expect(productIdentityMatches('костыли Armed', 'Кресло-коляска Armed FS811')).toBe(false);
    expect(productIdentityMatches('нужен роллатор', 'Ходунки-роллатор на колёсах')).toBe(true);
    expect(productIdentityMatches('инвалидная коляска', 'Кресло-коляска инвалидная')).toBe(true);
  });

  it('anyCandidateMatchesModel: конкретная модель среди кандидатов', () => {
    expect(anyCandidateMatchesModel('тонометр Omron M2', ['Тонометр Omron M3', 'Тонометр LD-12'])).toBe(false);
    expect(anyCandidateMatchesModel('тонометр Omron M2', ['Тонометр Omron M2', 'Тонометр Omron M3'])).toBe(true);
    expect(anyCandidateMatchesModel('тонометр', ['Тонометр LD-12', 'Тонометр Omron M2'])).toBe(true); // нет токена модели
  });
});

describe('productIdentity — категория «Подарки и аксессуары для врачей»', () => {
  it('термин подарка совпадает с товаром той же категории → true', () => {
    expect(productIdentityMatches('есть блокнот?', 'Блокнот кожаный в подарок')).toBe(true);
    expect(productIdentityMatches('сколько стоит брелок', 'Брелок металлический')).toBe(true);
    expect(productIdentityMatches('нужна термокружка', 'Кружка термокружка металлическая')).toBe(true);
    expect(productIdentityMatches('есть футболки', 'Футболка тематическая')).toBe(true);
  });

  it('термин подарка ≠ медизделие (брелок vs браслет/тонометр) → false', () => {
    expect(productIdentityMatches('сколько стоит брелок', 'Браслет серебряный')).toBe(false);
    expect(productIdentityMatches('есть блокнот', 'Тонометр Omron M2')).toBe(false);
    expect(productIdentityMatches('нужна кружка', 'Ингалятор компрессорный')).toBe(false);
  });

  it('термокружка и кружка — одна категория (синоним в лексиконе) → true', () => {
    expect(productIdentityMatches('сколько стоит термокружка', 'Кружка металлическая 350 мл')).toBe(true);
  });
});

// ─────────────────────────── A) check_availability не отдаёт чужой товар ───────────────────────────

/** Форма результата check_availability, интересная гарду личности. */
type AvailResult = {
  disposition?: string;
  retailPrice?: number;
  pricePhrase?: string;
  priceMissing?: boolean;
};

function makeCtx(logger: Logger): ToolContext {
  return {
    conversationId: 'c1',
    clientId: 'cl1',
    channel: 'baileys',
    from: '77000000000',
    language: 'ru',
    logger,
  };
}

/** Замоканные сервисы (по образцу tools.test.ts): полный inventory, override через `over`. */
function toolsWith(over: Partial<ToolsDeps> = {}): ToolsDeps {
  const logger = createLogger({ sink: () => {} });
  return {
    knowledge: { query: vi.fn() },
    inventory: {
      findProducts: vi.fn().mockResolvedValue([]),
      getStock: vi.fn().mockResolvedValue({ productId: 'p', available: false, qty: 0, price: 0, checkedAt: 0 }),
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
      addItem: vi.fn(),
      viewCart: vi.fn(),
      updateItem: vi.fn(),
      buildOrderSummary: vi.fn(),
    },
    escalation: { escalate: vi.fn(), resolve: vi.fn() },
    conversations: { updateClient: vi.fn(), logEvent: vi.fn() } as unknown as ToolsDeps['conversations'],
    logger,
    ...over,
  };
}

function checkAvailabilityTool(deps: ToolsDeps): Tool {
  const tool = createTools(deps).find((t) => t.name === 'check_availability');
  if (!tool) throw new Error('check_availability tool missing');
  return tool;
}

describe('check_availability — гард личности (fix A)', () => {
  it('«тонометр Omron M2» → confident-ингалятор: НЕ отдаёт цену, отдаёт not_found + priceMissing', async () => {
    const getRetailPrice = vi.fn().mockResolvedValue({ price: 25900, priceThousands: 26, fetchedAt: 0, stale: false });
    const checkAvailability = vi.fn().mockResolvedValue({ status: 'in_stock' });
    const deps = toolsWith({
      productSearch: {
        resolve: vi.fn().mockResolvedValue({
          status: 'confident',
          top: { ref_key: 'i1', name: 'Ингалятор компрессорный Omron NE-C102', score: 0.72 },
          candidates: [{ ref_key: 'i1', name: 'Ингалятор компрессорный Omron NE-C102', score: 0.72 }],
        }),
      },
      inventory: { checkAvailability, getRetailPrice } as unknown as ToolsDeps['inventory'],
    });
    const result = (await checkAvailabilityTool(deps).execute(
      { query: 'тонометр Omron M2' },
      makeCtx(deps.logger),
    )) as AvailResult;

    expect(result['disposition']).toBe('not_found');
    expect(result).not.toHaveProperty('retailPrice');
    expect(result).not.toHaveProperty('pricePhrase');
    expect(result['priceMissing']).toBe(true);
    // Чужой товар даже не запрашивается в 1С по наличию/цене.
    expect(checkAvailability).not.toHaveBeenCalled();
    expect(getRetailPrice).not.toHaveBeenCalled();
  });

  it('верный товар (та же модель) → цена отдаётся как раньше', async () => {
    const deps = toolsWith({
      productSearch: {
        resolve: vi.fn().mockResolvedValue({
          status: 'confident',
          top: { ref_key: 't1', name: 'Тонометр Omron M2 автоматический', score: 0.9 },
          candidates: [{ ref_key: 't1', name: 'Тонометр Omron M2 автоматический', score: 0.9 }],
        }),
      },
      inventory: {
        checkAvailability: vi.fn().mockResolvedValue({ status: 'in_stock' }),
        getRetailPrice: vi.fn().mockResolvedValue({ price: 25900, priceThousands: 26, fetchedAt: 0, stale: false }),
      } as unknown as ToolsDeps['inventory'],
    });
    const result = (await checkAvailabilityTool(deps).execute(
      { query: 'тонометр Omron M2' },
      makeCtx(deps.logger),
    )) as AvailResult;
    expect(result['disposition']).toBe('in_stock');
    expect(result['retailPrice']).toBe(25900);
    expect(result['pricePhrase']).toBe('25 900 тенге');
  });

  it('ambiguous по конкретной модели без совпадений среди кандидатов → not_found + priceMissing (не диапазон)', async () => {
    const getCategoryPriceRange = vi.fn();
    const deps = toolsWith({
      productSearch: {
        resolve: vi.fn().mockResolvedValue({
          status: 'ambiguous',
          top: { ref_key: 't1', name: 'Тонометр Omron M3', score: 0.5 },
          candidates: [
            { ref_key: 't1', name: 'Тонометр Omron M3', score: 0.5 },
            { ref_key: 't2', name: 'Тонометр LD-12', score: 0.46 },
          ],
        }),
      },
      inventory: { getCategoryPriceRange } as unknown as ToolsDeps['inventory'],
    });
    const result = (await checkAvailabilityTool(deps).execute(
      { query: 'тонометр Omron M2' },
      makeCtx(deps.logger),
    )) as AvailResult;
    expect(result['disposition']).toBe('not_found');
    expect(result['priceMissing']).toBe(true);
    expect(getCategoryPriceRange).not.toHaveBeenCalled(); // диапазон по категории НЕ считаем
  });

  it('«голая» категория (без модели) → диапазон отдаётся как раньше', async () => {
    const deps = toolsWith({
      productSearch: {
        resolve: vi.fn().mockResolvedValue({
          status: 'ambiguous',
          top: { ref_key: 't1', name: 'Тонометр Omron M2', score: 0.5 },
          candidates: [
            { ref_key: 't1', name: 'Тонометр Omron M2', score: 0.5 },
            { ref_key: 't2', name: 'Тонометр LD-12', score: 0.48 },
          ],
        }),
      },
      inventory: {
        getCategoryPriceRange: vi.fn().mockResolvedValue({
          min: 12000, max: 44000, minThousands: 12, maxThousands: 44, count: 29, inStockMatched: 29, fetchedAt: 0, stale: false,
        }),
      } as unknown as ToolsDeps['inventory'],
    });
    const result = (await checkAvailabilityTool(deps).execute(
      { query: 'сколько стоят тонометры?' },
      makeCtx(deps.logger),
    )) as AvailResult;
    expect(result['disposition']).toBe('ambiguous');
    expect(result['pricePhrase']).toBe('примерно от 12 до 44 тысяч тенге');
  });
});

// ─────────────────────────── C) groundingGate блокирует чужую цену ───────────────────────────

const wrongEvidence: ToolInvocation[] = [
  {
    name: 'check_availability',
    args: { query: 'тонометр Omron M2' },
    result: {
      found: true,
      disposition: 'in_stock',
      product: { productRef: 'i1', name: 'Ингалятор компрессорный Omron NE-C102' },
      retailPrice: 25900,
      pricePhrase: '25 900 тенге',
    },
  },
];

describe('groundingGate — гард личности (fix C)', () => {
  const gate = (draft: string, userMessage: string, invocations: ToolInvocation[]) =>
    groundingGate({ draft, intent: classifyIntent(userMessage), invocations, language: 'ru', query: userMessage });

  it('терсовый ответ с ценой ингалятора на запрос тонометра → fallback', () => {
    const r = gate('Да, есть в наличии, 25 900 тенге. Для кого подбираете?', 'Сколько стоит тонометр Omron M2?', wrongEvidence);
    expect(r.fallback).toBe(true);
    expect(r.reason).toBe('ungrounded_product_identity');
  });

  it('ответ с эхом только бренда тоже блокируется (бренд один — категории разные)', () => {
    const r = gate('Да, Omron есть, 25 900 тенге.', 'Сколько стоит тонометр Omron M2?', wrongEvidence);
    expect(r.fallback).toBe(true);
  });

  it('KZ: тот же кейс блокируется', () => {
    const r = gate('Иә, бар. 25 900 теңге.', 'Omron M2 тонометрі қанша тұрады?', wrongEvidence);
    expect(r.fallback).toBe(true);
  });

  it('верный товар той же модели → проходит', () => {
    const ok: ToolInvocation[] = [
      {
        name: 'check_availability',
        args: { query: 'тонометр Omron M2' },
        result: { found: true, disposition: 'in_stock', product: { productRef: 't1', name: 'Тонометр Omron M2' }, retailPrice: 25900, pricePhrase: '25 900 тенге' },
      },
    ];
    const r = gate('Да, есть в наличии, 25 900 тенге. Для кого подбираете?', 'Сколько стоит тонометр Omron M2?', ok);
    expect(r.fallback).toBe(false);
  });
});

// ─────────────────────────── D) detectPriceHandoff передаёт консультанту ───────────────────────────

describe('detectPriceHandoff — гард личности (fix D)', () => {
  it('чужая цена (ингалятор на запрос тонометра) → передача, не null', () => {
    const detected = detectPriceHandoff('Сколько стоит тонометр Omron M2?', wrongEvidence);
    expect(detected).not.toBeNull();
    expect(detected?.subject).toBe('тонометр Omron M2');
  });

  it('диапазон по категории на запрос конкретной модели → передача', () => {
    const detected = detectPriceHandoff('Сколько стоит тонометр Omron M2?', [
      {
        name: 'check_availability',
        args: { query: 'тонометр Omron M2' },
        result: { found: true, disposition: 'ambiguous', categoryPriceRange: { min: 12000, max: 44000, count: 29 } },
      },
    ]);
    expect(detected).not.toBeNull();
  });

  it('верная цена запрошенного товара → null (передача не нужна)', () => {
    const detected = detectPriceHandoff('Сколько стоит тонометр Omron M2?', [
      {
        name: 'check_availability',
        args: { query: 'тонометр Omron M2' },
        result: { found: true, disposition: 'in_stock', product: { productRef: 't1', name: 'Тонометр Omron M2' }, retailPrice: 25900 },
      },
    ]);
    expect(detected).toBeNull();
  });
});
