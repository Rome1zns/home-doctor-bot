# UChat MCP Server

MCP-сервер (Model Context Protocol) поверх REST API платформы **[UChat](https://www.uchat.com.au)**.
Даёт LLM-агентам (Claude Code, Cursor, Antigravity и др.) строго типизированные инструменты для работы
с подписчиками, сообщениями, сценариями (sub flows), тегами и кастомными полями бота.

- Стек: Python 3.11+, `fastmcp` 4.x, `httpx` (async), `pydantic` v2, `python-dotenv`.
- Транспорты: `stdio` (локально) и `http` (streamable HTTP, `/mcp`) / `sse` (`/sse`) для Docker/VPS.
- Все эндпоинты сверены с официальной OpenAPI-спецификацией UChat:
  Swagger UI — https://www.uchat.com.au/api, JSON — https://www.uchat.com.au/default-api-docs/api-docs.json.

---

## 1. Как получить Bearer-токен UChat

1. Войдите в UChat (или в ваш партнёрский white-label домен).
2. На дашборде воркспейса откройте выпадающее меню рядом с аватаром (справа вверху) → вкладка **API Keys**.
3. Задайте имя токена, выберите **воркспейс** и **бота**, отметьте права (permissions) и создайте ключ.
4. Скопируйте токен в `UCHAT_API_TOKEN`.

Права (scopes), указанные в спецификации:

| Scope | Что даёт | Инструменты |
|---|---|---|
| **Manage Flow** | Работа внутри одного бота: подписчики, теги, поля, отправка, sub flows | почти все |
| **Manage Team** | Уровень воркспейса | `list_bots` (`GET /team-flows`), `/team-info` и др. через `uchat_raw_request` |

> Токен привязан к одному боту — все операции с подписчиками/тегами/полями выполняются в этом боте.
> Для партнёров базовый URL: `UCHAT_BASE_URL=https://<ваш-домен>/api`.

---

## 2. Установка

```bash
cd uchat-mcp
python3.11 -m venv .venv            # или: uv venv -p 3.11 .venv
.venv/bin/pip install -r requirements.txt
cp .env.example .env                # и впишите UCHAT_API_TOKEN
```

Запуск:

```bash
# stdio (для локальных клиентов — обычно его запускает сам клиент)
.venv/bin/python server.py

# Streamable HTTP на http://127.0.0.1:8000/mcp
.venv/bin/python server.py --transport http --port 8000

# Legacy SSE на http://127.0.0.1:8000/sse
.venv/bin/python server.py --transport sse --port 8000
```

Health-check (HTTP-режимы): `GET /health` → `{"status":"ok", "token_configured": true, ...}`.

### Переменные окружения

| Переменная | По умолчанию | Описание |
|---|---|---|
| `UCHAT_API_TOKEN` | — | Bearer-токен UChat (обязателен для вызовов API) |
| `UCHAT_BASE_URL` | `https://www.uchat.com.au/api` | Базовый URL API |
| `UCHAT_TIMEOUT` | `30` | Таймаут запроса, сек |
| `UCHAT_MAX_RETRIES` | `3` | Повторы при 429 (и 502/503/504/сетевых ошибках — только для GET) |
| `UCHAT_MAX_RETRY_WAIT` | `30` | Максимальная пауза между повторами, сек |
| `UCHAT_MAX_CONCURRENCY` | `5` | Одновременных запросов к UChat |
| `UCHAT_READ_ONLY` | `false` | `true` — блокировать все не-GET запросы |
| `UCHAT_MAX_RESPONSE_CHARS` | `200000` | Обрезка слишком больших ответов |
| `MCP_TRANSPORT` / `MCP_HOST` / `MCP_PORT` / `MCP_PATH` | `stdio` / `127.0.0.1` / `8000` / авто | Параметры транспорта (CLI-флаги приоритетнее) |
| `MCP_AUTH_TOKEN` | — | Секрет для HTTP-клиентов (`Authorization: Bearer …`). **Обязателен**, если HTTP слушает не loopback |
| `MCP_ALLOWED_HOSTS` | — | Доп. значения `Host` за reverse proxy (через запятую) |
| `LOG_LEVEL` | `INFO` | Логи всегда пишутся в stderr |

---

## 3. Инструменты (Tools)

| Категория | Tool | Эндпоинт UChat |
|---|---|---|
| Аккаунт | `whoami` | `GET /me` |
| Подписчики | `search_subscribers` | `GET /subscribers` · `GET /subscriber/get-info` (по `user_ns`) · `GET /subscriber/get-info-by-user-id` |
| | `get_subscriber` | `GET /subscriber/get-info` / `get-info-by-user-id` |
| | `create_subscriber` | `POST /subscriber/create` |
| | `update_subscriber` | `PUT /subscriber/update` |
| | `get_chat_messages` | `GET /subscriber/chat-messages` |
| | `pause_bot` / `resume_bot` | `POST /subscriber/pause-bot` / `resume-bot` |
| Сообщения и флоу | `send_text_message` | `POST /subscriber/send-text` |
| | `send_content` | `POST /subscriber/send-content` (dynamic content v1: text/image/audio/video/file/delay, кнопки, quick replies, actions) |
| | `send_media` | `POST /subscriber/send-content` (шорткат для одного медиа + подпись) |
| | `send_flow` | `POST /subscriber/send-sub-flow` (по `sub_flow_ns`) / `send-sub-flow-by-flow-name` |
| | `send_main_flow` | `POST /subscriber/send-main-flow` |
| | `list_flows` | `GET /flow/subflows` |
| | `list_bots` | `GET /team-flows` (scope Manage Team) |
| Теги и поля | `list_tags` | `GET /flow/tags` |
| | `list_user_fields` | `GET /flow/user-fields` |
| | `add_tag` / `remove_tag` | `POST /subscriber/add-tag[-by-name]` / `DELETE /subscriber/remove-tag[-by-name]` |
| | `set_user_field` / `clear_user_field` | `PUT /subscriber/set-user-field[-by-name]` / `DELETE /subscriber/clear-user-field[-by-name]` |
| Fallback | `uchat_raw_request` | любой эндпоинт из спецификации |

**Терминология UChat:** `flow_ns` — это **бот** целиком; отдельные сценарии — **sub flows** (`sub_flow_ns`).
Поэтому `send_flow` принимает `sub_flow_ns` или имя сценария `flow_name`.

**Безопасность `uchat_raw_request`:** принимается только относительный путь (абсолютные URL, `//host`,
`..`, query-строка в пути отклоняются — токен не может уйти на чужой хост), префикс `/api/` нормализуется,
`/user/change-password` заблокирован, при `UCHAT_READ_ONLY=true` разрешён только `GET`.

**Ошибки:** сервер никогда не падает — любые ошибки UChat возвращаются как MCP tool error с HTTP-статусом,
сообщением API, деталями валидации (422), rate-limit заголовками и подсказкой, например:

```
UChat API error (HTTP 403) on GET /team-flows: Scope not allowed
Hint: The token lacks the required scope. ... workspace endpoints like /team-flows need 'Manage Team'.
```

---

## 4. Подключение к Claude Code

### stdio (локально)

`.mcp.json` в корне проекта (или секция `mcpServers` в `~/.claude.json`):

```json
{
  "mcpServers": {
    "uchat": {
      "command": "/ABS/PATH/uchat-mcp/.venv/bin/python",
      "args": ["/ABS/PATH/uchat-mcp/server.py"],
      "env": {
        "UCHAT_API_TOKEN": "${UCHAT_API_TOKEN}",
        "UCHAT_BASE_URL": "https://www.uchat.com.au/api"
      }
    }
  }
}
```

Или командой:

```bash
claude mcp add uchat -e UCHAT_API_TOKEN=xxxx -- /ABS/PATH/uchat-mcp/.venv/bin/python /ABS/PATH/uchat-mcp/server.py
```

> Если рядом с `server.py` лежит `.env` с токеном, блок `env` можно не указывать.

### Удалённый HTTP

```json
{
  "mcpServers": {
    "uchat-remote": {
      "type": "http",
      "url": "https://mcp.example.com/mcp",
      "headers": { "Authorization": "Bearer ${UCHAT_MCP_AUTH_TOKEN}" }
    }
  }
}
```

```bash
claude mcp add --transport http uchat-remote https://mcp.example.com/mcp \
  --header "Authorization: Bearer <MCP_AUTH_TOKEN>"
```

### Cursor (`~/.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "uchat": {
      "command": "/ABS/PATH/uchat-mcp/.venv/bin/python",
      "args": ["/ABS/PATH/uchat-mcp/server.py"]
    }
  }
}
```

---

## 5. Деплой в Docker / на VPS

```bash
cp .env.example .env
# впишите UCHAT_API_TOKEN и сгенерируйте MCP_AUTH_TOKEN:
python3 -c "import secrets; print(secrets.token_urlsafe(32))"
docker compose up -d --build
curl -s http://127.0.0.1:8000/health
```

Контейнер слушает `0.0.0.0:8000` внутри, наружу опубликован только на `127.0.0.1:8000`.
Без `MCP_AUTH_TOKEN` сервер **откажется** стартовать в HTTP-режиме на не-loopback адресе
(можно переопределить флагом `--allow-unauthenticated`, не рекомендуется).

Пример публикации через Caddy (TLS автоматически):

```caddyfile
mcp.example.com {
    reverse_proxy 127.0.0.1:8000
}
```

и добавьте `MCP_ALLOWED_HOSTS=mcp.example.com` в `.env`.

---

## 6. Smoke-тест

```bash
# 1) Офлайн: без токена и сети, mock UChat API — проверяет URL, заголовки, тела запросов,
#    ретраи 429, форматирование ошибок, защиту raw-запросов и read-only режим.
.venv/bin/python smoke_test.py offline

# 2) Live: реальный UChat API, только чтение (whoami, list_tags, list_user_fields, list_flows, search_subscribers)
UCHAT_API_TOKEN=xxxx .venv/bin/python smoke_test.py live

# 3) Remote: проверка запущенного HTTP-сервера (локально или в Docker)
.venv/bin/python smoke_test.py remote --url http://127.0.0.1:8000/mcp --token "$MCP_AUTH_TOKEN"
```

Через CLI fastmcp:

```bash
.venv/bin/fastmcp list server.py                       # список инструментов
.venv/bin/fastmcp call server.py whoami                # вызов инструмента
```

Сырой JSON-RPC по HTTP (streamable HTTP):

```bash
curl -s http://127.0.0.1:8000/mcp \
  -H "Authorization: Bearer $MCP_AUTH_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"0"}}}'
```
