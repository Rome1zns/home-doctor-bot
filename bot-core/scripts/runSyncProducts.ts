// ПРОМТ 1 — запуск синхронизации справочника товаров 1С → Supabase.products.
// Запуск: npm run sync:products  (из каталога bot-core). Только чтение 1С (GET).
// Режим источника берётся из ONE_C_MODE (.env): live → живая 1С, mock → локальный каталог.

import { loadConfig } from '../src/config/env.js';
import { createLogger } from '../src/config/logger.js';
import { getSupabase } from '../src/db/client.js';
import { syncProductsToSupabase } from '../src/services/catalog/syncProducts.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger({ bindings: { app: 'catalog-sync-cli' } });

  const result = await syncProductsToSupabase({ config, logger });
  console.log('SYNC_RESULT ' + JSON.stringify(result));

  // 5 примеров записанных строк — для отчёта/проверки.
  const supabase = getSupabase(config);
  const { data, error } = await supabase
    .from('products')
    .select('ref_key,name,code,updated_at')
    .order('updated_at', { ascending: false })
    .order('name', { ascending: true })
    .limit(5);
  if (error) throw new Error(`Чтение примеров: ${error.message}`);
  console.log('SAMPLES ' + JSON.stringify(data, null, 2));

  // Итоговое количество строк в таблице.
  const { count, error: countError } = await supabase
    .from('products')
    .select('ref_key', { count: 'exact', head: true });
  if (countError) throw new Error(`Подсчёт строк: ${countError.message}`);
  console.log('TOTAL_ROWS ' + String(count));
}

main().catch((error: unknown) => {
  console.error('sync:products: ошибка —', error instanceof Error ? error.message : error);
  process.exit(1);
});
