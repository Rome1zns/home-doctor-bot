// QA: сквозная live-проверка интеграции 1С — ТОЛЬКО ЧТЕНИЕ (GET). НИЧЕГО НЕ ПИШЕТ в 1С.
//
// Запуск (из каталога bot-core, при ONE_C_MODE=live в .env):
//   npx tsx scripts/testOnecLive.ts
//
// Проверяет цепочку:
//   1) fetchAllProducts() — общее количество + 5 примеров (ref_key + name);
//   2) для 3–5 ref_key — getStockByWarehouse() и getStock(): разбивка по складам и итог,
//      и сверка, что суммирование строк регистра в разрезе ГТД даёт верный итог;
//   3) isAvailable() — на товаре в наличии и на товаре с нулевым остатком;
//   4) сквозной сценарий: фраза клиента → найденный товар (поиск в Supabase.products) → «есть/нет».
//
// Скрипт НЕ печатает секреты/креды/.env. Базовый URL 1С печатается как адрес (без логина/пароля).

import { loadConfig } from '../src/config/env.js';
import { createLogger } from '../src/config/logger.js';
import {
  aggregateWarehouseStock,
  createOneCInventory,
  createOneCODataClient,
  isInStockForClient,
  type WarehouseStock,
} from '../src/services/inventory/onec.js';
import {
  ALLOWED_WAREHOUSE_KEYS,
  ONEC_ENTITY,
  ONEC_FIELD,
} from '../src/services/inventory/onec.constants.js';
import { fetchAllProducts, type CatalogProduct } from '../src/services/catalog/syncProducts.js';
import { findProductMatches, interpretMatches } from '../src/services/catalog/productSearch.js';

// ─────────────────────────── мелкие помощники отчёта (не трогают 1С) ───────────────────────────

