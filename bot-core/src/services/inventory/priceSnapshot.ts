// OWNER: фича «розничная цена» (2026-07-02) — in-memory снимок цен/остатков из 1С.
//
// ПОЧЕМУ СНИМОК, А НЕ ТОЧЕЧНЫЙ ЗАПРОС: регистр «Цены номенклатуры» в этой базе подчинён
// регистратору (Document_УстановкаЦенНоменклатуры), поэтому OData НЕ публикует SliceLast и НЕ
// принимает $filter по измерениям (проверено live 2026-07-02 — оба пути дают 400). Единственный
// рабочий путь — выгрузить регистр целиком (~1.1k recordset / ~7.4k строк, секунды) и вычислить
// срез последних розничных цен в коде. Заодно одним запросом снимаются остатки по 4 розничным
// складам — это даёт ценовой ДИАПАЗОН по категории «только по товарам в наличии».
//
// Кэш: TTL + single-flight + stale-while-error (по эталону createTokenProvider в llm/googleAuth.ts).
// Методы провайдера НЕ бросают — только null (зеркалит мягкую деградацию checkAvailability):
// «цены нет» дальше обрабатывает поведенческий слой (передача консультанту по решению владельца).

import type { Logger } from '../../config/logger.js';
import { matchesCategory, normalizeName } from './categoryMatch.js';
import type { OneCODataClient } from './onec.js';
import { CATALOG_ITEM_FILTER } from './onec.js';
import {
  ALLOWED_WAREHOUSE_KEYS,
  ALLOWED_WAREHOUSE_KEY_SET,
  MIN_VALID_RETAIL_PRICE_TENGE,
  ONEC_ENTITY,
  ONEC_FIELD,
  PRICE_CATALOG_MAX_PAGES,
  PRICE_CATALOG_PAGE_SIZE,
  PRICE_SNAPSHOT_DEFAULT_REFRESH_BUDGET_MS,
  PRICE_SNAPSHOT_DEFAULT_STALE_MAX_MS,
  PRICE_SNAPSHOT_DEFAULT_TTL_MS,
  RETAIL_PRICE_TYPE_KEY_LOWER,
} from './onec.constants.js';

// ─────────────────────────────────────── типы ───────────────────────────────────────

/** Позиция каталога в снимке (ключи GUID приведены к нижнему регистру). */
export interface PriceSnapshotItem {
  refKey: string;
  /** Наименование как в 1С (для заметок/логов). */
  name: string;
  /** Нормализованное имя (normalizeName) — вход категорийного матчера. */
  nameNormalized: string;
  /** Срез последних активных розничных цен; null = розничной цены нет. */
  retailPrice: number | null;
  /** Суммарный остаток по 4 розничным складам (строки ГТД просуммированы). */
  retailQty: number;
}

export interface PriceSnapshot {
  byRefKey: Map<string, PriceSnapshotItem>;
  fetchedAt: number;
  counts: { products: number; withPrice: number; inStock: number };
}

/** Точная розничная цена товара. Сырые тенге + округление до тысяч (оба нужны гардрейлам). */
export interface RetailPriceResult {
  price: number;
  /** Math.round(price / 1000); ≥ 1 (цены ниже MIN_VALID_RETAIL_PRICE_TENGE отброшены как мусор). */
  priceThousands: number;
  fetchedAt: number;
  /** true — снимок протух и отдан по stale-while-error (обновление не удалось). */
  stale: boolean;
}

/** Диапазон розничных цен по категории (только товары В НАЛИЧИИ на розничных складах). */
export interface CategoryPriceRange {
  /** Сырые тенге; при count === 0 оба равны 0. */
  min: number;
  max: number;
  minThousands: number;
  maxThousands: number;
  /** Товаров категории в наличии И с валидной ценой. 0 = «есть в наличии, но цен нет». */
  count: number;
  /** Товаров категории в наличии (включая без цены) — чтобы отличать «цен нет» от «категории нет». */
  inStockMatched: number;
  fetchedAt: number;
  stale: boolean;
}

export interface PriceSnapshotProvider {
  getRetailPrice(refKey: string): Promise<RetailPriceResult | null>;
  getCategoryPriceRange(categoryQuery: string): Promise<CategoryPriceRange | null>;
  /** Диагностика (смоук-скрипт): метаданные текущего снимка без обращения к 1С. */
  getSnapshotInfo(): { fetchedAt: number; counts: PriceSnapshot['counts'] } | null;
}

// ─────────────────────────── чистые помощники (тестируемые) ───────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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

/** Округление цены до тысяч тенге для формулировок «примерно N тысяч». */
export function roundToThousands(price: number): number {
  return Math.round(price / 1000);
}

