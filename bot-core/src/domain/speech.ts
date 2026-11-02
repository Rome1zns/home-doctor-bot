// OWNER: PROMPT 1 (фундамент) — ЗАМОРОЖЕНО. Не менять в промтах 2–12.
//
// Порт распознавания речи (STT). Whisper (OpenAI), рус/каз (TZ §15). Бот ПОНИМАЕТ голос,
// но отвечает только текстом (TZ §8.4).

import type { Language } from './enums.js';

export interface TranscribeInput {
  /** Аудиоданные голосового сообщения. */
  data: Uint8Array;
  /** MIME-тип (например, audio/ogg для WhatsApp opus). */
  mimeType: string;
  /** Подсказка ожидаемого языка (необязательна; Whisper умеет автодетект). */
  languageHint?: Language;
}

export interface Transcript {
  text: string;
  /** Определённый язык, если модель его вернула. */
  language?: Language;
}

export interface SpeechService {
  transcribe(input: TranscribeInput): Promise<Transcript>;
}
