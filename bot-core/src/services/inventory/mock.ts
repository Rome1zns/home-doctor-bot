// OWNER: PROMPT 3 (Inventory: 1С mock+live) — реализация. Сигнатура фабрики/Deps сохранена.
//
// MockInventory — фейковый каталог наличия/цены/номенклатуры (ONE_C_MODE=mock, активна сейчас).
// Контракт идентичен OneCInventory (CLAUDE.md). Каталог — локальный mock 1С для сценариев
// наличия/цен; он не является источником содержательных знаний LightRAG. Остатки/цены детерминированы и заданы прямо здесь, чтобы
// сквозные сценарии были воспроизводимы. РАЗНЫЕ статусы наличия → проверка правила «нет →
// аналог той же категории» (TZ §8.5): тонометр Omron M2 отсутствует, в категории есть аналоги.

import type { Logger } from '../../config/logger.js';
import type { InventoryProvider, Product, Stock } from '../../domain/index.js';
import { matchesCategory, normalizeName } from './categoryMatch.js';
import { MIN_VALID_RETAIL_PRICE_TENGE } from './onec.constants.js';
import type { AvailabilityResult, OneCAvailability, WarehouseStock } from './onec.js';
import type { CategoryPriceRange, RetailPriceResult } from './priceSnapshot.js';
import { isPriceFeatureEnabled, roundToThousands } from './priceSnapshot.js';

export interface MockInventoryDeps {
  logger: Logger;
}

/**
 * Внутренняя запись каталога: карточка товара (Product) + остаток/цена. В реальном 1С это
 * разные источники (номенклатура vs регистры), поэтому наружу price/qty отдаются только через
 * getStock(), а findProducts/listByCategory возвращают «голый» Product без остатка.
 */
interface MockEntry extends Product {
  /** Цена за единицу в тенге (целое, без копеек). */
  price: number;
  /** Остаток в штуках. */
  qty: number;
}

/** Категории — нижний регистр, текущий mock-каталог 1С. */
const CATEGORY = {
  nebulizer: 'небулайзер',
  tonometer: 'тонометр',
  pulseOximeter: 'пульсоксиметр',
  glucometer: 'глюкометр',
} as const;

/**
 * Фейковый каталог. Статусы наличия
 * различаются: Omron M2 (тонометр) — НЕТ в наличии, остальные тонометры есть → сценарий аналога.
 */
const CATALOG: readonly MockEntry[] = [
  // — Ингаляторы (категория «небулайзер») —
  { id: 'NEB-OMRON-COMPAIR', name: 'Ингалятор Omron CompAir', category: CATEGORY.nebulizer, brand: 'Omron', price: 28900, qty: 7 },
  { id: 'NEB-BWELL-WN115', name: 'Ингалятор B.Well WN-115', category: CATEGORY.nebulizer, brand: 'B.Well', price: 18500, qty: 12 },
  { id: 'NEB-LD-207U', name: 'Ингалятор Little Doctor LD-207U', category: CATEGORY.nebulizer, brand: 'Little Doctor', price: 15900, qty: 5 },

  // — Тонометры (категория «тонометр») —
  { id: 'BP-OMRON-M2', name: 'Тонометр Omron M2', category: CATEGORY.tonometer, brand: 'Omron', price: 21900, qty: 0 }, // НЕТ в наличии
  { id: 'BP-OMRON-M3', name: 'Тонометр Omron M3', category: CATEGORY.tonometer, brand: 'Omron', price: 27500, qty: 9 },
  { id: 'BP-AND-UA777', name: 'Тонометр A&D UA-777', category: CATEGORY.tonometer, brand: 'A&D', price: 19900, qty: 6 },
  { id: 'BP-MICROLIFE-B3AFIB', name: 'Тонометр Microlife BP B3 AFIB', category: CATEGORY.tonometer, brand: 'Microlife', price: 24500, qty: 4 },
  { id: 'BP-OMRON-R2', name: 'Тонометр Omron R2', category: CATEGORY.tonometer, brand: 'Omron', price: 16900, qty: 8 },

  // — Пульсоксиметр (категория «пульсоксиметр») —
  { id: 'OXI-LD-MD300', name: 'Пульсоксиметр Little Doctor MD300', category: CATEGORY.pulseOximeter, brand: 'Little Doctor', price: 12900, qty: 10 },

  // — Глюкометр (категория «глюкометр») —
  { id: 'GLU-CONTOUR-TS', name: 'Глюкометр Contour TS', category: CATEGORY.glucometer, brand: 'Contour', price: 13900, qty: 15 },
];

