// Тесты адаптера Vertex (Gemini): конвертация OpenAI-параметров в `:generateContent` и обратно
// (система/история/инструменты/tool_choice/thinking-бюджет/vision), фолбэк pro→flash по
// ретраябельным ошибкам и проброс неретраябельных. Сеть замокана (fetchImpl), токен — стаб.

import { describe, expect, it, vi } from 'vitest';
import type OpenAI from 'openai';
import type { AppConfig } from '../../config/env.js';
import { createLogger } from '../../config/logger.js';
import {
  VertexError,
  createVertexChatCompletions,
  fromGeminiResponse,
  toGeminiRequest,
  type GeminiResponse,
} from '../vertex.js';

const logger = createLogger({ level: 'error', sink: () => {} });
const tokens = { getToken: vi.fn().mockResolvedValue('stub-token') };

const config = {
  vertex: {
    projectId: 'citric-shine-501200-m8',
    location: 'us-central1',
    model: 'gemini-2.5-pro',
    fallbackModel: 'gemini-2.5-flash',
    thinkingBudget: 128,
    serviceAccountJson: '{}',
  },
} as unknown as AppConfig;

function geminiOk(parts: unknown[], finishReason = 'STOP'): Response {
  const body: GeminiResponse = {
    candidates: [{ content: { role: 'model', parts: parts as never }, finishReason }],
    usageMetadata: {
      promptTokenCount: 100,
      candidatesTokenCount: 20,
      thoughtsTokenCount: 64,
      totalTokenCount: 184,
    },
  };
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('toGeminiRequest', () => {
  it('склеивает system-сообщения в systemInstruction, историю — в contents', () => {
    const request = toGeminiRequest(
      {
        model: 'ignored',
        max_completion_tokens: 800,
        messages: [
          { role: 'system', content: 'Промпт.' },
          { role: 'system', content: 'Сводка.' },
          { role: 'user', content: 'Здравствуйте' },
          { role: 'assistant', content: 'Добрый день!' },
          { role: 'user', content: 'Тонометр есть?' },
        ],
      },
      128,
    );

    expect(request.systemInstruction?.parts[0]?.text).toBe('Промпт.\n\nСводка.');
    expect(request.contents).toEqual([
      { role: 'user', parts: [{ text: 'Здравствуйте' }] },
      { role: 'model', parts: [{ text: 'Добрый день!' }] },
      { role: 'user', parts: [{ text: 'Тонометр есть?' }] },
    ]);
    // thinking-токены входят в maxOutputTokens → лимит расширен на бюджет.
    expect(request.generationConfig.maxOutputTokens).toBe(800 + 128);
    expect(request.generationConfig.thinkingConfig).toEqual({ thinkingBudget: 128 });
  });

  it('конвертирует tool_calls/tool-ответы и склеивает параллельные functionResponse в один ход', () => {
    const request = toGeminiRequest(
      {
        model: 'ignored',
        messages: [
          { role: 'user', content: 'Цена тонометра и ингалятора?' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'call_1',
                type: 'function',
                function: { name: 'check_availability', arguments: '{"query":"тонометр"}' },
              },
              {
                id: 'call_2',
                type: 'function',
                function: { name: 'check_availability', arguments: '{"query":"ингалятор"}' },
              },
            ],
          },
          { role: 'tool', tool_call_id: 'call_1', content: '{"disposition":"in_stock"}' },
          { role: 'tool', tool_call_id: 'call_2', content: 'просто текст' },
        ],
      },
      0,
    );

    expect(request.contents[1]).toEqual({
      role: 'model',
      parts: [
        { functionCall: { name: 'check_availability', args: { query: 'тонометр' } } },
        { functionCall: { name: 'check_availability', args: { query: 'ингалятор' } } },
      ],
    });
    // Оба tool-ответа склеены в ОДИН user-ход с двумя functionResponse.
    expect(request.contents[2]).toEqual({
      role: 'user',
      parts: [
        {
          functionResponse: {
            name: 'check_availability',
            response: { disposition: 'in_stock' },
          },
        },
        {
          functionResponse: { name: 'check_availability', response: { result: 'просто текст' } },
        },
      ],
    });
  });

  it('транслирует определения инструментов и все варианты tool_choice', () => {
    const base: OpenAI.ChatCompletionCreateParamsNonStreaming = {
      model: 'ignored',
      messages: [{ role: 'user', content: 'q' }],
      tools: [
        {
          type: 'function',
          function: {
            name: 'knowledge_search',
            description: 'поиск знаний',
            parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
          },
        },
      ],
    };

    const auto = toGeminiRequest({ ...base, tool_choice: 'auto' }, 0);
    expect(auto.tools?.[0]?.functionDeclarations[0]).toEqual({
      name: 'knowledge_search',
      description: 'поиск знаний',
      parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    });
    expect(auto.toolConfig?.functionCallingConfig).toEqual({ mode: 'AUTO' });

    const none = toGeminiRequest({ ...base, tool_choice: 'none' }, 0);
    expect(none.toolConfig?.functionCallingConfig).toEqual({ mode: 'NONE' });

    const forced = toGeminiRequest(
      { ...base, tool_choice: { type: 'function', function: { name: 'knowledge_search' } } },
      0,
    );
    expect(forced.toolConfig?.functionCallingConfig).toEqual({
      mode: 'ANY',
      allowedFunctionNames: ['knowledge_search'],
    });
  });

  it('vision: data-URL картинки → inlineData; внешний URL → ошибка', () => {
    const request = toGeminiRequest(
      {
        model: 'ignored',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Фото без подписи.' },
              { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,QUJD' } },
            ],
          },
        ],
      },
      0,
    );
    expect(request.contents[0]?.parts).toEqual([
      { text: 'Фото без подписи.' },
      { inlineData: { mimeType: 'image/jpeg', data: 'QUJD' } },
    ]);

    expect(() =>
      toGeminiRequest(
        {
          model: 'ignored',
          messages: [
            {
              role: 'user',
              content: [{ type: 'image_url', image_url: { url: 'https://example.com/a.jpg' } }],
            },
          ],
        },
        0,
      ),
    ).toThrow(VertexError);
  });
});

