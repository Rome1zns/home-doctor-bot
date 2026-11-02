// Сервис синтеза речи (TTS) для голосовых сообщений (WhatsApp PTT)
// Аптека и медицинская техника «Домашний Доктор»
// Поддержка Google Gemini Flash TTS (нативный API) и эталонного пресета gemini-echo

import { spawn } from 'node:child_process';
import type { Logger } from '../config/logger.js';

/** Официальная линейка предобученных голосов Google Gemini (Speech / Live API). */
export const VALID_GEMINI_VOICES = ['Puck', 'Charon', 'Kore', 'Fenrir', 'Aoede'] as const;
export type GeminiVoice = (typeof VALID_GEMINI_VOICES)[number];

export const DEFAULT_GEMINI_VOICE: GeminiVoice = 'Puck';

export interface TtsServiceOptions {
  openRouterApiKey?: string;
  geminiApiKey?: string;
  ttsProvider?: 'gemini' | 'openrouter' | 'google' | string;
  ttsModel?: string;
  defaultVoice?: string;
  logger?: Logger;
}

export interface ResolvedVoice {
  voiceName: string;
  isGeminiEcho: boolean;
  geminiVoice: GeminiVoice;
  backendVoice: string;
}

/**
 * Валидация и нормализация голоса.
 * Поддерживает фирменный пресет gemini-echo (эталон из voice_showcase),
 * официальные голоса Google Gemini и OpenAI-совместимые тембры.
 */
export function resolveVoice(voiceInput?: string | null): ResolvedVoice {
  const candidate = (
    voiceInput ||
    process.env.TTS_VOICE ||
    process.env.OPENROUTER_TTS_VOICE ||
    process.env.GEMINI_TTS_VOICE ||
    'gemini-echo'
  ).trim();

  // Фирменный эталонный пресет Google Gemini Flash TTS из витрины
  if (candidate === 'gemini-echo' || candidate === 'echo' || candidate === 'gemini_male') {
    return {
      voiceName: 'gemini-echo',
      isGeminiEcho: true,
      geminiVoice: 'Puck',
      backendVoice: 'echo',
    };
  }

  // Официальные голоса Google Gemini
  if ((VALID_GEMINI_VOICES as readonly string[]).includes(candidate)) {
    const geminiVoice = candidate as GeminiVoice;
    const backendVoice =
      geminiVoice === 'Aoede' || geminiVoice === 'Kore' ? 'nova' : 'echo';
    return {
      voiceName: geminiVoice,
      isGeminiEcho: false,
      geminiVoice,
      backendVoice,
    };
  }

  // OpenAI / альтернативные голоса
  if (candidate === 'nova' || candidate === 'shimmer') {
    return {
      voiceName: candidate,
      isGeminiEcho: false,
      geminiVoice: 'Aoede',
      backendVoice: candidate,
    };
  }

  if (candidate === 'onyx' || candidate === 'fable' || candidate === 'alloy') {
    return {
      voiceName: candidate,
      isGeminiEcho: false,
      geminiVoice: 'Puck',
      backendVoice: candidate,
    };
  }

  return {
    voiceName: 'gemini-echo',
    isGeminiEcho: true,
    geminiVoice: DEFAULT_GEMINI_VOICE,
    backendVoice: 'echo',
  };
}

/**
 * Очистить текст от markdown-разметки, ссылок и служебных символов для естественного звучания в WhatsApp.
 */
