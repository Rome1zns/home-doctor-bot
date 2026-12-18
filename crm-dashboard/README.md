# crm-dashboard — CRM для «Домашний Доктор»

Дашборд для владелицы бизнеса и менеджера на **Next.js (App Router)**, деплой на **Vercel**.
Читает данные из **Supabase** (та же база, что у бота) и умеет включать/выключать бота по
диалогу через защищённый admin-эндпоинт ядра.

Назначение — TZ §16, ARCHITECTURE §3.8.

## Что показывает

- **Обзор** (`/`): обращений сегодня + динамика к вчера, обращений за 7 дней, конверсия в
  продажу, активные эскалации; график обращений за 14 дней; **продажи по дням** (ручной ввод +
  итоги за неделю/месяц); разбивка по **каналам**; последние **эскалации**.
- **Диалоги** (`/conversations`): список всех диалогов (свежие сверху; **эскалации — наверху** с
  красным бейджом «Нужен менеджер»), фильтр по статусу (Все / Нужен менеджер / Ведёт бот / Ведёт
  менеджер / Закрытые), тумблер бота по каждому; сверху — узкая **полоса за сегодня** (обращений /
  дошли до заказа / конверсия). Клик по строке открывает карточку. Список обновляется в реальном
  времени.
- **Карточка диалога** (`/conversations/[id]`): шапка (имя / телефон / город / канал / статус),
  **вся переписка** (клиент / бот / менеджер; для голоса/фото/стикера/GIF — подпись типа без
  проигрывания), тумблер бота, **поле ответа менеджера** (Cmd/Ctrl+Enter) и кнопка
  **«Закрыть диалог»**. Новые сообщения подгружаются в реальном времени.

Производный статус диалога вычисляется из нормализованной схемы (см. `deriveStatus` в
[`src/lib/aggregate.ts`](src/lib/aggregate.ts)): `escalated` (есть активная эскалация) >
`closed` > `manager` (`bot_enabled=false`) > `bot`. «Дошёл до заказа» = заказ `handed_off`
или событие `sale_confirmed`.

## Как читаются метрики

Источник — таблицы `conversations`, `events`, `escalations`, `sales_daily` (схема —
[`../bot-core/src/db/schema.sql`](../bot-core/src/db/schema.sql)). Окно — 30 дней.

- **Обращения** — строки `conversations` (по `created_at`, в часовом поясе `CRM_TIMEZONE`).
- **Конверсия в продажу** (KPI-карточка) — по `events.type`: `sale_confirmed / conversation_started`
  (число уникальных диалогов). _Воронка по промежуточным этапам бота убрана — бизнес смотрит
  реальные продажи._
- **Продажи по дням** — таблица `sales_daily` (ручной ввод консультантом/владельцем): количество +
  сумма (₸) по дням, итоги за неделю (последние 7 дней) и за текущий месяц. Запись/правка — форма
  на `/` → `POST /api/sales` (upsert по `(consultant_id, date)`, одна запись на день; повторный
  ввод за дату перезаписывает). Бот продажи не отслеживает — поэтому ручной ввод.
- **Каналы** — `conversations.channel` + атрибуция `sale_confirmed` к каналу диалога.
- **Эскалации** — `escalations` (активная = `resolved_at IS NULL`).

Агрегация — чистые функции в [`src/lib/aggregate.ts`](src/lib/aggregate.ts); реальные и демо-данные
идут через одну и ту же логику. Если Supabase не настроен (или чтение упало) — рендерятся
детерминированные **демо-данные** ([`src/lib/mock.ts`](src/lib/mock.ts)), баннер сверху это
показывает.

## Вход

Простой логин по `CRM_ADMIN_EMAIL` / `CRM_ADMIN_PASSWORD`. После входа ставится подписанная
httpOnly-cookie (HMAC, `CRM_SESSION_SECRET`). Все роуты, кроме `/login`, закрыты
[`middleware`](src/middleware.ts) (Edge). Пароль/секрет в браузер не передаются.

## Команды управления (control-plane ядра)

Все мутации идут через **свои серверные роуты** CRM, которые держат `ADMIN_API_KEY` на сервере и
форвардят на admin-эндпоинты ядра (ключ в браузер не уходит). Контракты —
[`../bot-core/src/admin/server.ts`](../bot-core/src/admin/server.ts):

```
POST {CORE_ADMIN_URL}/admin/conversations/:id/bot     body { "enabled": bool } # вкл/выкл бота
POST {CORE_ADMIN_URL}/admin/conversations/:id/reply   body { "text": string }  # ответ менеджера
POST {CORE_ADMIN_URL}/admin/conversations/:id/close                            # закрыть диалог
headers: { x-admin-key: <ADMIN_API_KEY> }
```