const line = (n = 78): string => '─'.repeat(n);
const esc = (value: string): string => value.replace(/'/g, "''");

/** Прочитать числовой ресурс строки регистра (число или числовая строка) → 0, если непригоден. */
function num(row: unknown, key: string): number {
  if (typeof row !== 'object' || row === null) return 0;
  const value = (row as Record<string, unknown>)[key];
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

const allowedTotal = (perWarehouse: readonly WarehouseStock[]): number =>
  perWarehouse.filter((w) => w.allowed).reduce((sum, w) => sum + w.qty, 0);

const grandTotal = (perWarehouse: readonly WarehouseStock[]): number =>
  perWarehouse.reduce((sum, w) => sum + w.qty, 0);

interface Probe {
  product: CatalogProduct;
  perWarehouse: WarehouseStock[];
  allowedQty: number;
  inStockForClient: boolean;
}

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger({ bindings: { app: 'onec-live-test' } });
  const inv = createOneCInventory({ config, logger });
  const odata = createOneCODataClient({ config, logger });

  const odataPath = process.env.ONE_C_ODATA_PATH?.trim() || '/odata/standard.odata';

  console.log(line());
  console.log('QA LIVE-ПРОВЕРКА 1С — только чтение (GET). Записи в 1С не выполняются.');
  console.log(line());
  console.log(`Режим источника (ONE_C_MODE): ${config.oneC.mode}`);
  console.log(`Базовый адрес 1С: ${config.oneC.baseUrl ?? '(не задан)'}`);
  console.log(`Путь OData: ${odataPath}`);
  console.log(`Регистр остатков: ${ONEC_ENTITY.stockBalance}`);
  console.log(`Поля остатка: товар=${ONEC_FIELD.stock.productId}, склад=${ONEC_FIELD.stock.warehouseId}, кол-во=${ONEC_FIELD.stock.qty}`);
  console.log(`Розничных складов в фильтре «Магазин Домашний доктор»: ${ALLOWED_WAREHOUSE_KEYS.length}`);
  if (config.oneC.mode !== 'live') {
    console.log('\n⚠️  ВНИМАНИЕ: ONE_C_MODE != live — fetchAllProducts вернёт MOCK-каталог,');
    console.log('   но getStockByWarehouse/getStock/isAvailable всё равно идут в реальную 1С.');
    console.log('   Для полноценной live-проверки задайте ONE_C_MODE=live.');
  }

  // ── ШАГ 1: fetchAllProducts ───────────────────────────────────────────────────────────────
  console.log(`\n${line()}\nШАГ 1. fetchAllProducts() — выгрузка справочника (только GET)\n${line()}`);
  const t1 = Date.now();
  const products = await fetchAllProducts({ config, logger });
  console.log(`Всего товаров выгружено: ${products.length}  (за ${((Date.now() - t1) / 1000).toFixed(1)} с)`);
  console.log('Первые 5 примеров (ref_key + name):');
  for (const p of products.slice(0, 5)) {
    console.log(`  • ${p.refKey}  |  ${p.name}${p.code ? `  [код ${p.code}]` : ''}`);
  }
  if (products.length === 0) {
    console.log('\n❌ Каталог пуст — дальнейшие складские проверки невозможны. Останов.');
    return;
  }

  // ── ШАГ 2: зондирование остатков, поиск товаров «в наличии» и «нулевых» ──────────────────────
  console.log(`\n${line()}\nШАГ 2. Зондирование остатков по складам (getStockByWarehouse) — поиск примеров\n${line()}`);
  const MAX_PROBES = 120; // потолок числа товаров для зондирования (read-only, последовательно)
  const NEED_IN = 3; // нужно примеров «в наличии»
  const NEED_OUT = 2; // нужно примеров «нулевых»
  // Равномерная выборка по всему каталогу (а не первые N) — выше шанс встретить и наличие, и нули.
  const step = Math.max(1, Math.floor(products.length / MAX_PROBES));
  const sample: CatalogProduct[] = [];
  for (let i = 0; i < products.length && sample.length < MAX_PROBES; i += step) {
    sample.push(products[i]!);
  }

  const inStock: Probe[] = [];
  const outStock: Probe[] = [];
  let probed = 0;
  let errors = 0;
  for (const product of sample) {
    if (inStock.length >= NEED_IN && outStock.length >= NEED_OUT) break;
    probed += 1;
    try {
      const perWarehouse = await inv.getStockByWarehouse(product.refKey);
      const aq = allowedTotal(perWarehouse);
      const probe: Probe = {
        product,
        perWarehouse,
        allowedQty: aq,
        inStockForClient: isInStockForClient(perWarehouse),
      };
      if (probe.inStockForClient && inStock.length < NEED_IN) inStock.push(probe);
      else if (!probe.inStockForClient && outStock.length < NEED_OUT) outStock.push(probe);
    } catch (error) {
      errors += 1;
      console.log(`  ! ошибка остатка по ${product.refKey}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  console.log(`Прозондировано товаров: ${probed} (из выборки ${sample.length}); ошибок 1С: ${errors}`);
  console.log(`Найдено «в наличии (розница)»: ${inStock.length}; «нулевых для клиента»: ${outStock.length}`);

  // ── Детальная разбивка + сверка суммирования строк ГТД для 3–5 отобранных ──────────────────
  const detailed = [...inStock, ...outStock].slice(0, 5);
  console.log(`\n${line()}\nДетальная разбивка по складам + сверка ИТОГА (строки регистра в разрезе ГТД)\n${line()}`);
  for (const probe of detailed) {
    const { product, perWarehouse } = probe;
    console.log(`\n▸ ${product.name}\n  ref_key: ${product.refKey}`);

    // Сырые строки регистра (read-only) — чтобы показать, что несколько строк ГТД схлопываются в склад
    // и что независимая ручная сумма совпадает с aggregateWarehouseStock (без потерь/задвоений).
    let rawRows: unknown[] = [];
    try {
      rawRows = await odata.get(ONEC_ENTITY.stockBalance, {
        $filter: `${ONEC_FIELD.stock.productId} eq guid'${esc(product.refKey)}'`,
      });
    } catch (error) {
      console.log(`  ! не удалось получить сырые строки регистра: ${error instanceof Error ? error.message : String(error)}`);
    }
    const rawSum = rawRows.reduce((sum, row) => sum + num(row, ONEC_FIELD.stock.qty), 0);

    console.log(`  Сырых строк регистра: ${rawRows.length}  →  складов после суммирования: ${perWarehouse.length}`);
    for (const w of perWarehouse) {
      console.log(`    ${w.allowed ? '🏪 розница ' : '   прочий '} ${w.warehouseKey}  →  ${w.qty}`);
    }
    const agg = grandTotal(perWarehouse);
    const aq = allowedTotal(probe.perWarehouse);
    console.log(`  ИТОГ по всем складам (aggregateWarehouseStock): ${agg}`);
    console.log(`  ИТОГ по сырым строкам (ручная сумма КоличествоBalance): ${rawSum}`);
    const match = Math.abs(agg - rawSum) < 1e-6;
    console.log(`  Сверка суммирования ГТД: ${match ? '✅ совпадает' : '❌ РАСХОЖДЕНИЕ'} (агрегат=${agg}, сырое=${rawSum})`);
    console.log(`  ИТОГ по РОЗНИЧНЫМ складам (для клиента): ${aq}  →  ${probe.inStockForClient ? '✅ есть' : '❌ нет'}`);

    // getStock(): полный остаток по всем складам + цена + флаг available (зависит от подтверждённой цены).
    try {
      const stock = await inv.getStock(product.refKey);
      console.log(`  getStock(): qty(все склады)=${stock.qty}, цена=${stock.price} ₸, available=${stock.available}`);
      if (stock.qty > 0 && !stock.available) {
        console.log('    ↳ примечание: available=false при qty>0 — обычно из-за неподтверждённой цены');
        console.log('      (регистр/поле/вид цены в onec.constants помечены «ЕЩЁ НЕ ПОДТВЕРЖДЕНО»).');
      }
    } catch (error) {
      console.log(`  getStock(): ошибка — ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // ── ШАГ 3: isAvailable() на «в наличии» и «нулевом» ──────────────────────────────────────────
  console.log(`\n${line()}\nШАГ 3. isAvailable() — товар в наличии vs нулевой остаток\n${line()}`);
  const inSample = inStock[0];
  const outSample = outStock[0];
  if (inSample) {
    const ok = await inv.isAvailable(inSample.product.refKey);
    console.log(`«в наличии»:  ${inSample.product.name}`);
    console.log(`  isAvailable(${inSample.product.refKey}) = ${ok}  →  ожидание true: ${ok === true ? '✅' : '❌'}`);
  } else {
    console.log('«в наличии»: пример не найден в выборке (возможно, мало товаров в рознице на момент прогона).');
  }
  if (outSample) {
    const ok = await inv.isAvailable(outSample.product.refKey);
    console.log(`«нулевой остаток»:  ${outSample.product.name}`);
    console.log(`  isAvailable(${outSample.product.refKey}) = ${ok}  →  ожидание false: ${ok === false ? '✅' : '❌'}`);
  } else {
    console.log('«нулевой остаток»: пример не найден в выборке.');
  }

  // ── ШАГ 4: сквозной сценарий: фраза клиента → товар → «есть/нет» ─────────────────────────────
  console.log(`\n${line()}\nШАГ 4. Сквозной сценарий: фраза клиента → поиск товара → ответ «есть/нет»\n${line()}`);
  const phrases = process.argv.slice(2).length > 0
    ? process.argv.slice(2)
    : ['небулайзер', 'тонометр', 'глюкометр', 'корсет для спины', 'грелка'];
  for (const phrase of phrases) {
    let matches;
    try {
      matches = await findProductMatches({ config, logger }, phrase, 5);
    } catch (error) {
      console.log(`\n«${phrase}» → ошибка поиска в каталоге: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    const verdict = interpretMatches(matches);
    console.log(`\n«${phrase}» → поиск: status=${verdict.status}, кандидатов=${matches.length}`);
    if (!verdict.top) {
      console.log('  товар не найден в каталоге → бот уточнил бы запрос у клиента.');
      continue;
    }
    console.log(`  кандидат: ${verdict.top.name}  (score ${verdict.top.score.toFixed(3)}, ${verdict.top.ref_key})`);
    const result = await inv.checkAvailability(verdict.top.ref_key);
    const human =
      result.status === 'in_stock' ? '✅ есть в наличии'
      : result.status === 'out_of_stock' ? '❌ нет в наличии'
      : '⚠️ не удалось подтвердить (1С недоступна/таймаут)';
    console.log(`  наличие (checkAvailability): ${result.status}  →  ответ клиенту: ${human}`);
  }

  console.log(`\n${line()}\nГОТОВО. Все обращения к 1С — только GET (чтение). Записи не выполнялись.\n${line()}`);
}

main().catch((error: unknown) => {
  console.error('\ntestOnecLive: ошибка —', error instanceof Error ? error.stack ?? error.message : error);
  process.exit(1);
});
