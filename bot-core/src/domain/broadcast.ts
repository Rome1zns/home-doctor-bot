// OWNER: Модуль Instagram-рассылок (broadcast). Новый доменный контракт — НЕ заморожен,
// но НЕ меняет замороженные entities.ts/enums.ts/schema.sql (только дополняет их).
//
// Зеркало таблиц broadcast_campaigns / broadcast_recipients / broadcast_schedules
// (camelCase здесь ↔ snake_case в Postgres). Комплаенс Instagram (отправка только в
// открытом окне 24ч / opt-in) проверяется в реализации сервиса; отправка идёт через
// каналонезависимый порт BroadcastSender — сейчас dry-run, живой Instagram-отправитель
// (официальный Graph API) подключается позже сменой адаптера (Ports & Adapters).

import type { Uuid, IsoDateString } from './ids.js';
import type { Channel } from './enums.js';

/** Тип рассылки: разовая или повторяющаяся (по расписанию). */
export const BROADCAST_TYPES = ['one_time', 'recurring'] as const;
export type BroadcastType = (typeof BROADCAST_TYPES)[number];

/**
 * Состояние кампании:
 * draft → scheduled → sending → completed; ручная пауза → paused; отмена до старта →
 * cancelled; фатальный сбой → failed.
 */
export const BROADCAST_CAMPAIGN_STATUSES = [
  'draft',
  'scheduled',
  'sending',
  'paused',
  'completed',
  'cancelled',
  'failed',
] as const;
export type BroadcastCampaignStatus = (typeof BROADCAST_CAMPAIGN_STATUSES)[number];

/**
 * Состояние доставки получателю (state machine, зеркало статусов из ТЗ):
 * queued «В очереди» → sending «Отправляется» → sent «Отправлено» → read «Прочитано»
 * (если канал отдаёт receipt); ответ клиента → responded (диалог передан AI-боту);
 * ошибка → failed «Ошибка отправки»; на момент отправки вне окна/фильтра → skipped.
 */
export const BROADCAST_RECIPIENT_STATUSES = [
  'queued',
  'sending',
  'sent',
  'read',
  'responded',
  'failed',
  'skipped',
] as const;
export type BroadcastRecipientStatus = (typeof BROADCAST_RECIPIENT_STATUSES)[number];

/** Частота повторяющейся рассылки (ежедневно/еженедельно/ежемесячно/по дате). */
export const BROADCAST_FREQUENCIES = ['daily', 'weekly', 'monthly', 'once'] as const;
export type BroadcastFrequency = (typeof BROADCAST_FREQUENCIES)[number];

/**
 * Фильтр аудитории. Комплаентность: windowHours ограничивает выборку теми, у кого окно
 * открыто (последнее ВХОДЯЩЕЕ сообщение клиента не старше windowHours). Для Instagram —
 * единственный легальный сценарий (24ч). Прочие поля — необязательное сужение.
 */
export interface BroadcastAudienceFilter {
  /** Слать только тем, у кого окно открыто: последнее сообщение клиента < windowHours. */
  windowHours?: number;
  /** Только клиенты с известным именем. */
  requireName?: boolean;
  /** Ограничение по городам (clients.city). */
  cities?: string[];
}

/** Кампания рассылки (шаблон + управление). */
export interface BroadcastCampaign {
  id: Uuid;
  name: string;
  channel: Channel;
  language: 'ru' | 'kz' | null;
  /** Текст сообщения. */
  body: string;
  imageUrl: string | null;
  linkUrl: string | null;
  type: BroadcastType;
  status: BroadcastCampaignStatus;
  audienceFilter: BroadcastAudienceFilter | null;
  /** Дата+время запуска для разовой рассылки (null — ручной запуск). */
  scheduledAt: IsoDateString | null;
  /** Пауза между отправками, сек (безопасность; ≥60, по умолчанию 180 = 3 мин). */
  sendIntervalSeconds: number;
  startedAt: IsoDateString | null;
  completedAt: IsoDateString | null;
  /** Email инициатора из CRM. */
  createdBy: string | null;
  createdAt: IsoDateString;
  updatedAt: IsoDateString;
}

/** Получатель рассылки + состояние доставки. Один на пару (campaign_id, client_id). */
export interface BroadcastRecipient {
  id: Uuid;
  campaignId: Uuid;
  clientId: Uuid;
  conversationId: Uuid;
  status: BroadcastRecipientStatus;
  error: string | null;
  /** id сообщения в канале — для сопоставления webhook прочтения/ответа. */
  channelMessageId: string | null;
  queuedAt: IsoDateString;
  sentAt: IsoDateString | null;
  readAt: IsoDateString | null;
  respondedAt: IsoDateString | null;
  createdAt: IsoDateString;
  updatedAt: IsoDateString;
}

