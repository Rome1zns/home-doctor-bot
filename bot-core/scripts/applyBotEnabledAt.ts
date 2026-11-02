// ВКЛ/ВЫКЛ-watermark — одноразовое применение DDL к живой БД Supabase через DATABASE_URL/pooler.
// Запуск: npx tsx scripts/applyBotEnabledAt.ts (из каталога bot-core).
// Аддитивно и идемпотентно: add column if not exists + create or replace function. Замороженные
// объекты schema.sql НЕ трогаются (никаких DROP/ALTER существующих столбцов). Зеркалит
// applySalesDaily.ts (тот же выбор кандидатов подключения). НЕ часть рантайма бота: операционный
// скрипт, pg только здесь.
// Откат: alter table conversations drop column if exists bot_enabled_at;  (RPC вернётся при повторном
// применении прежней версии schema.sql).

import { Client, type ClientConfig } from 'pg';

import { loadConfig } from '../src/config/env.js';

// 1) Колонка-watermark момента включения бота (см. bot-core/src/db/schema.sql conversations).
const DDL_COLUMN = `
alter table conversations add column if not exists bot_enabled_at timestamptz;
`;

// 2) RPC cron-бэкстопа: НЕ воскрешать хвост, чьё последнее клиентское сообщение пришло до повторного
//    включения бота (один-в-один с schema.sql).
const DDL_RPC = `
create or replace function recover_orphaned_conversations(cutoff timestamptz)
returns table (conversation_id uuid)
language sql stable as $$
  select c.id
  from conversations c
  join lateral (
    select m.sender, m.created_at
    from messages m
    where m.conversation_id = c.id
    order by m.created_at desc
    limit 1
  ) last on true
  where c.status <> 'closed'
    and c.bot_enabled = true
    and last.sender = 'client'
    and last.created_at <= cutoff
    and (c.bot_enabled_at is null or last.created_at > c.bot_enabled_at);
$$;
`;

const SSL = { rejectUnauthorized: false } as const;

/** Кандидаты подключения к БД (по очереди до первого успешного). Зеркалит applySalesDaily.ts. */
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
      await client.query(DDL_RPC);
      await client.query(`notify pgrst, 'reload schema';`); // PostgREST подхватит новый столбец
      const { rows } = await client.query(
        `select column_name from information_schema.columns
         where table_name = 'conversations' and column_name = 'bot_enabled_at';`,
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
  console.error('DDL bot_enabled_at: ошибка —', error instanceof Error ? error.message : error);
  process.exit(1);
});