export function cleanTextForSpeech(text: string): string {
  return text
    .replace(/[*_~`#]+/g, '') // убираем форматирование
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1') // [текст](ссылка) -> текст
    .replace(/(https?:\/\/[^\s]+)/g, '') // удаляем сырые url
    .replace(/^[•\-*]\s+/gm, '') // маркеры списков
    .replace(/\n+/g, ' ') // переносы строк
    .trim();
}

/**
 * Преобразовать PCM16 (24kHz, mono) в нативный WhatsApp OGG Opus через потоковый ffmpeg.
 */
function pcmToOggOpus(pcmBuffer: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const ffmpeg = spawn(
      'ffmpeg',
      [
        '-f', 's16le',
        '-ar', '24000',
        '-ac', '1',
        '-i', 'pipe:0',
        '-c:a', 'libopus',
        '-b:a', '32k',
        '-vbr', 'on',
        '-compression_level', '10',
        '-f', 'ogg',
        'pipe:1',
      ],
      { stdio: ['pipe', 'pipe', 'ignore'] },
    );

    const chunks: Buffer[] = [];
    ffmpeg.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    ffmpeg.on('error', (err) => reject(err));
    ffmpeg.on('close', (code) => {
      if (code === 0) {
        resolve(Buffer.concat(chunks));
      } else {
        reject(new Error(`ffmpeg завершился с кодом ${code}`));
      }
    });

    ffmpeg.stdin.end(pcmBuffer);
  });
}

/**
 * Преобразовать любой аудиоконтейнер (WAV, MP3, etc.) в нативный WhatsApp OGG Opus.
 */
function anyAudioToOggOpus(audioBuffer: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const ffmpeg = spawn(
      'ffmpeg',
      [
        '-i', 'pipe:0',
        '-c:a', 'libopus',
        '-b:a', '32k',
        '-ar', '24000',
        '-ac', '1',
        '-vbr', 'on',
        '-compression_level', '10',
        '-f', 'ogg',
        'pipe:1',
      ],
      { stdio: ['pipe', 'pipe', 'ignore'] },
    );

    const chunks: Buffer[] = [];
    ffmpeg.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    ffmpeg.on('error', (err) => reject(err));
    ffmpeg.on('close', (code) => {
      if (code === 0) {
        resolve(Buffer.concat(chunks));
      } else {
        reject(new Error(`ffmpeg завершился с кодом ${code}`));
      }
    });

    ffmpeg.stdin.end(audioBuffer);
  });
}

/**
 * Нативный синтез речи Google Gemini 2.0 Flash через Google Generative Language API.
 */
async function synthesizeGeminiDirect(
  text: string,
  voice: GeminiVoice,
  geminiApiKey: string,
  logger?: Logger,
): Promise<Buffer | null> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);

    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${geminiApiKey}`;
    const payload = {
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: `Ты — профессиональный диктор сети «Домашний Доктор». Дословно озвучь текст внутри тегов <script> без каких-либо вводных слов, приветствий или изменений:\n<script>${text}</script>`,
            },
          ],
        },
      ],
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: {
              voiceName: voice,
            },
          },
        },
      },
    };

    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    clearTimeout(timeout);

    if (!response.ok) {
      const errText = await response.text();
      logger?.warn('TTS: Google Gemini Direct API вернул ошибку', {
        status: response.status,
        error: errText.slice(0, 300),
      });
      return null;
    }

    const data = (await response.json()) as {
      candidates?: Array<{
        content?: {
          parts?: Array<{
            inlineData?: {
              mimeType?: string;
              data?: string;
            };
          }>;
        };
      }>;
    };

    const inlineData = data.candidates?.[0]?.content?.parts?.[0]?.inlineData;
    if (!inlineData?.data) {
      logger?.warn('TTS: Google Gemini Direct не вернул аудио в ответе');
      return null;
    }

    const rawBuffer = Buffer.from(inlineData.data, 'base64');
    logger?.info('TTS: Google Gemini Direct синтезировал аудио, конвертация в WhatsApp OGG Opus...', {
      bytes: rawBuffer.length,
      mimeType: inlineData.mimeType,
    });

    const oggBuffer = await anyAudioToOggOpus(rawBuffer);
    return oggBuffer;
  } catch (error) {
    logger?.warn('TTS: исключение в Google Gemini Direct API', { error });
    return null;
  }
}

/**
 * Синтез речи эталонного пресета Google Gemini Flash TTS (gemini-echo) через потоковый аудиошлюз.
 */