/**
 * Срез последних активных розничных цен из recordset'ов регистра «Цены номенклатуры».
 * Побеждает максимальный Period (ISO-строки '2026-05-05T00:00:00' сравниваются лексикографически);
 * при равенстве — последняя строка в порядке выгрузки (детерминизм через >=). Толерантна к мусору:
 * не-объекты и recordset'ы без RecordSet пропускаются без исключений.
 */
export function computeRetailPriceSlice(
  recordsets: readonly unknown[],
): Map<string, { price: number; period: string }> {
  const best = new Map<string, { price: number; period: string }>();
  for (const recordset of recordsets) {
    if (!isRecord(recordset)) continue;
    const rows = recordset[ONEC_FIELD.priceRegister.recordSet];
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if (!isRecord(row)) continue;
      if (row[ONEC_FIELD.priceRegister.active] !== true) continue;
      const priceType = readString(row, ONEC_FIELD.priceRegister.priceTypeId);
      if (priceType === null || priceType.toLowerCase() !== RETAIL_PRICE_TYPE_KEY_LOWER) continue;
      const priceRaw = readNumber(row, ONEC_FIELD.priceRegister.price);
      if (priceRaw === null || priceRaw <= 0) continue;
      // Округляем до целого тенге ЗДЕСЬ — единственное место чтения цены из 1С. Живой регистр
      // отдаёт дробные значения (копейки/тиыны, напр. 1526.85); formatTenge/buildPricePhrase тоже
      // округляют до целого при показе клиенту. Если округлять по-разному в разных местах, фраза
      // «1 527 тенге» разъезжается с сырым evidence 1526.85 в priceGrounded → легитимный ответ
      // блокируется как «ungrounded_price», а detectPriceHandoff не эскалирует (retailPrice ведь
      // есть) — клиент не получает ни цену, ни передачу. Округляем один раз на входе — дальше по
      // всей цепочке (evidence, pricePhrase, priceMissing) везде одно и то же целое число.
      const price = Math.round(priceRaw);
      if (price <= 0) continue;
      const productKey = readString(row, ONEC_FIELD.priceRegister.productId)?.toLowerCase();
      if (productKey === undefined) continue;
      // Разные публикации 1С отдают поле периода как 'Period' или 'Период' — читаем оба.
      const period =
        readString(row, ONEC_FIELD.priceRegister.period) ??
        readString(row, ONEC_FIELD.priceRegister.periodAlt) ??
        '';
      const prev = best.get(productKey);
      if (prev === undefined || period >= prev.period) best.set(productKey, { price, period });
    }
  }
  return best;
}

/**
 * Остатки по товарам из строк регистра Balance: суммирование КоличествоBalance по Товар_Key
 * (строки приходят в разрезе ГТД). Склад повторно сверяется с ALLOWED_WAREHOUSE_KEY_SET —
 * пояс и подтяжки к серверному $filter.
 */
export function aggregateRetailStockByProduct(rows: readonly unknown[]): Map<string, number> {
  const byProduct = new Map<string, number>();
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const warehouseKey = readString(row, ONEC_FIELD.stock.warehouseId);
    if (warehouseKey === null || !ALLOWED_WAREHOUSE_KEY_SET.has(warehouseKey.toLowerCase())) continue;
    const productKey = readString(row, ONEC_FIELD.stock.productId)?.toLowerCase();
    const qty = readNumber(row, ONEC_FIELD.stock.qty);
    if (productKey === undefined || qty === null) continue;
    byProduct.set(productKey, (byProduct.get(productKey) ?? 0) + qty);
  }
  return byProduct;
}

/**
 * Собрать снимок: база — каталог; остатки/цены по refKey вне каталога (услуги/удалённые)
 * отбрасываются; товар без остатка → qty 0, без цены → null.
 */
export function buildPriceSnapshot(
  catalog: readonly { refKey: string; name: string }[],
  stockByProduct: ReadonlyMap<string, number>,
  priceSlice: ReadonlyMap<string, { price: number; period: string }>,
  fetchedAt: number,
): PriceSnapshot {
  const byRefKey = new Map<string, PriceSnapshotItem>();
  for (const entry of catalog) {
    const refKey = entry.refKey.toLowerCase();
    byRefKey.set(refKey, {
      refKey,
      name: entry.name,
      nameNormalized: normalizeName(entry.name),
      retailPrice: priceSlice.get(refKey)?.price ?? null,
      retailQty: stockByProduct.get(refKey) ?? 0,
    });
  }
  // counts — по УНИКАЛЬНЫМ позициям (возможные дубли строк каталога дедуплицирует Map).
  let withPrice = 0;
  let inStock = 0;
  for (const item of byRefKey.values()) {
    if (item.retailPrice !== null) withPrice += 1;
    if (item.retailQty > 0) inStock += 1;
  }
  return { byRefKey, fetchedAt, counts: { products: byRefKey.size, withPrice, inStock } };
}

