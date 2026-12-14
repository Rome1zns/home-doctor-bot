import { execFile } from 'node:child_process';
import type { Logger } from '../config/logger.js';
import type { Language, SpeechService, TranscribeInput, Transcript } from '../domain/index.js';
import { SpeechServiceError } from './whisper.js';

export interface OpenRouterSpeechDeps {
  apiKey: string;
  model?: string;
  fallbackModels?: string[];
  logger: Logger;
  fetchImpl?: typeof fetch;
}

const TRANSCRIBE_TIMEOUT_MS = 30_000;
const DEFAULT_PRIMARY_MODEL = 'openai/gpt-audio-mini';
const DEFAULT_FALLBACK_MODELS = [
  'google/gemini-3.8-flash',
  'google/gemini-2.5-flash-lite',
];

/** Определение формата аудио для OpenRouter input_audio по MIME типу */
function resolveAudioFormat(mimeType: string): string {
  const lower = (mimeType || '').toLowerCase();
  if (lower.includes('wav')) return 'wav';
  if (lower.includes('mp3') || lower.includes('mpeg')) return 'mp3';
  if (lower.includes('m4a') || lower.includes('mp4') || lower.includes('aac')) return 'm4a';
  return 'ogg'; // WhatsApp PTT opus default
}

/** Модели OpenAI input_audio принимают только wav или mp3 (не ogg/m4a). */
function requiresWavOrMp3(modelId: string): boolean {
  return modelId.toLowerCase().startsWith('openai/');
}

/** Конвертация произвольного аудио (WhatsApp OGG/Opus, M4A и др.) в 16kHz mono WAV через ffmpeg. */
async function convertToWav(data: Uint8Array): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'ffmpeg',
      ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-ar', '16000', '-ac', '1', '-f', 'wav', 'pipe:1'],
      { encoding: 'buffer', maxBuffer: 25 * 1024 * 1024, timeout: 15_000 },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(`ffmpeg wav conversion failed: ${stderr?.toString('utf8') || error.message}`));
          return;
        }
        resolve(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout));
      },
    );
    if (child.stdin) {
      child.stdin.on('error', () => {
        /* ignore EPIPE if ffmpeg exits early */
      });
      child.stdin.end(Buffer.from(data));
    }
  });
}

function toBase64(data: Uint8Array | Buffer): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(data).toString('base64');
  }
  let binary = '';
  for (let i = 0; i < data.length; i++) {
    binary += String.fromCharCode(data[i]!);
  }
  return btoa(binary);
}

function parseTranscriptContent(raw: string): { text: string; language?: Language } {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/iu, '')
    .replace(/\s*```$/u, '')
    .trim();
  if (!cleaned) return { text: '' };
  try {
    const parsed = JSON.parse(cleaned) as { text?: string; language?: string };
    const text = (parsed.text ?? '').trim();
    const rawLang = (parsed.language ?? '').toLowerCase();
    const language: Language | undefined =
      rawLang === 'kz' || rawLang === 'kk' ? 'kz' : rawLang === 'ru' ? 'ru' : undefined;
    return { text, language };
  } catch {
    return { text: cleaned };
  }
}

export function createOpenRouterSpeechService(deps: OpenRouterSpeechDeps): SpeechService {
  const primaryModel =
    deps.model?.trim() || process.env.OPENROUTER_STT_MODEL?.trim() || DEFAULT_PRIMARY_MODEL;
  const fallbackList = deps.fallbackModels ?? DEFAULT_FALLBACK_MODELS;
  const modelChain = [primaryModel, ...fallbackList.filter((m) => m !== primaryModel)];

  const log = deps.logger.child({
    service: 'speech-openrouter',
    model: primaryModel,
  });
  const doFetch = deps.fetchImpl ?? globalThis.fetch;

  return {
    async transcribe(input: TranscribeInput): Promise<Transcript> {
      log.debug('transcribe', {
        mimeType: input.mimeType,
        bytes: input.data.byteLength,
        hint: input.languageHint,
        models: modelChain,
      });

      if (input.data.byteLength === 0) {
        throw new SpeechServiceError('пустое аудио — нечего распознавать');
      }

      const origFormat = resolveAudioFormat(input.mimeType);
      const origBase64 = toBase64(input.data);
      let wavBase64: string | null = null;
      let lastError: SpeechServiceError | null = null;

      for (const model of modelChain) {
        let format = origFormat;
        let audioBase64 = origBase64;

        if (requiresWavOrMp3(model) && format !== 'wav' && format !== 'mp3') {
          try {
            if (!wavBase64) {
              const wavBuf = await convertToWav(input.data);
              wavBase64 = toBase64(wavBuf);
            }
            format = 'wav';
            audioBase64 = wavBase64;
          } catch (convErr) {
            log.warn('ffmpeg не смог конвертировать аудио для OpenAI STT, пробую следующую модель', {
              model,
              error: convErr instanceof Error ? convErr.message : String(convErr),
            });
            lastError = new SpeechServiceError('ошибка конвертации аудио для STT', { cause: convErr });
            continue;
          }
        }

        const payload: Record<string, unknown> = {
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
                    data: audioBase64,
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
        };

        // OpenAI audio models work best without forced json_object on input_audio; Gemini supports json_object cleanly.
        if (!requiresWavOrMp3(model)) {
          payload.response_format = { type: 'json_object' };
        }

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
          log.warn('OpenRouter STT network/timeout error, trying fallback', {
            model,
            error: error instanceof Error ? error.message : String(error),
          });
          lastError = new SpeechServiceError('не удалось подключиться к OpenRouter STT', { cause: error });
          continue;
        }

        if (!response.ok) {
          const detail = await response.text().catch(() => '');
          log.warn('OpenRouter STT HTTP error, trying fallback', {
            model,
            status: response.status,
            detail: detail.slice(0, 300),
          });
          lastError = new SpeechServiceError(`OpenRouter STT API ${response.status}`, {
            cause: detail.slice(0, 500),
          });
          continue;
        }

        let body: { choices?: Array<{ message?: { content?: string } }> };
        try {
          body = (await response.json()) as typeof body;
        } catch (error) {
          lastError = new SpeechServiceError('не удалось разобрать ответ OpenRouter STT', { cause: error });
          continue;
        }

        const content = body.choices?.[0]?.message?.content?.trim() ?? '';
        if (!content) {
          return { text: '' };
        }

        const { text, language } = parseTranscriptContent(content);
        log.info('OpenRouter STT успешно распознал аудио', {
          model,
          format,
          length: text.length,
          language,
        });

        return { text, language };
      }

      throw lastError ?? new SpeechServiceError('все модели OpenRouter STT недоступны');
    },
  };
}
