// OWNER: PROMPT 2 (Каналы + Ingress + HTTP-сервер ядра).
//
// InstagramAdapter — канал Instagram Direct (через Manychat Send Content API).

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { coreHttpServer } from '../admin/coreHttpServer.js';
import type { AppConfig } from '../config/env.js';
import type { Logger } from '../config/logger.js';
import type {
  ChannelAdapter,
  IncomingMessage,
  IncomingMessageHandler,
  MediaPayload,
} from '../domain/index.js';
import {
  setInstagramInboundHandler,
  type InstagramInboundPayload,
} from './instagramWebhookBus.js';

export interface InstagramAdapterDeps {
  config: AppConfig;
  logger: Logger;
}

const MANYCHAT_API_URL = 'https://api.manychat.com/fb/sending/sendContent';
const execFileAsync = promisify(execFile);
const VOICE_DIR = path.join(os.tmpdir(), 'ig-voice');
const VOICE_TTL_MS = 60 * 60 * 1000;
const PUBLIC_BASE_URL = (
  process.env.PUBLIC_BASE_URL || 'https://hypsometrically-proconciliation-shavonda.ngrok-free.dev'
).replace(/\/+$/, '');
const DEFAULT_MANYCHAT_API_KEY = '5876281:1c6515552f32b746dee197f32f1e4d7b';

