// QA-диагностика регистра ЦЕН 1С — ТОЛЬКО ЧТЕНИЕ (GET, без ретраев). НИЧЕГО НЕ ПИШЕТ.
// Цель: понять, почему getStock() падает с 400 на InformationRegister_ЦеныНоменклатуры/SliceLast,
// и подсказать владельцу onec.ts реальное имя сущности/поля цены. Запуск из bot-core:
//   npx tsx scripts/diagPrice.ts

import { loadConfig } from '../src/config/env.js';
import { createLogger } from '../src/config/logger.js';
import { createOneCODataClient } from '../src/services/inventory/onec.js';

const KNOWN_REF = '38309888-dbc7-11e6-90cd-00e04c2723c2'; // Аппликатор Кузнецова (есть остаток)

async function probe(
  odata: ReturnType<typeof createOneCODataClient>,
  label: string,
  entity: string,
  params: Record<string, string>,
): Promise<void> {
  try {
    const rows = await odata.getOnce(entity, params, 8000);
    const first = rows[0];
    const keys = first && typeof first === 'object' ? Object.keys(first as object) : [];
    console.log(`\n✅ ${label}`);
    console.log(`   ${entity}  params=${JSON.stringify(params)}`);
    console.log(`   строк: ${rows.length}; поля первой строки: ${keys.join(', ') || '(нет строк)'}`);
    if (first) console.log(`   пример: ${JSON.stringify(first).slice(0, 400)}`);
  } catch (error) {
    console.log(`\n❌ ${label}`);
    console.log(`   ${entity}  params=${JSON.stringify(params)}`);
    console.log(`   ошибка: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger({ bindings: { app: 'onec-price-diag' } });
  const odata = createOneCODataClient({ config, logger });

  console.log('QA-ДИАГНОСТИКА РЕГИСТРА ЦЕН 1С — только GET. Записи не выполняются.');
  console.log(`Базовый адрес: ${config.oneC.baseUrl ?? '(не задан)'}`);

  // 1. Текущее (как в коде): срез последних с фильтром Номенклатура_Key — ожидаем 400.
  await probe(odata, 'Текущий запрос кода (SliceLast + фильтр Номенклатура_Key)',
    'InformationRegister_ЦеныНоменклатуры/SliceLast',
    { $filter: `Номенклатура_Key eq guid'${KNOWN_REF}'` });

  // 2. Срез последних без фильтра ($top=1) — валиден ли сам объект SliceLast и какие поля.
  await probe(odata, 'SliceLast без фильтра ($top=1) — проверка объекта и реальных имён полей',
    'InformationRegister_ЦеныНоменклатуры/SliceLast', { $top: '1' });

  // 3. Базовая таблица регистра (без SliceLast), $top=1 — какие поля у записи цены.
  await probe(odata, 'Базовая таблица ЦеныНоменклатуры ($top=1) — реальные имена полей',
    'InformationRegister_ЦеныНоменклатуры', { $top: '1' });

  console.log('\nГОТОВО. Все обращения — только GET (чтение).');
}

main().catch((error: unknown) => {
  console.error('\ndiagPrice: ошибка —', error instanceof Error ? error.stack ?? error.message : error);
  process.exit(1);
});
