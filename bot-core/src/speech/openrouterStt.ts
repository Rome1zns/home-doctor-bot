import type { Logger } from '../config/logger.js';
import type { Language, SpeechService, TranscribeInput, Transcript } from '../domain/index.js';
import { SpeechServiceError } from './whisper.js';

export interface OpenRouterSpeechDeps {
  apiKey: string;
  model?: string;
  logger: Logger;
  fetchImpl?: typeof fetch;
}

const TRANSCRIBE_TIMEOUT_MS = 30_000;

/** Определение формата аудио для OpenRouter input_audio по MIME типу */
function resolveAudioFormat(mimeType: string): string {
  const lower = (mimeType || '').toLowerCase();
  if (lower.includes('wav')) return 'wav';
  if (lower.includes('mp3') || lower.includes('mpeg')) return 'mp3';
  if (lower.includes('m4a') || lower.includes('mp4') || lower.includes('aac')) return 'm4a';
  return 'ogg'; // WhatsApp PTT opus default
}

export function createOpenRouterSpeechService(deps: OpenRouterSpeechDeps): SpeechService {
  const model = deps.model || 'google/gemini-2.5-flash';
  const log = deps.logger.child({
    service: 'speech-openrouter',
    model,
  });
  const doFetch = deps.fetchImpl ?? globalThis.fetch;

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

      const format = resolveAudioFormat(input.mimeType);
      const payload = {
        model,
        messages: [
          {
            role: 'system',
            content:
              'You are an expert Speech-to-Text transcription engine for WhatsApp voice notes in Kazakhstan. ' +
              'Transcribe the user voice message verbatim in its original spoken language (Kazakh or Russian). ' +
              'Accurately identify whether the language spoken is "kz" (Kazakh) or "ru" (Russian). ' +
              'Return ONLY a valid JSON object: {"text": "<transcribed speech>", "language": "kz" | "ru"}. ' +
              'If the audio contains only background noise, silence, or is unintelligible, return: {"text": "", "language": "ru"}. ' +
              'Never add commentary, quotes, markdown formatting, or explanations.',
          },
          {
            role: 'user',
            content: [
              {
                type: 'input_audio',
                input_audio: {
                  data: base64Audio,
                  format,
                },
              },
              {
                type: 'text',
                text: input.languageHint
                  ? `Transcribe audio verbatim. Expected language hint: ${input.languageHint}.`
                  : 'Transcribe audio verbatim.',
              },
            ],
          },
        ],
        response_format: { type: 'json_object' },
      };

      let response: Response;
      try {
        response = await doFetch('https://openrouter.ai/api/v1/chat/completions', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${deps.apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(TRANSCRIBE_TIMEOUT_MS),
        });
      } catch (error) {
        throw new SpeechServiceError('не удалось подключиться к OpenRouter STT', { cause: error });
      }

      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new SpeechServiceError(`OpenRouter STT API ${response.status}`, {
          cause: detail.slice(0, 500),
        });
      }

      let body: {
        choices?: Array<{
          message?: {
            content?: string;
          };
        }>;
      };

      try {
        body = (await response.json()) as typeof body;
      } catch (error) {
        throw new SpeechServiceError('не удалось разобрать ответ OpenRouter STT', { cause: error });
      }

      const content = body.choices?.[0]?.message?.content?.trim() ?? '';
      if (!content) {
        return { text: '' };
      }

      try {
        const parsed = JSON.parse(content) as { text?: string; language?: string };
        const text = (parsed.text ?? '').trim();
        const rawLang = (parsed.language ?? '').toLowerCase();
        const language: Language | undefined =
          rawLang === 'kz' || rawLang === 'kk' ? 'kz' : rawLang === 'ru' ? 'ru' : undefined;

        log.info('OpenRouter STT успешно распознал аудио', {
          length: text.length,
          language,
        });

        return { text, language };
      } catch {
        return { text: content };
      }
    },
  };
}
