-- OWNER: PROMPT 1 (фундамент) — ЗАМОРОЖЕНО (структура). Не менять в промтах 2–12.
--
-- Схема Supabase (Postgres + pgvector) для ИИ-бота «Домашний Доктор».
-- Источник правды по модели данных: ARCHITECTURE §5. Зеркало TS-сущностей: domain/entities.ts
-- (camelCase ↔ snake_case). Значения CHECK совпадают с domain/enums.ts.
--
-- Применение (один из вариантов):
--   psql "$DATABASE_URL" -f bot-core/src/db/schema.sql
--   supabase db execute --file bot-core/src/db/schema.sql
-- Идемпотентно: безопасно прогонять повторно.

-- ============================================================================
-- Расширения
-- ============================================================================
create extension if not exists vector;       -- pgvector: векторная память (memory_chunks)
create extension if not exists pgcrypto;      -- gen_random_uuid()

-- ============================================================================
-- clients — клиенты (B2C). Данные собирает бот по ходу диалога (TZ §19).
-- ============================================================================
create table if not exists clients (
  id              uuid primary key default gen_random_uuid(),
  channel         text not null check (channel in ('baileys', 'whatsapp_cloud', 'instagram')),
  channel_user_id text not null,
  name            text,
  phone           text,
  city            text,
  created_at      timestamptz not null default now(),
  -- Один клиент на пару (канал, идентификатор в канале).
  unique (channel, channel_user_id)
);

-- ============================================================================
-- conversations — диалоги. bot_enabled=false → бот по диалогу молчит (TZ §11).
-- ============================================================================
create table if not exists conversations (
  id              uuid primary key default gen_random_uuid(),
  client_id       uuid not null references clients (id) on delete cascade,
  channel         text not null check (channel in ('baileys', 'whatsapp_cloud', 'instagram')),
  status          text not null default 'open' check (status in ('open', 'handed_off', 'closed')),
  bot_enabled     boolean not null default true,
  -- Watermark: момент последнего ВКЛЮЧЕНИЯ бота. При повторном включении бот отвечает ТОЛЬКО на
  -- сообщения позже этой метки и НЕ «догоняет» хвост, накопившийся пока был выключен (см.
  -- bot-core/src/core/watermark.ts). NULL = бот никогда явно не переключался → ограничения нет.
  -- MIGRATION: к живой БД применяет владелец:
  --   alter table conversations add column if not exists bot_enabled_at timestamptz;
  -- Откат: alter table conversations drop column if exists bot_enabled_at;
  bot_enabled_at  timestamptz,
  -- Автовключение: момент, когда паузу (bot_enabled=false) снять автоматически. Ставится в ДВУХ
  -- случаях: (1) эскалация — момент передачи консультанту + ESCALATION_REACTIVATE_MS (деф. 24 ч,
  -- EscalationService); (2) вмешательство ЖИВОГО менеджера (ответ через CRM или напрямую из
  -- приложения) — 10:00 следующего дня по MANAGER_TIMEZONE (bot-core/src/core/managerPause.ts).
  -- Снимают паузу гейт входящего и фоновый sweep (bot-core/src/core/reactivation.ts); ручное вкл/выкл
  -- очищает. NULL = автовключение не назначено (пауза бессрочная / бот включён).
  -- MIGRATION: к живой БД — scripts/applyBotReactivateAt.ts:
  --   alter table conversations add column if not exists bot_reactivate_at timestamptz;
  -- Откат: alter table conversations drop column if exists bot_reactivate_at;
  bot_reactivate_at timestamptz,
  created_at      timestamptz not null default now(),
  last_message_at timestamptz not null default now()
);

create index if not exists conversations_client_id_idx on conversations (client_id);
create index if not exists conversations_status_idx on conversations (status);
create index if not exists conversations_last_message_at_idx on conversations (last_message_at desc);
-- Частичный индекс под sweep автовключения: диалогов на паузе единицы — выборка мгновенная.
create index if not exists conversations_bot_reactivate_due_idx
  on conversations (bot_reactivate_at)
  where bot_enabled = false and bot_reactivate_at is not null;

