// OWNER: PROMPT 11 (Оркестратор + системный промпт) — мультимодальный vision-пайплайн.
//
// Распознавание фото и видео клиентов через Google Gemini 2.5 Flash на Vertex AI.
// Поддерживает:
//   - Фото: упаковки, этикетки, товары, рецепты врачей, выписки.
//   - Видео: извлечение аудиодорожки (голос клиента) и ключевых кадров через ffmpeg.
//   - Медицинский Guardrail: авто-детекция medical_risk (раны, кровь, воспаления, симптомы)
//     для безопасной передачи врачу/консультанту без опасной самодиагностики.
// Сохранена обратная совместимость (recognizeImage) для юнит-тестов и легаси-вызовов.

import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { LlmClient } from '../llm/types.js';
import type { AppConfig } from '../config/env.js';
import type { Logger } from '../config/logger.js';
import type { Language, SpeechService } from '../domain/index.js';
import { createTokenProvider, parseServiceAccountJson, type TokenProvider } from '../llm/googleAuth.js';

const execFileAsync = promisify(execFile);
const FFMPEG_TIMEOUT_MS = 15_000;

/** Категория медиа для маршрутизации поведения бота. */
export type MediaCategory = 'product' | 'prescription' | 'receipt' | 'medical_risk' | 'other';

export interface MediaRecognitionResult {
  category: MediaCategory;
  /** Краткое и точное описание того, что видно (товар, модель, размер, дефект и т.д.) */
  summary: string;
  /** Список обнаруженных наименований/артикулов */
  detectedItems: string[];
  /** Голос за кадром на видео (если было аудио) */
  voiceTranscript?: string;
  /** Причина медицинского риска (если category === 'medical_risk') */
  riskReason?: string;
}

export interface MediaRecognitionInput {
  data: Uint8Array;
  mimeType: string;
  caption?: string;
  language: Language;
}

export interface MediaRecognitionDeps {
  config: AppConfig;
  logger: Logger;
  speech?: SpeechService;
}

/** Легаси-категория фото для совместимости с тестами. */
export type VisionCategory = 'product' | 'medical' | 'other';

export interface VisionResult {
  category: VisionCategory;
  description: string;
}

export interface VisionInput {
  data: Uint8Array;
  mimeType: string;
  caption?: string;
  language: Language;
}

/** Ошибка vision-распознавания. */
export class VisionServiceError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'VisionServiceError';
  }
}

const SYSTEM_PROMPT =
  'Ты универсальный визуальный эксперт и аналитик изображений для консультанта магазина «Домашний Доктор» (Казахстан).\n' +
  'Твоя задача — детально и точно распознать АБСОЛЮТНО ВСЁ, что изображено на фото или в кадрах видео (любые медицинские изделия, любые немедицинские товары, бытовую технику, электронику, приборы, косметику, одежду, еду, чеки, квитанции, документы, рецепты врачей, любые окружающие предметы или симптомы).\n' +
  'Верни СТРОГО JSON следующей структуры:\n' +
  '{\n' +
  '  "category": "product" | "prescription" | "receipt" | "medical_risk" | "other",\n' +
  '  "summary": "краткое понятное описание (1-2 предложения по-русски): точное название предмета/товара/прибора, бренд, артикул, модель, текст на упаковке или этикетке, назначение",\n' +
  '  "detected_items": ["наименование 1 с брендом/моделью", "наименование 2"],\n' +
  '  "risk_reason": "если medical_risk — указать причину (например: открытая рана, язва, кровь, воспаление, просьба поставить диагноз)"\n' +
  '}\n\n' +
  'Правила классификации:\n' +
  '1. "medical_risk": открытые раны, сыпь, язвы, кровь, воспаленные швы, сильные отеки, деформации тела или клиент просит поставить диагноз/назначить лечение по внешнему виду. Зона очного врача.\n' +
  '2. "prescription": печатный рецепт врача, рукописная выписка, лист назначений со списком лекарств или медизделий. В summary перечисли распознанные препараты/изделия.\n' +
  '3. "receipt": чек об оплате, банковский перевод, квитанция (Kaspi Gold, Halyk, POS-терминал, кассовый чек). В summary укажи сумму и назначение платежа, если видны.\n' +
  '4. "product": ЛЮБЫЕ товары, техника, электроника, ингаляторы, тонометры, калоприемники, бандажи, косметика, одежда, продукты, посуда, мебель, гаджеты, любые физические предметы и вещи (как медицинские, так и любые немедицинские). Всегда подробно определи, что это за вещь.\n' +
  '5. "other": ТОЛЬКО если изображение полностью чёрное, сплошное размытое пятно или файл безнадёжно повреждён.';