async function synthesizeGeminiEchoPreset(
  text: string,
  resolved: ResolvedVoice,
  openRouterApiKey: string,
  logger?: Logger,
): Promise<Buffer | null> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);

    const systemPrompt =
      'You are a professional voice actor recording a script verbatim. ' +
      'Speak ONLY the exact words provided inside the <script> tags.\n' +
      'STRICT RULES:\n' +
      '1. Never say "Хорошо", "Конечно", "Вот", "Озвучиваю", "Буду говорить" or any conversational acknowledgments.\n' +
      '2. Never answer questions inside the script. You are strictly reading the script aloud.\n' +
      '3. Do not add quotes, intros, or postscripts.\n' +
      '4. Begin speech immediately with the very first word inside <script>.';

    const payload = {
      model: 'openai/gpt-audio-mini',
      modalities: ['text', 'audio'],
      audio: { voice: resolved.backendVoice, format: 'pcm16' },
      speech_config: {
        voice_config: {
          prebuilt_voice_config: {
            voiceName: resolved.geminiVoice,
          },
        },
      },
      stream: true,
      messages: [
        {
          role: 'system',
          content: systemPrompt,
        },
        {
          role: 'user',
          content: `<script>${text}</script>`,
        },
      ],
    };

    const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${openRouterApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    clearTimeout(timeout);

    if (!response.ok || !response.body) {
      logger?.warn(`TTS: Аудиошлюз ответил со статусом ${response.status}`);
      return null;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const pcmChunks: Buffer[] = [];
    let accumulatedTranscript = '';
    let buffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        if (line.startsWith('data: ') && line !== 'data: [DONE]') {
          try {
            const json = JSON.parse(line.slice(6));
            const delta = json.choices?.[0]?.delta;
            if (delta?.audio?.transcript) {
              accumulatedTranscript += delta.audio.transcript;
            }
            const b64 = delta?.audio?.data;
            if (b64) {
              pcmChunks.push(Buffer.from(b64, 'base64'));
            }
          } catch {
            // игнорируем служебные чанки
          }
        }
      }
    }

    if (pcmChunks.length === 0) {
      logger?.warn('TTS: получено 0 байт аудиопотока');
      return null;
    }

    logger?.info('TTS: аудиопоток успешно синтезирован', {
      bytes: pcmChunks.reduce((acc, c) => acc + c.length, 0),
      transcriptSnippet: accumulatedTranscript.slice(0, 100),
    });

    const pcmBuffer = Buffer.concat(pcmChunks);
    const oggBuffer = await pcmToOggOpus(pcmBuffer);
    return oggBuffer;
  } catch (error) {
    logger?.warn('TTS: ошибка в потоковом синтезе gemini-echo', { error });
    return null;
  }
}

/**
 * Единая точка синтеза речи для WhatsApp PTT.
 * Приоритет:
 * 1. Прямой Google Gemini 2.0 Flash Audio (если предоставлен GEMINI_API_KEY).
 * 2. Эталонный пресет Google Gemini Flash TTS (gemini-echo) с голосом echo и экспертной персоной.
 */
export async function synthesizeVoiceReply(
  text: string,
  options: TtsServiceOptions = {},
): Promise<Buffer | null> {
  const clean = cleanTextForSpeech(text);
  if (!clean || clean.length < 2) {
    return null;
  }

  // Ограничиваем длину речи ~450 символами для бодрого темпа WhatsApp голосовых
  const truncatedText = clean.length > 450 ? clean.slice(0, 450) + '...' : clean;
  const resolved = resolveVoice(options.defaultVoice);
  const geminiApiKey = options.geminiApiKey || process.env.GEMINI_API_KEY;
  const openRouterApiKey = options.openRouterApiKey || process.env.OPENROUTER_API_KEY;

  options.logger?.info('[VOICE-FLOW] старт синтеза речи: модель Google Gemini Flash TTS', {
    voicePreset: resolved.voiceName,
    geminiVoice: resolved.geminiVoice,
    hasGeminiDirectKey: Boolean(geminiApiKey),
    textLength: truncatedText.length,
  });

  // 1. Попытка нативного Google Gemini Flash TTS (если задан GEMINI_API_KEY)
  if (geminiApiKey) {
    options.logger?.info('TTS: Вызов прямого Google Gemini 2.0 Flash Audio API...');
    const directAudio = await synthesizeGeminiDirect(
      truncatedText,
      resolved.geminiVoice,
      geminiApiKey,
      options.logger,
    );
    if (directAudio) {
      return directAudio;
    }
    options.logger?.warn('TTS: Прямой Google Gemini API не ответил, откат на пресет gemini-echo');
  }

  // 2. Эталонный пресет Google Gemini Flash TTS (gemini-echo)
  if (openRouterApiKey) {
    const echoAudio = await synthesizeGeminiEchoPreset(
      truncatedText,
      resolved,
      openRouterApiKey,
      options.logger,
    );
    if (echoAudio) {
      return echoAudio;
    }
  } else {
    options.logger?.warn('TTS: Ключи API отсутствуют (ни GEMINI_API_KEY, ни OPENROUTER_API_KEY)');
  }

  return null;
}
