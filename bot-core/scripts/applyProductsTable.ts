// ПРОМТ 1 — одноразовое применение DDL таблицы products к живой БД Supabase через DATABASE_URL.
// Запуск: npm run db:products  (из каталога bot-core). Идемпотентно (create table if not exists).
// НЕ часть рантайма бота: операционный скрипт, использует pg только здесь.

import { Client, type ClientConfig } from 'pg';

import { loadConfig } from '../src/config/env.js';

const DDL = `
create table if not exists products (
  ref_key    text primary key,
  name       text not null,
  code       text,
  updated_at timestamptz not null default now()
);
`;

const SSL = { rejectUnauthorized: false } as const;

/** Кандидаты подключения к БД (по очереди до первого успешного). */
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
  // ref берём из SUPABASE_URL (https://<ref>.supabase.co), пароль — SUPABASE_DB_PASSWORD.
  const ref = new URL(config.supabase.url).hostname.split('.')[0];
  const password = process.env.SUPABASE_DB_PASSWORD;
  if (ref && password) {
    // Для ЭТОГО проекта подтверждён шард/регион aws-1-ap-southeast-1 (Singapore) — ставим первым;
    // остальные оставлены как фолбэк на случай миграции проекта в другой регион/шард.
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
      await client.query(DDL);
      await client.query(`notify pgrst, 'reload schema';`); // PostgREST подхватит новую таблицу
      const { rows } = await client.query(`select to_regclass('public.products') as tbl;`);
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
  console.error('DDL products: ошибка —', error instanceof Error ? error.message : error);
  process.exit(1);
});
