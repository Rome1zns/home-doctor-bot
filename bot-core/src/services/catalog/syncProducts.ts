// OWNER: ПРОМТ 1 (синхронизация каталога) — выгрузка справочника товаров 1С → Supabase.products.
//
// Только ЧТЕНИЕ 1С (GET), постраничная выгрузка ($top/$skip) справочника Catalog_Номенклатура.
// Переиспользует OData-клиент/авторизацию из inventory/onec.ts (createOneCODataClient) и
// переключатель ONE_C_MODE (mock↔live): в режиме live — живая 1С, в mock — локальный каталог
// (для воспроизводимого прогона синка без обращения к боевой 1С). Запись в Supabase — upsert по
// ref_key через общий клиент db/client.ts (supabase-js, серверный секретный ключ).
// Порты domain/** и интерфейс InventoryProvider НЕ изменяются.

import type { SupabaseClient } from '@supabase/supabase-js';

import type { AppConfig } from '../../config/env.js';
import type { Logger } from '../../config/logger.js';
import { getSupabase } from '../../db/client.js';
import { listAllMockProducts } from '../inventory/mock.js';
import { createOneCODataClient } from '../inventory/onec.js';
import { ONEC_ENTITY, ONEC_FIELD } from '../inventory/onec.constants.js';

/** Карточка каталога для синка: только ключ/имя/код. Остаток и цена живут в 1С/регистрах, не здесь. */
export interface CatalogProduct {
  /** Ref_Key (GUID) в 1С / id в mock. PRIMARY KEY таблицы products. */
  refKey: string;
  /** Description (наименование). */
  name: string;
  /** Code (артикул); может отсутствовать. */
  code: string | null;
}

export interface SyncProductsDeps {
  config: AppConfig;
  logger: Logger;
  /** Подменяемый клиент Supabase (для тестов). По умолчанию — общий getSupabase(config). */
  supabase?: SupabaseClient;
}

export interface SyncProductsResult {
  /** Сколько карточек выгружено из источника (1С/mock). */
  fetched: number;
  /** Сколько записей записано (upsert) в Supabase. */
  upserted: number;
  /** Режим источника на этом прогоне. */
  mode: AppConfig['oneC']['mode'];
}

/**
 * Фильтр выгрузки справочника (подтверждён владельцем для этой 1С): только товары — без папок-групп
 * (IsFolder), без помеченных на удаление (DeletionMark), без услуг (Услуга). Поля IsFolder/Услуга
 * специфичны для задачи выгрузки, поэтому фильтр держим локально и НЕ расширяем им контракт
 * инвентаря onec.constants. Только чтение — записей в 1С не делаем.
 */
const CATALOG_LIST_FILTER = 'IsFolder eq false and DeletionMark eq false and Услуга eq false';

/** Размер страницы OData ($top). Пагинация $skip до получения неполной страницы. */
const PAGE_SIZE = 500;

/** Защитный потолок числа страниц (на случай некорректной пагинации сервера). */
const MAX_PAGES = 200;

/** Прочитать строковое/числовое поле записи как непустую строку (или null). */
function readField(row: unknown, key: string): string | null {
  if (typeof row !== 'object' || row === null) return null;
  const value = (row as Record<string, unknown>)[key];
  if (typeof value === 'string') return value.length > 0 ? value : null;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

/** Постраничная выгрузка номенклатуры из живой 1С (только GET). */
async function fetchLiveProducts(deps: SyncProductsDeps): Promise<CatalogProduct[]> {
  const log = deps.logger.child({ service: 'catalog-sync', source: 'onec' });
  const odata = createOneCODataClient(deps);
  const select = [ONEC_FIELD.product.id, ONEC_FIELD.product.name, ONEC_FIELD.product.code].join(',');
  const products: CatalogProduct[] = [];
  const seen = new Set<string>();

  for (let page = 0; page < MAX_PAGES; page += 1) {
    const rows = await odata.get(ONEC_ENTITY.product, {
      $select: select,
      $filter: CATALOG_LIST_FILTER,
      $orderby: ONEC_FIELD.product.id, // стабильный порядок для корректного $skip
      $top: String(PAGE_SIZE),
      $skip: String(page * PAGE_SIZE),
    });
    for (const row of rows) {
      const refKey = readField(row, ONEC_FIELD.product.id);
      const name = readField(row, ONEC_FIELD.product.name);
      if (refKey === null || name === null) continue; // без ключа/имени запись непригодна
      if (seen.has(refKey)) continue; // дедуп на стыке страниц
      seen.add(refKey);
      products.push({ refKey, name, code: readField(row, ONEC_FIELD.product.code) });
    }
    log.debug('страница выгружена', { page, got: rows.length, total: products.length });
    if (rows.length < PAGE_SIZE) break; // последняя страница
  }
  return products;
}

/** Mock-источник: локальный каталог (для прогона синка без живой 1С). */
function fetchMockProducts(): CatalogProduct[] {
  return listAllMockProducts().map((p) => ({ refKey: p.id, name: p.name, code: null }));
}

/** Выгрузить весь справочник товаров из активного источника (1С live / mock). Только чтение. */
export async function fetchAllProducts(deps: SyncProductsDeps): Promise<CatalogProduct[]> {
  if (deps.config.oneC.mode === 'live') return fetchLiveProducts(deps);
  return fetchMockProducts();
}

/**
 * Синхронизировать справочник 1С → Supabase.products: выгрузить весь каталог и upsert по ref_key
 * (обновляет name/code/updated_at у существующих, добавляет новые). Один updated_at на весь прогон.
 */
export async function syncProductsToSupabase(deps: SyncProductsDeps): Promise<SyncProductsResult> {
  const log = deps.logger.child({ service: 'catalog-sync', mode: deps.config.oneC.mode });
  const supabase = deps.supabase ?? getSupabase(deps.config);

  const products = await fetchAllProducts(deps);
  log.info('выгрузка завершена', { fetched: products.length });

  const updatedAt = new Date().toISOString();
  const BATCH = 500;
  let upserted = 0;
  for (let i = 0; i < products.length; i += BATCH) {
    const chunk = products.slice(i, i + BATCH).map((p) => ({
      ref_key: p.refKey,
      name: p.name,
      code: p.code,
      updated_at: updatedAt,
    }));
    const { error } = await supabase.from('products').upsert(chunk, { onConflict: 'ref_key' });
    if (error) {
      throw new Error(`Supabase upsert products: ${error.message}`);
    }
    upserted += chunk.length;
    log.debug('батч записан', { from: i, size: chunk.length, upserted });
  }

  log.info('синк завершён', { fetched: products.length, upserted });
  return { fetched: products.length, upserted, mode: deps.config.oneC.mode };
}
