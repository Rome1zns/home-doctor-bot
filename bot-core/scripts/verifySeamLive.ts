// QA: live-проверка ШВА check_availability ЧЕРЕЗ БОТА (createTools), не модули напрямую.
// ТОЛЬКО ЧТЕНИЕ: productSearch.resolve → Supabase pg_trgm (RPC), inventory.checkAvailability → 1С GET.
// Записей в 1С/Supabase нет. Запуск (из bot-core, ONE_C_MODE=live):
//   npx tsx scripts/verifySeamLive.ts            # контрольные фразы
//   npx tsx scripts/verifySeamLive.ts "ингалятор" "тонометр omron"

import { loadConfig } from '../src/config/env.js';
import { createLogger } from '../src/config/logger.js';
import { createMockInventory } from '../src/services/inventory/mock.js';
import { createOneCInventory } from '../src/services/inventory/onec.js';
import { createProductResolver } from '../src/services/catalog/productSearch.js';
import { createTools, type ToolsDeps } from '../src/core/tools.js';
import type { ToolContext } from '../src/domain/index.js';

const PHRASES =
  process.argv.slice(2).length > 0
    ? process.argv.slice(2)
    : [
        'небулайзер',
        'тонометр',
        'глюкометр',
        'облучатель уф настольный',
        'аппликатор кузнецова',
        'грелка',
        'бинт стерильный',
        'корсет для спины',
        'тонометр omron',
        'асдфгхjkl неизвестное',
      ];

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger({ bindings: { app: 'seam-live-verify' }, level: 'error' });

  // Та же сборка, что в bot-core/index.ts: провайдер по ONE_C_MODE + резолвер товара.
  const inventory =
    config.oneC.mode === 'live' ? createOneCInventory({ config, logger }) : createMockInventory({ logger });
  const productSearch = createProductResolver({ config, logger, inventory });

  const noop = async (): Promise<unknown> => ({});
  const deps = {
    knowledge: { query: async () => ({ found: false, answer: '', chunks: [] }) },
    inventory,
    productSearch,
    cart: { addItem: noop, viewCart: noop, updateItem: noop, buildOrderSummary: noop },
    escalation: { escalate: noop, resolve: noop },
    conversations: { updateClient: noop, logEvent: noop },
    logger,
  } as unknown as ToolsDeps;

  // Инструмент берём из createTools — это ровно то, что вызывает агент бота.
  const tool = createTools(deps).find((t) => t.name === 'check_availability');
  if (!tool) throw new Error('инструмент check_availability не найден');

  const ctx: ToolContext = {
    conversationId: 'verify',
    clientId: 'verify',
    channel: 'baileys',
    from: '77010000000',
    language: 'ru',
    logger,
  };

  console.log(`ШОВ check_availability ЧЕРЕЗ БОТА (createTools). ONE_C_MODE=${config.oneC.mode}. Только GET/чтение.\n`);

  // Что НЕ должно утечь наружу: цена (₸) и внутренние поля данных.
  const LEAK = /₸|"price"|"qty"|"warehouseKey"|"category"|"brand"|"unavailableReason"|"items"/;
  const HUMAN: Record<string, string> = {
    in_stock: '✅ есть в наличии',
    out_of_stock: '❌ нет в наличии',
    ambiguous: '❓ уточняющий вопрос (варианты)',
    not_found: '❓ уточнить запрос',
    unknown: '⚠️ уточню у консультанта',
  };

  let unknownCount = 0;
  for (const phrase of PHRASES) {
    const r = (await tool.execute({ query: phrase }, ctx)) as {
      disposition: string;
      product?: { name: string };
      candidates?: string[];
    };
    if (r.disposition === 'unknown') unknownCount += 1;
    const leak = LEAK.exec(JSON.stringify(r));
    const extra = r.product
      ? `  [${r.product.name}]`
      : r.candidates
        ? `  {${r.candidates.join(' / ')}}`
        : '';
    console.log(
      `«${phrase}» → ${r.disposition.padEnd(12)} ${HUMAN[r.disposition] ?? '?'}${extra}` +
        (leak ? `  ⚠️ УТЕЧКА: ${leak[0]}` : ''),
    );
  }
  console.log(
    `\nИтог: ответов unknown («уточню у консультанта») — ${unknownCount} из ${PHRASES.length}.` +
      (unknownCount === PHRASES.length ? '  ⚠️ ВСЁ unknown — шов не работает!' : '  ✅ НЕ «всё unknown».'),
  );
}

main().catch((error: unknown) => {
  console.error('verifySeamLive: ошибка —', error instanceof Error ? error.stack ?? error.message : error);
  process.exit(1);
});
