// ПРОМТ (CRM «Продажи по дням») — одноразовое применение DDL таблицы sales_daily к живой БД
// Supabase через DATABASE_URL/pooler. Запуск: npx tsx scripts/applySalesDaily.ts (из каталога bot-core).
// Аддитивно и идемпотентно (create table/index if not exists). Замороженные таблицы schema.sql НЕ
// трогаются: ни DROP, ни ALTER существующих объектов. Откат: drop table if exists sales_daily;
// НЕ часть рантайма бота: операционный скрипт, pg используется только здесь.

import { Client, type ClientConfig } from 'pg';

import { loadConfig } from '../src/config/env.js';

// Один-в-один с bot-core/src/db/schema.sql (sales_daily): одна запись на консультанта+дату (upsert).
const DDL_TABLE = `
create table if not exists sales_daily (
  id            uuid primary key default gen_random_uuid(),
  consultant_id text not null default 'default',
  date          date not null,
  sales_count   integer not null check (sales_count >= 0),
  amount_tenge  bigint check (amount_tenge >= 0),
  channel       text not null default 'whatsapp',
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (consultant_id, date)
);
`;

const DDL_INDEX = `create index if not exists sales_daily_date_idx on sales_daily (date desc);`;

const SSL = { rejectUnauthorized: false } as const;

/** Кандидаты подключения к БД (по очереди до первого успешного). Зеркалит applyProductsTable.ts. */
function buildCandidates(config: ReturnType<typeof loadConfig>): { label: string; cfg: ClientConfig }[] {
  const candidates: { label: string; cfg: ClientConfig }[] = [];

  // 1) Прямые строки из .env (часто IPv6-only direct-хост → могут не резолвиться).
  for (const [label, cs] of [
    ['DATABASE_URL', config.supabase.databaseUrl],
    ['DIRECT_URL', config.supabase.directUrl],
  ] as const) {
    if (cs) candidates.push({ label, cfg: { connectionString: cs, ssl: SSL } });
  }

  // 2) Pooler (IPv4): host=aws-0-<region>.pooler.supabase.com, user=postgres.<ref>, db-пароль из env.
  const ref = new URL(config.supabase.url).hostname.split('.')[0];
  const password = process.env.SUPABASE_DB_PASSWORD;
  if (ref && password) {
    // Для ЭТОГО проекта подтверждён шард/регион aws-1-ap-southeast-1 (Singapore) — ставим первым.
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

async function main(): Promise<void> {
  const config = loadConfig();
  const candidates = buildCandidates(config);
  if (candidates.length === 0) throw new Error('Нет ни одной строки подключения к БД');

  let lastError: unknown;
  for (const { label, cfg } of candidates) {
    const client = new Client(cfg);
    try {
      await client.connect();
      await client.query(DDL_TABLE);
      await client.query(DDL_INDEX);
      await client.query(`notify pgrst, 'reload schema';`); // PostgREST подхватит новую таблицу
      const { rows } = await client.query(`select to_regclass('public.sales_daily') as tbl;`);
      console.log(JSON.stringify({ ok: true, via: label, table: rows[0]?.tbl }));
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
  console.error('DDL sales_daily: ошибка —', error instanceof Error ? error.message : error);
  process.exit(1);
});
