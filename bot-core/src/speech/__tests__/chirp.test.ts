import { describe, expect, it } from 'vitest';
import { createLogger } from '../../config/logger.js';
import type { AppConfig } from '../../config/env.js';
import { createChirpSpeechService } from '../chirp.js';

function makeConfig(): AppConfig {
  return {
    appEnv: 'test',
    port: 3000,
    logLevel: 'error',
    openai: {
      apiKey: 'test-key',
      model: 'gpt-4o',
      embeddingModel: 'text-embedding-3-small',
      whisperModel: 'whisper-1',
      visionModel: 'gpt-4o',
    },
    llm: { provider: 'openai' },
    speech: {
      provider: 'google',
      ttsProvider: 'gemini',
      ttsModel: 'google/gemini-flash-tts',
      ttsVoice: 'gemini-echo',
      voiceTextDuplication: false,
      geminiApiKey: null,
      geminiTtsVoice: 'Puck',
      openrouterTtsVoice: 'echo',
      google: {
        projectId: 'project-277e9cfc-dc8b-4f8f-896',
        location: 'us-central1',
        recognizer: 'doctor-chirp',
        model: 'chirp_2',
      },
    },
    vertex: {
      projectId: 'project-277e9cfc-dc8b-4f8f-896',
      location: 'us-central1',
      model: 'gemini-2.5-flash',
      fallbackModel: 'gemini-2.5-flash',
      thinkingBudget: 128,
      serviceAccountJson: null,
    },
    supabase: {
      url: 'https://example.supabase.co',
      publishableKey: null,
      secretKey: 'test-secret',
      databaseUrl: null,
      directUrl: null,
    },
    lightrag: {
      url: 'http://localhost:9621',
      apiKey: null,
    },
    channel: 'baileys',
    baileys: { sessionPath: './auth', whitelist: [] },
    whatsappCloud: { token: null, phoneNumberId: null, metaAppSecret: null, metaVerifyToken: null },
    instagram: {
      enabled: false,
      provider: 'respond',
      apiToken: null,
      channelId: null,
      webhookSecret: null,
      pollIntervalMs: 0,
      uchat: { apiToken: null, baseUrl: 'https://www.uchat.com.au/api', webhookSecret: null },
      chatplace: { apiToken: null, mcpUrl: 'https://mcp.chatplace.io/mcp', botId: null, webhookSecret: null },
    },
    manager: {
      whatsapp: null,
      timezone: 'Asia/Almaty',
      workStartHour: 9,
      workEndHour: 18,
      escalationNumbers: [],
      escalationStaggerMs: 2500,
      escalationReactivateMs: 86400000,
      pauseOnReplyEnabled: true,
      pauseResumeHour: 10,
    },
    business: { address: 'Addr', hours: '9-19', phone: '123', whatsapp: '123' },
    oneC: { mode: 'mock', baseUrl: null, user: null, password: null },
    admin: { apiKey: null },
    aggregation: { enabled: true, windowMs: 25000, maxMs: 90000, recoverySweepMs: 30000 },
  };
}

describe('createChirpSpeechService', () => {
  const fakeTokenProvider = {
    async getToken() {
      return 'fake-google-token';
    },
  };

  it('успешно транскрибирует аудио на русском языке (ru-RU)', async () => {
    const fakeFetch: typeof fetch = async (url, init) => {
      expect(url.toString()).toContain('/recognizers/doctor-chirp:recognize');
      const body = JSON.parse(init?.body as string);
      expect(body.config.languageCodes).toEqual(['ru-RU']);
      expect(body.content).toBeTruthy();

      return new Response(
        JSON.stringify({
          results: [
            {
              alternatives: [{ transcript: 'Здравствуйте, есть ли в наличии ингалятор?', confidence: 0.95 }],
              languageCode: 'ru-RU',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const service = createChirpSpeechService({
      tokenProvider: fakeTokenProvider,
      config: makeConfig(),
      logger: createLogger({ sink: () => {} }),
      fetchImpl: fakeFetch,
    });

    const result = await service.transcribe({
      data: new Uint8Array([1, 2, 3, 4]),
      mimeType: 'audio/ogg',
      languageHint: 'ru',
    });

    expect(result.text).toBe('Здравствуйте, есть ли в наличии ингалятор?');
    expect(result.language).toBe('ru');
  });

  it('успешно транскрибирует аудио на казахском языке (kk-KZ)', async () => {
    const fakeFetch: typeof fetch = async (url, init) => {
      const body = JSON.parse(init?.body as string);
      expect(body.config.languageCodes).toEqual(['kk-KZ']);

      return new Response(
        JSON.stringify({
          results: [
            {
              alternatives: [{ transcript: 'Сәлеметсіз бе, ингалятор бағасы қанша?', confidence: 0.98 }],
              languageCode: 'kk-KZ',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const service = createChirpSpeechService({
      tokenProvider: fakeTokenProvider,
      config: makeConfig(),
      logger: createLogger({ sink: () => {} }),
      fetchImpl: fakeFetch,
    });

    const result = await service.transcribe({
      data: new Uint8Array([1, 2, 3, 4]),
      mimeType: 'audio/ogg',
      languageHint: 'kz',
    });

    expect(result.text).toBe('Сәлеметсіз бе, ингалятор бағасы қанша?');
    expect(result.language).toBe('kz');
  });

  it('выбрасывает ошибку при пустом аудио', async () => {
    const service = createChirpSpeechService({
      tokenProvider: fakeTokenProvider,
      config: makeConfig(),
      logger: createLogger({ sink: () => {} }),
    });

    await expect(
      service.transcribe({
        data: new Uint8Array([]),
        mimeType: 'audio/ogg',
      }),
    ).rejects.toThrow('пустое аудио');
  });
});
