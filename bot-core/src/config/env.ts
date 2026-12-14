// OWNER: PROMPT 1 (фундамент) — ЗАМОРОЖЕНО. Не менять в промтах 2–12.
//
// Типизированная загрузка окружения. Источник имён переменных — .env.example.
// Секреты ТОЛЬКО из окружения, ничего не хардкодим (CLAUDE.md). Валидация обязательных
// + условные требования (канал, режим 1С). loadConfig() ленив и кэширует результат.

import { z } from 'zod';
import { CHANNELS, ONE_C_MODES, type Channel, type OneCMode } from '../domain/enums.js';
import type { LogLevel } from './logger.js';

export const VALID_GEMINI_VOICES = ['Puck', 'Charon', 'Kore', 'Fenrir', 'Aoede'] as const;
export type GeminiVoice = (typeof VALID_GEMINI_VOICES)[number];

/** Полная типизированная конфигурация приложения. */
export interface AppConfig {
  appEnv: string;
  port: number;
  logLevel: LogLevel | undefined;

  openai: {
    apiKey: string;
    /** Текстовая модель-оркестратор (function calling): текст/расшифрованный голос. */
    model: string;
    embeddingModel: string;
    whisperModel: string;
    /** Vision-модель для распознавания фото (осознанная вторая модель, маршрут по типу сообщения). */
    visionModel: string;
  };

  speech: {
    provider: 'google' | 'openai' | 'openrouter';
    ttsProvider: 'gemini' | 'openrouter' | 'google';
    ttsModel: string;
    ttsVoice: string;
    voiceTextDuplication: boolean;
    geminiApiKey?: string | null;
    geminiTtsVoice: GeminiVoice;
    openrouterTtsVoice: string;
    google: {
      projectId: string;
      location: string;
      recognizer: string;
      model: string;
    };
  };

  /**
   * Провайдер LLM-слоя: openai | vertex | openrouter.
   */
  llm: {
    provider: 'openai' | 'vertex' | 'openrouter';
  };

  /** Vertex AI (Gemini) — используется при llm.provider='vertex'. */
  vertex: {
    projectId: string;
    location: string;
    /** Основная модель (gemini-2.5-pro). */
    model: string;
    /** Резервная модель при недоступности/лимитах основной (gemini-2.5-flash). */
    fallbackModel: string;
    /** Бюджет thinking-токенов Gemini 2.5 (для -pro минимум 128, отключить нельзя). */
    thinkingBudget: number;
    /** JSON ключа сервисного аккаунта (сырой или base64). null при provider=openai. */
    serviceAccountJson: string | null;
    /** Кастомный базовый URL прокси Gemini (например, http://doctor_gemini_proxy:4000). */
    endpointBase?: string;
  };

  supabase: {
    url: string;
    publishableKey: string | null;
    secretKey: string;
    databaseUrl: string | null;
    directUrl: string | null;
  };

  lightrag: {
    url: string;
    apiKey: string | null;
  };

  channel: Channel;

  baileys: {
    sessionPath: string;
    /** Белый список тестовых контактов (на тестах — один контакт; TZ §5). */
    whitelist: string[];
  };

  whatsappCloud: {
    token: string | null;
    phoneNumberId: string | null;
    metaAppSecret: string | null;
    metaVerifyToken: string | null;
  };

  /**
   * Instagram Direct: respond.io, UChat или ChatPlace (переключается через MESSAGING_PROVIDER=respond|uchat|chatplace).
   * Без токена/канала адаптер не стартует, но WhatsApp в том же процессе продолжает работать.
   */
  instagram: {
    enabled: boolean;
    provider: 'respond' | 'uchat' | 'chatplace';
    apiToken: string | null;
    channelId: number | null;
    /** Секрет в пути вебхука: /webhook/instagram/<secret>. null — путь без секрета. */
    webhookSecret: string | null;
    /** Период опроса API на новые входящие (для тарифов без вебхуков), мс. 0 — опрос выключен. */
    pollIntervalMs: number;
    uchat: {
      apiToken: string | null;
      baseUrl: string;
      webhookSecret: string | null;
    };
    chatplace: {
      apiToken: string | null;
      mcpUrl: string;
      botId: string | null;
      webhookSecret: string | null;
    };
  };

