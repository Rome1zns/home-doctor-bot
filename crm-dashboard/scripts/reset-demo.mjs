#!/usr/bin/env node
// Одноразовое (переиспользуемое) обнуление CRM под демо: чистит диалоговые/транзакционные данные
// в Supabase, оставляя каталог (products), конфиг консультанта (active_consultant), секреты, KB.
//
// Безопасность:
//   • Без флага --confirm — DRY-RUN: только бэкап + подсчёт строк, НИЧЕГО не удаляется.
//   • С --confirm — сперва JSON-бэкап всех затрагиваемых таблиц, затем удаление в FK-безопасном
//     порядке (дети → родители). Идемпотентно: повторный запуск на пустой базе безвреден.
//
// Запуск (из корня репо или из crm-dashboard):
//   node crm-dashboard/scripts/reset-demo.mjs            # dry-run + бэкап
//   node crm-dashboard/scripts/reset-demo.mjs --confirm  # реальная очистка (после бэкапа)
//
// Креды берутся из process.env (SUPABASE_URL + SUPABASE_SECRET_KEY|SUPABASE_SERVICE_ROLE_KEY),
// либо из первого найденного .env-файла: crm-dashboard/.env.local, <repo>/.env, bot-core/.env.

import { createClient } from '@supabase/supabase-js';
import { readFileSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..', '..'); // crm-dashboard/scripts → repo root
const CONFIRM = process.argv.includes('--confirm');

// ── Порядок удаления: дети → родители (FK-safe). Каждая таблица удаляется условием по PK
//    (PostgREST запрещает DELETE без фильтра; `<pk> is not null` истинно для всех строк).
//    optional:true — таблицы, которых может не быть в этой БД (рассылки/дедуп IG): пропускаем тихо.
const DELETE_ORDER = [
  { table: 'order_items', pk: 'id' },
  { table: 'broadcast_recipients', pk: 'id', optional: true },
  { table: 'broadcast_schedules', pk: 'id', optional: true },
  { table: 'broadcast_campaigns', pk: 'id', optional: true },
  { table: 'orders', pk: 'id' },
  { table: 'events', pk: 'id' },
  { table: 'escalations', pk: 'id' },
  { table: 'memory_chunks', pk: 'id' },
  { table: 'messages', pk: 'id' },
  { table: 'conversations', pk: 'id' },
  { table: 'clients', pk: 'id' },
  { table: 'instagram_seen_mids', pk: 'mid', optional: true },
  { table: 'sales_daily', pk: 'id' },
];

// Таблицы, которые НИКОГДА не трогаем (каталог/конфиг/секреты/KB).
const KEEP = ['products', 'active_consultant'];

function loadEnv() {
  let url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  let key =
    process.env.SUPABASE_SECRET_KEY ||
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_PUBLISHABLE_KEY;
  if (url && key) return { url, key };

  const candidates = [
    resolve(REPO_ROOT, 'crm-dashboard', '.env.local'),
    resolve(REPO_ROOT, '.env'),
    resolve(REPO_ROOT, 'bot-core', '.env'),
  ];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    const text = readFileSync(file, 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (!m) continue;
      const name = m[1];
      let val = m[2].trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!url && (name === 'SUPABASE_URL' || name === 'NEXT_PUBLIC_SUPABASE_URL')) url = val;
      if (
        !key &&
        (name === 'SUPABASE_SECRET_KEY' ||
          name === 'SUPABASE_SERVICE_ROLE_KEY' ||
          name === 'SUPABASE_PUBLISHABLE_KEY')
      )
        key = val;
    }
    if (url && key) return { url, key, source: file };
  }
  return { url, key };
}

function isMissingTableError(error) {
  if (!error) return false;
  const msg = `${error.message || ''} ${error.code || ''} ${error.details || ''}`.toLowerCase();
  return (
    error.code === '42p01' ||
    msg.includes('does not exist') ||
    msg.includes('could not find the table') ||
    msg.includes('not found')
  );
}