-- ============================================================================
-- messages — сообщения диалога (краткосрочная память + аудит).
-- ============================================================================
create table if not exists messages (
  id              uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references conversations (id) on delete cascade,
  sender          text not null check (sender in ('client', 'bot', 'manager')),
  kind            text not null check (kind in ('text', 'voice', 'sticker', 'gif', 'image')),
  text            text,
  transcript      text,          -- расшифровка голоса (Whisper)
  media_ref       text,          -- ссылка на медиа во внешнем хранилище
  created_at      timestamptz not null default now()
);

create index if not exists messages_conversation_id_created_at_idx
  on messages (conversation_id, created_at);

-- ============================================================================
-- memory_chunks — свёрнутая долговременная память с эмбеддингом (pgvector).
-- Размерность 1536 = text-embedding-3-small. Остатки/цены сюда НЕ кладутся.
-- ============================================================================
create table if not exists memory_chunks (
  id              uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references conversations (id) on delete cascade,
  summary         text not null,
  embedding       vector(1536),
  created_at      timestamptz not null default now()
);

create index if not exists memory_chunks_conversation_id_idx on memory_chunks (conversation_id);
create index if not exists memory_chunks_embedding_idx
  on memory_chunks using hnsw (embedding vector_cosine_ops);
-- ОДНА сводка на границу свёртки: created_at чанка = created_at последнего свёрнутого сообщения
-- (services/memory.ts), а следующий раунд стартует строго ПОСЛЕ границы (gt watermark) → каждый
-- чанк диалога имеет уникальный created_at. UNIQUE — DB-backstop от двойной свёртки между
-- инстансами bot-core (in-process гонку уже снимает in-flight guard). Вставка best-effort: дубль
-- (23505) проглатывается try/catch в append (сообщение уже сохранено).
-- MIGRATION: к ЖИВОЙ БД Supabase этот индекс НЕ применяется автоматически — владелец накатывает
-- его при деплое. Если в базе уже есть дубли (conversation_id, created_at) — сначала схлопнуть:
--   with ranked as (
--     select id, row_number() over (
--       partition by conversation_id, created_at order by id) as rn
--     from memory_chunks)
--   delete from memory_chunks m using ranked r where m.id = r.id and r.rn > 1;
--   create unique index concurrently if not exists memory_chunks_conv_created_uq
--     on memory_chunks (conversation_id, created_at);
create unique index if not exists memory_chunks_conv_created_uq
  on memory_chunks (conversation_id, created_at);

-- ============================================================================
-- orders — заказы. На выходе формируется сводка для менеджера (TZ §9).
-- ============================================================================
create table if not exists orders (
  id              uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references conversations (id) on delete cascade,
  client_id       uuid not null references clients (id) on delete cascade,
  status          text not null default 'draft' check (status in ('draft', 'handed_off')),
  total           bigint not null default 0,   -- сумма в тенге (целое)
  created_at      timestamptz not null default now()
);

create index if not exists orders_conversation_id_idx on orders (conversation_id);
create index if not exists orders_client_id_idx on orders (client_id);
-- УНИКАЛЬНОСТЬ активного черновика на диалог: не более одного draft-заказа.
-- Делает getOrCreateDraft идемпотентным на уровне БД; гонку двух одновременных insert (например,
-- два cart_add из одного хода модели на разных инстансах bot-core) ловим по 23505 в
-- services/cart.ts (converge к существующему draft). В одном процессе гонку уже снимает мьютекс.
-- MIGRATION: к ЖИВОЙ БД Supabase этот индекс НЕ применяется автоматически — владелец накатывает
-- его при деплое. Если у диалога уже есть несколько draft, сначала схлопнуть дубли:
--   with ranked as (
--     select id, row_number() over (
--       partition by conversation_id order by created_at desc) as rn
--     from orders where status = 'draft')
--   update orders o set status = 'handed_off'
--   from ranked r where o.id = r.id and r.rn > 1;
--   create unique index concurrently if not exists orders_draft_uq
--     on orders (conversation_id) where status = 'draft';
create unique index if not exists orders_draft_uq
  on orders (conversation_id) where status = 'draft';