/**
 * Диапазон розничных цен по категории поверх снимка. null — категория не найдена или ничего нет
 * в наличии (тогда о цене речи нет — поведенческий слой идёт обычным путём наличия). count === 0
 * при inStockMatched > 0 — «товар в наличии есть, но розничных цен нет» (маркер для передачи).
 */
export function computeCategoryRange(
  snapshot: PriceSnapshot,
  categoryQuery: string,
  stale: boolean,
): CategoryPriceRange | null {
  let inStockMatched = 0;
  let min = Number.POSITIVE_INFINITY;
  let max = 0;
  let count = 0;
  for (const item of snapshot.byRefKey.values()) {
    if (item.retailQty <= 0) continue;
    if (!matchesCategory(item.nameNormalized, categoryQuery)) continue;
    inStockMatched += 1;
    if (item.retailPrice === null || item.retailPrice < MIN_VALID_RETAIL_PRICE_TENGE) continue;
    count += 1;
    if (item.retailPrice < min) min = item.retailPrice;
    if (item.retailPrice > max) max = item.retailPrice;
  }
  if (inStockMatched === 0) return null;
  if (count === 0) {
    return {
      min: 0,
      max: 0,
      minThousands: 0,
      maxThousands: 0,
      count: 0,
      inStockMatched,
      fetchedAt: snapshot.fetchedAt,
      stale,
    };
  }
  return {
    min,
    max,
    minThousands: roundToThousands(min),
    maxThousands: roundToThousands(max),
    count,
    inStockMatched,
    fetchedAt: snapshot.fetchedAt,
    stale,
  };
}

// ─────────────────────────────────────── провайдер ───────────────────────────────────────

function parsePositiveInt(value: string | undefined): number | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  const parsed = Number(trimmed);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Выключена ли фича цены (PRICE_ENABLED=false — аварийный выключатель). Дефолт — ВКЛЮЧЕНО:
 * дефолт-false требовал бы синхронно завести переменную в двух рантаймах (VPS .env + cf-worker
 * secrets), и забытая переменная тихо «ломала» бы фичу. Экспортируется для поведенческого слоя:
 * при выключенной фиче маркер priceMissing НЕ ставится (полный возврат к старому поведению).
 */
export function isPriceFeatureEnabled(): boolean {
  return (process.env.PRICE_ENABLED ?? 'true').trim().toLowerCase() !== 'false';
}

function raceWithTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

export interface PriceSnapshotProviderDeps {
  odata: OneCODataClient;
  logger: Logger;
  /** Инъекция времени для тестов (fake timers). */
  now?: () => number;
}