/** Безопасный парсинг JSON ответа модели. */
export function parseMediaJson(raw: string, log: Logger): MediaRecognitionResult {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      const obj = JSON.parse(raw.slice(start, end + 1)) as Record<string, unknown>;
      let category: MediaCategory = 'other';
      if (
        obj.category === 'product' ||
        obj.category === 'prescription' ||
        obj.category === 'receipt' ||
        obj.category === 'medical_risk' ||
        obj.category === 'medical'
      ) {
        category = obj.category === 'medical' ? 'medical_risk' : obj.category;
      }
      const summary =
        typeof obj.summary === 'string' && obj.summary.trim().length > 0
          ? obj.summary.trim()
          : typeof obj.description === 'string' && obj.description.trim().length > 0
          ? obj.description.trim()
          : 'медицинский товар';

      const detectedItems = Array.isArray(obj.detected_items)
        ? obj.detected_items.filter(
            (item): item is string => typeof item === 'string' && item.trim().length > 0,
          )
        : [];

      const riskReason =
        typeof obj.risk_reason === 'string' && obj.risk_reason.trim().length > 0
          ? obj.risk_reason.trim()
          : undefined;

      return { category, summary, detectedItems, riskReason };
    } catch (err) {
      log.warn('vision: ошибка парсинга JSON ответа модели', { err });
    }
  }

  log.warn('vision: не удалось распарсить JSON модели — fallback на other', {
    raw: raw.slice(0, 100),
  });
  return {
    category: 'other',
    summary: raw.trim().slice(0, 200) || 'медицинский товар',
    detectedItems: [],
  };
}

/** Извлечение ключевых кадров и аудиодорожки из видео через ffmpeg. */
interface VideoArtifacts {
  frames: { data: Uint8Array; mimeType: string }[];
  audio?: Uint8Array;
}

async function extractVideoArtifacts(
  videoBuffer: Uint8Array,
  log: Logger,
): Promise<VideoArtifacts> {
  const id = randomUUID();
  const tmpDir = os.tmpdir();
  const tmpVideo = path.join(tmpDir, `wa-vid-${id}.mp4`);
  const tmpFrame1 = path.join(tmpDir, `wa-f1-${id}.jpg`);
  const tmpFrame2 = path.join(tmpDir, `wa-f2-${id}.jpg`);
  const tmpAudio = path.join(tmpDir, `wa-aud-${id}.mp3`);

  await fs.writeFile(tmpVideo, Buffer.from(videoBuffer));

  try {
    // 1. Кадр 1 (через 0.5с или в начале)
    try {
      await execFileAsync(
        'ffmpeg',
        ['-y', '-ss', '00:00:00.5', '-i', tmpVideo, '-vframes', '1', '-q:v', '2', tmpFrame1],
        { timeout: FFMPEG_TIMEOUT_MS },
      );
    } catch {
      await execFileAsync(
        'ffmpeg',
        ['-y', '-ss', '00:00:00.0', '-i', tmpVideo, '-vframes', '1', '-q:v', '2', tmpFrame1],
        { timeout: FFMPEG_TIMEOUT_MS },
      );
    }

    // 2. Кадр 2 (через 2.5с, если видео достаточно длинное)
    try {
      await execFileAsync(
        'ffmpeg',
        ['-y', '-ss', '00:00:02.5', '-i', tmpVideo, '-vframes', '1', '-q:v', '2', tmpFrame2],
        { timeout: FFMPEG_TIMEOUT_MS },
      );
    } catch {
      // Игнорируем, если видео короче 2.5с
    }

    // 3. Аудио-дорожка
    try {
      await execFileAsync(
        'ffmpeg',
        ['-y', '-i', tmpVideo, '-vn', '-acodec', 'libmp3lame', '-ar', '16000', '-ac', '1', tmpAudio],
        { timeout: FFMPEG_TIMEOUT_MS },
      );
    } catch {
      // Видео может быть без звука
    }

    const frames: { data: Uint8Array; mimeType: string }[] = [];
    try {
      const f1 = await fs.readFile(tmpFrame1);
      if (f1.length > 0) frames.push({ data: new Uint8Array(f1), mimeType: 'image/jpeg' });
    } catch {}

    try {
      const f2 = await fs.readFile(tmpFrame2);
      if (f2.length > 0) frames.push({ data: new Uint8Array(f2), mimeType: 'image/jpeg' });
    } catch {}

    let audio: Uint8Array | undefined;
    try {
      const a = await fs.readFile(tmpAudio);
      if (a.length > 1000) audio = new Uint8Array(a);
    } catch {}

    log.debug('видео декомпозировано', { framesCount: frames.length, hasAudio: !!audio });
    return { frames, audio };
  } finally {
    await Promise.allSettled([
      fs.unlink(tmpVideo),
      fs.unlink(tmpFrame1),
      fs.unlink(tmpFrame2),
      fs.unlink(tmpAudio),
    ]);
  }
}

