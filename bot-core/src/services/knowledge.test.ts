// OWNER: PROMPT 4 (Knowledge: LightRAG). Юнит-тесты HTTP-клиента с замоканным fetch.
// Проходят БЕЗ запущенного LightRAG: мокаем глобальный fetch.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../config/env.js';
import { createLogger } from '../config/logger.js';
import {
  KnowledgeServiceError,
  createKnowledgeService,
  type KnowledgeServiceDeps,
} from './knowledge.js';

const BASE_URL = 'http://lightrag.test';

type FetchMock = ReturnType<typeof vi.fn<(input: string, init: RequestInit) => Promise<Response>>>;

let fetchMock: FetchMock;

function makeDeps(lightrag: { url?: string; apiKey?: string | null } = {}): KnowledgeServiceDeps {
  const config = {
    lightrag: { url: lightrag.url ?? BASE_URL, apiKey: lightrag.apiKey ?? null },
  } as unknown as AppConfig;
  const logger = createLogger({ level: 'error', sink: () => {} });
  return { config, logger };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** Тело первого (или n-го) запроса, разобранное в типизированную форму. */
function sentBody(call = 0): {
  query: string;
  mode: string;
  include_references: boolean;
  top_k: number;
  cosine_threshold: number;
} {
  const init = fetchMock.mock.calls[call]?.[1];
  if (!init || typeof init.body !== 'string') throw new Error('нет тела запроса');
  return JSON.parse(init.body) as {
    query: string;
    mode: string;
    include_references: boolean;
    top_k: number;
    cosine_threshold: number;
  };
}

function sentHeaders(call = 0): Record<string, string> {
  const init = fetchMock.mock.calls[call]?.[1];
  return (init?.headers ?? {}) as Record<string, string>;
}

beforeEach(() => {
  fetchMock = vi.fn<(input: string, init: RequestInit) => Promise<Response>>();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('createKnowledgeService — успешный путь и маппинг', () => {
  it('бьёт POST на {url}/query с дефолтным режимом mix и include_references', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ response: 'Ответ из базы знаний' }));
    const service = createKnowledgeService(makeDeps());

    const result = await service.query('есть ли аналог у Omron CompAir');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, init] = fetchMock.mock.calls[0]!;
    expect(calledUrl).toBe(`${BASE_URL}/query`);
    expect(init.method).toBe('POST');
    const body = sentBody();
    expect(body.query).toBe('есть ли аналог у Omron CompAir');
    expect(body.mode).toBe('mix');
    expect(body.include_references).toBe(true);
    expect(body.top_k).toBe(6);
    expect(body.cosine_threshold).toBe(0.2);
    expect(result.answer).toBe('Ответ из базы знаний');
  });

  it('возвращает ответ ДОСЛОВНО (без сокращения/переформулирования)', async () => {
    const verbatim =
      'Длинный развёрнутый ответ LightRAG.\n\nС несколькими абзацами, списком 1) 2) 3) и хвостовыми пробелами.   ';
    fetchMock.mockResolvedValue(jsonResponse({ response: verbatim }));
    const service = createKnowledgeService(makeDeps());

    const result = await service.query('расскажи подробно');

    expect(result.answer).toBe(verbatim);
  });

  it('маппит references → sources: file_path, при пустом — откат на reference_id, дедуп', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        response: 'Аналоги есть',
        references: [
          { reference_id: 'r1', file_path: 'omron.md' },
          { reference_id: 'r2', file_path: 'omron.md' }, // дубль file_path — отбрасывается
          { reference_id: 'r3', file_path: 'analogs.md' },
          { reference_id: 'r4', file_path: '   ' }, // пустой file_path → откат на reference_id
          { reference_id: 'r5' }, // только reference_id
          { file_path: '' }, // нет ни валидного file_path, ни reference_id → пропуск
        ],
      }),
    );
    const service = createKnowledgeService(makeDeps());

    const result = await service.query('аналоги');

    expect(result.sources).toEqual(['omron.md', 'analogs.md', 'r4', 'r5']);
  });

  it('маппит references[].content → chunks для grounding', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        response: 'Аналоги есть',
        references: [
          { reference_id: 'r1', file_path: 'omron.md', content: ['чанк 1', 'чанк 2'] },
          { reference_id: 'r2', file_path: 'other.md', content: 'чанк 3' },
        ],
      }),
    );
    const service = createKnowledgeService(makeDeps());

    const result = await service.query('аналоги');

    expect(result.chunks).toEqual(['чанк 1', 'чанк 2', 'чанк 3']);
  });

  it('не добавляет sources, если references отсутствуют или пусты', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ response: 'Ответ', references: [] }));
    const service = createKnowledgeService(makeDeps());

    const result = await service.query('вопрос');

    expect(result.sources).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(result, 'sources')).toBe(false);
  });
});

