// ОДНОРАЗОВОЕ обнуление CRM-данных в живой БД под продакшен (clean slate).
// Удаляет ТЕСТОВЫЕ данные активности: clients (cascade → conversations → messages, memory_chunks,
// orders, order_items, escalations, events, broadcast_recipients), broadcast_campaigns (cascade →
// schedules), sales_daily. НЕ трогает: products (каталог 1С), Baileys/gateway-таблицы, knowledge.
//
// БЕЗОПАСНОСТЬ:
//   • без флага --confirm только печатает counts и выходит (сухой прогон);
//   • перед удалением делает JSON-бэкап всех целевых таблиц в <repo>/tmp/crm-backup-<ts>/;
//   • удаление в ОДНОЙ транзакции (begin/commit, при ошибке rollback);
//   • удаляет только существующие таблицы (to_regclass), отсутствующие — пропускает.
//
// Запуск (из каталога bot-core):
//   сухой прогон: npx tsx scripts/resetCrmData.ts
//   удаление:     npx tsx scripts/resetCrmData.ts --confirm
//
// НЕ часть рантайма бота: операционный скрипт, pg/fs используются только здесь.

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client, type ClientConfig } from 'pg';

import { loadConfig } from '../src/config/env.js';

// Все таблицы, которые бэкапим и по которым печатаем counts (порядок — для читаемости отчёта).
const TARGET_TABLES = [
  'clients',
  'conversations',
  'messages',
  'memory_chunks',
  'orders',
  'order_items',
  'escalations',
  'events',
  'sales_daily',
  'broadcast_campaigns',
  'broadcast_recipients',
  'broadcast_schedules',
] as const;

// Что реально удаляем явно; остальное уходит каскадом (on delete cascade).
//   sales_daily        — без FK, отдельно;
//   broadcast_campaigns— cascade → broadcast_schedules, broadcast_recipients;
//   clients            — cascade → conversations → messages/memory_chunks/orders/order_items/
//                        escalations/events/broadcast_recipients.
const DELETE_ORDER = ['sales_daily', 'broadcast_campaigns', 'clients'] as const;

const SSL = { rejectUnauthorized: false } as const;

/** Кандидаты подключения к БД (по очереди до первого успешного). Зеркалит applyProductsTable.ts. */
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

async function tableExists(client: Client, name: string): Promise<boolean> {
  const { rows } = await client.query('select to_regclass($1) as t', [`public.${name}`]);
  return rows[0]?.t != null;
}

async function rowCount(client: Client, name: string): Promise<number> {
  const { rows } = await client.query(`select count(*)::int as n from ${name}`);
  return rows[0]?.n ?? 0;
}

function timestamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

async function withConnection<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const config = loadConfig();
  const candidates = buildCandidates(config);
  if (candidates.length === 0) throw new Error('Нет ни одной строки подключения к БД');

  let lastError: unknown;
  for (const { label, cfg } of candidates) {
    const client = new Client(cfg);
    try {
      await client.connect();
      try {
        const result = await fn(client);
        await client.end();
        console.log(`(подключение: ${label})`);
        return result;
      } finally {
        // end() уже мог быть вызван; повторный — безвреден через catch ниже
      }
    } catch (error) {
      lastError = error;
      console.error(`[${label}] не удалось:`, error instanceof Error ? error.message : error);
      await client.end().catch(() => {});
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Все кандидаты подключения исчерпаны');
}

async function main(): Promise<void> {
  const confirmed = process.argv.includes('--confirm');

  await withConnection(async (client) => {
    // Какие из целевых таблиц реально существуют.
    const existing: string[] = [];
    for (const t of TARGET_TABLES) {
      if (await tableExists(client, t)) existing.push(t);
    }

    // Counts ДО.
    console.log('\n=== Counts ДО ===');
    const before: Record<string, number> = {};
    for (const t of existing) {
      before[t] = await rowCount(client, t);
      console.log(`  ${t}: ${before[t]}`);
    }
    // Контрольная таблица, которую НЕ трогаем.
    if (await tableExists(client, 'products')) {
      console.log(`  products (НЕ удаляем): ${await rowCount(client, 'products')}`);
    }

    if (!confirmed) {
      console.log('\nСУХОЙ ПРОГОН: ничего не удалено. Для удаления добавьте флаг --confirm.');
      return;
    }

    // Бэкап ДО удаления.
    const here = path.dirname(fileURLToPath(import.meta.url)); // .../bot-core/scripts
    const repoRoot = path.resolve(here, '..', '..');
    const backupDir = path.join(repoRoot, 'tmp', `crm-backup-${timestamp()}`);
    mkdirSync(backupDir, { recursive: true });
    console.log(`\n=== Бэкап → ${backupDir} ===`);
    for (const t of existing) {
      const { rows } = await client.query(`select * from ${t}`);
      writeFileSync(path.join(backupDir, `${t}.json`), JSON.stringify(rows, null, 2), 'utf8');
      console.log(`  ${t}.json (${rows.length} строк)`);
    }

    // Удаление в одной транзакции.
    console.log('\n=== Удаление (транзакция) ===');
    try {
      await client.query('begin');
      for (const t of DELETE_ORDER) {
        if (!existing.includes(t)) continue;
        const res = await client.query(`delete from ${t}`);
        console.log(`  delete from ${t} → ${res.rowCount} строк (+ каскад)`);
      }
      await client.query('commit');
      console.log('  COMMIT ✓');
    } catch (error) {
      await client.query('rollback').catch(() => {});
      console.error('  ROLLBACK — изменения отменены:', error instanceof Error ? error.message : error);
      throw error;
    }

    // Counts ПОСЛЕ.
    console.log('\n=== Counts ПОСЛЕ ===');
    for (const t of existing) {
      console.log(`  ${t}: ${await rowCount(client, t)}`);
    }
    if (await tableExists(client, 'products')) {
      console.log(`  products (НЕ удаляли): ${await rowCount(client, 'products')}`);
    }
    console.log(`\nГотово. Бэкап: ${backupDir}`);
  });
}

main().catch((error: unknown) => {
  console.error('reset CRM: ошибка —', error instanceof Error ? error.message : error);
  process.exit(1);
});