/** Расписание повторяющейся рассылки (type='recurring'). */
export interface BroadcastSchedule {
  id: Uuid;
  campaignId: Uuid;
  frequency: BroadcastFrequency;
  /** Время запуска 'HH:MM' в timezone. */
  timeOfDay: string | null;
  /** День недели для weekly (0=вс…6=сб). */
  dayOfWeek: number | null;
  /** День месяца для monthly (1–31). */
  dayOfMonth: number | null;
  timezone: string;
  enabled: boolean;
  nextRunAt: IsoDateString | null;
  lastRunAt: IsoDateString | null;
  runsCount: number;
  maxRuns: number | null;
  createdAt: IsoDateString;
  updatedAt: IsoDateString;
}

// --- Порт отправителя (каналонезависимый) -----------------------------------

/** Полезная нагрузка одной отправки. */
export interface BroadcastSendInput {
  /** Идентификатор получателя в канале (Instagram-scoped user id и т.п.). */
  to: string;
  channel: Channel;
  body: string;
  imageUrl?: string;
  linkUrl?: string;
}

/** Результат отправки одному получателю. */
export interface BroadcastSendResult {
  ok: boolean;
  /** id сообщения в канале (для сопоставления webhook прочтения/ответа). */
  channelMessageId?: string;
  /** Текст ошибки, если ok=false. */
  error?: string;
}

/**
 * Порт отправителя рассылки. Реализации: DryRunSender (сейчас, без сети) →
 * InstagramBroadcastSender (позже, официальный Graph API, только в окне 24ч/opt-in).
 * Смена реализации не трогает сервис/планировщик. Контракт: НЕ бросает на сетевой
 * ошибке — возвращает ok=false (планировщик отметит получателя failed и продолжит).
 */
export interface BroadcastSender {
  /** Канал, который обслуживает отправитель. */
  readonly channel: Channel;
  send(input: BroadcastSendInput): Promise<BroadcastSendResult>;
}

// --- Порт сервиса рассылок ---------------------------------------------------

/** Параметры создания кампании (черновик). */
export interface CreateCampaignInput {
  name: string;
  /** Канал. По умолчанию 'instagram'. */
  channel?: Channel;
  language?: 'ru' | 'kz' | null;
  body: string;
  imageUrl?: string | null;
  linkUrl?: string | null;
  /** Разовая (по умолчанию) или повторяющаяся. */
  type?: BroadcastType;
  audienceFilter?: BroadcastAudienceFilter | null;
  /** Дата+время запуска (разовая). */
  scheduledAt?: IsoDateString | null;
  /** Пауза между отправками, сек (≥60, по умолчанию 180). */
  sendIntervalSeconds?: number;
  /** Email инициатора из CRM. */
  createdBy?: string | null;
}

/** Сводная статистика кампании (по статусам получателей). */
export interface CampaignStats {
  campaignId: Uuid;
  total: number;
  queued: number;
  sending: number;
  sent: number;
  read: number;
  responded: number;
  failed: number;
  skipped: number;
  /** Доля ответивших среди получивших (responded / (sent+read+responded)), 0..1. */
  responseRate: number;
}

/** Итог одного прогона кампании. */
export interface RunCampaignResult {
  campaignId: Uuid;
  attempted: number;
  sent: number;
  failed: number;
  skipped: number;
  status: BroadcastCampaignStatus;
}

/**
 * Сервис рассылок. Владелец комплаенс-логики (выборка аудитории по окну 24ч), темпа
 * (пауза между отправками, «одна рассылка за раз») и состояния доставки. Отправка — через
 * порт BroadcastSender (сейчас dry-run). CRUD-черновики может делать и CRM напрямую в Supabase;
 * ЗАПУСК (с проверкой комплаенса) — только здесь.
 */
export interface BroadcastService {
  /** Создать черновик кампании. */
  createCampaign(input: CreateCampaignInput): Promise<BroadcastCampaign>;
  /** Прочитать кампанию по id. */
  getCampaign(id: Uuid): Promise<BroadcastCampaign | null>;
  /** Отменить кампанию (только до старта: draft/scheduled → cancelled). */
  cancelCampaign(id: Uuid): Promise<void>;
  /**
   * Посчитать размер комплаентной аудитории по фильтру БЕЗ изменения данных (для предпросмотра
   * в CRM: «количество получателей»). Для Instagram учитывает окно 24ч.
   */
  countEligibleAudience(channel: Channel, filter?: BroadcastAudienceFilter | null): Promise<number>;
  /**
   * Материализовать получателей: вычислить комплаентную аудиторию и записать строки в очередь
   * (идемпотентно, без дублей). Возвращает число получателей в очереди.
   */
  materializeRecipients(campaignId: Uuid): Promise<number>;
  /**
   * Запустить кампанию: последовательная отправка с паузой sendIntervalSeconds, повторная
   * проверка комплаенса перед каждой отправкой, «одна активная рассылка за раз». Безопасно
   * вызывать повторно (resume) — берёт получателей в статусе queued.
   */
  runCampaign(campaignId: Uuid): Promise<RunCampaignResult>;
  /**
   * Отметить получателей, ответивших после получения (sent/read → responded). Для статистики
   * «% ответивших» и исключения из следующих циклов повторяющейся рассылки.
   */
  reconcileResponses(campaignId: Uuid): Promise<number>;
  /** Статистика кампании по статусам получателей. */
  getStats(campaignId: Uuid): Promise<CampaignStats>;
}
