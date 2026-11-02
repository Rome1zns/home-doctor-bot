// ПРОМТ (поиск товара) — одноразовое применение поисковой инфраструктуры к таблице products:
//   1) extension pg_trgm (нечёткий триграммный поиск),
//   2) GIN trgm-индекс по products.name,
//   3) SQL-функция find_product_matches(q, match_limit) — топ-N кандидатов по триграммной близости.
// Только АДДИТИВНО и ИДЕМПОТЕНТНО (create extension/index if not exists; create or replace function).
// Замороженные таблицы schema.sql НЕ трогаются: ни DROP, ни ALTER существующих объектов.
// НЕ часть рантайма бота: операционный скрипт, pg используется только здесь (scripts/ вне typecheck).
// Запуск: npx tsx scripts/applyProductsSearch.ts  (из каталога bot-core).

import { Client, type ClientConfig } from 'pg';

import { loadConfig } from '../src/config/env.js';

// Поисковая инфраструктура поверх products. Каждый шаг идемпотентен.
const DDL_EXTENSION = `create extension if not exists pg_trgm;`;

const DDL_INDEX = `create index if not exists products_name_trgm_idx on products using gin (name gin_trgm_ops);`;

// Нечёткий матч: query (нормализованный: trim + lower + схлопывание пробелов) сопоставляется с name.
// score = max(word_similarity, similarity): word_similarity ловит короткий запрос внутри длинного
// наименования («тонометр» в «Тонометр автоматический …»), similarity — полную близость строки.
// Порог НЕ применяется — всегда возвращаем топ-N (даже слабые кандидаты — для уточняющего вопроса).
const DDL_FUNCTION = `
create or replace function find_product_matches(q text, match_limit int default 5)
returns table(ref_key text, name text, score real)
language sql
stable
as $fn$
  with params as (
    select lower(regexp_replace(btrim(q), '\\s+', ' ', 'g')) as nq,
           greatest(coalesce(match_limit, 5), 1)            as lim
  )
  select p.ref_key,
         p.name,
         greatest(
           word_similarity(params.nq, lower(p.name)),
           similarity(params.nq, lower(p.name))
         )::real as score
  from products p, params
  where params.nq <> ''
  order by score desc, p.name asc
  limit (select lim from params);
$fn$;
`;

const SSL = { rejectUnauthorized: false } as const;

/** Кандидаты подключения к БД (по очереди до первого успешного) — та же логика, что в applyProductsTable.ts. */
function buildCandidates(config: ReturnType<typeof loadConfig>): { label: string; cfg: ClientConfig }[] {
  const candidates: { label: string; cfg: ClientConfig }[] = [];

  for (const [label, cs] of [
    ['DATABASE_URL', config.supabase.databaseUrl],
    ['DIRECT_URL', config.supabase.directUrl],
  ] as const) {
    if (cs) candidates.push({ label, cfg: { connectionString: cs, ssl: SSL } });
  }

  const ref = new URL(config.supabase.url).hostname.split('.')[0];
  const password = process.env.SUPABASE_DB_PASSWORD;
  if (ref && password) {
    const known = { shard: 'aws-1', region: 'ap-southeast-1' };
    const shards = ['aws-0', 'aws-1', 'aws-2'];
    const regions = [
      'ap-southeast-1', 'ap-south-1', 'ap-southeast-2', 'ap-northeast-1',
      'eu-central-1', 'eu-north-1', 'eu-west-2', 'us-east-1',
    ];
    const combos: { shard: string; region: string }[] = [known];
    for (const shard of shards) for (const region of regions) combos.push({ shard, region });
    for (const { shard, region } of combos) {
      for (const port of [6543, 5432]) {
        candidates.push({
          label: `pooler ${shard}-${region}:${port}`,
          cfg: {
            host: `${shard}-${region}.pooler.supabase.com`,
            port,
            user: `postgres.${ref}`,
            password,
            database: 'postgres',
            ssl: SSL,
            connectionTimeoutMillis: 6000,
          },
        });
      }
    }
  }
  return candidates;
}

async function apply(client: Client): Promise<Record<string, unknown>> {
  await client.query(DDL_EXTENSION);
  await client.query(DDL_INDEX);
  await client.query(DDL_FUNCTION);
  await client.query(`notify pgrst, 'reload schema';`); // PostgREST подхватит новую RPC

  const ext = await client.query(`select 1 from pg_extension where extname = 'pg_trgm';`);
  const idx = await client.query(`select 1 from pg_indexes where indexname = 'products_name_trgm_idx';`);
  const fn = await client.query(`select 1 from pg_proc where proname = 'find_product_matches';`);
  const cnt = await client.query(`select count(*)::int as n from products;`);
  const sample = await client.query(`select ref_key, name, code from products order by name asc limit 3;`);

  return {
    pg_trgm: ext.rowCount === 1,
    trgm_index: idx.rowCount === 1,
    find_product_matches: fn.rowCount === 1,
    products_rows: cnt.rows[0]?.n ?? 0,
    sample: sample.rows,
  };
}

async function main(): Promise<void> {
  const config = loadConfig();
  const candidates = buildCandidates(config);
  if (candidates.length === 0) throw new Error('Нет ни одной строки подключения к БД');

  let lastError: unknown;
  for (const { label, cfg } of candidates) {
    const client = new Client(cfg);
    try {
      await client.connect();
      const report = await apply(client);
      console.log('SEARCH_DDL ' + JSON.stringify({ ok: true, via: label, ...report }, null, 2));
      await client.end();
      return;
    } catch (error) {
      lastError = error;
      console.error(`[${label}] не удалось:`, error instanceof Error ? error.message : error);
      await client.end().catch(() => {});
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Все кандидаты подключения исчерпаны');
}

main().catch((error: unknown) => {
  console.error('applyProductsSearch: ошибка —', error instanceof Error ? error.message : error);
  process.exit(1);
});
