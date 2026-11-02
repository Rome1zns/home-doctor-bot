// OWNER: PROMPT 3 (Inventory: 1С mock+live) — реализация. Сигнатура фабрики/Deps сохранена.
//
// OneCInventory — реальный доступ к 1С:Бухгалтерия (ONE_C_MODE=live, поздний этап со
// специалистом 1С): чтение номенклатуры/остатков/цен в реальном времени по OData/HTTP.
// Контракт идентичен MockInventory. НЕ переключать на live и НЕ дёргать вживую без явного
// разрешения (CLAUDE.md) — кредов/подтверждённой структуры 1С пока нет.
//
// Параметры и креды — только из окружения: ONE_C_BASE_URL/ONE_C_USER/ONE_C_PASSWORD (через
// config.oneC.*), ONE_C_ODATA_PATH и ONE_C_TIMEOUT_MS (читаются лениво в фабрике — см. ниже).
// Имена OData-сущностей/полей вынесены в onec.constants.ts с пометками «подтвердить с 1С».
// Чистые функции маппинга (mapNomenclatureToProduct/combineStock/extractODataValue/buildODataUrl)
// экспортируются и покрыты юнит-тестами на фикстурах — без реального обращения к 1С.

import { Buffer } from 'node:buffer';

import type { AppConfig } from '../../config/env.js';
import type { Logger } from '../../config/logger.js';
import type { InventoryProvider, Product, Stock } from '../../domain/index.js';
import {
  ALLOWED_WAREHOUSE_KEY_SET,
  ONEC_DEFAULT_AVAILABILITY_TIMEOUT_MS,
  ONEC_DEFAULT_ODATA_PATH,
  ONEC_DEFAULT_TIMEOUT_MS,
  ONEC_ENTITY,
  ONEC_FIELD,
  ONEC_RETRIES,
  ONEC_RETRY_BASE_DELAY_MS,
} from './onec.constants.js';
import type { CategoryPriceRange, RetailPriceResult } from './priceSnapshot.js';
import { createPriceSnapshotProvider } from './priceSnapshot.js';

export interface OneCInventoryDeps {
  config: AppConfig;
  logger: Logger;
}

/** Статус наличия товара для клиента (наружу отдаём ТОЛЬКО факт, без количества). */
export type AvailabilityStatus = 'in_stock' | 'out_of_stock' | 'unknown';

/** Результат проверки наличия по Ref_Key товара. */
export interface AvailabilityResult {
  status: AvailabilityStatus;
}

/** Остаток по одному складу (строки ГТД уже просуммированы). */
export interface WarehouseStock {
  /** GUID склада (Склад_Key). */
  warehouseKey: string;
  /** Суммарный остаток по складу. */
  qty: number;
  /** Входит ли склад в розничные точки «Магазин Домашний доктор» (ALLOWED_WAREHOUSE_KEYS). */
  allowed: boolean;
}

/**
 * Расширение OneC поверх порта InventoryProvider — проверка наличия в разрезе складов. Порт
 * InventoryProvider (domain/**) ЗАМОРОЖЕН и не меняется; эти методы доступны на конкретной
 * реализации OneCInventory.
 */
export interface OneCAvailability {
  /** Остаток по складам для Ref_Key (с пометкой розничных точек). Бросает при ошибке/таймауте. */
  getStockByWarehouse(refKey: string): Promise<WarehouseStock[]>;
  /** Есть ли товар на разрешённых (розничных) складах. Бросает при ошибке/таймауте. */
  isAvailable(refKey: string): Promise<boolean>;
  /** Статус наличия для клиента; при ошибке/таймауте 1С деградирует в unknown (не бросает). */
  checkAvailability(refKey: string): Promise<AvailabilityResult>;
  /**
   * Розничная цена по Ref_Key из снимка цен (priceSnapshot.ts). null: цены нет / данные
   * недоступны / фича выключена. НЕ бросает. Наличие НЕ проверяет — это делает checkAvailability.
   */
  getRetailPrice(refKey: string): Promise<RetailPriceResult | null>;
  /**
   * Диапазон розничных цен по категории (только товары в наличии на розничных складах).
   * null: категория не найдена / ничего нет в наличии / данные недоступны. НЕ бросает.
   */
  getCategoryPriceRange(categoryQuery: string): Promise<CategoryPriceRange | null>;
}

