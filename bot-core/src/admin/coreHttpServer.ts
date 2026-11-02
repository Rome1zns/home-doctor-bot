// OWNER: PROMPT 2 (Каналы + Ingress + HTTP-сервер ядра).
//
// Общий HTTP-сервер ядра на node:http (без новых зависимостей). Синглтон: и admin-эндпоинты
// (admin/server.ts), и вебхук Cloud API (channels/whatsappCloud.ts) монтируются на ОДИН
// сервер/порт — это снимает конфликт за config.port. Кто первым вызвал listen() — тот поднял
// сервер; маршруты регистрируются независимо. В режиме Baileys вебхук просто не регистрируется.

import {
  createServer,
  type IncomingMessage as HttpRequest,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { Logger } from '../config/logger.js';

/** Максимальный размер тела запроса (защита от переполнения памяти). */
const MAX_BODY_BYTES = 1_024 * 1_024;

/** Предел ожидания фоновых задач (вебхук-inbound) при остановке сервера. */
const DRAIN_TIMEOUT_MS = 5_000;

/** Тело запроса превысило лимит — отдаём 413, а не общий 500. */
class BodyTooLargeError extends Error {}

export interface RouteContext {
  req: HttpRequest;
  res: ServerResponse;
  url: URL;
  params: Record<string, string>;
  body: Buffer;
}

export type RouteHandler = (ctx: RouteContext) => void | Promise<void>;

interface CompiledRoute {
  method: string;
  regex: RegExp;
  paramNames: string[];
  handler: RouteHandler;
}

/** Скомпилировать паттерн '/admin/conversations/:id/bot' в regex + имена параметров. */
function compile(method: string, pattern: string, handler: RouteHandler): CompiledRoute {
  const paramNames: string[] = [];
  const source = pattern
    .split('/')
    .map((segment) => {
      if (segment.startsWith(':')) {
        paramNames.push(segment.slice(1));
        return '([^/]+)';
      }
      return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/');
  return { method: method.toUpperCase(), regex: new RegExp(`^${source}/?$`), paramNames, handler };
}

function readBody(req: HttpRequest): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        req.destroy();
        reject(new BodyTooLargeError('request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(body);
}

class CoreHttpServer {
  private server: Server | null = null;
  private readonly routes: CompiledRoute[] = [];
  private listening = false;
  private port = 0;
  private log: Logger | null = null;
  // Фоновые задачи, начатые после быстрого 200-ack вебхука (fire-and-forget с точки зрения HTTP,
  // но мы их учитываем). При close() дожидаемся их с предельным таймаутом, чтобы при остановке
  // не потерять уже подтверждённый Meta inbound (повторно Meta его не пришлёт).
  private readonly pending = new Set<Promise<unknown>>();

  register(method: string, pattern: string, handler: RouteHandler): void {
    this.routes.push(compile(method, pattern, handler));
  }

  isListening(): boolean {
    return this.listening;
  }

  /** Учесть фоновую задачу (inbound-обработка вебхука), чтобы close() её дождался. */
  track(promise: Promise<unknown>): void {
    this.pending.add(promise);
    void promise.finally(() => this.pending.delete(promise));
  }

  async listen(port: number, logger: Logger): Promise<void> {
    if (this.listening) return;
    this.port = port;
    this.log = logger.child({ component: 'core-http' });
    const server = createServer((req, res) => void this.dispatch(req, res));
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => reject(error);
      server.once('error', onError);
      server.listen(port, () => {
        server.off('error', onError);
        this.listening = true;
        resolve();
      });
    });
    this.server = server;
    this.log.info('HTTP-сервер ядра слушает', { port });
  }

  async close(): Promise<void> {
    const server = this.server;
    if (!server || !this.listening) return;
    // Порядок остановки: (1) перестаём принимать новые запросы [server.close инициирует это],
    // (2) дожидаемся фоновых inbound-задач с предельным таймаутом, (3) принудительно рвём
    // зависшие соединения (CRM keep-alive/SSE иначе держат server.close() бесконечно).
    this.listening = false;
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    await this.drainPending();
    // closeAllConnections доступен с Node 18.2; рвём оставшиеся keep-alive/SSE-соединения.
    server.closeAllConnections?.();
    await closed;
    this.server = null;
  }

  /** Дождаться фоновых задач с предельным таймаутом (не блокируем остановку навсегда). */
  private async drainPending(): Promise<void> {
    if (this.pending.size === 0) return;
    const all = Promise.allSettled([...this.pending]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const guard = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        this.log?.warn('drain: фоновые задачи не завершились в срок', {
          pending: this.pending.size,
        });
        resolve();
      }, DRAIN_TIMEOUT_MS);
      if (timer && typeof timer.unref === 'function') timer.unref();
    });
    await Promise.race([all.then(() => undefined), guard]);
    if (timer) clearTimeout(timer);
  }

  private match(
    method: string,
    pathname: string,
  ): { route: CompiledRoute; params: Record<string, string> } | null {
    for (const route of this.routes) {
      if (route.method !== method) continue;
      const m = route.regex.exec(pathname);
      if (!m) continue;
      const params: Record<string, string> = {};
      route.paramNames.forEach((name, i) => {
        params[name] = decodeURIComponent(m[i + 1] ?? '');
      });
      return { route, params };
    }
    return null;
  }

  private async dispatch(req: HttpRequest, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? '/', `http://localhost:${this.port}`);
      const method = (req.method ?? 'GET').toUpperCase();
      const matched = this.match(method, url.pathname);
      if (!matched) {
        sendJson(res, 404, { error: 'not_found' });
        return;
      }
      const body = await readBody(req);
      await matched.route.handler({ req, res, url, params: matched.params, body });
      if (!res.writableEnded) res.end();
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        if (!res.headersSent) sendJson(res, 413, { error: 'payload_too_large' });
        else if (!res.writableEnded) res.end();
        return;
      }
      this.log?.error('Ошибка обработки HTTP-запроса', { error });
      if (!res.headersSent) sendJson(res, 500, { error: 'internal_error' });
      else if (!res.writableEnded) res.end();
    }
  }
}

/** Единственный экземпляр сервера ядра на процесс. */
export const coreHttpServer = new CoreHttpServer();