export function createInstagramAdapter(deps: InstagramAdapterDeps): ChannelAdapter {
  const log = deps.logger.child({ adapter: 'instagram' });
  let handler: IncomingMessageHandler | null = null;

  // Раздача сгенерированных голосовых файлов (Instagram забирает аудио по публичному HTTPS-URL).
  coreHttpServer.register('GET', '/media/voice/:file', async (ctx) => {
    const file = ctx.params.file ?? '';
    if (!/^[0-9a-f-]{36}\.m4a$/.test(file)) {
      ctx.res.writeHead(404);
      ctx.res.end();
      return;
    }
    try {
      const data = await fsp.readFile(path.join(VOICE_DIR, file));
      ctx.res.writeHead(200, {
        'content-type': 'audio/mp4',
        'content-length': data.length,
        'cache-control': 'public, max-age=3600',
      });
      ctx.res.end(data);
    } catch {
      ctx.res.writeHead(404);
      ctx.res.end();
    }
  });

  async function cleanupVoice(): Promise<void> {
    try {
      const now = Date.now();
      for (const f of await fsp.readdir(VOICE_DIR)) {
        const fp = path.join(VOICE_DIR, f);
        const st = await fsp.stat(fp);
        if (now - st.mtimeMs > VOICE_TTL_MS) await fsp.unlink(fp);
      }
    } catch {
      // best-effort
    }
  }

  const apiKey =
    process.env.MANYCHAT_API_KEY ||
    process.env.MANYCHAT_API_TOKEN ||
    DEFAULT_MANYCHAT_API_KEY;

  async function handleInbound(payload: InstagramInboundPayload): Promise<void> {
    const rawId =
      payload.subscriber_id ??
      payload.sender_id ??
      payload.user_id ??
      payload.id;

    if (!rawId) {
      log.warn('Instagram inbound пропущен: отсутствует subscriber_id/sender_id', { payload });
      return;
    }

    const rawText =
      typeof payload.text === 'string' && payload.text.trim().length > 0
        ? payload.text.trim()
        : typeof payload.last_input_text === 'string' && payload.last_input_text.trim().length > 0
          ? payload.last_input_text.trim()
          : '';

    if (!rawText) {
      log.warn('Instagram inbound пропущен: пустой текст', { payload });
      return;
    }

    const subscriberId = String(rawId).trim();
    const messageId = `ig_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;

    const incoming: IncomingMessage = {
      id: messageId,
      channel: 'instagram',
      from: `ig:${subscriberId}`,
      kind: 'text',
      text: rawText,
      timestamp: Date.now(),
      raw: payload,
    };

    if (!handler) {
      log.warn('Instagram inbound: handler не зарегистрирован', { messageId, subscriberId });
      return;
    }

    try {
      log.info('Instagram inbound получен и передан оркестратору', {
        id: messageId,
        from: `ig:${subscriberId}`,
        subscriberId,
        textLen: rawText.length,
      });
      await handler(incoming);
    } catch (error) {
      log.error('Ошибка обработки Instagram inbound сообщения', { messageId, error });
    }
  }

  return {
    onMessage(next: IncomingMessageHandler): void {
      handler = next;
      setInstagramInboundHandler(handleInbound);
      log.info('Instagram onMessage зарегистрирован');
    },

    async start(): Promise<void> {
      setInstagramInboundHandler(handleInbound);
      log.info('InstagramAdapter запущен');
    },

    async stop(): Promise<void> {
      setInstagramInboundHandler(null);
      log.info('InstagramAdapter остановлен');
    },

    async sendText(to: string, text: string): Promise<void> {
      const cleanIdStr = to.replace(/^ig:/i, '').replace(/^manychat:/i, '').trim();
      const subscriberId = parseInt(cleanIdStr, 10);

      if (isNaN(subscriberId) || subscriberId <= 0) {
        log.error('Instagram sendText: невалидный subscriber_id', { to });
        throw new Error(`Invalid Manychat subscriber_id: ${to}`);
      }

      const payload = {
        subscriber_id: subscriberId,
        data: {
          version: 'v2',
          content: {
            type: 'instagram',
            messages: [
              {
                type: 'text',
                text: text,
              },
            ],
          },
        },
      };

      log.info('Instagram sendText: отправка запроса в Manychat API', {
        url: MANYCHAT_API_URL,
        subscriberId,
        textLen: text.length,
        hasApiKey: Boolean(apiKey),
      });

      try {
        const res = await fetch(MANYCHAT_API_URL, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify(payload),
        });

        const resText = await res.text();

        if (!res.ok) {
          log.error('Manychat API вернул ошибку отправки', {
            status: res.status,
            subscriberId,
            responseBody: resText,
          });
          throw new Error(`Manychat API Error ${res.status}: ${resText}`);
        }

        log.info('Instagram sendText: сообщение успешно отправлено клиенту', {
          status: res.status,
          subscriberId,
          responseBody: resText,
        });
      } catch (error: any) {
        log.error('Исключение при вызове Manychat API', {
          subscriberId,
          error: error?.message || error,
        });
        throw error;
      }
    },

    async sendVoice(to: string, audio: Uint8Array | Buffer): Promise<void> {
      const cleanIdStr = to.replace(/^ig:/i, '').replace(/^manychat:/i, '').trim();
      const subscriberId = parseInt(cleanIdStr, 10);
      if (isNaN(subscriberId) || subscriberId <= 0) {
        throw new Error(`Invalid Manychat subscriber_id: ${to}`);
      }

      await fsp.mkdir(VOICE_DIR, { recursive: true });
      void cleanupVoice();
      const id = randomUUID();
      const inFile = path.join(VOICE_DIR, `${id}.src`);
      const outFile = path.join(VOICE_DIR, `${id}.m4a`);
      await fsp.writeFile(inFile, audio);
      try {
        await execFileAsync('ffmpeg', ['-y', '-i', inFile, '-vn', '-c:a', 'aac', '-b:a', '64k', outFile]);
      } finally {
        await fsp.unlink(inFile).catch(() => undefined);
      }

      const url = `${PUBLIC_BASE_URL}/media/voice/${id}.m4a`;
      const payload = {
        subscriber_id: subscriberId,
        data: { version: 'v2', content: { type: 'instagram', messages: [{ type: 'audio', url }] } },
      };
      log.info('Instagram sendVoice: отправка аудио в Manychat API', { subscriberId, url });
      const res = await fetch(MANYCHAT_API_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(payload),
      });
      const resText = await res.text();
      if (!res.ok) {
        log.error('Manychat API вернул ошибку отправки аудио', { status: res.status, responseBody: resText });
        throw new Error(`Manychat API Error ${res.status}: ${resText}`);
      }
      log.info('Instagram sendVoice: аудио отправлено', { status: res.status, subscriberId, responseBody: resText });
    },

    async downloadMedia(message: IncomingMessage): Promise<MediaPayload> {
      return {
        data: new Uint8Array(),
        mimeType: message.attachment?.mimeType || 'application/octet-stream',
      };
    },
  };
}