-- ============================================================================
-- order_items — позиции заказа.
-- ============================================================================
create table if not exists order_items (
  id          uuid primary key default gen_random_uuid(),
  order_id    uuid not null references orders (id) on delete cascade,
  product_ref text not null,                   -- id/артикул в 1С
  name        text not null,
  qty         integer not null check (qty > 0),
  params_json jsonb,                            -- уточнённые параметры (размер и т.п.)
  price       bigint not null default 0         -- цена за единицу в тенге
);

create index if not exists order_items_order_id_idx on order_items (order_id);

-- ============================================================================
-- escalations — эскалации менеджеру (TZ §11).
-- ============================================================================
create table if not exists escalations (
  id                  uuid primary key default gen_random_uuid(),
  conversation_id     uuid not null references conversations (id) on delete cascade,
  reason              text not null
    check (reason in ('checkout', 'real_photo', 'aggression', 'out_of_scope', 'manual')),
  manager_notified_at timestamptz,
  resolved_at         timestamptz,
  created_at          timestamptz not null default now()
);

create index if not exists escalations_conversation_id_idx on escalations (conversation_id);
-- УНИКАЛЬНОСТЬ активной (неразрешённой) эскалации на диалог: не более одной открытой строки.
-- Делает escalate() идемпотентным на уровне БД; гонку двух одновременных insert ловим по
-- ошибке 23505 в services/escalation.ts (converge к существующей активной).
create unique index if not exists escalations_active_uq
  on escalations (conversation_id) where resolved_at is null;
-- MIGRATION (существующая БД, где индекс был НЕ уникальным): сначала закрыть дубли активных
-- эскалаций, затем создать индекс без долгой блокировки таблицы:
--   with ranked as (
--     select id, row_number() over (
--       partition by conversation_id order by created_at desc) as rn
--     from escalations where resolved_at is null)
--   update escalations e set resolved_at = now()
--   from ranked r where e.id = r.id and r.rn > 1;
--   drop index if exists escalations_active_idx;
--   create unique index concurrently if not exists escalations_active_uq
--     on escalations (conversation_id) where resolved_at is null;

-- ============================================================================
-- events — воронка для CRM-аналитики (ARCHITECTURE §5).
-- ============================================================================
create table if not exists events (
  id              uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references conversations (id) on delete cascade,
  -- Без CHECK намеренно: воронка расширяема. На уровне TS тип сужается до EventType (enums.ts),
  -- поэтому через типизированный порт logEvent пишутся только известные значения.
  type            text not null,
  payload_json    jsonb,
  created_at      timestamptz not null default now()
);

create index if not exists events_conversation_id_created_at_idx
  on events (conversation_id, created_at);
-- Срез по типу события для дашборда (конверсия, «дошёл до продажи»).
create index if not exists events_type_created_at_idx on events (type, created_at);

-- ============================================================================
-- BROADCAST MODULE (рассылки) — АДДИТИВНАЯ МИГРАЦИЯ (новые таблицы).
-- MIGRATION: к живой БД применяет владелец вместе со схемой (идемпотентно,
-- create ... if not exists; к существующей базе НЕ применялась). Откат:
--   drop table if exists broadcast_schedules, broadcast_recipients, broadcast_campaigns;
-- Префикс broadcast_ — группировка в общей БД. Владение данными: состояние доставки/
-- прочтения живёт ЗДЕСЬ (не в LightRAG/памяти). Комплаенс Instagram (окно 24ч / opt-in)
-- проверяется в коде (services/broadcast); здесь — только состояние кампаний/получателей.
-- ============================================================================