/** Разбить свободный запрос на нормализованные термины (Unicode-буквы/цифры, нижний регистр). */
function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token.length > 0);
}

/** Текст для поиска по товару: название + бренд + категория. */
function searchableText(entry: MockEntry): string {
  return `${entry.name} ${entry.brand ?? ''} ${entry.category}`.toLowerCase();
}

/** Сколько терминов запроса встретилось в карточке (0 = не подходит). */
function matchScore(entry: MockEntry, terms: readonly string[]): number {
  const haystack = searchableText(entry);
  let score = 0;
  for (const term of terms) {
    if (haystack.includes(term)) score += 1;
  }
  return score;
}

/** Снять остаток/цену — наружу отдаём только карточку Product (источник наличия — getStock). */
function toProduct(entry: MockEntry): Product {
  const { price: _price, qty: _qty, ...product } = entry;
  return product;
}

/**
 * Весь mock-каталог как «голые» карточки Product (без остатка/цены). Нужен синку каталога
 * (services/catalog), чтобы переключатель ONE_C_MODE=mock тоже давал полную выгрузку — для
 * воспроизводимого прогона синка без обращения к живой 1С. Источник наличия — по-прежнему getStock.
 */
export function listAllMockProducts(): Product[] {
  return CATALOG.map(toProduct);
}

