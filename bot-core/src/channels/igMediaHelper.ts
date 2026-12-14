// Общий хелпер для Instagram-адаптеров (respond.io и UChat):
// разбиение длинных сообщений (лимит IG Direct = 1000 символов) и раздача голосовых .m4a по HTTPS.

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { coreHttpServer } from '../admin/coreHttpServer.js';

const execFileAsync = promisify(execFile);
const VOICE_DIR = path.join(os.tmpdir(), 'ig-voice');
const VOICE_TTL_MS = 60 * 60 * 1000;
export const IG_TEXT_LIMIT = 1000;

let voiceRouteRegistered = false;

export function getPublicBaseUrl(): string {
  return (process.env.PUBLIC_BASE_URL || 'https://52-63-216-84.sslip.io').replace(/\/+$/, '');
}

export function splitInstagramText(text: string, limit = IG_TEXT_LIMIT): string[] {
  const chunks: string[] = [];
  let rest = text.trim();
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    const cut = Math.max(window.lastIndexOf('\n'), window.lastIndexOf('. '), window.lastIndexOf(' '));
    const at = cut > limit / 2 ? cut + 1 : limit;
    chunks.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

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

export function registerInstagramVoiceRoute(): void {
  if (voiceRouteRegistered) return;
  voiceRouteRegistered = true;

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
}

export async function prepareInstagramVoiceUrl(audio: Uint8Array | Buffer): Promise<string> {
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
  return `${getPublicBaseUrl()}/media/voice/${id}.m4a`;
}