-- broadcast_campaigns — рассылка (шаблон + управление). type: разовая/повторяющаяся.
create table if not exists broadcast_campaigns (
  id                    uuid primary key default gen_random_uuid(),
  name                  text not null,
  channel               text not null default 'instagram'
                          check (channel in ('baileys', 'whatsapp_cloud', 'instagram')),
  language              text check (language in ('ru', 'kz')),
  body                  text not null,                 -- текст сообщения
  image_url             text,                          -- изображение (опц.)
  link_url              text,                          -- ссылка (опц.)
  type                  text not null default 'one_time'
                          check (type in ('one_time', 'recurring')),
  status                text not null default 'draft'
                          check (status in ('draft', 'scheduled', 'sending', 'paused',
                                            'completed', 'cancelled', 'failed')),
  audience_filter       jsonb,                         -- {windowHours?, requireName?, cities?[]}
  scheduled_at          timestamptz,                   -- дата+время запуска (разовая)
  -- Пауза между отправками, сек (безопасность; имитация естественного темпа). ≥60.
  send_interval_seconds integer not null default 180 check (send_interval_seconds >= 60),
  started_at            timestamptz,
  completed_at          timestamptz,
  created_by            text,                          -- email из CRM
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now()
);

create index if not exists broadcast_campaigns_status_idx
  on broadcast_campaigns (status, scheduled_at);
create index if not exists broadcast_campaigns_channel_created_at_idx
  on broadcast_campaigns (channel, created_at desc);

-- broadcast_recipients — получатель рассылки + состояние доставки (state machine).
create table if not exists broadcast_recipients (
  id                 uuid primary key default gen_random_uuid(),
  campaign_id        uuid not null references broadcast_campaigns (id) on delete cascade,
  client_id          uuid not null references clients (id) on delete cascade,
  conversation_id    uuid not null references conversations (id) on delete cascade,
  status             text not null default 'queued'
                       check (status in ('queued', 'sending', 'sent', 'read',
                                         'responded', 'failed', 'skipped')),
  error              text,
  channel_message_id text,                             -- id сообщения в канале (webhook matching)
  queued_at          timestamptz not null default now(),
  sent_at            timestamptz,
  read_at            timestamptz,
  responded_at       timestamptz,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);

-- Один получатель на кампанию (защита от двойной отправки).
create unique index if not exists broadcast_recipients_campaign_client_uq
  on broadcast_recipients (campaign_id, client_id);
create index if not exists broadcast_recipients_campaign_status_idx
  on broadcast_recipients (campaign_id, status);
create index if not exists broadcast_recipients_client_id_idx
  on broadcast_recipients (client_id);

