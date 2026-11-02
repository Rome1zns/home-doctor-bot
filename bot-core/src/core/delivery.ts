// HOTFIX «Доставка» — ДЕТЕРМИНИРОВАННОЕ правило ответа о доставке (минуя галлюцинации LLM).
//
// ЕДИНЫЙ ИСТОЧНИК ПРАВДЫ о доставке: правило (Талдыкорган → Яндекс, любой другой город Казахстана →
// Казпочта), эталонные фразы RU/KZ и канонический KB-текст (KB_DELIVERY_DOC) для grounding-evidence.
// KB-документ в LightRAG ДОЛЖЕН совпадать с KB_DELIVERY_DOC (синхронно — не правь в одном месте).
//
// Жёсткие требования (см. инцидент с «Павлодаром»):
//  1) бот НИКОГДА не выдумывает город — он берёт город ТОЛЬКО из сообщения клиента;
//  2) ответ детерминированный (ровно два способа: Яндекс / Казпочта), без «зависит от товара»;
//  3) ответ прямой — без увода в подбор товара.
//
// Перехват подключён в ЕДИНОЙ точке обоих рантаймов — agent.run (WhatsApp orchestrator и cf-worker
// pipeline вызывают именно его), поэтому правило работает на обоих каналах одинаково.

import type { ChatTurn, Language } from '../domain/index.js';
import { classifyIntent } from './guardrails.js';

export type DeliveryScope = 'general' | 'taldykorgan' | 'other_city';

/** Намерение «вопрос о доставке» (ru+kz стемы: доставка/курьер/Казпочта/жеткіз/жөнелту). */
const DELIVERY_INTENT_RE = /доставк|доставл|доставит|доставь|курьер|казпочт|қазпошт|жеткіз|жөнел/iu;

/**
 * Талдыкорган (ru/kz/варианты написания): Талдыкорган/Талдықорған/Taldykorgan. Это ЕДИНСТВЕННЫЙ
 * город, который правило называет вслух (он — единственное исключение «Яндекс»).
 */
const TALDYKORGAN_RE = /талд[ыіi][\s\-]*[кқk]ор[гғg]ан|талдык|taldyk[oa]rgan/iu;

/**
 * Прочие города Казахстана (для ветки «другой город» и для распознавания city-follow-up «а в X?»).
 * Список основных городов; неизвестный город просто уйдёт в общий ответ (он всё равно корректен).
 * ВАЖНО: в ОТВЕТ название чужого города НЕ попадает (шаблон называет только Талдыкорган), поэтому
 * даже неполный список не приводит к галлюцинации города.
 */
const OTHER_CITY_RE =
  /алмат|астан|нур[\s-]?султан|нұр[\s-]?сұлтан|шымкент|караганд|қараған|павлодар|ақтөбе|актобе|тараз|өскемен|усть[\s-]?каменог|семей|қостанай|костанай|қызылорд|кызылорд|атырау|петропавл|ақтау|актау|темиртау|түркістан|туркестан|көкшетау|кокшетау|экибастуз|екібастұз|жезказган|жезқазған|балқаш|балхаш|кентау|сатпаев|сәтбаев|риддер|степногор|жанаозен|жаңаөзен|каскелен|қаскелең|узынагаш|ұзынағаш|талгар|талғар|ушарал|сарканд|сарқанд|текели|текелі|жаркент|капшагай|қапшағай|сарыагаш|сарыағаш|кордай|қордай/iu;

/** Маркер «предыдущий ответ бота был про доставку» (для city-follow-up «а в Алматы?»). */
const DELIVERY_REPLY_MARKER_RE = /яндекс|казпочт|қазпошт/iu;