  manager: {
    /** WhatsApp-контакт менеджера для уведомлений об эскалации (TZ §11). */
    whatsapp: string | null;
    /** Таймзона графика менеджера (по умолчанию Asia/Almaty). */
    timezone: string;
    /** Начало рабочего дня менеджера (час, 0–23). К графику привязан только финальный чек (TZ §11). */
    workStartHour: number;
    /** Конец рабочего дня менеджера (час, 0–23). */
    workEndHour: number;
    /**
     * Команда WhatsApp-номеров для рассылки уведомлений об эскалации (env ESCALATION_NUMBERS,
     * через запятую). Непусто → уведомление уходит ВСЕМ номерам со сдвигом escalationStaggerMs
     * между отправками; пусто → одиночный номер (active_consultant/whatsapp) как раньше.
     */
    escalationNumbers: string[];
    /** Сдвиг между отправками уведомления разным номерам, мс (env ESCALATION_STAGGER_MS, деф. 25000). */
    escalationStaggerMs: number;
    /**
     * Пауза бота после эскалации, мс (env ESCALATION_REACTIVATE_MS, деф. 86 400 000 = 24 ч):
     * через это время после передачи консультанту бот автоматически снова включается по диалогу
     * (см. core/reactivation.ts). 0 — автовключение отключено (пауза до ручного включения, как раньше).
     */
    escalationReactivateMs: number;
    /**
     * Автопауза бота при вмешательстве ЖИВОГО менеджера (env MANAGER_PAUSE_ENABLED, деф. true):
     * как только менеджер написал клиенту (CRM /reply или напрямую из приложения), бот по этому
     * диалогу молчит до pauseResumeHour:00 следующего дня, затем автоматически включается
     * (см. core/managerPause.ts, автоснятие — core/reactivation.ts). false — фича выключена.
     */
    pauseOnReplyEnabled: boolean;
    /** Час автоснятия паузы вмешательства «следующего дня» (env MANAGER_PAUSE_RESUME_HOUR, деф. 10),
     *  считается по manager.timezone. */
    pauseResumeHour: number;
  };

  /** Верифицированные публичные контакты компании. Не prompt-data: используются guardrails. */
  business: {
    address: string;
    hours: string;
    phone: string;
    whatsapp: string;
  };

  oneC: {
    mode: OneCMode;
    baseUrl: string | null;
    user: string | null;
    password: string | null;
  };

  admin: {
    /** Ключ защищённого эндпоинта ядра (кнопка вкл/выкл бота из CRM). */
    apiKey: string | null;
  };

  /** Агрегация (debounce) входящих по диалогу — ОДИН ответ на серию быстрых сообщений (ACT). */
  aggregation: {
    /** Включена ли агрегация. false → старое поведение (ответ на каждое сообщение). */
    enabled: boolean;
    /** Пауза тишины до ответа (мс); сбрасывается на каждом новом сообщении пачки. */
    windowMs: number;
    /** Жёсткий потолок ожидания (мс) от первого сообщения пачки. */
    maxMs: number;
    /** Период поиска осиротевших входящих после рестарта/потери таймера (мс). */
    recoverySweepMs: number;
  };
}

