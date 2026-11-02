// OWNER: PROMPT 8 — тесты SpeechService. Замокан НАТИВНЫЙ fetch (загрузка идёт напрямую multipart,
// в обход openai-SDK — см. whisper.ts). Проверяют mime→расширение, маппинг языка ru/kz↔kk,
// автодетект, эндпоинт/заголовок, пустое аудио, сетевой сбой и не-2xx ответ.

import { afterEach, describe, expect, it, vi } from 'vitest';
import type OpenAI from 'openai';
import type { AppConfig } from '../../config/env.js';
import { createLogger } from '../../config/logger.js';
import { createSpeechService, SpeechServiceError } from '../whisper.js';

type Reply = { status?: number; json?: unknown; body?: string; throw?: unknown };

function setup() {
  const openai = { baseURL: 'https://api.openai.com/v1' } as unknown as OpenAI;
  const config = {
    openai: { whisperModel: 'whisper-1', apiKey: 'test-key' },
  } as unknown as AppConfig;
  const service = createSpeechService({ openai, config, logger: createLogger({ sink: () => {} }) });

  const queue: Reply[] = [];
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const next = queue.shift() ?? { status: 200, json: { text: '' } };
    if (next.throw) throw next.throw;
    return new Response(next.body ?? JSON.stringify(next.json ?? {}), { status: next.status ?? 200 });
  });
  vi.stubGlobal('fetch', fetchMock);

  return {
    service,
    fetchMock,
    calls,
    reply: (json: unknown, status = 200): number => queue.push({ status, json }),
    replyRaw: (body: string, status: number): number => queue.push({ status, body }),
    replyThrow: (err: unknown): number => queue.push({ throw: err }),
  };
}

afterEach(() => vi.unstubAllGlobals());

const bytes = new Uint8Array([1, 2, 3, 4]);

function form(call: { init: RequestInit }): FormData {
  return call.init.body as FormData;
}

describe('SpeechService.transcribe', () => {
  it('mime audio/ogg → файл .ogg, модель/формат/язык в multipart, эндпоинт и Bearer', async () => {
    const { service, calls, reply } = setup();
    reply({ text: ' привет ', language: 'russian' });

    const result = await service.transcribe({ data: bytes, mimeType: 'audio/ogg', languageHint: 'ru' });

    const f = form(calls[0]!);
    expect(calls[0]!.url).toBe('https://api.openai.com/v1/audio/transcriptions');
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe('Bearer test-key');
    expect((f.get('file') as File).name).toBe('voice.ogg');
    expect(f.get('model')).toBe('whisper-1');
    expect(f.get('response_format')).toBe('verbose_json');
    expect(f.get('language')).toBe('ru');
    expect(result.text).toBe('привет'); // обрезка пробелов
    expect(result.language).toBe('ru');
  });

  it('B7: mime с codec-параметрами нормализуется по базовому типу (не fallback .ogg)', async () => {
    const { service, calls, reply } = setup();
    reply({ text: 'ок', language: 'russian' });
    reply({ text: 'ок', language: 'russian' });
    reply({ text: 'ок', language: 'russian' });

    await service.transcribe({ data: bytes, mimeType: 'audio/mp4; codecs="mp4a.40.2"' });
    expect((form(calls[0]!).get('file') as File).name).toBe('voice.m4a');

    await service.transcribe({ data: bytes, mimeType: 'audio/aac' });
    expect((form(calls[1]!).get('file') as File).name).toBe('voice.aac');

    await service.transcribe({ data: bytes, mimeType: 'audio/ogg; codecs=opus' });
    expect((form(calls[2]!).get('file') as File).name).toBe('voice.ogg');
  });

  it('подсказка kz → Whisper получает kk; определённый kazakh → домен kz', async () => {
    const { service, calls, reply } = setup();
    reply({ text: 'сәлем', language: 'kazakh' });

    const result = await service.transcribe({ data: bytes, mimeType: 'audio/ogg', languageHint: 'kz' });

    expect(form(calls[0]!).get('language')).toBe('kk'); // ISO-639-1 казахского
    expect(result.language).toBe('kz');
  });

  it('подсказка unknown → язык не передаётся (автодетект Whisper)', async () => {
    const { service, calls, reply } = setup();
    reply({ text: 'hello', language: 'english' });

    await service.transcribe({ data: bytes, mimeType: 'audio/ogg', languageHint: 'unknown' });

    expect(form(calls[0]!).get('language')).toBeNull();
  });

  it('неизвестный определённый язык → language домена не выставляется', async () => {
    const { service, reply } = setup();
    reply({ text: 'hello', language: 'english' });
    const result = await service.transcribe({ data: bytes, mimeType: 'audio/ogg' });
    expect(result.language).toBeUndefined();
    expect(result.text).toBe('hello');
  });

  it('пустое аудио → SpeechServiceError без запроса в Whisper', async () => {
    const { service, fetchMock } = setup();
    await expect(
      service.transcribe({ data: new Uint8Array(0), mimeType: 'audio/ogg' }),
    ).rejects.toBeInstanceOf(SpeechServiceError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('сетевой сбой fetch → SpeechServiceError', async () => {
    const { service, replyThrow } = setup();
    replyThrow(new Error('network down'));
    await expect(
      service.transcribe({ data: bytes, mimeType: 'audio/ogg' }),
    ).rejects.toBeInstanceOf(SpeechServiceError);
  });

  it('не-2xx ответ Whisper → SpeechServiceError', async () => {
    const { service, replyRaw } = setup();
    replyRaw('{"error":"server"}', 500);
    await expect(
      service.transcribe({ data: bytes, mimeType: 'audio/ogg' }),
    ).rejects.toBeInstanceOf(SpeechServiceError);
  });
});