// ─────────────────────────── чистые помощники / маппинг (тестируемые) ───────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asArray(value: unknown): unknown[] | null {
  return Array.isArray(value) ? (value as unknown[]) : null;
}

function readString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function readNumber(record: Record<string, unknown>, key: string): number | null {
  const value = record[key];
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function readBoolean(record: Record<string, unknown>, key: string): boolean | null {
  const value = record[key];
  return typeof value === 'boolean' ? value : null;
}

/**
 * Достать массив записей из OData-ответа (`{ value: [...] }` или голый массив).
 *
 * Конверт ВАЛИДИРУЕТСЯ: пустой результат — это ТОЛЬКО `{ value: [] }` (или голый `[]`). Объект без
 * массива `value` (например, `{ "odata.error": {...} }` под HTTP 200 — 1С отдаёт ошибки и так) —
 * это НЕ «ничего не нашли», а битый/ошибочный ответ → THROW, чтобы включился retry/мягкий фолбэк
 * вызывающего, а не молчаливое [] (иначе бот соврал бы клиенту «такого товара нет в каталоге»).
 */
export function extractODataValue(json: unknown): unknown[] {
  const direct = asArray(json);
  if (direct) return direct;
  if (isRecord(json)) {
    const fromValue = asArray(json['value']);
    if (fromValue) return fromValue;
    // 1С может вернуть конверт ошибки под HTTP 200 — вытащим текст для диагностики.
    const odataError = json['odata.error'];
    if (isRecord(odataError)) {
      const message = odataError['message'];
      const text = isRecord(message) ? readString(message, 'value') : readString(odataError, 'message');
      throw new Error(`1С OData: ошибка в теле ответа (200): ${text ?? 'odata.error'}`);
    }
    throw new Error('1С OData: неожиданный ответ — нет массива value (битый конверт)');
  }
  throw new Error('1С OData: неожиданный ответ — не объект и не массив');
}

/** Строка номенклатуры 1С → Product. null, если запись непригодна (нет id/имени или помечена удалённой). */
export function mapNomenclatureToProduct(raw: unknown): Product | null {
  if (!isRecord(raw)) return null;
  if (readBoolean(raw, ONEC_FIELD.product.deletionMark) === true) return null;

  const id = readString(raw, ONEC_FIELD.product.id) ?? readString(raw, ONEC_FIELD.product.code);
  const name = readString(raw, ONEC_FIELD.product.name);
  if (id === null || name === null) return null;

  const product: Product = {
    id,
    name,
    // TODO(1С): «Родитель» в типовой 1С — ссылка-GUID; нужен маппинг GUID → текст категории.
    category: readString(raw, ONEC_FIELD.product.category) ?? 'без категории',
  };
  const brand = readString(raw, ONEC_FIELD.product.brand);
  if (brand !== null) product.brand = brand;
  return product;
}

/** Свести остатки (регистр Balance) и цену (регистр SliceLast) в Stock. */
export function combineStock(
  productId: string,
  balanceRows: readonly unknown[],
  priceRows: readonly unknown[],
  checkedAt: number,
): Stock {
  let qty = 0;
  for (const row of balanceRows) {
    if (isRecord(row)) {
      const value = readNumber(row, ONEC_FIELD.stock.qty);
      if (value !== null) qty += value;
    }
  }

  // ЦЕНА НЕ ИСПОЛЬЗУЕТСЯ (решение владельца 2026-06-22): бот отвечает только «есть/нет», цену не
  // называет. К тому же регистр цен 1С (ЦеныНоменклатуры) не фильтруется по товару через OData
  // (измерения регистра не разрешены в WHERE) — точечный запрос цены невозможен. Поэтому getStock
  // больше НЕ запрашивает цену, priceRows здесь пуст, price=0 и наружу не уходит (гардрейлы и так
  // блокируют любую цену клиенту). Наличие определяется ТОЛЬКО остатком. Поле price оставлено в
  // замороженном контракте Stock как 0. Цикл ниже безвреден (пустой priceRows) — оставлен на случай,
  // если combineStock когда-либо вызовут со строками цены.
  let price = 0;
  for (const row of priceRows) {
    if (isRecord(row)) {
      const value = readNumber(row, ONEC_FIELD.price.price);
      if (value !== null) {
        price = Math.round(value);
        break;
      }
    }
  }

  return {
    productId,
    available: qty > 0,
    qty,
    price,
    checkedAt,
  };
}

/**
 * Свести строки регистра ТоварыОрганизацийБУ/Balance по складам: суммировать КоличествоBalance
 * для каждого Склад_Key (строки приходят в разрезе ГТД). Помечает розничные склады (allowed).
 */
export function aggregateWarehouseStock(balanceRows: readonly unknown[]): WarehouseStock[] {
  const byWarehouse = new Map<string, number>();
  for (const row of balanceRows) {
    if (!isRecord(row)) continue;
    const warehouseKey = readString(row, ONEC_FIELD.stock.warehouseId);
    const qty = readNumber(row, ONEC_FIELD.stock.qty);
    if (warehouseKey === null || qty === null) continue;
    byWarehouse.set(warehouseKey, (byWarehouse.get(warehouseKey) ?? 0) + qty);
  }
  return [...byWarehouse.entries()].map(([warehouseKey, qty]) => ({
    warehouseKey,
    qty,
    allowed: ALLOWED_WAREHOUSE_KEY_SET.has(warehouseKey.toLowerCase()),
  }));
}

/** «В наличии для клиента»: суммарный остаток по РАЗРЕШЁННЫМ (розничным) складам строго > 0. */
export function isInStockForClient(perWarehouse: readonly WarehouseStock[]): boolean {
  let allowedQty = 0;
  for (const warehouse of perWarehouse) {
    if (warehouse.allowed) allowedQty += warehouse.qty;
  }
  return allowedQty > 0;
}

/** Собрать URL OData-запроса. Ключи ($filter/$top/$format) — литералами, значения — кодируются. */
export function buildODataUrl(
  baseUrl: string,
  odataPath: string,
  entity: string,
  params: Readonly<Record<string, string>>,
): string {
  const base = baseUrl.replace(/\/+$/, '');
  const path = odataPath.startsWith('/') ? odataPath : `/${odataPath}`;
  const entityPath = entity
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  const query = Object.entries({ ...params, $format: 'json' })
    .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
    .join('&');
  return `${base}${path}/${entityPath}?${query}`;
}

/** Экранировать строковый литерал OData (одинарная кавычка удваивается). */
function escapeODataLiteral(value: string): string {
  return value.replace(/'/g, "''");
}

/**
 * Серверный фильтр выгрузки номенклатуры (D3, подтверждённый эталон): только товары — без папок-групп
 * (IsFolder), помеченных на удаление (DeletionMark) и услуг (Услуга). Применяется в запросах
 * номенклатуры, чтобы на live в выдачу findProducts/listByCategory/getProduct не попадали
 * группы каталога/услуги/удалённые позиции (раньше отсекался лишь DeletionMark — пост-фактум в маппере).
 */
export const CATALOG_ITEM_FILTER =
  `${ONEC_FIELD.product.isFolder} eq false and ` +
  `${ONEC_FIELD.product.deletionMark} eq false and ` +
  `${ONEC_FIELD.product.isService} eq false`;

function parsePositiveInt(value: string | undefined): number | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  const parsed = Number(trimmed);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function delay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

// ─────────────────────────── низкоуровневый OData-клиент (read-only) ───────────────────────────

/**
 * Тонкий read-only клиент к OData-интерфейсу 1С: Basic-auth, GET с таймаутом/ретраями,
 * разбор конверта `value`. Вынесен из фабрики инвентаря, чтобы переиспользоваться и в других
 * read-only задачах (например, выгрузка справочника в Supabase — services/catalog), НЕ дублируя
 * авторизацию и сетевую обвязку. Только GET — никаких записей в 1С.
 */
export interface OneCODataClient {
  get(entity: string, params: Record<string, string>): Promise<unknown[]>;
  /**
   * Одиночный GET: один запрос, БЕЗ ретраев, с коротким таймаутом (по умолчанию
   * ONE_C_AVAILABILITY_TIMEOUT_MS). Для проверки наличия, где важно быстро деградировать в
   * unknown, а не висеть на повторах. Любая ошибка (таймаут/сеть/не-200/битый конверт) пробрасывается.
   */
  getOnce(entity: string, params: Record<string, string>, timeoutMs?: number): Promise<unknown[]>;
}

export function createOneCODataClient(deps: OneCInventoryDeps): OneCODataClient {
  const { config } = deps;
  const log = deps.logger.child({ onec: 'odata', baseUrl: config.oneC.baseUrl });

  // Лениво (в рантайме, после loadConfig/loadEnvFile фундамента): операционные параметры из .env.
  // TODO(контракт): перенести в AppConfig.oneC (env.ts заморожен) — см. отчёт промта 3.
  const odataPath = process.env.ONE_C_ODATA_PATH?.trim() || ONEC_DEFAULT_ODATA_PATH;
  const timeoutMs = parsePositiveInt(process.env.ONE_C_TIMEOUT_MS) ?? ONEC_DEFAULT_TIMEOUT_MS;
  // Бюджет одиночного запроса наличия: короче основного и БЕЗ ретраев — чтобы checkAvailability
  // быстро деградировал в unknown, а не висел на повторах (TZ: таймаут 5с + мягкая деградация).
  const availabilityTimeoutMs =
    parsePositiveInt(process.env.ONE_C_AVAILABILITY_TIMEOUT_MS) ?? ONEC_DEFAULT_AVAILABILITY_TIMEOUT_MS;

  function authHeader(): string {
    const credentials = `${config.oneC.user ?? ''}:${config.oneC.password ?? ''}`;
    return `Basic ${Buffer.from(credentials).toString('base64')}`;
  }

  function requireBaseUrl(): string {
    const baseUrl = config.oneC.baseUrl;
    if (baseUrl === null) {
      throw new Error('OneCInventory: ONE_C_BASE_URL не задан (ONE_C_MODE=live требует адрес 1С)');
    }
    return baseUrl;
  }

  async function odataGet(entity: string, params: Record<string, string>): Promise<unknown[]> {
    const url = buildODataUrl(requireBaseUrl(), odataPath, entity, params);
    const header = authHeader();
    let lastError: unknown;

    for (let attempt = 0; attempt <= ONEC_RETRIES; attempt += 1) {
      try {
        const response = await fetch(url, {
          method: 'GET',
          headers: { Authorization: header, Accept: 'application/json' },
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!response.ok) {
          const retriable = response.status >= 500 || response.status === 429;
          if (retriable && attempt < ONEC_RETRIES) {
            log.warn('1С: повтор после HTTP-ошибки', { status: response.status, attempt, entity });
            await delay(ONEC_RETRY_BASE_DELAY_MS * 2 ** attempt);
            continue;
          }
          throw new Error(`1С OData ${response.status} ${response.statusText} (${entity})`);
        }
        const json: unknown = await response.json();
        return extractODataValue(json);
      } catch (error) {
        lastError = error;
        if (attempt < ONEC_RETRIES) {
          log.warn('1С: повтор после ошибки запроса', { attempt, entity, error });
          await delay(ONEC_RETRY_BASE_DELAY_MS * 2 ** attempt);
          continue;
        }
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error(`1С OData: запрос не удался (${entity})`);
  }

  async function odataGetOnce(
    entity: string,
    params: Record<string, string>,
    timeoutOverrideMs?: number,
  ): Promise<unknown[]> {
    const url = buildODataUrl(requireBaseUrl(), odataPath, entity, params);
    const response = await fetch(url, {
      method: 'GET',
      headers: { Authorization: authHeader(), Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutOverrideMs ?? availabilityTimeoutMs),
    });
    if (!response.ok) {
      throw new Error(`1С OData ${response.status} ${response.statusText} (${entity})`);
    }
    return extractODataValue(await response.json());
  }

  return { get: odataGet, getOnce: odataGetOnce };
}

// ─────────────────────────────────────── фабрика ───────────────────────────────────────

export function createOneCInventory(deps: OneCInventoryDeps): InventoryProvider & OneCAvailability {
  const { config } = deps;
  const log = deps.logger.child({ inventory: 'onec', baseUrl: config.oneC.baseUrl });
  const odata = createOneCODataClient(deps);
  // Снимок цен ленивый: первый ценовой вопрос платит загрузку (~секунды, в бюджете инструмента).
  const prices = createPriceSnapshotProvider({ odata, logger: deps.logger });
  const odataGet = (entity: string, params: Record<string, string>): Promise<unknown[]> =>
    odata.get(entity, params);

  // Остаток по складам для Ref_Key: одиночный GET (5с, без ретраев), суммирование строк ГТД.
  const getStockByWarehouse = async (refKey: string): Promise<WarehouseStock[]> => {
    const id = refKey.trim();
    if (id.length === 0) throw new Error('getStockByWarehouse: пустой refKey');
    const rows = await odata.getOnce(ONEC_ENTITY.stockBalance, {
      $filter: `${ONEC_FIELD.stock.productId} eq guid'${escapeODataLiteral(id)}'`,
    });
    const perWarehouse = aggregateWarehouseStock(rows);
    log.debug('getStockByWarehouse', {
      refKey: id,
      warehouses: perWarehouse.length,
      allowedInStock: isInStockForClient(perWarehouse),
    });
    return perWarehouse;
  };

  const isAvailable = async (refKey: string): Promise<boolean> =>
    isInStockForClient(await getStockByWarehouse(refKey));

  const checkAvailability = async (refKey: string): Promise<AvailabilityResult> => {
    try {
      return { status: (await isAvailable(refKey)) ? 'in_stock' : 'out_of_stock' };
    } catch (error) {
      // Деградация (TZ): таймаут/ошибка/битый ответ 1С → unknown, без падения процесса.
      log.warn('checkAvailability: 1С недоступна/ошибка → unknown', { refKey, error });
      return { status: 'unknown' };
    }
  };

  return {
    async findProducts(query: string): Promise<Product[]> {
      const term = query.trim();
      // Серверный фильтр товаров (D3) + опциональный поиск по имени; всё через AND.
      const filters = [CATALOG_ITEM_FILTER];
      if (term.length > 0) {
        filters.push(`substringof('${escapeODataLiteral(term)}', ${ONEC_FIELD.product.name})`);
      }
      const params: Record<string, string> = { $top: '50', $filter: filters.join(' and ') };
      const rows = await odataGet(ONEC_ENTITY.product, params);
      const products = rows
        .map(mapNomenclatureToProduct)
        .filter((product): product is Product => product !== null);
      log.debug('findProducts', { query: term, found: products.length });
      return products;
    },

    async getStock(productId: string): Promise<Stock> {
      const escaped = escapeODataLiteral(productId);
      // Цена из 1С НЕ запрашивается: бот её не называет, а регистр цен не фильтруется по товару
      // через OData (см. combineStock). Тянем только live-остаток; priceRows пуст → price=0.
      const balanceRows = await odataGet(ONEC_ENTITY.stockBalance, {
        $filter: `${ONEC_FIELD.stock.productId} eq guid'${escaped}'`,
      });
      const stock = combineStock(productId, balanceRows, [], Date.now());
      log.debug('getStock', { productId, available: stock.available, qty: stock.qty });
      return stock;
    },

    async listByCategory(category: string): Promise<Product[]> {
      // TODO(1С): категория в 1С — ссылка-GUID. До подтверждения тянем номенклатуру и фильтруем
      // по тексту смаппленной категории на стороне ядра (не на сервере 1С). Серверный фильтр (D3)
      // отсекает папки/услуги/удалённые до маппинга.
      const rows = await odataGet(ONEC_ENTITY.product, { $top: '200', $filter: CATALOG_ITEM_FILTER });
      const wanted = category.trim().toLowerCase();
      const products = rows
        .map(mapNomenclatureToProduct)
        .filter(
          (product): product is Product =>
            product !== null && product.category.toLowerCase() === wanted,
        );
      log.debug('listByCategory', { category, found: products.length });
      return products;
    },

    async getProduct(productId: string): Promise<Product | null> {
      const rows = await odataGet(ONEC_ENTITY.product, {
        $filter: `${ONEC_FIELD.product.id} eq guid'${escapeODataLiteral(productId)}' and ${CATALOG_ITEM_FILTER}`,
        $top: '1',
      });
      const first = rows[0];
      return first === undefined ? null : mapNomenclatureToProduct(first);
    },

    getStockByWarehouse,
    isAvailable,
    checkAvailability,
    getRetailPrice: (refKey) => prices.getRetailPrice(refKey),
    getCategoryPriceRange: (categoryQuery) => prices.getCategoryPriceRange(categoryQuery),
  };
}
