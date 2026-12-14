import { readFileSync } from 'node:fs';
// OWNER: PROMPT 2 (Каналы + Ingress + HTTP-сервер ядра).
//
// AdminServer — control-plane ядра на общем node:http сервере (coreHttpServer). Эндпоинты:
//   GET  /health                         — живость
//   GET  /webhook                        — verify-token Meta (подтверждение вебхука)
//   POST /webhook                        — приём Cloud API: проверка подписи → шина → whatsappCloud
//   GET  /admin/conversations/:id/bot     — текущее состояние bot_enabled
//   PATCH /admin/conversations/:id/bot     — кнопка вкл/выкл бота для CRM (защита ADMIN_API_KEY)
// Логику переключения выполняет ConversationService.setBotEnabled (ARCHITECTURE §3.8, TZ §11/§16).

import { timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type { AppConfig } from '../config/env.js';
import type { Logger } from '../config/logger.js';
import type {
  AdminServer,
  ChannelAdapter,
  ConversationService,
  EscalationService,
  MemoryService,
} from '../domain/index.js';
import { verifyMetaSignature } from '../ingress/verifySignature.js';
import { getCloudInboundHandler } from '../channels/cloudWebhookBus.js';
import { getChatPlaceInboundHandler } from '../channels/chatplaceWebhookBus.js';
import { getInstagramInboundHandler } from '../channels/instagramWebhookBus.js';
import { getUChatInboundHandler } from '../channels/uchatWebhookBus.js';
import { getSupabase } from '../db/client.js';
import { computeManagerResumeAt, pauseForManagerReply } from '../core/managerPause.js';
import { coreHttpServer, sendJson, type RouteContext } from './coreHttpServer.js';

export interface AdminServerDeps {
  config: AppConfig;
  conversations: ConversationService;
  escalation: EscalationService;
  /** Активный канал — для доставки ответа менеджера из CRM (POST .../reply). */
  channel: ChannelAdapter;
  /** Слой памяти — для записи отправленного менеджером сообщения (sender=manager). */
  memory: MemoryService;
  logger: Logger;
}

function headerValue(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : value;
}

/** Постоянное по времени сравнение строк (защита от timing-атак по ключу). */
function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

interface BotToggleBody {
  enabled?: unknown;
  managerId?: unknown;
}

function parseBotToggleBody(body: Buffer): BotToggleBody | null {
  if (body.length === 0) return {};
  try {
    const parsed = JSON.parse(body.toString('utf8')) as unknown;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function normalizeManagerId(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 200 ? trimmed : null;
}

/** conversation_id — UUID-колонка в Postgres. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Достать и провалидировать conversationId из пути. Невалидный UUID до запроса в БД даёт 22P02
 * (invalid_text_representation) → его ловят как 500. Это ошибка клиента, а не БД: отсекаем заранее
 * и отвечаем 400, оставляя 500 для настоящих сбоев БД.
 */
function readConversationId(ctx: RouteContext): string | null {
  const id = ctx.params['id'];
  if (!id) {
    sendJson(ctx.res, 400, { error: 'missing_conversation_id' });
    return null;
  }
  if (!UUID_RE.test(id)) {
    sendJson(ctx.res, 400, { error: 'invalid_conversation_id' });
    return null;
  }
  return id;
}

export function createAdminServer(deps: AdminServerDeps): AdminServer {
  const { config } = deps;
  const log = deps.logger.child({ component: 'admin' });

  const authorize = (ctx: RouteContext): boolean => {
    const configured = config.admin.apiKey;
    if (!configured) return false;
    const provided =
      headerValue(ctx.req.headers, 'x-admin-key') ??
      headerValue(ctx.req.headers, 'authorization')?.replace(/^Bearer\s+/i, '');
    return provided !== undefined && safeEqual(provided, configured);
  };

  // ── GET /health ─────────────────────────────────────────────────────────
  
  coreHttpServer.register('GET', '/doctor-qr/raw', (ctx) => {
    let qr = '';
    try {
      qr = readFileSync('/tmp/wa_qr.txt', 'utf8').trim();
    } catch {}
    sendJson(ctx.res, 200, { qr, connected: qr === 'CONNECTED' });
  });

  coreHttpServer.register('GET', '/doctor-qr', (ctx) => {
    let qr = '';
    try {
      qr = readFileSync('/tmp/wa_qr.txt', 'utf8').trim();
    } catch {}

    ctx.res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });

    ctx.res.end(`<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <title>Домашний Доктор — WhatsApp QR</title>
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <script src="https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js"></script>
  <style>
    * { box-sizing: border-box; }
    body {
      font-family: system-ui, -apple-system, sans-serif;
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
      margin: 0;
      background: #0b1120;
      color: #f8fafc;
    }
    .card {
      background: #1e293b;
      padding: 2.2rem;
      border-radius: 1.5rem;
      text-align: center;
      max-width: 440px;
      width: 90%;
      box-shadow: 0 25px 50px -12px rgba(0,0,0,0.7);
      border: 1px solid #334155;
    }
    h2 { margin: 0 0 0.5rem 0; color: #38bdf8; font-size: 1.5rem; }
    .inst { color: #94a3b8; font-size: 0.95rem; line-height: 1.5; margin: 0 0 1.2rem 0; }
    .step { background: #334155; padding: 4px 8px; border-radius: 6px; display: inline-block; margin: 2px; font-weight: 500; color: #f1f5f9; }
    .qr-container {
      background: #ffffff;
      padding: 18px;
      border-radius: 16px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      margin: 0.5rem 0 1.2rem 0;
      min-width: 296px;
      min-height: 296px;
      box-shadow: 0 10px 15px -3px rgba(0,0,0,0.3);
    }
    #qrcode canvas, #qrcode img { display: block !important; margin: 0 auto; width: 260px !important; height: 260px !important; }
    .status { font-size: 0.85rem; color: #64748b; font-weight: 500; }
    .connected-card { display: none; }
    .badge { display: inline-block; padding: 4px 12px; border-radius: 20px; font-size: 0.8rem; background: #0369a1; color: #bae6fd; margin-bottom: 1rem; }
  </style>
</head>
<body>
  <div class="card" id="mainCard">
    <div class="badge">Live Sync</div>
    <h2>Домашний Доктор</h2>
    <p class="inst">Отсканируйте камерой WhatsApp:<br>
      <span class="step">WhatsApp</span> &rarr;
      <span class="step">Связанные устройства</span> &rarr;
      <span class="step">Привязать</span>
    </p>
    <div class="qr-container">
      <div id="qrcode"></div>
    </div>
    <div class="status" id="statusText">Синхронизация с сервером...</div>
  </div>

  <div class="card connected-card" id="successCard" style="border-color: #22c55e;">
    <div style="font-size: 3.5rem; margin-bottom: 0.8rem;">✅</div>
    <h2 style="color: #22c55e;">WhatsApp Подключен!</h2>
    <p style="color: #94a3b8; line-height: 1.5;">Бот «Домашний доктор» успешно авторизован, находится онлайн и отвечает клиентам с моделью <b>Qwen 3.7 Flash</b>.</p>
  </div>

  <script>
    let lastQr = "";
    let qrcodeObj = null;

    async function poll() {
      try {
        const res = await fetch('/doctor-qr/raw?t=' + Date.now());
        const data = await res.json();
        
        if (data.connected) {
          document.getElementById('mainCard').style.display = 'none';
          document.getElementById('successCard').style.display = 'block';
          return;
        }

        if (data.qr && data.qr !== lastQr) {
          lastQr = data.qr;
          const container = document.getElementById('qrcode');
          container.innerHTML = '';
          qrcodeObj = new QRCode(container, {
            text: data.qr,
            width: 260,
            height: 260,
            colorDark: "#000000",
            colorLight: "#ffffff",
            correctLevel: QRCode.CorrectLevel.L
          });
          document.getElementById('statusText').innerText = 'Актуальный код • обновлен в ' + new Date().toLocaleTimeString();
        }
      } catch (err) {
        document.getElementById('statusText').innerText = 'Ожидание сокета...';
      }
      setTimeout(poll, 1500);
    }
    poll();
  </script>
</body>
</html>`);
  });

  coreHttpServer.register('GET', '/health', (ctx) => {
    sendJson(ctx.res, 200, { status: 'ok', channel: config.channel, env: config.appEnv });
  });

  // ── GET /webhook — подтверждение вебхука Meta (verify-token) ─────────────
  coreHttpServer.register('GET', '/webhook', (ctx) => {
    const mode = ctx.url.searchParams.get('hub.mode');
    const verifyToken = ctx.url.searchParams.get('hub.verify_token');
    const challenge = ctx.url.searchParams.get('hub.challenge');
    if (
      mode === 'subscribe' &&
      config.whatsappCloud.metaVerifyToken !== null &&
      verifyToken !== null &&
      safeEqual(verifyToken, config.whatsappCloud.metaVerifyToken)
    ) {
      ctx.res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      ctx.res.end(challenge ?? '');
      return;
    }
    sendJson(ctx.res, 403, { error: 'verification_failed' });
  });

  // ── POST /webhook — приём событий Cloud API ──────────────────────────────
  coreHttpServer.register('POST', '/webhook', async (ctx) => {
    const signature = headerValue(ctx.req.headers, 'x-hub-signature-256');
    const secret = config.whatsappCloud.metaAppSecret;
    if (!secret || !verifyMetaSignature(ctx.body, signature, secret)) {
      log.warn('вебхук: неверная подпись');
      sendJson(ctx.res, 403, { error: 'invalid_signature' });
      return;
    }

    let payload: unknown;
    try {
      payload = JSON.parse(ctx.body.toString('utf8'));
    } catch {
      sendJson(ctx.res, 400, { error: 'invalid_json' });
      return;
    }

    // Meta требует быстрый 200, иначе ретраит. Отвечаем СРАЗУ, обработку запускаем
    // асинхронно — но РЕГИСТРИРУЕМ задачу в coreHttpServer, чтобы stop() дождался её
    // (Meta уже получила 200 и повтор не пришлёт). Дедуп по id защитит от повторов.
    sendJson(ctx.res, 200, { received: true });
    const inbound = getCloudInboundHandler();
    if (inbound) {
      const task = Promise.resolve(inbound(payload)).catch((error: unknown) =>
        log.error('ошибка обработки вебхука', { error }),
      );
      coreHttpServer.track(task);
    } else {
      log.debug('вебхук получен, но канал whatsapp_cloud не активен');
    }
  });

  // ── POST /webhook/instagram/chatplace[/:token] — вебхук ChatPlace (Instagram Direct) ──
  // ВАЖНО: регистрируем ДО /webhook/instagram/:token, иначе параметрический маршрут respond.io
  // перехватит /webhook/instagram/chatplace как token="chatplace".
  const handleChatPlaceWebhook = async (ctx: RouteContext) => {
    const secret = config.instagram?.chatplace?.webhookSecret;
    const provided =
      headerValue(ctx.req.headers, 'x-webhook-secret') ??
      headerValue(ctx.req.headers, 'authorization')?.replace(/^Bearer\s+/i, '') ??
      ctx.params['token'] ??
      ctx.url.searchParams.get('secret') ??
      '';
    if (!secret || !provided || !safeEqual(provided, secret)) {
      log.warn('вебхук chatplace: неверный или отсутствующий секрет');
      sendJson(ctx.res, 401, { error: 'unauthorized' });
      return;
    }

    const rawBody = ctx.body.toString('utf8');
    const contentType = (headerValue(ctx.req.headers, 'content-type') ?? '').toLowerCase();
    let payload: any;
    try {
      if (ctx.body.length === 0) {
        payload = {};
      } else if (contentType.includes('application/x-www-form-urlencoded')) {
        payload = Object.fromEntries(new URLSearchParams(rawBody).entries());
      } else {
        payload = JSON.parse(rawBody);
      }
    } catch {
      log.warn('вебхук chatplace: невалидное тело запроса', {
        contentType,
        bodyPreview: rawBody.slice(0, 300),
      });
      sendJson(ctx.res, 400, { error: 'invalid_json' });
      return;
    }

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      payload = {};
    }
    const queryClientId = ctx.url.searchParams.get('clientId') ?? ctx.url.searchParams.get('client_id');
    if (queryClientId && !payload.clientId && !payload.client_id) {
      payload.clientId = queryClientId;
    }

    log.info('вебхук chatplace: запрос принят', {
      clientId: payload.clientId ?? payload.client_id ?? null,
      keys: Object.keys(payload),
    });

    sendJson(ctx.res, 200, { ok: true, received: true });

    const inbound = getChatPlaceInboundHandler();
    if (inbound) {
      const task = Promise.resolve(inbound(payload)).catch((error: unknown) =>
        log.error('ошибка обработки chatplace вебхука', { error }),
      );
      coreHttpServer.track(task);
    } else {
      log.warn('вебхук chatplace получен, но обработчик не зарегистрирован');
    }
  };

  coreHttpServer.register('POST', '/webhook/instagram/chatplace', handleChatPlaceWebhook);
  coreHttpServer.register('POST', '/webhook/instagram/chatplace/:token', handleChatPlaceWebhook);

  // ── POST /webhook/instagram[/:token] — вебхук respond.io (Instagram Direct) ──
  // respond.io отключает вебхук после 30 ошибок за 30 минут и ждёт 200 не дольше 5 с: отвечаем
  // сразу, а подлинность сообщения адаптер дополнительно сверяет через API (channels/instagram.ts).
  const handleInstagramWebhook = async (ctx: RouteContext) => {
    const secret = config.instagram?.webhookSecret;
    if (secret && !safeEqual(ctx.params['token'] ?? '', secret)) {
      log.warn('вебхук instagram (respond.io): неверный секрет в пути');
      sendJson(ctx.res, 403, { error: 'forbidden' });
      return;
    }

    let payload: any;
    try {
      payload = ctx.body.length > 0 ? JSON.parse(ctx.body.toString('utf8')) : {};
    } catch {
      sendJson(ctx.res, 400, { error: 'invalid_json' });
      return;
    }

    sendJson(ctx.res, 200, { received: true });

    const inbound = getInstagramInboundHandler();
    if (inbound) {
      const task = Promise.resolve(inbound(payload)).catch((error: unknown) =>
        log.error('ошибка обработки instagram вебхука', { error }),
      );
      coreHttpServer.track(task);
    } else {
      log.warn('вебхук instagram получен, но обработчик не зарегистрирован');
    }
  };

  coreHttpServer.register('POST', '/webhook/instagram', handleInstagramWebhook);
  coreHttpServer.register('POST', '/webhook/instagram/:token', handleInstagramWebhook);

  // ── POST /webhooks/uchat[/:token] — вебхук UChat (Instagram Direct External Request) ──
  const handleUChatWebhook = async (ctx: RouteContext) => {
    const secret = config.instagram?.uchat?.webhookSecret;
    if (secret) {
      const provided =
        headerValue(ctx.req.headers, 'x-webhook-secret') ??
        headerValue(ctx.req.headers, 'authorization')?.replace(/^Bearer\s+/i, '') ??
        ctx.params['token'] ??
        '';
      if (!safeEqual(provided, secret)) {
        log.warn('вебхук uchat: неверный секрет');
        sendJson(ctx.res, 403, { error: 'forbidden' });
        return;
      }
    }

    const rawBody = ctx.body.toString('utf8');
    const contentType = (headerValue(ctx.req.headers, 'content-type') ?? '').toLowerCase();
    let payload: any;
    try {
      if (ctx.body.length === 0) {
        payload = {};
      } else if (contentType.includes('application/x-www-form-urlencoded')) {
        payload = Object.fromEntries(new URLSearchParams(rawBody).entries());
      } else {
        payload = JSON.parse(rawBody);
      }
    } catch {
      log.warn('вебхук chatplace: невалидное тело запроса', {
        contentType,
        bodyPreview: rawBody.slice(0, 300),
      });
      sendJson(ctx.res, 400, { error: 'invalid_json' });
      return;
    }

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      payload = {};
    }
    const queryClientId = ctx.url.searchParams.get('clientId') ?? ctx.url.searchParams.get('client_id');
    if (queryClientId && !payload.clientId && !payload.client_id) {
      payload.clientId = queryClientId;
    }

    log.info('вебхук chatplace: запрос принят', {
      clientId: payload.clientId ?? payload.client_id ?? null,
      keys: Object.keys(payload),
    });

    sendJson(ctx.res, 200, { ok: true, received: true });

    const inbound = getUChatInboundHandler();
    if (inbound) {
      const task = Promise.resolve(inbound(payload)).catch((error: unknown) =>
        log.error('ошибка обработки uchat вебхука', { error }),
      );
      coreHttpServer.track(task);
    } else {
      log.warn('вебхук uchat получен, но обработчик не зарегистрирован');
    }
  };

  coreHttpServer.register('POST', '/webhooks/uchat', handleUChatWebhook);
  coreHttpServer.register('POST', '/webhooks/uchat/:token', handleUChatWebhook);

  // ── GET /admin/conversations/:id/bot — текущее состояние bot_enabled ─────
  coreHttpServer.register('GET', '/admin/conversations/:id/bot', async (ctx) => {
    if (!authorize(ctx)) {
      sendJson(ctx.res, 401, { error: 'unauthorized' });
      return;
    }
    const conversationId = readConversationId(ctx);
    if (!conversationId) return;

    try {
      const conversation = await deps.conversations.getById(conversationId);
      if (!conversation) {
        sendJson(ctx.res, 404, { error: 'conversation_not_found' });
        return;
      }
      sendJson(ctx.res, 200, {
        ok: true,
        conversationId,
        enabled: conversation.botEnabled,
      });
    } catch (error) {
      log.error('ошибка чтения состояния бота', { conversationId, error });
      sendJson(ctx.res, 500, { error: 'lookup_failed' });
    }
  });

  async function handleBotToggle(ctx: RouteContext): Promise<void> {
    if (!authorize(ctx)) {
      sendJson(ctx.res, 401, { error: 'unauthorized' });
      return;
    }
    const conversationId = readConversationId(ctx);
    if (!conversationId) return;

    const parsed = parseBotToggleBody(ctx.body);
    if (!parsed) {
      sendJson(ctx.res, 400, { error: 'invalid_json' });
      return;
    }
    const enabled = parsed.enabled;
    if (typeof enabled !== 'boolean') {
      sendJson(ctx.res, 400, { error: 'enabled_must_be_boolean' });
      return;
    }
    const managerId = normalizeManagerId(parsed.managerId) ?? 'unknown';

    let oldEnabled: boolean;
    try {
      const conversation = await deps.conversations.getById(conversationId);
      if (!conversation) {
        sendJson(ctx.res, 404, { error: 'conversation_not_found' });
        return;
      }
      oldEnabled = conversation.botEnabled;
    } catch (error) {
      log.error('ошибка чтения состояния бота перед переключением', { conversationId, error });
      sendJson(ctx.res, 500, { error: 'lookup_failed' });
      return;
    }

    // Первичное действие — только переключение флага бота. Эскалации/статусы здесь не трогаем.
    try {
      await deps.conversations.setBotEnabled(conversationId, enabled);
    } catch (error) {
      log.error('ошибка переключения бота', { conversationId, error });
      sendJson(ctx.res, 500, { error: 'toggle_failed' });
      return;
    }

    const changedAt = new Date().toISOString();
    let auditRecorded = true;
    try {
      await deps.conversations.logEvent(conversationId, enabled ? 'bot_enabled' : 'bot_disabled', {
        source: 'admin_api',
        managerId,
        changedAt,
        oldEnabled,
        newEnabled: enabled,
      });
    } catch (error) {
      auditRecorded = false;
      log.warn('переключение бота выполнено, но аудит не записан', { conversationId, error });
    }

    log.info('переключение бота', { conversationId, enabled, oldEnabled, managerId });
    sendJson(ctx.res, 200, {
      ok: true,
      conversationId,
      enabled,
      oldEnabled,
      auditRecorded,
    });
  }

  // ── PATCH /admin/conversations/:id/bot — вкл/выкл бота (CRM) ─────────────
  coreHttpServer.register('PATCH', '/admin/conversations/:id/bot', handleBotToggle);
  // Совместимость со старым CRM-контрактом: POST ведёт себя так же, как PATCH.
  coreHttpServer.register('POST', '/admin/conversations/:id/bot', handleBotToggle);

  // ── PATCH /admin/bot/all — глобально вкл/выкл бота во ВСЕХ диалогах (CRM) ──
  async function handleBotToggleAll(ctx: RouteContext): Promise<void> {
    if (!authorize(ctx)) {
      sendJson(ctx.res, 401, { error: 'unauthorized' });
      return;
    }
    const parsed = parseBotToggleBody(ctx.body);
    if (!parsed) {
      sendJson(ctx.res, 400, { error: 'invalid_json' });
      return;
    }
    const enabled = parsed.enabled;
    if (typeof enabled !== 'boolean') {
      sendJson(ctx.res, 400, { error: 'enabled_must_be_boolean' });
      return;
    }
    const managerId = normalizeManagerId(parsed.managerId) ?? 'unknown';

    let updated: number;
    try {
      updated = await deps.conversations.setAllBotEnabled(enabled);
    } catch (error) {
      log.error('ошибка массового переключения бота', { enabled, error });
      sendJson(ctx.res, 500, { error: 'toggle_all_failed' });
      return;
    }

    log.info('массовое переключение бота', { enabled, updated, managerId });
    sendJson(ctx.res, 200, { ok: true, enabled, updated });
  }

  coreHttpServer.register('PATCH', '/admin/bot/all', handleBotToggleAll);
  coreHttpServer.register('POST', '/admin/bot/all', handleBotToggleAll);

  // ── POST /admin/conversations/:id/close — закрыть диалог (CRM) ────────────
  coreHttpServer.register('POST', '/admin/conversations/:id/close', async (ctx) => {
    if (!authorize(ctx)) {
      sendJson(ctx.res, 401, { error: 'unauthorized' });
      return;
    }
    const conversationId = readConversationId(ctx);
    if (!conversationId) return;

    // Первичное действие — перевод диалога в closed. Его успех определяет ответ.
    try {
      await deps.conversations.setStatus(conversationId, 'closed');
    } catch (error) {
      log.error('ошибка закрытия диалога', { conversationId, error });
      sendJson(ctx.res, 500, { error: 'close_failed' });
      return;
    }

    // Выключаем бота по диалогу: иначе recovery sweep (orchestrator/cron) увидел бы осиротевший
    // клиентский хвост при bot_enabled=true и ответил бы в явно закрытый менеджером тред.
    try {
      await deps.conversations.setBotEnabled(conversationId, false);
    } catch (error) {
      log.warn('не удалось выключить бота при закрытии диалога', { conversationId, error });
    }

    // Вторично и best-effort: снять активную эскалацию (диалог завершён менеджером).
    try {
      await deps.escalation.resolve(conversationId);
    } catch (error) {
      log.warn('не удалось закрыть эскалацию при закрытии диалога', { conversationId, error });
    }

    log.info('диалог закрыт', { conversationId });
    sendJson(ctx.res, 200, { ok: true, conversationId });
  });

  // ── POST /admin/conversations/:id/reply — ответ менеджера (доставка + запись) ──
  coreHttpServer.register('POST', '/admin/conversations/:id/reply', async (ctx) => {
    if (!authorize(ctx)) {
      sendJson(ctx.res, 401, { error: 'unauthorized' });
      return;
    }
    const conversationId = readConversationId(ctx);
    if (!conversationId) return;

    let text: unknown;
    try {
      const parsed = ctx.body.length > 0 ? (JSON.parse(ctx.body.toString('utf8')) as unknown) : {};
      text = (parsed as { text?: unknown }).text;
    } catch {
      sendJson(ctx.res, 400, { error: 'invalid_json' });
      return;
    }
    if (typeof text !== 'string' || text.trim().length === 0) {
      sendJson(ctx.res, 400, { error: 'text_must_be_nonempty_string' });
      return;
    }
    const messageText = text.trim();

    // (1) Получатель: клиент диалога (канал + channelUserId).
    let client;
    try {
      client = await deps.conversations.getClientByConversation(conversationId);
    } catch (error) {
      log.error('ошибка чтения клиента диалога', { conversationId, error });
      sendJson(ctx.res, 500, { error: 'lookup_failed' });
      return;
    }
    if (!client) {
      sendJson(ctx.res, 404, { error: 'conversation_not_found' });
      return;
    }
    // Доставить можно через основной канал процесса ИЛИ через Instagram при включённом композитном адаптере.
    const canDeliverInstagram = client.channel === 'instagram' && Boolean(config.instagram?.enabled);
    if (client.channel !== config.channel && !canDeliverInstagram) {
      log.warn('канал диалога не активен — доставка невозможна', {
        conversationId,
        channel: client.channel,
      });
      sendJson(ctx.res, 409, { error: 'channel_not_active' });
      return;
    }

    // (2) Доставка необратима — её успех первичен. Сбой → НЕ записываем (CRM не должна врать).
    try {
      await deps.channel.sendText(client.channelUserId, messageText);
    } catch (error) {
      log.error('ошибка доставки ответа менеджера', { conversationId, error });
      sendJson(ctx.res, 500, { error: 'send_failed' });
      return;
    }

    // (2b) Явный путь автопаузы: менеджер ответил через CRM → бот замолкает по диалогу до 10:00
    // следующего дня (managerPause.ts). Best-effort: сбой паузы не отменяет уже доставленный ответ.
    if (config.manager?.pauseOnReplyEnabled) {
      try {
        const resumeAt = computeManagerResumeAt(
          Date.now(),
          config.manager.timezone,
          config.manager.pauseResumeHour,
        );
        await pauseForManagerReply(getSupabase(config), conversationId, resumeAt, log);
      } catch (error) {
        log.warn('ответ менеджера доставлен, но пауза не поставлена', { conversationId, error });
      }
    }

    // (3) Запись. Сбой ПОСЛЕ доставки не провоцирует повтор — отвечаем delivered, recorded=false.
    let messageId: string;
    try {
      const saved = await deps.memory.append(conversationId, {
        sender: 'manager',
        kind: 'text',
        text: messageText,
      });
      messageId = saved.id;
    } catch (error) {
      log.error('ответ доставлен, но не записан', { conversationId, error });
      sendJson(ctx.res, 200, { ok: true, conversationId, delivered: true, recorded: false });
      return;
    }

    // (4) last_message_at — best-effort (для сортировки диалогов в CRM).
    try {
      await deps.conversations.touch(conversationId);
    } catch (error) {
      log.warn('не удалось обновить last_message_at', { conversationId, error });
    }

    log.info('ответ менеджера отправлен', { conversationId });
    sendJson(ctx.res, 200, { ok: true, conversationId, messageId });
  });

  coreHttpServer.register('POST', '/admin/send', async (ctx) => {
    if (!authorize(ctx)) {
      sendJson(ctx.res, 401, { error: 'unauthorized' });
      return;
    }
    let to: unknown;
    let text: unknown;
    try {
      const parsed = ctx.body.length > 0 ? (JSON.parse(ctx.body.toString('utf8')) as unknown) : {};
      to = (parsed as { to?: unknown }).to;
      text = (parsed as { text?: unknown }).text;
    } catch {
      sendJson(ctx.res, 400, { error: 'invalid_json' });
      return;
    }
    if (typeof to !== 'string' || typeof text !== 'string') {
      sendJson(ctx.res, 400, { error: 'missing_to_or_text' });
      return;
    }
    let jid = to.trim();
    if (!jid.includes('@')) {
      const digits = jid.replace(/\D/g, '');
      const normalized = digits.startsWith('8') && digits.length === 11 ? '7' + digits.slice(1) : digits;
      jid = normalized + '@s.whatsapp.net';
    }
    try {
      await deps.channel.sendText(jid, text.trim());
      log.info('сообщение успешно отправлено через /admin/send', { to: jid });
      sendJson(ctx.res, 200, { ok: true, sentTo: jid, text: text.trim() });
    } catch (error: any) {
      log.error('ошибка отправки через /admin/send', { to: jid, error });
      sendJson(ctx.res, 500, { error: 'send_failed', message: error?.message });
    }
  });

  return {
    async start(): Promise<void> {
      await coreHttpServer.listen(config.port, deps.logger);
      log.info('admin/control-plane активен', {
        port: config.port,
        adminAuth: config.admin.apiKey ? 'enabled' : 'disabled',
      });
    },
    async stop(): Promise<void> {
      await coreHttpServer.close();
      log.info('admin/control-plane остановлен');
    },
  };
}
