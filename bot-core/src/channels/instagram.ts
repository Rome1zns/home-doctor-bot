// OWNER: PROMPT 2 (Каналы + Ingress + HTTP-сервер ядра).
//
// InstagramAdapter — канал Instagram Direct через Inrō MCP (https://api.inro.social/mcp).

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

const execFileAsync = promisify(execFile);
const VOICE_DIR = path.join(os.tmpdir(), 'ig-voice');
const VOICE_TTL_MS = 60 * 60 * 1000;
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || 'https://52-63-216-84.sslip.io').replace(
  /\/+$/,
  '',
);

const INRO_MCP_URL = process.env.INRO_MCP_URL || 'https://api.inro.social/mcp';
const INRO_API_KEY = process.env.INRO_API_KEY || '';

let rpcId = 0;

/** Вызов инструмента Inrō MCP (JSON-RPC tools/call) — общий для sendText/sendVoice. */
async function callInroTool(toolName: string, args: Record<string, unknown>): Promise<unknown> {
  const res = await fetch(INRO_MCP_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${INRO_API_KEY}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: ++rpcId,
      method: 'tools/call',
      params: { name: toolName, arguments: args },
    }),
  });

  const resText = await res.text();
  if (!res.ok) {
    throw new Error(`Inrō MCP HTTP ${res.status}: ${resText}`);
  }

  const parsed = JSON.parse(resText);
  if (parsed.error) {
    throw new Error(`Inrō MCP RPC error: ${JSON.stringify(parsed.error)}`);
  }
  if (parsed.result?.isError) {
    throw new Error(`Inrō tool error: ${parsed.result.content?.[0]?.text ?? resText}`);
  }
  const text = parsed.result?.content?.[0]?.text;
  return text ? JSON.parse(text) : parsed.result;
}

export function createInstagramAdapter(deps: InstagramAdapterDeps): ChannelAdapter {
  const log = deps.logger.child({ adapter: 'instagram' });
  let handler: IncomingMessageHandler | null = null;

  // Раздача сгенерированных голосовых файлов (Inrō забирает аудио по публичному HTTPS-URL).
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

  function parseContactId(to: string): number {
    const cleanIdStr = to.replace(/^ig:/i, '').trim();
    const contactId = parseInt(cleanIdStr, 10);
    if (isNaN(contactId) || contactId <= 0) {
      throw new Error(`Invalid Inrō contact id: ${to}`);
    }
    return contactId;
  }

  async function handleInbound(payload: InstagramInboundPayload): Promise<void> {
    if (payload.event && payload.event !== 'message.received') {
      return; // contact.created/updated и т.п. — не входящие сообщения
    }

    const data = payload.data ?? payload; // конверт {event,data} либо плоский тест-пейлоад
    const contact = data.contact;
    const message = data.message;

    if (!contact?.id || !message) {
      log.warn('Instagram inbound пропущен: нет contact/message в payload', { payload });
      return;
    }

    if (message.received === false) {
      return; // эхо собственного исходящего сообщения, не входящее
    }

    const rawText = typeof message.content === 'string' ? message.content.trim() : '';
    if (!rawText) {
      log.warn('Instagram inbound пропущен: пустой текст', { payload });
      return;
    }

    const messageId = `ig_${message.id}`;
    const incoming: IncomingMessage = {
      id: messageId,
      channel: 'instagram',
      from: `ig:${contact.id}`,
      kind: 'text',
      text: rawText,
      timestamp: message.received_at ? Date.parse(message.received_at) : Date.now(),
      raw: payload,
    };

    if (!handler) {
      log.warn('Instagram inbound: handler не зарегистрирован', { messageId, contactId: contact.id });
      return;
    }

    try {
      log.info('Instagram inbound получен и передан оркестратору', {
        id: messageId,
        from: `ig:${contact.id}`,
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
      log.info('InstagramAdapter (Inrō) запущен');
    },

    async stop(): Promise<void> {
      setInstagramInboundHandler(null);
      log.info('InstagramAdapter остановлен');
    },

    async sendText(to: string, text: string): Promise<void> {
      if (!INRO_API_KEY) {
        log.warn('Instagram sendText пропущен: INRO_API_KEY не задан', { to });
        return;
      }
      const contactId = parseContactId(to);
      log.info('Instagram sendText: отправка через Inrō', { contactId, textLen: text.length });
      try {
        const result = await callInroTool('send_message', {
          contact_ids: [contactId],
          content: text,
        });
        log.info('Instagram sendText: сообщение поставлено в очередь Inrō', { contactId, result });
      } catch (error: any) {
        log.error('Ошибка при вызове Inrō send_message', { contactId, error: error?.message || error });
        throw error;
      }
    },

    async sendVoice(to: string, audio: Uint8Array | Buffer): Promise<void> {
      if (!INRO_API_KEY) {
        log.warn('Instagram sendVoice пропущен: INRO_API_KEY не задан', { to });
        return;
      }
      const contactId = parseContactId(to);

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
      log.info('Instagram sendVoice: отправка аудио через Inrō', { contactId, url });
      try {
        const result = await callInroTool('send_message', {
          contact_ids: [contactId],
          message_type: 'audio',
          audio: url,
        });
        log.info('Instagram sendVoice: аудио поставлено в очередь Inrō', { contactId, result });
      } catch (error: any) {
        log.error('Ошибка при вызове Inrō send_message (audio)', {
          contactId,
          error: error?.message || error,
        });
        throw error;
      }
    },

    async downloadMedia(message: IncomingMessage): Promise<MediaPayload> {
      return {
        data: new Uint8Array(),
        mimeType: message.attachment?.mimeType || 'application/octet-stream',
      };
    },
  };
}
