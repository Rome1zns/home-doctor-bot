// OWNER: PROMPT 1 (фундамент) — ЗАМОРОЖЕНО. Не менять в промтах 2–12.
//
// Порт склада/наличия/цены. Реализации за одним контрактом: MockInventory (фейк сейчас)
// и OneCInventory (OData/HTTP позже). Переключение — ONE_C_MODE.
//
// ЖЁСТКОЕ ПРАВИЛО: наличие и цену бот утверждает ТОЛЬКО после getStock() (1С) —
// никаких «придуманных» остатков (CLAUDE.md, TZ §8.5). Остатки/цены НИКОГДА не кладутся
// в LightRAG/векторную память.

import type { Tenge } from './ids.js';

/**
 * Карточка товара из 1С. Минимум полей (ARCHITECTURE §12.3): название, артикул/id,
 * категория. Категория критична для подбора аналогов. Цена/остаток — НЕ здесь, а в Stock
 * (читаются в реальном времени), чтобы не протухали.
 */
export interface Product {
  /** Идентификатор/артикул товара в 1С. */
  id: string;
  name: string;
  /** Категория — основа подбора аналога (TZ §8.5). */
  category: string;
  /** Бренд/производитель, если выделен в номенклатуре. */
  brand?: string;
  /** Краткое описание из номенклатуры (НЕ замена LightRAG). */
  description?: string;
  /** Произвольные характеристики из 1С (размер, тип и т.п.). */
  attributes?: Record<string, string>;
}

/** Наличие и цена в реальном времени (источник правды — 1С). */
export interface Stock {
  productId: string;
  available: boolean;
  /** Остаток в штуках. */
  qty: number;
  /** Цена за единицу в тенге. */
  price: Tenge;
  /** Время чтения остатка из 1С (для наблюдаемости/диагностики «протухания»). */
  checkedAt: number;
}

export interface InventoryProvider {
  /** Поиск товаров по свободному запросу клиента (название/бренд/категория). */
  findProducts(query: string): Promise<Product[]>;

  /** Наличие+цена в реальном времени по id товара. Источник правды для утверждений бота. */
  getStock(productId: string): Promise<Stock>;

  /** Все товары категории — для подбора аналогов (TZ §8.5). */
  listByCategory(category: string): Promise<Product[]>;

  /** Карточка одного товара по id (опционально — удобно для корзины). */
  getProduct?(productId: string): Promise<Product | null>;
}
