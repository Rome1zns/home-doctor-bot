// Смоук-проверка наличия товара в 1С по Ref_Key. ТОЛЬКО ЧТЕНИЕ (GET) — никаких записей в 1С.
//
// Запуск из каталога bot-core:
//   npx tsx scripts/checkAvailabilitySmoke.ts                 # авто: первые N товаров каталога
//   npx tsx scripts/checkAvailabilitySmoke.ts <refKey> <refKey> ...   # конкретные Ref_Key
//   npx tsx scripts/checkAvailabilitySmoke.ts --limit 20      # сколько товаров взять из каталога
//
// Источник/креды — из .env через loadConfig (ожидается ONE_C_MODE=live). Секреты НЕ печатаются.

import { loadConfig } from '../src/config/env.js';
import { createLogger } from '../src/config/logger.js';
import {
  createOneCInventory,
  createOneCODataClient,
  type OneCInventoryDeps,
  type WarehouseStock,
} from '../src/services/inventory/onec.js';
import { ONEC_ENTITY, ONEC_FIELD } from '../src/services/inventory/onec.constants.js';

interface CatalogRow {
  refKey: string;
  name: string;
  code: string | null;
}

function readStr(row: unknown, key: string): string | null {
  if (typeof row !== 'object' || row === null) return null;
  const value = (row as Record<string, unknown>)[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function parseArgs(argv: string[]): { refKeys: string[]; limit: number } {
  const refKeys: string[] = [];
  let limit = 12;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--limit') {
      const n = Number(argv[i + 1]);
      if (Number.isInteger(n) && n > 0) limit = n;
      i += 1;
    } else if (arg) {
      refKeys.push(arg);
    }
  }
  return { refKeys, limit };
}

/** Взять выборку реальных товаров из каталога 1С (только товары: не группа, не услуга, не удалён). */
async function fetchCatalogSample(deps: OneCInventoryDeps, limit: number): Promise<CatalogRow[]> {
  const odata = createOneCODataClient(deps);
  const rows = await odata.get(ONEC_ENTITY.product, {
    $top: String(limit),
    $filter:
      `${ONEC_FIELD.product.isFolder} eq false and ` +
      `${ONEC_FIELD.product.deletionMark} eq false and ` +
      `${ONEC_FIELD.product.isService} eq false`,
  });
  const out: CatalogRow[] = [];
  for (const row of rows) {
    const refKey = readStr(row, ONEC_FIELD.product.id);
    const name = readStr(row, ONEC_FIELD.product.name);
    if (refKey && name) out.push({ refKey, name, code: readStr(row, ONEC_FIELD.product.code) });
  }
  return out;
}

/** Человекочитаемая разбивка по складам (для внутренней диагностики; клиенту количества не уходят). */
function formatBreakdown(perWarehouse: WarehouseStock[]): string {
  const allowed = perWarehouse.filter((w) => w.allowed);
  const others = perWarehouse.filter((w) => !w.allowed);
  const allowedTotal = allowed.reduce((sum, w) => sum + w.qty, 0);
  const othersTotal = others.reduce((sum, w) => sum + w.qty, 0);
  const allowedStr = allowed.length
    ? allowed.map((w) => `${w.warehouseKey.slice(0, 8)}…=${w.qty}`).join(', ')
    : '—';
  return `розничные склады: [${allowedStr}] сумма=${allowedTotal}; прочие: складов=${others.length}, сумма=${othersTotal}`;
}

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger({ bindings: { app: 'onec-availability-smoke' }, level: 'error' });
  const deps: OneCInventoryDeps = { config, logger };

  console.log(`ONE_C_MODE=${config.oneC.mode}`);
  if (config.oneC.mode !== 'live') {
    console.log('⚠️  ONE_C_MODE != live — для живой проверки нужен ONE_C_MODE=live в .env.');
  }

  const inv = createOneCInventory(deps);
  const { refKeys, limit } = parseArgs(process.argv.slice(2));

  let targets: CatalogRow[];
  if (refKeys.length > 0) {
    targets = refKeys.map((refKey) => ({ refKey, name: '(передан аргументом)', code: null }));
  } else {
    console.log(`Беру первые ${limit} товаров каталога 1С (IsFolder/DeletionMark/Услуга eq false)…`);
    targets = await fetchCatalogSample(deps, limit);
    console.log(`Получено товаров: ${targets.length}`);
  }

  const counts: Record<'in_stock' | 'out_of_stock' | 'unknown', number> = {
    in_stock: 0,
    out_of_stock: 0,
    unknown: 0,
  };

  for (const target of targets) {
    let breakdown = '(нет данных)';
    try {
      breakdown = formatBreakdown(await inv.getStockByWarehouse(target.refKey));
    } catch (error) {
      breakdown = `(ошибка getStockByWarehouse: ${(error as Error).message})`;
    }
    const { status } = await inv.checkAvailability(target.refKey);
    counts[status] += 1;
    const label = status === 'in_stock' ? 'ЕСТЬ' : status === 'out_of_stock' ? 'НЕТ' : 'НЕИЗВЕСТНО';
    console.log(`\n• ${target.name}${target.code ? ` [${target.code}]` : ''}`);
    console.log(`  refKey=${target.refKey}`);
    console.log(`  статус=${status} (${label})`);
    console.log(`  ${breakdown}`);
  }

  console.log(
    `\nИТОГО: in_stock=${counts.in_stock}, out_of_stock=${counts.out_of_stock}, unknown=${counts.unknown}`,
  );

  // Демонстрация деградации: таймаут 1 мс → checkAvailability обязан вернуть unknown без падения.
  const first = targets[0];
  if (first) {
    process.env.ONE_C_AVAILABILITY_TIMEOUT_MS = '1';
    const invTiny = createOneCInventory(deps);
    const degraded = await invTiny.checkAvailability(first.refKey);
    console.log(`\nПроверка деградации (таймаут 1 мс): статус=${degraded.status} (ожидается unknown)`);
    delete process.env.ONE_C_AVAILABILITY_TIMEOUT_MS;
  }
}

main().catch((error) => {
  console.error('SMOKE_FAILED', error);
  process.exitCode = 1;
});
