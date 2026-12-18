// Вызовы защищённых admin-эндпоинтов ядра (control plane, PROMPT 2). Контракты
// (bot-core/src/admin/server.ts):
//   GET  {CORE_ADMIN_URL}/admin/conversations/:id/bot                    → { ok, conversationId, enabled }
//   PATCH {CORE_ADMIN_URL}/admin/conversations/:id/bot   body { enabled, managerId } → { ok, conversationId, enabled }
//   POST {CORE_ADMIN_URL}/admin/conversations/:id/reply  body { text }     → { ok, conversationId, messageId }
//   POST {CORE_ADMIN_URL}/admin/conversations/:id/close                    → { ok, conversationId }
//   headers: { 'x-admin-key': ADMIN_API_KEY, 'content-type': 'application/json' }
// ADMIN_API_KEY читается ТОЛЬКО на сервере и в браузер не передаётся.

import { adminApiKey, broadcastAdminKey, broadcastAdminUrl, coreAdminUrl } from './env';

export interface CoreResult {
  ok: boolean;
  status: number;
  conversationId: string;
  error?: string;
}

/** Общий POST на admin-эндпоинт ядра. base/key держим на сервере, ключ не логируем. */
async function postToCore(
  conversationId: string,
  path: string,
  body: Record<string, unknown> | undefined,
): Promise<CoreResult> {
  const base = coreAdminUrl();
  const key = adminApiKey();
  if (!base || !key) {
    return { ok: false, status: 503, conversationId, error: 'core_not_configured' };
  }

  const url = `${base.replace(/\/+$/, '')}/admin/conversations/${encodeURIComponent(conversationId)}/${path}`;
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-admin-key': key },
      body: JSON.stringify(body ?? {}),
      cache: 'no-store',
    });
  } catch (error) {
    console.error(`[crm] ядро недоступно (${path}):`, error);
    return { ok: false, status: 502, conversationId, error: 'core_unreachable' };
  }

  let payload: { ok?: boolean; error?: string } = {};
  try {
    payload = (await res.json()) as typeof payload;
  } catch {
    // ответ без JSON — ориентируемся на статус
  }

  // Объединяем HTTP-уровень и прикладной флаг тела: ядро может вернуть HTTP 200 с
  // { ok:false, error }. Тогда это НЕ успех — отдаём 502, чтобы роут не вернул браузеру
  // ложный 200 и не потерял причину ошибки ядра.
  const ok = res.ok && payload.ok !== false;
  return {
    ok,
    status: ok ? res.status : res.ok ? 502 : res.status,
    conversationId,
    error: ok ? undefined : (payload.error ?? `core_status_${res.status}`),
  };
}

/** Ответ менеджера: ядро доставляет текст в канал и пишет messages(sender=manager). */
export function sendManagerMessageOnCore(conversationId: string, text: string): Promise<CoreResult> {
  return postToCore(conversationId, 'reply', { text });
}

/** Закрытие диалога: ядро ставит status='closed' и снимает активную эскалацию. */
export function closeConversationOnCore(conversationId: string): Promise<CoreResult> {
  return postToCore(conversationId, 'close', undefined);
}

export interface ToggleResult {
  ok: boolean;
  status: number;
  conversationId: string;
  enabled?: boolean;
  oldEnabled?: boolean;
  auditRecorded?: boolean;
  error?: string;
}

export async function getBotStateOnCore(conversationId: string): Promise<ToggleResult> {
  const base = coreAdminUrl();
  const key = adminApiKey();
  if (!base || !key) {
    return {
      ok: false,
      status: 503,
      conversationId,
      error: 'core_not_configured',
    };
  }

  const url = `${base.replace(/\/+$/, '')}/admin/conversations/${encodeURIComponent(conversationId)}/bot`;
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'GET',
      headers: { 'x-admin-key': key },
      cache: 'no-store',
    });
  } catch (error) {
    console.error('[crm] ядро недоступно при чтении состояния бота:', error);
    return { ok: false, status: 502, conversationId, error: 'core_unreachable' };
  }

  let payload: { ok?: boolean; enabled?: boolean; error?: string } = {};
  try {
    payload = (await res.json()) as typeof payload;
  } catch {
    // ответ без JSON — ориентируемся на статус
  }

  // См. postToCore: HTTP 200 c { ok:false } — не успех → 502, причину не теряем.
  const ok = res.ok && payload.ok !== false;
  return {
    ok,
    status: ok ? res.status : res.ok ? 502 : res.status,
    conversationId,
    enabled: typeof payload.enabled === 'boolean' ? payload.enabled : undefined,
    error: ok ? undefined : (payload.error ?? `core_status_${res.status}`),
  };
}