export function createPriceSnapshotProvider(deps: PriceSnapshotProviderDeps): PriceSnapshotProvider {
  const log = deps.logger.child({ inventory: 'price-snapshot' });
  const now = deps.now ?? Date.now;

  // Лениво из process.env по прецеденту onec.ts (env.ts заморожен, см. TODO(контракт) там же).
  const ttlMs = parsePositiveInt(process.env.ONE_C_PRICE_TTL_MS) ?? PRICE_SNAPSHOT_DEFAULT_TTL_MS;
  const staleMaxMs =
    parsePositiveInt(process.env.ONE_C_PRICE_STALE_MAX_MS) ?? PRICE_SNAPSHOT_DEFAULT_STALE_MAX_MS;
  const refreshBudgetMs =
    parsePositiveInt(process.env.ONE_C_PRICE_REFRESH_TIMEOUT_MS) ??
    PRICE_SNAPSHOT_DEFAULT_REFRESH_BUDGET_MS;

  let snapshot: PriceSnapshot | null = null;
  let inflight: Promise<PriceSnapshot> | null = null;

  async function fetchCatalog(): Promise<{ refKey: string; name: string }[]> {
    const out: { refKey: string; name: string }[] = [];
    for (let page = 0; page < PRICE_CATALOG_MAX_PAGES; page += 1) {
      const rows = await deps.odata.get(ONEC_ENTITY.product, {
        $select: `${ONEC_FIELD.product.id},${ONEC_FIELD.product.name}`,
        $filter: CATALOG_ITEM_FILTER,
        $orderby: ONEC_FIELD.product.id, // стабильный порядок для корректного $skip (как syncProducts)
        $top: String(PRICE_CATALOG_PAGE_SIZE),
        $skip: String(page * PRICE_CATALOG_PAGE_SIZE),
      });
      for (const row of rows) {
        if (!isRecord(row)) continue;
        const refKey = readString(row, ONEC_FIELD.product.id);
        const name = readString(row, ONEC_FIELD.product.name);
        if (refKey !== null && name !== null) out.push({ refKey, name });
      }
      if (rows.length < PRICE_CATALOG_PAGE_SIZE) return out;
    }
    log.warn('снимок цен: каталог оборван предохранителем пагинации', {
      pages: PRICE_CATALOG_MAX_PAGES,
      products: out.length,
    });
    return out;
  }

  function fetchRetailStock(): Promise<unknown[]> {
    const filter = ALLOWED_WAREHOUSE_KEYS.map(
      (key) => `${ONEC_FIELD.stock.warehouseId} eq guid'${key}'`,
    ).join(' or ');
    return deps.odata.get(ONEC_ENTITY.stockBalance, { $filter: filter });
  }

  function fetchPriceRegister(): Promise<unknown[]> {
    // Регистр целиком: единственный опубликованный путь (см. шапку модуля). Только $format.
    return deps.odata.get(ONEC_ENTITY.priceRegister, {});
  }

  async function refresh(): Promise<PriceSnapshot> {
    const startedAt = now();
    const [catalog, stockRows, priceRecordsets] = await Promise.all([
      fetchCatalog(),
      fetchRetailStock(),
      fetchPriceRegister(),
    ]);
    const built = buildPriceSnapshot(
      catalog,
      aggregateRetailStockByProduct(stockRows),
      computeRetailPriceSlice(priceRecordsets),
      now(),
    );
    snapshot = built;
    log.info('снимок цен обновлён', {
      durationMs: now() - startedAt,
      ...built.counts,
      stockRows: stockRows.length,
      priceRecordsets: priceRecordsets.length,
    });
    return built;
  }

  /** Актуальный (или протухший — stale-while-error) снимок; null = данных нет вообще. */
  async function getSnapshot(): Promise<{ snap: PriceSnapshot; stale: boolean } | null> {
    if (!isPriceFeatureEnabled()) return null;
    const nowMs = now();
    if (snapshot !== null && nowMs - snapshot.fetchedAt < ttlMs) {
      return { snap: snapshot, stale: false };
    }
    inflight ??= refresh().finally(() => {
      inflight = null;
    });
    try {
      // Бюджет ожидания внутри tool-вызова: не уложились — отдаём протухший снимок (или null),
      // а обновление доживает в фоне и наполнит кэш к следующему вызову.
      //
      // ИЗВЕСТНОЕ ОГРАНИЧЕНИЕ (cf-worker/Instagram): «доживает в фоне» верно на VPS (постоянный
      // Node-процесс), но НЕ гарантировано в Cloudflare Durable Object — там нет ctx.waitUntil на
      // fetch()/alarm() DO, и отвязанный (detached) промис рискует быть прерван после возврата из
      // обработчика. Сегодня это не проявляется: 1С недостижима из Cloudflare вообще (см. CLAUDE.md,
      // «известные риски») — getSnapshot() там падает сразу, а не по таймауту. Актуализировать эту
      // логику, когда появится туннель к 1С для Instagram (как для LightRAG).
      const snap = await raceWithTimeout(
        inflight,
        refreshBudgetMs,
        'снимок цен: превышен бюджет ожидания обновления',
      );
      return { snap, stale: false };
    } catch (error) {
      if (snapshot !== null && nowMs - snapshot.fetchedAt < staleMaxMs) {
        log.warn('снимок цен: обновление не удалось — отдаю протухший', {
          ageMs: nowMs - snapshot.fetchedAt,
          error,
        });
        return { snap: snapshot, stale: true };
      }
      log.warn('снимок цен: недоступен (данных нет)', { error });
      return null;
    }
  }

  return {
    async getRetailPrice(refKey: string): Promise<RetailPriceResult | null> {
      const key = refKey.trim().toLowerCase();
      if (key.length === 0) return null;
      const current = await getSnapshot();
      if (current === null) return null;
      const item = current.snap.byRefKey.get(key);
      if (item === undefined || item.retailPrice === null) return null;
      if (item.retailPrice < MIN_VALID_RETAIL_PRICE_TENGE) return null;
      return {
        price: item.retailPrice,
        priceThousands: roundToThousands(item.retailPrice),
        fetchedAt: current.snap.fetchedAt,
        stale: current.stale,
      };
    },

    async getCategoryPriceRange(categoryQuery: string): Promise<CategoryPriceRange | null> {
      if (categoryQuery.trim().length === 0) return null;
      const current = await getSnapshot();
      if (current === null) return null;
      return computeCategoryRange(current.snap, categoryQuery, current.stale);
    },

    getSnapshotInfo(): { fetchedAt: number; counts: PriceSnapshot['counts'] } | null {
      return snapshot === null ? null : { fetchedAt: snapshot.fetchedAt, counts: snapshot.counts };
    },
  };
}
