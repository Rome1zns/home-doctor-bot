// OWNER: PROMPT 8 (Речь: Whisper) — реализация. Сигнатура фабрики/портов заморожена.
//
// SpeechService — распознавание голосовых через Whisper (OpenAI), рус/каз (TZ §15). Бот ПОНИМАЕТ
// голос, но отвечает только текстом (TZ §8.4) — это обеспечивает оркестратор. Здесь только STT:
// байты → текст (+ язык, если модель его вернула).
//
// ВАЖНО (фикс «текст работает, голос — нет» на Node 24): загрузку аудио делаем НАПРЯМУЮ через
// НАТИВНЫЙ fetch + нативные FormData/Blob, а НЕ через openai-SDK. Причина: общий OpenAI-клиент
// сконфигурирован с нативным `globalThis.fetch` (undici) ради gzip-стрима на Node 24
// (см. config/openai.ts). Но openai@4 для Node собирает multipart-загрузку как node-fetch-поток
// (formdata-node + form-data-encoder), который undici-fetch принять не может → `audio.transcriptions`
// падал, а JSON-запросы (текст) работали. Нативные FormData/Blob undici сериализует корректно.
// Ключ берём из конфига, эндпоинт — из baseURL клиента (единый ключ OpenAI на всё, TZ §15).

import type { LlmClient } from '../llm/types.js';
import type { AppConfig } from '../config/env.js';
import type { Logger } from '../config/logger.js';
import type { Language, SpeechService, TranscribeInput, Transcript } from '../domain/index.js';

export interface SpeechServiceDeps {
  /** Нужен только baseURL OpenAI (Whisper всегда ходит в OpenAI, независимо от LLM_PROVIDER). */
  openai: LlmClient;
  config: AppConfig;
  logger: Logger;
}

/** Таймаут запроса распознавания (мс). Совпадает с таймаутом OpenAI-клиента (config/openai.ts). */
const TRANSCRIBE_TIMEOUT_MS = 30_000;

/** Ошибка распознавания речи. Оркестратор ловит и отвечает мягким фолбэком (просит текст). */
export class SpeechServiceError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'SpeechServiceError';
  }
}

/** MIME → имя файла с расширением: Whisper определяет контейнер по расширению. */
function fileNameForMime(mimeType: string): string {
  const map: Record<string, string> = {
    'audio/ogg': 'voice.ogg', // WhatsApp opus
    'audio/opus': 'voice.ogg',
    'audio/mpeg': 'voice.mp3',
    'audio/mp3': 'voice.mp3',
    'audio/mp4': 'voice.m4a',
    'audio/m4a': 'voice.m4a',
    'audio/x-m4a': 'voice.m4a',
    'audio/aac': 'voice.aac',
    'audio/wav': 'voice.wav',
    'audio/x-wav': 'voice.wav',
    'audio/webm': 'voice.webm',
  };
  // Нормализуем: отрезаем параметры (codecs=…) после ';', trim, lowercase — иначе
  // 'audio/mp4; codecs="mp4a..."' не матчился и падал в fallback .ogg (B7).
  const base = mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  return map[base] ?? 'voice.ogg';
}

/** Доменный язык → ISO-639-1 для Whisper. Внимание: домен 'kz', Whisper/ISO — 'kk'. */
function toWhisperLanguage(hint: Language | undefined): string | undefined {
  if (hint === 'ru') return 'ru';
  if (hint === 'kz') return 'kk';
  return undefined; // unknown / не задан → автодетект Whisper
}

/** Язык из ответа Whisper (имя или ISO-код) → доменный Language. */
function fromWhisperLanguage(language: string | undefined): Language | undefined {
  if (!language) return undefined;
  const value = language.trim().toLowerCase();
  if (value === 'russian' || value === 'ru') return 'ru';
  if (value === 'kazakh' || value === 'kk' || value === 'kaz') return 'kz';
  return undefined;
}

export function createSpeechService(deps: SpeechServiceDeps): SpeechService {
  const log = deps.logger.child({ service: 'speech', model: deps.config.openai.whisperModel });
  // Эндпоинт из baseURL клиента (дефолт https://api.openai.com/v1) — без хардкода адреса.
  const endpoint = `${deps.openai.baseURL.replace(/\/+$/, '')}/audio/transcriptions`;

  return {
    async transcribe(input: TranscribeInput): Promise<Transcript> {
      log.debug('transcribe', { mimeType: input.mimeType, bytes: input.data.byteLength });

      if (input.data.byteLength === 0) {
        throw new SpeechServiceError('пустое аудио — нечего распознавать');
      }

      const language = toWhisperLanguage(input.languageHint);

      // Нативный multipart: Blob из байтов + имя файла (Whisper смотрит расширение). Content-Type
      // НЕ задаём вручную — fetch/FormData сами проставят boundary.
      const form = new FormData();
      form.append(
        'file',
        new Blob([input.data as any], { type: input.mimeType || 'audio/ogg' }),
        fileNameForMime(input.mimeType),
      );
      form.append('model', deps.config.openai.whisperModel);
      form.append('response_format', 'verbose_json'); // verbose_json → возвращает определённый язык
      if (language) form.append('language', language);

      let response: Response;
      try {
        response = await fetch(endpoint, {
          method: 'POST',
          headers: { Authorization: `Bearer ${deps.config.openai.apiKey}` },
          body: form,
          signal: AbortSignal.timeout(TRANSCRIBE_TIMEOUT_MS),
        });
      } catch (error) {
        // Сеть / таймаут (AbortError) — мягкий фолбэк выше по стеку.
        throw new SpeechServiceError('не удалось распознать голосовое', { cause: error });
      }

      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new SpeechServiceError(`Whisper API ${response.status}`, {
          cause: detail.slice(0, 500),
        });
      }

      let body: { text?: string; language?: string };
      try {
        body = (await response.json()) as { text?: string; language?: string };
      } catch (error) {
        throw new SpeechServiceError('не удалось разобрать ответ Whisper', { cause: error });
      }

      const text = (body.text ?? '').trim();
      const detected = fromWhisperLanguage(body.language);
      return detected ? { text, language: detected } : { text };
    },
  };
}