export async function setBotStateOnCore(
  conversationId: string,
  enabled: boolean,
  managerId: string,
): Promise<ToggleResult> {
  const base = coreAdminUrl();
  const key = adminApiKey();
  if (!base || !key) {
    return {
      ok: false,
      status: 503,
      conversationId,
      error: 'core_not_configured',
    };
  }

  const url = `${base.replace(/\/+$/, '')}/admin/conversations/${encodeURIComponent(conversationId)}/bot`;
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        'x-admin-key': key,
      },
      body: JSON.stringify({ enabled, managerId }),
      cache: 'no-store',
    });
  } catch (error) {
    console.error('[crm] ядро недоступно при переключении бота:', error);
    return { ok: false, status: 502, conversationId, error: 'core_unreachable' };
  }

  let payload: {
    ok?: boolean;
    enabled?: boolean;
    oldEnabled?: boolean;
    auditRecorded?: boolean;
    error?: string;
  } = {};
  try {
    payload = (await res.json()) as typeof payload;
  } catch {
    // ответ без JSON — ориентируемся на статус
  }

  // См. postToCore: HTTP 200 c { ok:false } — не успех → 502, причину не теряем.
  const ok = res.ok && payload.ok !== false;
  return {
    ok,
    status: ok ? res.status : res.ok ? 502 : res.status,
    conversationId,
    enabled: typeof payload.enabled === 'boolean' ? payload.enabled : enabled,
    oldEnabled: typeof payload.oldEnabled === 'boolean' ? payload.oldEnabled : undefined,
    auditRecorded:
      typeof payload.auditRecorded === 'boolean' ? payload.auditRecorded : undefined,
    error: ok ? undefined : (payload.error ?? `core_status_${res.status}`),
  };
}

export function toggleBotOnCore(
  conversationId: string,
  enabled: boolean,
): Promise<ToggleResult> {
  return setBotStateOnCore(conversationId, enabled, 'unknown');
}

export interface BulkToggleResult {
  ok: boolean;
  status: number;
  enabled?: boolean;
  updated?: number;
  error?: string;
}

// ── Рассылка Instagram (без БД: список получателей — из Graph API в момент запроса) ──────────────

export interface BroadcastRecipientDto {
  igsid: string;
  username: string | null;
  lastInboundAt: string | null;
  eligible: boolean;
}

export interface BroadcastRecipientsResult {
  ok: boolean;
  status: number;
  total?: number;
  eligibleCount?: number;
  skippedCount?: number;
  recipients?: BroadcastRecipientDto[];
  error?: string;
}

/** Транспорт к внешнему серверу бота по публичному HTTPS URL (Vercel Serverless → VPS). */
async function botWorkerFetch(url: string, init: RequestInit): Promise<Response> {
  return fetch(url, init);
}