async function fetchAll(sb, table) {
  // Пагинация на случай >1000 строк (дефолтный лимит PostgREST).
  const PAGE = 1000;
  const rows = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await sb.from(table).select('*').range(from, from + PAGE - 1);
    if (error) return { rows: null, error };
    rows.push(...(data ?? []));
    if (!data || data.length < PAGE) break;
  }
  return { rows, error: null };
}

async function main() {
  const { url, key, source } = loadEnv();
  if (!url || !key) {
    console.error(
      '✗ Не найдены SUPABASE_URL и SUPABASE_SECRET_KEY (ни в env, ни в .env-файлах). Прерываю.',
    );
    process.exit(1);
  }
  console.log(`Supabase: ${url}  (креды: ${source ? source : 'process.env'})`);
  console.log(CONFIRM ? '⚠️  РЕЖИМ: РЕАЛЬНАЯ ОЧИСТКА (--confirm)\n' : 'РЕЖИМ: DRY-RUN (без --confirm) — только бэкап и подсчёт\n');

  const sb = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });

  // ── 1) Бэкап (всегда, даже в dry-run) ────────────────────────────────────
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  // Бэкап содержит PII (телефоны клиентов) — храним ВНЕ репозитория, чтобы случайно не закоммитить.
  // Переопределяется через DD_RESET_BACKUP_DIR.
  const backupDir = process.env.DD_RESET_BACKUP_DIR || resolve(homedir(), '.dd-crm-backups');
  mkdirSync(backupDir, { recursive: true });
  const backupPath = resolve(backupDir, `backup-${stamp}.json`);
  const backup = {};
  const counts = {};
  let total = 0;

  for (const { table, optional } of DELETE_ORDER) {
    const { rows, error } = await fetchAll(sb, table);
    if (error) {
      if (optional && isMissingTableError(error)) {
        console.log(`  • ${table.padEnd(22)} — нет таблицы, пропуск`);
        continue;
      }
      console.error(`✗ Ошибка чтения ${table}: ${error.message}`);
      process.exit(1);
    }
    backup[table] = rows;
    counts[table] = rows.length;
    total += rows.length;
    console.log(`  • ${table.padEnd(22)} строк: ${rows.length}`);
  }

  writeFileSync(backupPath, JSON.stringify({ takenAt: stamp, counts, data: backup }, null, 2), 'utf8');
  console.log(`\n✓ Бэкап (${total} строк) сохранён: ${backupPath}`);
  console.log(`  Сохранены НЕ тронутыми: ${KEEP.join(', ')}\n`);

  if (!CONFIRM) {
    console.log('DRY-RUN завершён. Для реальной очистки запусти с флагом --confirm.');
    return;
  }

  // ── 2) Удаление в FK-безопасном порядке ──────────────────────────────────
  let deletedTotal = 0;
  for (const { table, pk, optional } of DELETE_ORDER) {
    if (counts[table] === undefined) continue; // optional missing table
    const { count, error } = await sb
      .from(table)
      .delete({ count: 'exact' })
      .not(pk, 'is', null);
    if (error) {
      if (optional && isMissingTableError(error)) {
        console.log(`  • ${table.padEnd(22)} — нет таблицы, пропуск`);
        continue;
      }
      console.error(`✗ Ошибка удаления ${table}: ${error.message}`);
      console.error('  Бэкап на месте — восстановление возможно из', backupPath);
      process.exit(1);
    }
    deletedTotal += count ?? 0;
    console.log(`  • ${table.padEnd(22)} удалено: ${count ?? 0}`);
  }

  console.log(`\n✓ Очистка завершена. Удалено строк: ${deletedTotal}.`);
  console.log('  Метрики дашборда теперь честно нулевые; реальные сообщения снова наполнят CRM.');
}

main().catch((err) => {
  console.error('✗ Непредвиденная ошибка:', err);
  process.exit(1);
});