describe('createKnowledgeService — выбор режима и top_k', () => {
  it('прокидывает mode из options и top_k', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ response: 'ок' }));
    const service = createKnowledgeService(makeDeps());

    await service.query('вопрос', { mode: 'local', topK: 5 });

    const body = sentBody();
    expect(body.mode).toBe('local');
    expect(body.top_k).toBe(5);
    expect(body.cosine_threshold).toBe(0.2);
  });

  it('при некорректном top_k шлёт явный безопасный дефолт', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ response: 'ок' }));
    const service = createKnowledgeService(makeDeps());

    await service.query('вопрос', { mode: 'mix', topK: 0 });

    const body = sentBody();
    expect(body.mode).toBe('mix');
    expect(body.top_k).toBe(6);
    expect(body.cosine_threshold).toBe(0.2);
  });

  it('прокидывает cosine_threshold из options', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ response: 'ок' }));
    const service = createKnowledgeService(makeDeps());

    await service.query('вопрос', { cosineThreshold: 0.35 });

    expect(sentBody().cosine_threshold).toBe(0.35);
  });
});

describe('createKnowledgeService — авторизация', () => {
  it('добавляет X-API-Key, когда ключ задан', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ response: 'ок' }));
    const service = createKnowledgeService(makeDeps({ apiKey: 'secret-key' }));

    await service.query('вопрос');

    expect(sentHeaders()['X-API-Key']).toBe('secret-key');
  });

  it('НЕ добавляет X-API-Key, когда ключ не задан', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ response: 'ок' }));
    const service = createKnowledgeService(makeDeps({ apiKey: null }));

    await service.query('вопрос');

    expect('X-API-Key' in sentHeaders()).toBe(false);
  });
});

describe('createKnowledgeService — обработка ошибок', () => {
  it('пустой вопрос → KnowledgeServiceError без сетевого вызова', async () => {
    const service = createKnowledgeService(makeDeps());

    await expect(service.query('   ')).rejects.toBeInstanceOf(KnowledgeServiceError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('ответ без поля response → KnowledgeServiceError', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ foo: 'bar' }));
    const service = createKnowledgeService(makeDeps());

    await expect(service.query('вопрос')).rejects.toBeInstanceOf(KnowledgeServiceError);
  });

  it('пустой текст ответа → KnowledgeServiceError', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ response: '   ' }));
    const service = createKnowledgeService(makeDeps());

    await expect(service.query('вопрос')).rejects.toBeInstanceOf(KnowledgeServiceError);
  });

  it('[no-context] и английский fallback считаются пустым retrieval', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ response: "[no-context] Sorry, I'm not able to answer." }));
    const service = createKnowledgeService(makeDeps());

    await expect(service.query('asdfgh qwerty')).rejects.toBeInstanceOf(KnowledgeServiceError);
  });

  it('не-JSON тело при 200 → KnowledgeServiceError', async () => {
    fetchMock.mockResolvedValue(
      new Response('<<not json>>', { status: 200, headers: { 'content-type': 'text/html' } }),
    );
    const service = createKnowledgeService(makeDeps());

    await expect(service.query('вопрос')).rejects.toBeInstanceOf(KnowledgeServiceError);
  });

  it('4xx → ошибка сразу, без ретраев', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ detail: 'too short' }), { status: 422 }),
    );
    const service = createKnowledgeService(makeDeps());

    const error = await service.query('вопрос').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(KnowledgeServiceError);
    expect((error as KnowledgeServiceError).status).toBe(422);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('createKnowledgeService — ретраи и таймаут', () => {
  it('ретраит на 5xx и возвращает ответ со второй попытки', async () => {
    vi.useFakeTimers();
    fetchMock
      .mockResolvedValueOnce(new Response('upstream down', { status: 503 }))
      .mockResolvedValueOnce(jsonResponse({ response: 'ответ после ретрая' }));
    const service = createKnowledgeService(makeDeps());

    const promise = service.query('вопрос');
    await vi.advanceTimersByTimeAsync(60_000);
    const result = await promise;

    expect(result.answer).toBe('ответ после ретрая');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('исчерпывает ретраи на сетевом сбое → KnowledgeServiceError', async () => {
    vi.useFakeTimers();
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    const service = createKnowledgeService(makeDeps());

    const promise = service.query('вопрос');
    const expectation = expect(promise).rejects.toBeInstanceOf(KnowledgeServiceError);
    await vi.advanceTimersByTimeAsync(60_000);
    await expectation;

    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('таймаут на этапе соединения (abort) трактуется как временный сбой и ретраится', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(
      (_input: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          });
        }),
    );
    const service = createKnowledgeService(makeDeps());

    const promise = service.query('вопрос');
    const expectation = expect(promise).rejects.toBeInstanceOf(KnowledgeServiceError);
    await vi.advanceTimersByTimeAsync(200_000);
    await expectation;

    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('таймаут ВО ВРЕМЯ чтения тела (заголовки есть, тело зависло) тоже прерывается и ретраится', async () => {
    vi.useFakeTimers();
    // fetch резолвится сразу (заголовки), но res.json() висит до abort по signal таймаута.
    fetchMock.mockImplementation((_input: string, init: RequestInit) => {
      const signal = init.signal;
      const hangingResponse = {
        ok: true,
        status: 200,
        json: () =>
          new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', () => {
              reject(Object.assign(new Error('body aborted'), { name: 'AbortError' }));
            });
          }),
      } as unknown as Response;
      return Promise.resolve(hangingResponse);
    });
    const service = createKnowledgeService(makeDeps());

    const promise = service.query('вопрос');
    const expectation = expect(promise).rejects.toBeInstanceOf(KnowledgeServiceError);
    await vi.advanceTimersByTimeAsync(200_000);
    await expectation;

    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