/** Общий POST на {BROADCAST_ADMIN_URL}/admin/broadcast/* (ключ — только на сервере). */
async function postToBroadcast(
  path: 'recipients' | 'send',
  body: Record<string, unknown> | undefined,
): Promise<{ res: Response | null; error?: string }> {
  const base = broadcastAdminUrl();
  const key = broadcastAdminKey();
  if (!base || !key) return { res: null, error: 'core_not_configured' };
  try {
    const res = await botWorkerFetch(`${base.replace(/\/+$/, '')}/admin/broadcast/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-admin-key': key },
      body: JSON.stringify(body ?? {}),
      cache: 'no-store',
    });
    if (!res.ok) {
      // Хост (без ключа/пути-секретов) — чтобы в логах воркера было видно, куда реально ходим
      // (диагностика конфигурации BROADCAST_ADMIN_URL/легаси CORE_ADMIN_URL).
      let host = 'invalid-url';
      try {
        host = new URL(base).host;
      } catch {
        // base не URL — так и запишем
      }
      console.error(`[админ-панель] broadcast/${path}: HTTP ${res.status} от ${host}`);
    }
    return { res };
  } catch (error) {
    console.error(`[админ-панель] ядро недоступно (broadcast/${path}):`, error);
    return { res: null, error: 'core_unreachable' };
  }
}

/** Последние `limit` собеседников Instagram с признаком окна 24ч — напрямую из Graph API ядра. */
export async function listBroadcastRecipientsOnCore(limit: number): Promise<BroadcastRecipientsResult> {
  const { res, error } = await postToBroadcast('recipients', { limit });
  if (!res) return { ok: false, status: error === 'core_not_configured' ? 503 : 502, error };

  let payload: {
    ok?: boolean;
    total?: number;
    eligibleCount?: number;
    skippedCount?: number;
    recipients?: BroadcastRecipientDto[];
    error?: string;
  } = {};
  try {
    payload = (await res.json()) as typeof payload;
  } catch {
    // ответ без JSON — ориентируемся на статус
  }
  const ok = res.ok && payload.ok !== false;
  return {
    ok,
    status: ok ? res.status : res.ok ? 502 : res.status,
    total: payload.total,
    eligibleCount: payload.eligibleCount,
    skippedCount: payload.skippedCount,
    recipients: payload.recipients,
    error: ok ? undefined : (payload.error ?? `core_status_${res.status}`),
  };
}

export interface BroadcastSendResult {
  ok: boolean;
  status: number;
  outsideWindow?: boolean;
  error?: string;
}

/** Отправить текст ОДНОМУ получателю Instagram (темп/паузы между получателями держит UI). */
export async function sendBroadcastMessageOnCore(igsid: string, text: string): Promise<BroadcastSendResult> {
  const { res, error } = await postToBroadcast('send', { igsid, text });
  if (!res) return { ok: false, status: error === 'core_not_configured' ? 503 : 502, error };

  let payload: { ok?: boolean; outsideWindow?: boolean; error?: string } = {};
  try {
    payload = (await res.json()) as typeof payload;
  } catch {
    // ответ без JSON — ориентируемся на статус
  }
  const ok = res.ok && payload.ok !== false;
  return {
    ok,
    status: ok ? res.status : res.ok ? 502 : res.status,
    outsideWindow: payload.outsideWindow === true,
    error: ok ? undefined : (payload.error ?? `core_status_${res.status}`),
  };
}

/** Глобально вкл/выкл бота во ВСЕХ диалогах: PATCH {CORE_ADMIN_URL}/admin/bot/all { enabled, managerId }. */
export async function setAllBotStateOnCore(
  enabled: boolean,
  managerId: string,
): Promise<BulkToggleResult> {
  const base = coreAdminUrl();
  const key = adminApiKey();
  if (!base || !key) {
    return { ok: false, status: 503, error: 'core_not_configured' };
  }

  const url = `${base.replace(/\/+$/, '')}/admin/bot/all`;
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-admin-key': key },
      body: JSON.stringify({ enabled, managerId }),
      cache: 'no-store',
    });
  } catch (error) {
    console.error('[crm] ядро недоступно при массовом переключении бота:', error);
    return { ok: false, status: 502, error: 'core_unreachable' };
  }

  let payload: { ok?: boolean; enabled?: boolean; updated?: number; error?: string } = {};
  try {
    payload = (await res.json()) as typeof payload;
  } catch {
    // ответ без JSON — ориентируемся на статус
  }

  // См. postToCore: HTTP 200 c { ok:false } — не успех → 502, причину не теряем.
  const ok = res.ok && payload.ok !== false;
  return {
    ok,
    status: ok ? res.status : res.ok ? 502 : res.status,
    enabled: typeof payload.enabled === 'boolean' ? payload.enabled : enabled,
    updated: typeof payload.updated === 'number' ? payload.updated : undefined,
    error: ok ? undefined : (payload.error ?? `core_status_${res.status}`),
  };
}
