// QA-смоук снимка розничных цен — ТОЛЬКО ЧТЕНИЕ (GET). НИЧЕГО НЕ ПИШЕТ.
// Проверяет живой путь фичи «розничная цена»: выгрузка каталога/остатков/регистра цен,
// срез последних, категорийные диапазоны и точечную цену. Эталоны live-проверки 2026-07-02:
//   counts ≈ 5652 товаров / 2740 с ценой / 1837 в наличии; «тонометр» ≈ 29 позиций, 12–44 тыс. ₸.
// Запуск из bot-core (нужен live-доступ к 1С): npm run qa:price
//   (или: npx tsx scripts/priceSnapshotSmoke.ts)

import { loadConfig } from '../src/config/env.js';
import { createLogger } from '../src/config/logger.js';
import { createOneCODataClient } from '../src/services/inventory/onec.js';
import { createPriceSnapshotProvider } from '../src/services/inventory/priceSnapshot.js';
import { buildPricePhrase } from '../src/core/pricePhrases.js';

const KNOWN_REF = '38309888-dbc7-11e6-90cd-00e04c2723c2'; // Аппликатор Кузнецова (есть остаток)

const CATEGORY_PROBES = [
  'тонометр',
  'корсет',
  'ходунки',
  'ингалятор',
  'небулайзер', // синоним ингалятора — результат должен совпасть
  'глюкометр', // ожидается «в наличии есть/нет, цен нет» либо null
  'коляска',
];

async function main(): Promise<void> {
  const config = loadConfig();
  if (config.oneC.mode !== 'live') {
    console.log(`ONE_C_MODE=${config.oneC.mode} — смоук имеет смысл только на live. Выход.`);
    return;
  }
  const logger = createLogger({ bindings: { app: 'price-snapshot-smoke' } });
  const odata = createOneCODataClient({ config, logger });
  const provider = createPriceSnapshotProvider({ odata, logger });

  console.log('QA-СМОУК СНИМКА ЦЕН — только GET. Записи не выполняются.');
  console.log(`Базовый адрес: ${config.oneC.baseUrl ?? '(не задан)'}`);

  const startedAt = Date.now();
  const point = await provider.getRetailPrice(KNOWN_REF);
  console.log(`\nЗагрузка снимка: ${Date.now() - startedAt} мс`);
  const info = provider.getSnapshotInfo();
  if (info === null) {
    console.log('❌ Снимок не загрузился (1С недоступна?) — см. warn-логи выше.');
    process.exit(1);
  }
  console.log(
    `Снимок: товаров=${info.counts.products}, с ценой=${info.counts.withPrice}, ` +
      `в наличии=${info.counts.inStock} (эталон ≈ 5652 / 2740 / 1837)`,
  );

  console.log(
    `\nТочечная цена (${KNOWN_REF}): ` +
      (point === null
        ? 'нет розничной цены'
        : `${point.price} ₸ (≈${point.priceThousands} тыс., stale=${point.stale})`),
  );

  for (const probe of CATEGORY_PROBES) {
    const range = await provider.getCategoryPriceRange(probe);
    if (range === null) {
      console.log(`— «${probe}»: null (категория не распознана или ничего нет в наличии)`);
      continue;
    }
    if (range.count === 0) {
      console.log(
        `— «${probe}»: в наличии ${range.inStockMatched}, розничных цен НЕТ → передача консультанту`,
      );
      continue;
    }
    const phrase = buildPricePhrase({ range }, 'ru');
    console.log(
      `— «${probe}»: в наличии ${range.inStockMatched}, с ценой ${range.count}, ` +
        `${range.min}–${range.max} ₸ → «${phrase}»`,
    );
  }

  console.log('\nГОТОВО. Все обращения — только GET (чтение).');
}

main().catch((error: unknown) => {
  console.error(
    '\npriceSnapshotSmoke: ошибка —',
    error instanceof Error ? (error.stack ?? error.message) : error,
  );
  process.exit(1);
});