let sharedTokenProvider: TokenProvider | null = null;
let lastServiceAccountRaw = '';

function getSharedTokenProvider(serviceAccountJson: string, logger: Logger): TokenProvider {
  if (sharedTokenProvider && lastServiceAccountRaw === serviceAccountJson) {
    return sharedTokenProvider;
  }
  sharedTokenProvider = createTokenProvider({
    serviceAccountJson,
    logger: logger.child({ component: 'vertex-token' }),
  });
  lastServiceAccountRaw = serviceAccountJson;
  return sharedTokenProvider;
}

/** Вызов Vertex AI Gemini REST API. */
async function callGeminiVertex(
  config: AppConfig,
  logger: Logger,
  parts: Array<{ text?: string; inlineData?: { mimeType: string; data: string } }>,
  systemPrompt: string,
): Promise<string> {
  const baseUrl = config.vertex.endpointBase;
  const serviceAccountJson =
    config.vertex.serviceAccountJson || process.env.GOOGLE_SERVICE_ACCOUNT_JSON || '';

  let token = 'proxy-dummy-token';
  if (!baseUrl) {
    if (!serviceAccountJson) {
      throw new Error('Vertex AI: отсутствует serviceAccountJson');
    }
    const tokenProvider = getSharedTokenProvider(serviceAccountJson, logger);
    token = await tokenProvider.getToken();
  } else if (serviceAccountJson) {
    try {
      const tokenProvider = getSharedTokenProvider(serviceAccountJson, logger);
      token = await tokenProvider.getToken();
    } catch {
      // Ignored when proxy is active
    }
  }

  let projectId = config.vertex.projectId;
  if (!projectId || projectId === 'citric-shine-501200-m8') {
    try {
      const sa = parseServiceAccountJson(serviceAccountJson);
      projectId = sa.project_id || config.speech?.google?.projectId || 'project-277e9cfc-dc8b-4f8f-896';
    } catch {
      projectId = config.speech?.google?.projectId || 'project-277e9cfc-dc8b-4f8f-896';
    }
  }

  const location = config.vertex.location || 'us-central1';
  const model = config.vertex.fallbackModel || config.vertex.model || 'gemini-2.5-flash';
  const url = baseUrl
    ? `${baseUrl.replace(/\/+$/, '')}/v1/projects/${projectId}/locations/${location}/publishers/google/models/${model}:generateContent`
    : `https://${location}-aiplatform.googleapis.com/v1/projects/${projectId}/locations/${location}/publishers/google/models/${model}:generateContent`;

  const requestBody = JSON.stringify({
    systemInstruction: {
      parts: [{ text: systemPrompt }],
    },
    contents: [
      {
        role: 'user',
        parts,
      },
    ],
    generationConfig: {
      responseMimeType: 'application/json',
      temperature: 0.1,
      maxOutputTokens: 2500,
    },
  });

  const maxAttempts = 3;
  let lastError: Error | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: requestBody,
      });

      if (!response.ok) {
        const errorBody = await response.text().catch(() => '');
        const status = response.status;
        const err = new Error(`Vertex AI error ${status}: ${errorBody.slice(0, 300)}`);
        if ((status === 429 || status >= 500) && attempt < maxAttempts) {
          logger.warn('vision: временная ошибка Vertex/Proxy, повтор запроса', {
            attempt,
            status,
          });
          await new Promise((r) => setTimeout(r, 600 * attempt));
          continue;
        }
        throw err;
      }

      const data = (await response.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
      };

      const candidateParts = data.candidates?.[0]?.content?.parts ?? [];
      const rawText =
        candidateParts
          .filter((p) => typeof p.text === 'string' && !p.thought)
          .map((p) => p.text)
          .join('\n')
          .trim() ||
        candidateParts[0]?.text?.trim();

      if (!rawText) {
        const emptyErr = new Error('Vertex AI вернул пустой ответ');
        if (attempt < maxAttempts) {
          logger.warn('vision: пустой ответ Vertex/Proxy, повтор запроса', { attempt });
          await new Promise((r) => setTimeout(r, 500 * attempt));
          continue;
        }
        throw emptyErr;
      }
      return rawText;
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      if (attempt < maxAttempts && !lastError.message.startsWith('Vertex AI error 40')) {
        await new Promise((r) => setTimeout(r, 600 * attempt));
        continue;
      }
      throw lastError;
    }
  }

  throw lastError ?? new Error('Vertex AI: сбой всех попыток вызова');
}

/**
 * Распознать медиа (фото или видео). Основной рабочий метод оркестратора.
 */