/** Ошибка валидации окружения с человекочитаемым перечнем проблем. */
export class EnvValidationError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Некорректное окружение:\n - ${issues.join('\n - ')}`);
    this.name = 'EnvValidationError';
  }
}

const emptyToNull = (value: string): string | null => {
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
};

/**
 * Разобрать список номеров из env (через запятую) в массив непустых строк. Нормализацию до JID
 * делает адаптер канала (Baileys sendText: цифры + «@s.whatsapp.net»), поэтому здесь только режем
 * по запятой, тримим и выкидываем пустые. Дубли сохраняем как есть — фильтровать не наша забота.
 */
const parseNumberList = (value: string): string[] =>
  value
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

/** Булев флаг из env: пусто/нет → дефолт; «1/true/yes/on» → true; прочее → false. */
const boolFromEnv = (defaultValue: boolean) =>
  z
    .string()
    .optional()
    .transform((value) =>
      value == null || value.trim() === ''
        ? defaultValue
        : /^(1|true|yes|on)$/i.test(value.trim()),
    );

const rawEnvSchema = z.object({
  APP_ENV: z.string().min(1).default('local'),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).optional(),

  OPENAI_API_KEY: z.string().min(1, 'OPENAI_API_KEY обязателен'),
  OPENAI_MODEL: z.string().min(1).default('gpt-5.4'),
  OPENAI_EMBEDDING_MODEL: z.string().min(1).default('text-embedding-3-small'),
  WHISPER_MODEL: z.string().min(1).default('whisper-1'),
  VISION_MODEL: z.string().min(1).default('gpt-5.2'),

  SPEECH_PROVIDER: z.enum(['google', 'openai', 'openrouter']).default('openrouter'),
  TTS_PROVIDER: z.enum(['gemini', 'openrouter', 'google']).default('gemini'),
  TTS_MODEL: z.string().default('google/gemini-flash-tts'),
  TTS_VOICE: z.string().default('gemini-echo'),
  VOICE_TEXT_DUPLICATION: boolFromEnv(false),
  GEMINI_API_KEY: z.string().default(''),
  GEMINI_TTS_VOICE: z.enum(VALID_GEMINI_VOICES).default('Puck'),
  GOOGLE_SPEECH_PROJECT_ID: z.string().default('project-277e9cfc-dc8b-4f8f-896'),
  GOOGLE_SPEECH_LOCATION: z.string().default('us-central1'),
  GOOGLE_SPEECH_RECOGNIZER: z.string().default('doctor-chirp'),
  GOOGLE_SPEECH_MODEL: z.string().default('chirp_2'),

  LLM_PROVIDER: z.enum(['openai', 'vertex', 'openrouter']).default('openrouter'),
  OPENROUTER_API_KEY: z.string().default(''),
  OPENROUTER_MODEL: z.string().default('qwen/qwen3.8-flash'),
  OPENROUTER_TTS_VOICE: z.string().default('onyx'),
  VERTEX_PROJECT_ID: z.string().min(1).default('project-277e9cfc-dc8b-4f8f-896'),
  VERTEX_LOCATION: z.string().min(1).default('us-central1'),
  VERTEX_MODEL: z.string().min(1).default('gemini-2.5-flash'),
  VERTEX_FALLBACK_MODEL: z.string().min(1).default('gemini-2.5-flash'),
  VERTEX_THINKING_BUDGET: z.coerce.number().int().min(0).default(128),
  GOOGLE_SERVICE_ACCOUNT_JSON: z.string().default(''),
  VERTEX_ENDPOINT_BASE: z.string().default(''),

  SUPABASE_URL: z.string().url('SUPABASE_URL должен быть валидным URL'),
  SUPABASE_PUBLISHABLE_KEY: z.string().default(''),
  SUPABASE_SECRET_KEY: z.string().min(1, 'SUPABASE_SECRET_KEY обязателен'),
  DATABASE_URL: z.string().default(''),
  DIRECT_URL: z.string().default(''),

  LIGHTRAG_URL: z
    .string()
    .url('LIGHTRAG_URL должен быть валидным URL')
    .default('http://localhost:9621'),
  LIGHTRAG_API_KEY: z.string().default(''),

  CHANNEL: z.enum([...CHANNELS] as [Channel, ...Channel[]]).default('baileys'),

  BAILEYS_SESSION_PATH: z.string().min(1).default('./.baileys_auth'),
  WHATSAPP_WHITELIST: z.string().default(''),

  WHATSAPP_CLOUD_TOKEN: z.string().default(''),
  WHATSAPP_PHONE_NUMBER_ID: z.string().default(''),
  META_APP_SECRET: z.string().default(''),
  META_VERIFY_TOKEN: z.string().default(''),

  INSTAGRAM_ENABLED: boolFromEnv(true),
  MESSAGING_PROVIDER: z.enum(['respond', 'uchat', 'chatplace']).default('respond'),
  RESPOND_IO_API_TOKEN: z.string().default(''),
  RESPOND_IO_CHANNEL_ID: z.string().default(''),
  RESPOND_IO_WEBHOOK_SECRET: z.string().default(''),
  RESPOND_IO_POLL_INTERVAL_MS: z.coerce.number().int().min(0).default(5000),
  UCHAT_API_TOKEN: z.string().default(''),
  UCHAT_BASE_URL: z.string().url().default('https://www.uchat.com.au/api'),
  UCHAT_WEBHOOK_SECRET: z.string().default(''),
  CHATPLACE_API_TOKEN: z.string().default(''),
  CHATPLACE_MCP_URL: z.string().url().default('https://mcp.chatplace.io/mcp'),
  CHATPLACE_BOT_ID: z.string().default(''),
  CHATPLACE_WEBHOOK_SECRET: z.string().default(''),

  MANAGER_WHATSAPP: z.string().default(''),
  MANAGER_TIMEZONE: z.string().min(1).default('Asia/Almaty'),
  MANAGER_WORK_START_HOUR: z.coerce.number().int().min(0).max(23).default(9),
  MANAGER_WORK_END_HOUR: z.coerce.number().int().min(0).max(23).default(18),
  ESCALATION_NUMBERS: z.string().default('87711094718'),
  ESCALATION_STAGGER_MS: z.coerce.number().int().min(0).max(600_000).default(2_500),
  // Пауза после эскалации до автовключения бота: 24 ч; максимум 30 суток; 0 = отключить автовключение.
  ESCALATION_REACTIVATE_MS: z.coerce.number().int().min(0).max(2_592_000_000).default(86_400_000),
  // Автопауза при вмешательстве живого менеджера: вкл/выкл и час автоснятия «следующего дня».
  MANAGER_PAUSE_ENABLED: boolFromEnv(true),
  MANAGER_PAUSE_RESUME_HOUR: z.coerce.number().int().min(0).max(23).default(10),

  BUSINESS_ADDRESS: z.string().min(1).default('ул. Ескелді би, 281'),
  BUSINESS_HOURS: z.string().min(1).default('ежедневно с 9:00 до 19:00'),
  BUSINESS_PHONE: z.string().min(1).default('8 728 223 33 85'),
  BUSINESS_WHATSAPP: z.string().min(1).default('+7 708 4272 414'),

  ONE_C_MODE: z.enum([...ONE_C_MODES] as [OneCMode, ...OneCMode[]]).default('mock'),
  ONE_C_BASE_URL: z.string().default(''),
  ONE_C_USER: z.string().default(''),
  ONE_C_PASSWORD: z.string().default(''),

  ADMIN_API_KEY: z.string().default(''),

  AGGREGATION_ENABLED: boolFromEnv(true),
  AGGREGATION_WINDOW_MS: z.coerce.number().int().positive().default(25000),
  AGGREGATION_MAX_MS: z.coerce.number().int().positive().default(90000),
  RECOVERY_SWEEP_MS: z.coerce.number().int().nonnegative().default(30000),
});

type RawEnv = z.infer<typeof rawEnvSchema>;

/** Условные требования, не выражаемые одной zod-схемой. */
function checkConditional(env: RawEnv): string[] {
  const issues: string[] = [];

  if (env.CHANNEL === 'whatsapp_cloud') {
    if (!env.WHATSAPP_CLOUD_TOKEN)
      issues.push('CHANNEL=whatsapp_cloud → WHATSAPP_CLOUD_TOKEN обязателен');
    if (!env.WHATSAPP_PHONE_NUMBER_ID)
      issues.push('CHANNEL=whatsapp_cloud → WHATSAPP_PHONE_NUMBER_ID обязателен');
    if (!env.META_APP_SECRET) issues.push('CHANNEL=whatsapp_cloud → META_APP_SECRET обязателен');
    if (!env.META_VERIFY_TOKEN)
      issues.push('CHANNEL=whatsapp_cloud → META_VERIFY_TOKEN обязателен');
  }

  if (env.ONE_C_MODE === 'live') {
    if (!env.ONE_C_BASE_URL) issues.push('ONE_C_MODE=live → ONE_C_BASE_URL обязателен');
    if (!env.ONE_C_USER) issues.push('ONE_C_MODE=live → ONE_C_USER обязателен');
    if (!env.ONE_C_PASSWORD) issues.push('ONE_C_MODE=live → ONE_C_PASSWORD обязателен');
  }

  if (env.LLM_PROVIDER === 'vertex' && !env.VERTEX_ENDPOINT_BASE.trim() && !env.GOOGLE_SERVICE_ACCOUNT_JSON.trim()) {
    issues.push('LLM_PROVIDER=vertex → GOOGLE_SERVICE_ACCOUNT_JSON обязателен (если не задан VERTEX_ENDPOINT_BASE)');
  }

  return issues;
}

function toConfig(env: RawEnv): AppConfig {
  return {
    appEnv: env.APP_ENV,
    port: env.PORT,
    logLevel: env.LOG_LEVEL,
    openai: {
      apiKey: env.LLM_PROVIDER === 'openrouter' && env.OPENROUTER_API_KEY ? env.OPENROUTER_API_KEY : env.OPENAI_API_KEY,
      model: env.LLM_PROVIDER === 'openrouter' && env.OPENROUTER_MODEL ? env.OPENROUTER_MODEL : env.OPENAI_MODEL,
      embeddingModel: env.OPENAI_EMBEDDING_MODEL,
      whisperModel: env.WHISPER_MODEL,
      visionModel: env.VISION_MODEL,
    },
    speech: {
      provider: env.SPEECH_PROVIDER,
      ttsProvider: env.TTS_PROVIDER,
      ttsModel: env.TTS_MODEL,
      ttsVoice: env.TTS_VOICE,
      voiceTextDuplication: env.VOICE_TEXT_DUPLICATION,
      geminiApiKey: emptyToNull(env.GEMINI_API_KEY),
      geminiTtsVoice: env.GEMINI_TTS_VOICE,
      openrouterTtsVoice: env.OPENROUTER_TTS_VOICE,
      google: {
        projectId: env.GOOGLE_SPEECH_PROJECT_ID || env.VERTEX_PROJECT_ID || 'project-277e9cfc-dc8b-4f8f-896',
        location: env.GOOGLE_SPEECH_LOCATION,
        recognizer: env.GOOGLE_SPEECH_RECOGNIZER,
        model: env.GOOGLE_SPEECH_MODEL,
      },
    },
    llm: {
      provider: env.LLM_PROVIDER,
    },
    vertex: {
      projectId: env.VERTEX_PROJECT_ID,
      location: env.VERTEX_LOCATION,
      model: env.VERTEX_MODEL,
      fallbackModel: env.VERTEX_FALLBACK_MODEL,
      thinkingBudget: env.VERTEX_THINKING_BUDGET,
      serviceAccountJson: emptyToNull(env.GOOGLE_SERVICE_ACCOUNT_JSON),
      endpointBase: env.VERTEX_ENDPOINT_BASE.trim() || undefined,
    },
    supabase: {
      url: env.SUPABASE_URL,
      publishableKey: emptyToNull(env.SUPABASE_PUBLISHABLE_KEY),
      secretKey: env.SUPABASE_SECRET_KEY,
      databaseUrl: emptyToNull(env.DATABASE_URL),
      directUrl: emptyToNull(env.DIRECT_URL),
    },
    lightrag: {
      url: env.LIGHTRAG_URL,
      apiKey: emptyToNull(env.LIGHTRAG_API_KEY),
    },
    channel: env.CHANNEL,
    baileys: {
      sessionPath: env.BAILEYS_SESSION_PATH,
      whitelist: env.WHATSAPP_WHITELIST.split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0),
    },
    whatsappCloud: {
      token: emptyToNull(env.WHATSAPP_CLOUD_TOKEN),
      phoneNumberId: emptyToNull(env.WHATSAPP_PHONE_NUMBER_ID),
      metaAppSecret: emptyToNull(env.META_APP_SECRET),
      metaVerifyToken: emptyToNull(env.META_VERIFY_TOKEN),
    },
    instagram: {
      enabled: env.INSTAGRAM_ENABLED,
      provider: env.MESSAGING_PROVIDER,
      apiToken: emptyToNull(env.RESPOND_IO_API_TOKEN),
      channelId: /^\d+$/.test(env.RESPOND_IO_CHANNEL_ID.trim())
        ? Number(env.RESPOND_IO_CHANNEL_ID.trim())
        : null,
      webhookSecret: emptyToNull(env.RESPOND_IO_WEBHOOK_SECRET),
      pollIntervalMs: env.RESPOND_IO_POLL_INTERVAL_MS,
      uchat: {
        apiToken: emptyToNull(env.UCHAT_API_TOKEN),
        baseUrl: env.UCHAT_BASE_URL.replace(/\/+$/, ''),
        webhookSecret: emptyToNull(env.UCHAT_WEBHOOK_SECRET),
      },
      chatplace: {
        apiToken: emptyToNull(env.CHATPLACE_API_TOKEN),
        mcpUrl: env.CHATPLACE_MCP_URL.replace(/\/+$/, ''),
        botId: emptyToNull(env.CHATPLACE_BOT_ID),
        webhookSecret: emptyToNull(env.CHATPLACE_WEBHOOK_SECRET),
      },
    },
    manager: {
      whatsapp: emptyToNull(env.MANAGER_WHATSAPP),
      timezone: env.MANAGER_TIMEZONE,
      workStartHour: env.MANAGER_WORK_START_HOUR,
      workEndHour: env.MANAGER_WORK_END_HOUR,
      escalationNumbers: parseNumberList(env.ESCALATION_NUMBERS),
      escalationStaggerMs: env.ESCALATION_STAGGER_MS,
      escalationReactivateMs: env.ESCALATION_REACTIVATE_MS,
      pauseOnReplyEnabled: env.MANAGER_PAUSE_ENABLED,
      pauseResumeHour: env.MANAGER_PAUSE_RESUME_HOUR,
    },
    business: {
      address: env.BUSINESS_ADDRESS,
      hours: env.BUSINESS_HOURS,
      phone: env.BUSINESS_PHONE,
      whatsapp: env.BUSINESS_WHATSAPP,
    },
    oneC: {
      mode: env.ONE_C_MODE,
      baseUrl: emptyToNull(env.ONE_C_BASE_URL),
      user: emptyToNull(env.ONE_C_USER),
      password: emptyToNull(env.ONE_C_PASSWORD),
    },
    admin: {
      apiKey: emptyToNull(env.ADMIN_API_KEY),
    },
    aggregation: {
      enabled: env.AGGREGATION_ENABLED,
      windowMs: env.AGGREGATION_WINDOW_MS,
      maxMs: env.AGGREGATION_MAX_MS,
      recoverySweepMs: env.RECOVERY_SWEEP_MS,
    },
  };
}

/** Подгрузить .env через встроенный механизм Node (≥20.12). В проде .env может не быть. */
function tryLoadDotEnv(): void {
  const proc = process as unknown as { loadEnvFile?: (path?: string) => void };
  if (typeof proc.loadEnvFile === 'function') {
    try {
      proc.loadEnvFile();
    } catch {
      // .env отсутствует — это нормально, переменные приходят из окружения.
    }
  }
}

let cached: AppConfig | null = null;

/**
 * Загрузить и провалидировать конфигурацию. Ленивая (вызывать в рантайме, не на импорте),
 * кэширует результат. Бросает EnvValidationError при проблемах.
 */
export function loadConfig(options: { reload?: boolean } = {}): AppConfig {
  if (cached && !options.reload) return cached;

  tryLoadDotEnv();

  const parsed = rawEnvSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map(
      (issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`,
    );
    throw new EnvValidationError(issues);
  }

  const conditional = checkConditional(parsed.data);
  if (conditional.length > 0) {
    throw new EnvValidationError(conditional);
  }

  cached = toConfig(parsed.data);
  return cached;
}
