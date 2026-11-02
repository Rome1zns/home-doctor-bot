import type { AppConfig } from '../config/env.js';
import type { Logger } from '../config/logger.js';
import type { Language, SpeechService, TranscribeInput, Transcript } from '../domain/index.js';
import type { TokenProvider } from '../llm/googleAuth.js';
import { SpeechServiceError } from './whisper.js';

export interface ChirpSpeechDeps {
  tokenProvider: TokenProvider;
  config: AppConfig;
  logger: Logger;
  fetchImpl?: typeof fetch;
  fallbackSpeech?: SpeechService;
}

const TRANSCRIBE_TIMEOUT_MS = 30_000;

export function createChirpSpeechService(deps: ChirpSpeechDeps): SpeechService {
  const speechConfig = deps.config.speech.google;
  const log = deps.logger.child({
    service: 'speech-chirp',
    model: speechConfig.model,
    recognizer: speechConfig.recognizer,
  });
  const doFetch = deps.fetchImpl ?? globalThis.fetch;
  const endpoint = `https://${speechConfig.location}-speech.googleapis.com/v2/projects/${speechConfig.projectId}/locations/${speechConfig.location}/recognizers/${speechConfig.recognizer}:recognize`;

  return {
    async transcribe(input: TranscribeInput): Promise<Transcript> {
      log.debug('transcribe', {
        mimeType: input.mimeType,
        bytes: input.data.byteLength,
        hint: input.languageHint,
      });

      if (input.data.byteLength === 0) {
        throw new SpeechServiceError('пустое аудио — нечего распознавать');
      }

      let base64Audio = '';
      if (typeof Buffer !== 'undefined') {
        base64Audio = Buffer.from(input.data).toString('base64');
      } else {
        let binary = '';
        for (let i = 0; i < input.data.length; i++) {
          binary += String.fromCharCode(input.data[i]!);
        }
        base64Audio = btoa(binary);
      }

      const token = await deps.tokenProvider.getToken();
      const langCode = input.languageHint === 'kz' ? 'kk-KZ' : 'ru-RU';

      let response: Response;
      try {
        response = await doFetch(endpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            config: {
              autoDecodingConfig: {},
              languageCodes: [langCode],
            },
            content: base64Audio,
          }),
          signal: AbortSignal.timeout(TRANSCRIBE_TIMEOUT_MS),
        });
      } catch (error) {
        if (deps.fallbackSpeech) {
          log.warn('Chirp запрос упал, используем резервный STT', { error });
          return await deps.fallbackSpeech.transcribe(input);
        }
        throw new SpeechServiceError('не удалось распознать голосовое через Chirp', { cause: error });
      }

      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        log.warn(`Google Speech API ${response.status}: ${detail.slice(0, 200)}`);
        if (deps.fallbackSpeech) {
          log.info('Переключаемся на резервный STT-провайдер из-за ошибки Google Speech API');
          return await deps.fallbackSpeech.transcribe(input);
        }
        throw new SpeechServiceError(`Google Speech API ${response.status}`, {
          cause: detail.slice(0, 500),
        });
      }

      let body: {
        results?: Array<{
          alternatives?: Array<{ transcript?: string; confidence?: number }>;
          languageCode?: string;
        }>;
      };
      try {
        body = (await response.json()) as typeof body;
      } catch (error) {
        throw new SpeechServiceError('не удалось разобрать ответ Google Speech', { cause: error });
      }

      const results = body.results || [];
      if (results.length === 0) {
        return { text: '' };
      }

      const transcripts: string[] = [];
      let detectedLangCode = '';
      for (const res of results) {
        const alt = res.alternatives?.[0];
        if (alt?.transcript) {
          transcripts.push(alt.transcript);
        }
        if (res.languageCode) {
          detectedLangCode = res.languageCode;
        }
      }

      const text = transcripts.join(' ').trim();
      const detectedLang: Language | undefined = detectedLangCode.toLowerCase().startsWith('kk')
        ? 'kz'
        : detectedLangCode.toLowerCase().startsWith('ru')
        ? 'ru'
        : undefined;

      return detectedLang ? { text, language: detectedLang } : { text };
    },
  };
}
