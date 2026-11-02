// ПРОМТ (поиск товара) — живой прогон findProductMatches по контрольным запросам.
// Запуск: npx tsx scripts/testProductSearch.ts  (из каталога bot-core). Только чтение Supabase.products.

import { loadConfig } from '../src/config/env.js';
import { createLogger } from '../src/config/logger.js';
import { findProductMatches, interpretMatches } from '../src/services/catalog/productSearch.js';

// Контрольные запросы из ТЗ + любые дополнительные, переданные аргументами CLI (для проверки
// нечётких/опечаточных и конкретизирующих запросов): npx tsx scripts/testProductSearch.ts "нибулайзер".
const CONTROL = ['небулайзер', 'тонометр', 'глюкометр', 'бинт стерильный', 'грелка'];
const QUERIES = process.argv.slice(2).length > 0 ? process.argv.slice(2) : CONTROL;

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger({ bindings: { app: 'product-search-test' } });

  for (const query of QUERIES) {
    const matches = await findProductMatches({ config, logger }, query, 5);
    const verdict = interpretMatches(matches);
    console.log(`\n=== «${query}» → status=${verdict.status} (top-${matches.length}) ===`);
    for (const m of matches) {
      console.log(`  ${m.score.toFixed(3)}  ${m.name}  [${m.ref_key}]`);
    }
  }
}

main().catch((error: unknown) => {
  console.error('testProductSearch: ошибка —', error instanceof Error ? error.message : error);
  process.exit(1);
});