-- broadcast_schedules — расписание повторяющихся рассылок (type='recurring').
create table if not exists broadcast_schedules (
  id           uuid primary key default gen_random_uuid(),
  campaign_id  uuid not null references broadcast_campaigns (id) on delete cascade,
  frequency    text not null check (frequency in ('daily', 'weekly', 'monthly', 'once')),
  time_of_day  text,                                   -- 'HH:MM' в timezone
  day_of_week  integer check (day_of_week between 0 and 6),    -- для weekly (0=вс)
  day_of_month integer check (day_of_month between 1 and 31),  -- для monthly
  timezone     text not null default 'Asia/Almaty',
  enabled      boolean not null default true,
  next_run_at  timestamptz,
  last_run_at  timestamptz,
  runs_count   integer not null default 0,
  max_runs     integer,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

create index if not exists broadcast_schedules_enabled_next_run_idx
  on broadcast_schedules (enabled, next_run_at) where enabled = true;

-- ============================================================================
-- SALES DAILY (ежедневная фиксация продаж) — АДДИТИВНАЯ МИГРАЦИЯ (новая таблица).
-- Продажи бот отследить не может — их вносит консультант/владелец вручную в веб-CRM
-- (дашборд читает/пишет напрямую). Здесь живёт состояние: одна запись на (консультант, дата).
-- MIGRATION: к живой БД применяет владелец (идемпотентно, create ... if not exists;
-- к существующей базе НЕ применялась). Откат: drop table if exists sales_daily;
-- consultant_id — TEXT с default 'default' (один консультант сейчас; задел под несколько).
-- ============================================================================
create table if not exists sales_daily (
  id            uuid primary key default gen_random_uuid(),
  consultant_id text not null default 'default',
  date          date not null,
  sales_count   integer not null check (sales_count >= 0),
  amount_tenge  bigint check (amount_tenge >= 0),   -- сумма в тенге, nullable (если без суммы)
  channel       text not null default 'whatsapp',
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (consultant_id, date)                       -- одна запись на консультанта в день (upsert)
);

create index if not exists sales_daily_date_idx on sales_daily (date desc);

-- ============================================================================
-- RPC recover_orphaned_conversations — кандидаты cron-бэкстопа Cloudflare Worker.
-- Возвращает РОВНО один ряд на диалог, чьё ПОСЛЕДНЕЕ сообщение — неотвеченный клиентский хвост
-- старше окна агрегации, диалог НЕ закрыт и бот включён. Заменяет прежнюю выборку newest-100
-- (cf-worker/src/index.ts), которая под нагрузкой «хоронила» старые осиротевшие диалоги (top-100
-- глобально) и могла воскрешать закрытые треды. Worker предпочитает RPC, при его отсутствии —
-- фолбэк на старую выборку (работает до применения этой миграции).
-- MIGRATION: к живой БД применяет владелец (create or replace — идемпотентно; к существующей базе
-- НЕ применялась). Откат: drop function if exists recover_orphaned_conversations(timestamptz);
-- ============================================================================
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
    -- Watermark включения: НЕ воскрешаем хвост, чьё последнее клиентское сообщение пришло до
    -- повторного включения бота (иначе бот «догнал» бы накопившиеся при выключении сообщения).
    and (c.bot_enabled_at is null or last.created_at > c.bot_enabled_at);
$$;

-- ============================================================================
-- products — зеркало справочника номенклатуры 1С (Catalog_Номенклатура). Бот ищет товар по своей
-- копии каталога; источник — read-only выгрузка из 1С (services/catalog/syncProducts.ts), upsert
-- по ref_key. ВНИМАНИЕ: остаток/цена сюда НЕ кладутся — это real-time данные 1С (CLAUDE.md, TZ §8.5).
-- MIGRATION (ПРОМТ 1): применено к живой БД через DATABASE_URL. Откат: drop table if exists products;
-- ============================================================================
create table if not exists products (
  ref_key    text primary key,                        -- Ref_Key (GUID номенклатуры в 1С)
  name       text not null,                            -- Description (наименование)
  code       text,                                     -- Code (артикул), может отсутствовать
  updated_at timestamptz not null default now()        -- момент последней синхронизации записи
);

-- ============================================================================
-- active_consultant — «активный консультант» для эскалации (singleton: ровно одна строка id=true).
-- Источник истины номера, на который бот передаёт клиента. Редактируется из веб-CRM
-- (crm-dashboard /settings → api/consultant, upsert по service-role); бот читает её в
-- services/escalation.ts на КАЖДОЙ передаче → смена номера применяется без рестарта.
-- Fallback: при пустой таблице/ошибке бот берёт env MANAGER_WHATSAPP.
-- MIGRATION: к живой БД применяет владелец (scripts/applyActiveConsultant.ts, create ... if not
-- exists — идемпотентно). Откат: drop table if exists active_consultant;
-- ============================================================================
create table if not exists active_consultant (
  id         boolean primary key default true,         -- singleton-guard: всегда true (одна строка)
  name       text,                                      -- имя консультанта (для отображения в CRM)
  phone      text not null,                             -- номер WhatsApp (цифры, формат 7XXXXXXXXXX)
  updated_at timestamptz not null default now(),
  constraint active_consultant_singleton check (id)
);