export function createMockInventory(deps: MockInventoryDeps): InventoryProvider & OneCAvailability {
  const log = deps.logger.child({ inventory: 'mock' });
  const byId = new Map<string, MockEntry>(CATALOG.map((entry): [string, MockEntry] => [entry.id, entry]));

  // ── OneCAvailability на mock: контракт идентичен OneCInventory (CLAUDE.md). У mock нет разреза
  // складов — синтезируем один «розничный» склад с полным остатком, чтобы сквозной шов наличия
  // (check_availability) работал и в mock-режиме так же, как на live. ──
  const isAvailable = (refKey: string): Promise<boolean> => {
    const entry = byId.get(refKey);
    return Promise.resolve(Boolean(entry && entry.qty > 0));
  };
  const getStockByWarehouse = (refKey: string): Promise<WarehouseStock[]> => {
    const entry = byId.get(refKey);
    if (!entry) return Promise.reject(new Error(`MockInventory: неизвестный товар ${refKey}`));
    return Promise.resolve([{ warehouseKey: 'mock-retail', qty: entry.qty, allowed: true }]);
  };
  const checkAvailability = async (refKey: string): Promise<AvailabilityResult> => {
    const entry = byId.get(refKey);
    if (!entry) return { status: 'unknown' };
    return { status: entry.qty > 0 ? 'in_stock' : 'out_of_stock' };
  };

  // ── Цены на mock. ПРОД-ГАРД: конфигурационная ошибка «mock в проде» до фичи цены давала лишь
  // неверное «есть/нет», а с фичей выдала бы клиенту КОНКРЕТНОЕ фейковое число — качественно хуже.
  // Поэтому при APP_ENV=production mock-цены не отдаются (null → путь «цены нет»). ──
  let warnedMockPricesInProduction = false;
  const mockPricesAllowed = (): boolean => {
    if (!isPriceFeatureEnabled()) return false;
    if (process.env.APP_ENV === 'production') {
      if (!warnedMockPricesInProduction) {
        warnedMockPricesInProduction = true;
        log.warn('MockInventory: цены отключены в APP_ENV=production');
      }
      return false;
    }
    return true;
  };

  const getRetailPrice = (refKey: string): Promise<RetailPriceResult | null> => {
    if (!mockPricesAllowed()) return Promise.resolve(null);
    const entry = byId.get(refKey);
    if (!entry || entry.price < MIN_VALID_RETAIL_PRICE_TENGE) return Promise.resolve(null);
    return Promise.resolve({
      price: entry.price,
      priceThousands: roundToThousands(entry.price),
      fetchedAt: Date.now(),
      stale: false,
    });
  };

  const getCategoryPriceRange = (categoryQuery: string): Promise<CategoryPriceRange | null> => {
    if (!mockPricesAllowed()) return Promise.resolve(null);
    // Тот же матчер, что и на live (categoryMatch) — mock-имена «Тонометр Omron M3» подходят
    // под правило первого слова; Omron M2 с qty=0 корректно выпадает из диапазона.
    const inStock = CATALOG.filter(
      (entry) => entry.qty > 0 && matchesCategory(normalizeName(entry.name), categoryQuery),
    );
    if (inStock.length === 0) return Promise.resolve(null);
    const priced = inStock.filter((entry) => entry.price >= MIN_VALID_RETAIL_PRICE_TENGE);
    if (priced.length === 0) {
      return Promise.resolve({
        min: 0,
        max: 0,
        minThousands: 0,
        maxThousands: 0,
        count: 0,
        inStockMatched: inStock.length,
        fetchedAt: Date.now(),
        stale: false,
      });
    }
    const pricesSorted = priced.map((entry) => entry.price).sort((a, b) => a - b);
    const min = pricesSorted[0] as number;
    const max = pricesSorted[pricesSorted.length - 1] as number;
    return Promise.resolve({
      min,
      max,
      minThousands: roundToThousands(min),
      maxThousands: roundToThousands(max),
      count: priced.length,
      inStockMatched: inStock.length,
      fetchedAt: Date.now(),
      stale: false,
    });
  };

  return {
    findProducts(query: string): Promise<Product[]> {
      const terms = tokenize(query);
      if (terms.length === 0) {
        log.debug('findProducts: пустой запрос');
        return Promise.resolve([]);
      }
      const ranked = CATALOG.map((entry) => ({ entry, score: matchScore(entry, terms) }))
        .filter((row) => row.score > 0)
        .sort((a, b) => b.score - a.score || a.entry.name.localeCompare(b.entry.name, 'ru'))
        .map((row) => toProduct(row.entry));
      log.debug('findProducts', { query, found: ranked.length });
      return Promise.resolve(ranked);
    },

    getStock(productId: string): Promise<Stock> {
      const entry = byId.get(productId);
      if (!entry) {
        return Promise.reject(new Error(`MockInventory: неизвестный товар ${productId}`));
      }
      const stock: Stock = {
        productId: entry.id,
        available: entry.qty > 0,
        qty: entry.qty,
        price: entry.price,
        checkedAt: Date.now(),
      };
      log.debug('getStock', { productId, available: stock.available, qty: stock.qty });
      return Promise.resolve(stock);
    },

    listByCategory(category: string): Promise<Product[]> {
      const target = category.trim().toLowerCase();
      const items = CATALOG.filter((entry) => entry.category.toLowerCase() === target).map(toProduct);
      log.debug('listByCategory', { category, found: items.length });
      return Promise.resolve(items);
    },

    getProduct(productId: string): Promise<Product | null> {
      const entry = byId.get(productId);
      return Promise.resolve(entry ? toProduct(entry) : null);
    },

    getStockByWarehouse,
    isAvailable,
    checkAvailability,
    getRetailPrice,
    getCategoryPriceRange,
  };
}