- **Ответ менеджера** идёт через ядро намеренно: только ядро держит соединение с каналом
  (Baileys/Cloud), доставляет текст клиенту и пишет `messages(sender=manager)`. Сырая вставка из
  CRM сохранила бы строку, но не доставила бы сообщение.
- **Закрытие** ставит `status='closed'` и снимает активную эскалацию (на стороне ядра).

## Realtime (Supabase) и провижининг

Обновления без перезагрузки сделаны **серверным SSE-мостом**: серверный роут на service-role
подписывается на Supabase Realtime (`postgres_changes`) и стримит события в браузер за
cookie-защитой — ключ Supabase в браузер не уходит (никакого `NEXT_PUBLIC_`). Клиент
([`useStreamRefresh`](src/components/useStreamRefresh.ts)) на каждое событие и на (пере)подключение
делает снапшот (`router.refresh()`), при ошибках уходит в поллинг. Маршруты:
[`/api/conversations/[id]/stream`](src/app/api/conversations/[id]/stream/route.ts) (переписка),
[`/api/stream/conversations`](src/app/api/stream/conversations/route.ts) (список).

> **Однократно** в Supabase нужно включить Realtime для таблиц (иначе события не приходят).
> `schema.sql` ядра заморожен, поэтому выполняется отдельно в SQL-редакторе Supabase:
>
> ```sql
> alter publication supabase_realtime add table messages;
> alter publication supabase_realtime add table conversations;
> alter publication supabase_realtime add table escalations;
> alter table conversations replica identity full; -- старые значения в UPDATE-payload
> ```
>
> RLS не включаем: схема без RLS, а service-role обходит RLS — серверный мост работает.
> На Vercel долгие соединения ограничены по времени; мост это переживает за счёт авто-reconnect +
> снапшота на каждом подключении (+ поллинг как запас).

## Таблица продаж (провижининг)

Ежедневные продажи вносятся вручную в форму на `/` и пишутся в таблицу `sales_daily`. Миграция
добавлена в [`../bot-core/src/db/schema.sql`](../bot-core/src/db/schema.sql) (аддитивно, идемпотентно);
к живой БД её применяет владелец один раз — например, выполнив блок в SQL-редакторе Supabase:

```sql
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
create index if not exists sales_daily_date_idx on sales_daily (date desc);
```

Без таблицы дашборд работает на демо-данных (баннер «Демо-данные»); ввод вернёт «Не удалось
сохранить»/«Хранилище не настроено», пока БД не настроена и таблица не создана.

## Локальный запуск

```bash
cd crm-dashboard
cp .env.example .env.local      # заполнить значения
npm install --no-workspaces     # ставим изолированно (не трогаем корневой lock)
npm run dev                     # http://localhost:3001 (или 3000, если ядро не запущено)
```

Без заполненного Supabase дашборд работает на демо-данных — удобно для превью.

Проверки: `npm run typecheck`, `npm run lint`, `npm run build`.

## Деплой на Vercel

> **Важно (воспроизводимость сборки):** дашборд ставится изолированно и ведёт **свой**
> `crm-dashboard/package-lock.json`. Его нужно **закоммитить** (`git add crm-dashboard/package-lock.json`).
> Корневой `package-lock.json` монорепо зависимостей дашборда не содержит — при Root Directory =
> `crm-dashboard` Vercel ставит по локальному lock. Без коммита lock-файла деплой
> невоспроизводим.

1. New Project → импорт репозитория, **Root Directory = `crm-dashboard`**.
2. Framework — Next.js (определится сам). Install Command — `npm ci` (использует локальный lock).
3. Environment Variables (см. `.env.example`): `SUPABASE_URL`, `SUPABASE_SECRET_KEY`,
   `CORE_ADMIN_URL`, `ADMIN_API_KEY`, `CRM_ADMIN_EMAIL`, `CRM_ADMIN_PASSWORD`,
   `CRM_SESSION_SECRET`, (опц.) `CRM_TIMEZONE`. Все — **без** `NEXT_PUBLIC_`.
4. Deploy.

> `CORE_ADMIN_URL` должен быть доступен из Vercel (control-plane ядра на VPS, публичный URL/HTTPS),
> иначе кнопка вкл/выкл вернёт «ядро недоступно».

## Границы

CRM только **читает** бизнес-данные и шлёт команду вкл/выкл бота — бизнес-логики бота не
содержит. Модель данных и статусы — единые с ядром (`schema.sql` / `domain/**`, заморожены).
Серверные секреты (`SUPABASE_SECRET_KEY`, `ADMIN_API_KEY`, `CRM_*`) — только на сервере.