/** Канонический KB-документ «Доставка» (синхронен с правилом ниже). Заливается в LightRAG. */
export const KB_DELIVERY_DOC = `Доставка — «Домашний Доктор»

Доставка осуществляется по всему Казахстану.
По городу Талдыкорган — курьерская доставка через сервис Яндекс.
По всем другим городам Казахстана — доставка Казпочтой (АО «Казпочта»).
Других вариантов доставки нет.
Город доставки берётся только из сообщения клиента — он не угадывается и не предполагается.`;

/** Эталонные фразы по правилу. Талдыкорган → Яндекс; любой другой город → Казпочта. */
export function buildDeliveryReply(scope: DeliveryScope, language: Language): string {
  const kz = language === 'kz';
  switch (scope) {
    case 'taldykorgan':
      return kz ? 'Талдықорған бойынша — Яндекс арқылы.' : 'По Талдыкоргану — через Яндекс.';
    case 'other_city':
      return kz ? 'Басқа қалаларға — Қазпошта арқылы.' : 'В другие города Казахстана — Казпочтой.';
    case 'general':
    default:
      return kz
        ? 'Иә, жеткіземіз. Талдықорған бойынша — Яндекс арқылы, басқа қалаларға — Қазпошта арқылы.'
        : 'Да. По Талдыкоргану — через Яндекс, по другим городам Казахстана — Казпочтой.';
  }
}

/** Был ли это ответ-про-доставку (по маркеру Яндекс/Казпочта) — для распознавания city-follow-up. */
export function isDeliveryReply(text: string | null | undefined): boolean {
  return DELIVERY_REPLY_MARKER_RE.test(text ?? '');
}

/**
 * Детектор «это вопрос о доставке, на который надо ответить детерминированно» + выбор ветки.
 * Возвращает scope или null (null → обычный путь агента).
 *
 * Срабатывает, если в сообщении есть слово о доставке, ЛИБО это city-follow-up («а в Алматы?»)
 * сразу после ответа бота о доставке. Город берётся ТОЛЬКО из текста сообщения (TALDYKORGAN_RE /
 * OTHER_CITY_RE). Смешанный вопрос «доставка + товар» (asksProduct) НЕ перехватываем — его ведёт
 * агент (там и подбор, и KB-факт о доставке).
 */
export function detectDelivery(
  text: string,
  opts?: { prevBotWasDelivery?: boolean },
): { scope: DeliveryScope } | null {
  const t = (text ?? '').trim();
  if (t.length === 0) return null;

  const hasDeliveryWord = DELIVERY_INTENT_RE.test(t);
  const isTaldykorgan = TALDYKORGAN_RE.test(t);
  const isOtherCity = !isTaldykorgan && OTHER_CITY_RE.test(t);
  const isFollowup = Boolean(opts?.prevBotWasDelivery) && (isTaldykorgan || isOtherCity);

  if (!hasDeliveryWord && !isFollowup) return null;
  // Смешанный запрос (упоминается товар) — отдаём агенту, чтобы он закрыл и доставку, и подбор.
  if (classifyIntent(t).asksProduct) return null;

  const scope: DeliveryScope = isTaldykorgan ? 'taldykorgan' : isOtherCity ? 'other_city' : 'general';
  return { scope };
}

/**
 * Единая точка для agent.run: по текущему сообщению и истории вернуть ДЕТЕРМИНИРОВАННЫЙ ответ о
 * доставке (минуя LLM) либо null. prevBotWasDelivery вычисляется по последнему ходу ассистента.
 */
export function resolveDeliveryReply(input: {
  userMessage: string;
  history: readonly ChatTurn[];
  language: Language;
}): string | null {
  let prevBotWasDelivery = false;
  for (let i = input.history.length - 1; i >= 0; i--) {
    const turn = input.history[i];
    if (turn?.role === 'assistant') {
      prevBotWasDelivery = isDeliveryReply(turn.content);
      break;
    }
  }
  const detected = detectDelivery(input.userMessage, { prevBotWasDelivery });
  if (!detected) return null;
  return buildDeliveryReply(detected.scope, input.language);
}
