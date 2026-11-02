// Автовключение бота после эскалации — одноразовое применение DDL к живой БД Supabase через
// DATABASE_URL/pooler. Запуск: npx tsx scripts/applyBotReactivateAt.ts (из каталога bot-core),
// ОБЯЗАТЕЛЬНО ДО деплоя кода: ConversationService.setBotEnabled пишет bot_reactivate_at на каждом
// переключении — без колонки любой вкл/выкл упадёт.
// Аддитивно и идемпотентно: add column if not exists + create index if not exists. Замороженные
// объекты schema.sql НЕ трогаются. Зеркалит applyBotEnabledAt.ts (тот же выбор кандидатов
// подключения). НЕ часть рантайма бота: операционный скрипт, pg только здесь.
// Откат: drop index if exists conversations_bot_reactivate_due_idx;
//        alter table conversations drop column if exists bot_reactivate_at;

import { Client, type ClientConfig } from 'pg';

import { loadConfig } from '../src/config/env.js';

// 1) Колонка момента автовключения (см. bot-core/src/db/schema.sql conversations и
//    bot-core/src/core/reactivation.ts).
const DDL_COLUMN = `
alter table conversations add column if not exists bot_reactivate_at timestamptz;
`;

// 2) Частичный индекс под фоновый sweep (bot_enabled=false and bot_reactivate_at <= now()).
const DDL_INDEX = `
create index if not exists conversations_bot_reactivate_due_idx
  on conversations (bot_reactivate_at)
  where bot_enabled = false and bot_reactivate_at is not null;
`;

const SSL = { rejectUnauthorized: false } as const;

/** Кандидаты подключения к БД (по очереди до первого успешного). Зеркалит applyBotEnabledAt.ts. */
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

async function main(): Promise<void> {
  const config = loadConfig();
  const candidates = buildCandidates(config);
  if (candidates.length === 0) throw new Error('Нет ни одной строки подключения к БД');

  let lastError: unknown;
  for (const { label, cfg } of candidates) {
    const client = new Client(cfg);
    try {
      await client.connect();
      await client.query(DDL_COLUMN);
      await client.query(DDL_INDEX);
      await client.query(`notify pgrst, 'reload schema';`); // PostgREST подхватит новый столбец
      const { rows } = await client.query(
        `select column_name from information_schema.columns
         where table_name = 'conversations' and column_name = 'bot_reactivate_at';`,
      );
      console.log(JSON.stringify({ ok: true, via: label, column: rows[0]?.column_name ?? null }));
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
  console.error('DDL bot_reactivate_at: ошибка —', error instanceof Error ? error.message : error);
  process.exit(1);
});