export async function recognizeMedia(
  input: MediaRecognitionInput,
  deps: MediaRecognitionDeps,
): Promise<MediaRecognitionResult> {
  const log = deps.logger.child({ service: 'vision' });
  if (input.data.byteLength === 0) {
    throw new VisionServiceError('пустое вложение');
  }

  const mime = input.mimeType.toLowerCase().trim();
  const isVideo = mime.startsWith('video/');

  let voiceTranscript: string | undefined;
  const imageParts: Array<{ data: Uint8Array; mimeType: string }> = [];

  if (isVideo) {
    log.info('распознавание медиа: декомпозиция видео через ffmpeg');
    try {
      const artifacts = await extractVideoArtifacts(input.data, log);
      imageParts.push(...artifacts.frames);

      if (artifacts.audio && deps.speech) {
        try {
          const trans = await deps.speech.transcribe({
            data: artifacts.audio,
            mimeType: 'audio/mp3',
            languageHint: input.language === 'unknown' ? undefined : input.language,
          });
          const text = trans.text.trim();
          if (text.length > 0) {
            voiceTranscript = text;
            log.info('видео: распознана голосовая дорожка клиента', { text });
          }
        } catch (audioErr) {
          log.warn('видео: не удалось расшифровать звук, продолжаем по кадрам', { audioErr });
        }
      }
    } catch (videoErr) {
      log.error('видео: сбой нарезки кадров через ffmpeg', { videoErr });
      throw new VisionServiceError('не удалось обработать видео', { cause: videoErr });
    }
  } else {
    imageParts.push({ data: input.data, mimeType: input.mimeType });
  }

  if (imageParts.length === 0) {
    throw new VisionServiceError('не удалось извлечь кадры из медиа');
  }

  const captionText = input.caption?.trim();
  let userPrompt = '';
  if (isVideo) {
    userPrompt = `Клиент прислал видео. ${
      voiceTranscript ? `Голос клиента на видео: "${voiceTranscript}". ` : ''
    }${captionText ? `Подпись клиента к видео: "${captionText}". ` : ''}Проанализируй кадры и речь клиента. Что за товар/прибор? Какая проблема или вопрос?`;
  } else {
    userPrompt = `Клиент прислал фото/документ. ${
      captionText ? `Подпись клиента: "${captionText}". ` : ''
    }Определи товар, рецепт врача или медицинский риск.`;
  }

  let rawJson = '';
  try {
    const vertexParts: Array<{ text?: string; inlineData?: { mimeType: string; data: string } }> = [];
    for (const img of imageParts) {
      vertexParts.push({
        inlineData: {
          mimeType: img.mimeType,
          data: Buffer.from(img.data).toString('base64'),
        },
      });
    }
    vertexParts.push({ text: userPrompt });

    rawJson = await callGeminiVertex(deps.config, log, vertexParts, SYSTEM_PROMPT);
  } catch (vertexErr) {
    log.error('vision: сбой вызова Vertex AI Gemini', { vertexErr });
    throw new VisionServiceError('не удалось распознать медиа', { cause: vertexErr });
  }

  const result = parseMediaJson(rawJson, log);
  if (voiceTranscript) {
    result.voiceTranscript = voiceTranscript;
  }
  log.info('медиа успешно распознано', {
    category: result.category,
    summary: result.summary,
    itemsCount: result.detectedItems.length,
  });
  return result;
}

/**
 * Обратная совместимость с recognizeImage для существующих юнит-тестов (src/core/__tests__/vision.test.ts).
 */
export async function recognizeImage(
  openai: LlmClient,
  config: AppConfig,
  logger: Logger,
  input: VisionInput,
): Promise<VisionResult> {
  const log = logger.child({ service: 'vision', model: config.openai.visionModel });
  if (input.data.byteLength === 0) {
    throw new VisionServiceError('пустое изображение');
  }

  const dataUrl = `data:${input.mimeType};base64,${Buffer.from(input.data).toString('base64')}`;
  const captionText = input.caption?.trim();
  const userText = captionText ? `Подпись клиента к фото: ${captionText}` : 'Фото без подписи.';

  try {
    const completion = await openai.chat.completions.create({
      model: config.openai.visionModel,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        {
          role: 'user',
          content: [
            { type: 'text', text: userText },
            { type: 'image_url', image_url: { url: dataUrl } },
          ],
        },
      ],
      max_completion_tokens: 300,
    });
    const raw = completion.choices[0]?.message?.content ?? '';
    const parsed = parseMediaJson(raw, log);
    const legacyCategory: VisionCategory =
      parsed.category === 'product'
        ? 'product'
        : parsed.category === 'medical_risk'
        ? 'medical'
        : 'other';
    return {
      category: legacyCategory,
      description: parsed.summary,
    };
  } catch (error) {
    throw new VisionServiceError('не удалось распознать фото', { cause: error });
  }
}