describe('fromGeminiResponse', () => {
  it('текстовый ответ → message.content, thinking-части отфильтрованы', () => {
    const completion = fromGeminiResponse(
      {
        candidates: [
          {
            content: {
              parts: [{ text: 'внутренние мысли', thought: true }, { text: 'Здравствуйте!' }],
            },
            finishReason: 'STOP',
          },
        ],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
      },
      'gemini-2.5-pro',
    );

    const choice = completion.choices[0]!;
    expect(choice.message.content).toBe('Здравствуйте!');
    expect(choice.message.tool_calls).toBeUndefined();
    expect(choice.finish_reason).toBe('stop');
    expect(completion.usage?.prompt_tokens).toBe(10);
    expect(completion.usage?.completion_tokens).toBe(5);
  });

  it('functionCall → tool_calls с JSON-строкой аргументов и finish_reason=tool_calls', () => {
    const completion = fromGeminiResponse(
      {
        candidates: [
          {
            content: {
              parts: [{ functionCall: { name: 'check_availability', args: { query: 'тонометр' } } }],
            },
          },
        ],
      },
      'gemini-2.5-pro',
    );

    const choice = completion.choices[0]!;
    expect(choice.finish_reason).toBe('tool_calls');
    expect(choice.message.tool_calls).toEqual([
      {
        id: 'call_1',
        type: 'function',
        function: { name: 'check_availability', arguments: '{"query":"тонометр"}' },
      },
    ]);
  });

  it('MAX_TOKENS → finish_reason=length', () => {
    const completion = fromGeminiResponse(
      { candidates: [{ content: { parts: [{ text: 'обрез' }] }, finishReason: 'MAX_TOKENS' }] },
      'gemini-2.5-pro',
    );
    expect(completion.choices[0]?.finish_reason).toBe('length');
  });
});

describe('createVertexChatCompletions (фолбэк)', () => {
  const params: OpenAI.ChatCompletionCreateParamsNonStreaming = {
    model: 'ignored',
    messages: [{ role: 'user', content: 'Здравствуйте' }],
  };

  it('успех основной модели: запрос уходит на endpoint us-central1 с Bearer-токеном', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(geminiOk([{ text: 'Привет!' }]));
    const chat = createVertexChatCompletions({
      config,
      logger,
      tokens,
      fetchImpl: fetchImpl,
    });

    const completion = await chat.create(params);
    expect(completion.choices[0]?.message.content).toBe('Привет!');
    expect(completion.model).toBe('gemini-2.5-pro');

    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      'https://us-central1-aiplatform.googleapis.com/v1/projects/citric-shine-501200-m8' +
        '/locations/us-central1/publishers/google/models/gemini-2.5-pro:generateContent',
    );
    expect((init.headers as Record<string, string>)['Authorization']).toBe('Bearer stub-token');
  });

  it('429 на pro → автоматический фолбэк на flash', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response('quota', { status: 429 }))
      .mockResolvedValueOnce(geminiOk([{ text: 'Ответ flash' }]));
    const chat = createVertexChatCompletions({
      config,
      logger,
      tokens,
      fetchImpl: fetchImpl,
    });

    const completion = await chat.create(params);
    expect(completion.choices[0]?.message.content).toBe('Ответ flash');
    expect(completion.model).toBe('gemini-2.5-flash');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect((fetchImpl.mock.calls[1] as [string])[0]).toContain('gemini-2.5-flash:generateContent');
  });

  it('пустой ответ pro (без candidates) → фолбэк на flash', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response('{}', { status: 200 }))
      .mockResolvedValueOnce(geminiOk([{ text: 'ок' }]));
    const chat = createVertexChatCompletions({
      config,
      logger,
      tokens,
      fetchImpl: fetchImpl,
    });

    const completion = await chat.create(params);
    expect(completion.model).toBe('gemini-2.5-flash');
  });

  it('403 (авторизация) → сразу исключение, БЕЗ фолбэка', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('forbidden', { status: 403 }));
    const chat = createVertexChatCompletions({
      config,
      logger,
      tokens,
      fetchImpl: fetchImpl,
    });

    await expect(chat.create(params)).rejects.toThrow('HTTP 403');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('сбой обеих моделей → исключение (его ловит существующий контур эскалации)', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('down', { status: 503 }));
    const chat = createVertexChatCompletions({
      config,
      logger,
      tokens,
      fetchImpl: fetchImpl,
    });

    await expect(chat.create(params)).rejects.toThrow('HTTP 503');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('перенаправляет запросы на endpointBase (прокси), если задан', async () => {
    const customConfig = {
      ...config,
      vertex: {
        ...config.vertex,
        endpointBase: 'http://doctor_gemini_proxy:4000',
      },
    };
    const fetchImpl = vi.fn().mockResolvedValue(geminiOk([{ text: 'Ответ от прокси' }]));
    const chat = createVertexChatCompletions({
      config: customConfig,
      logger,
      tokens,
      fetchImpl: fetchImpl,
    });

    const completion = await chat.create(params);
    expect(completion.choices[0]?.message.content).toBe('Ответ от прокси');
    const [url] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      'http://doctor_gemini_proxy:4000/v1/projects/citric-shine-501200-m8' +
        '/locations/us-central1/publishers/google/models/gemini-2.5-pro:generateContent',
    );
  });
});
