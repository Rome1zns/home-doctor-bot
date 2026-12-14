// HOTFIX «Контакты/Адрес/Филиалы» — ДЕТЕРМИНИРОВАННЫЙ ответ о контактах (минуя галлюцинации LLM).
//
// ЕДИНЫЙ ИСТОЧНИК ПРАВДЫ о контактах: поля business.* из конфига (env BUSINESS_ADDRESS/HOURS/PHONE/
// WHATSAPP, дефолт «ул. Ескелді би, 281, Талдыкорган») через getContacts() из guardrails.ts.
// Тот же источник использует grounding-гейт (verifiedContactsSource) и инжекция контактов в контекст
// модели (contactEvidenceMessage) — отвечаем одним и тем же набором данных на всех путях.
//
// Жёсткие требования (инцидент 2026-07-17, галлюцинация адресов Талдыкоргана): бот на вопрос
// «какой у вас адрес / какие филиалы / где вы находитесь» назвал выдуманные «Шевченко 114» и
// «Биржан Сала 395» и ОТВЁРГ реальный «Ескелді би, 281». Этот модуль — тот же приём, что уже
// закрыл класс галлюцинаций для доставки (core/delivery.ts, инцидент «Павлодар»): чистый
// контактный/адресный/филиальный вопрос перехватывается ДО LLM, и бот отвечает канонической
// строкой из конфига. Галлюцинация физически невозможна — модель не вызывается.
//
// Перехват подключён в ЕДИНОМ chokepoint обоих рантаймов — agent.run (его зовут и WhatsApp
// orchestrator, и cf-worker pipeline), сразу после детерминированного ответа о доставке.

import type { AppConfig } from '../config/env.js';
import type { ChatTurn, Language } from '../domain/index.js';
import { classifyIntent, getContacts } from './guardrails.js';

/**
 * Срабатывает на ЧИСТЫЙ вопрос о контактах/адресе/филиале: «какой адрес», «где вы находитесь»,
 * «какие у вас филиалы», «на Ескелди би есть?», «телефон/график/WhatsApp», kk «мекенжай/жұмыс».
 * Возвращает канонический ответ или null (null → обычный путь агента).
 *
 * Mixed-вопросы (контакты + товар/цена, например «адрес и есть ли ингалятор?») НЕ перехватываем —
 * их ведёт агент: на requiresContacts в контекст модели уже инжектируется верифицированный адрес
 * (contactEvidenceMessage), а выход страхуется усиленным контактым гейтом (ungrounded_contact).
 *
 * Источник фраз — getContacts(config). Язык — по input.language.
 */
export function resolveContactsReply(input: {
  userMessage: string;
  history: readonly ChatTurn[];
  language: Language;
  config?: Partial<AppConfig>;
}): string | null {
  const text = (input.userMessage ?? '').trim();
  if (text.length === 0) return null;

  const intent = classifyIntent(text, input.history);
  // Только когда это контактный/адресный вопрос и при этом НЕТ товара/цены/вопроса о компании (mixed — агенту).
  if (!intent.requiresContacts) return null;
  if (intent.asksProduct || intent.requiresAvailability || intent.asksCompany) return null;
  // Вопросы о круглосуточном режиме / ночном визите отдаём агенту, чтобы чётко развести
  // круглосуточную работу чат-бота (24/7) и график самой аптеки (09:00–19:00, не круглосуточно).
  if (/круглосуточ|24\s*\/\s*7|ноч[ью]|сейчас\s+открыт|тәулік|түнде|қазір\s+ашық/iu.test(text)) {
    return null;
  }

  return buildContactsReply(input.language, input.config);
}

/** Канонический ответ RU/KZ: адрес, график, телефон, WhatsApp — из единого источника правды. */
export function buildContactsReply(language: Language, config?: Partial<AppConfig>): string {
  const c = getContacts(config);
  const kz = language === 'kz';
  // Адрес — единственный (по подтверждению владельца: ровно один филиал). Поэтому формулировка
  // без «один из» / «филиал такой-то» — просто прямой ответ, откуда исключена выдумка числа/улиц.
  if (kz) {
    return `Мекенжайымыз: ${c.address}. ${c.hours}. Телефон: ${c.phone}. WhatsApp: ${c.whatsapp}.`;
  }
  return `Адрес: ${c.address}. ${c.hours}. Телефон: ${c.phone}. WhatsApp: ${c.whatsapp}.`;
}
