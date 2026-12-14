// OWNER: фича «розничная цена» (2026-07-02) — детерминированная передача «цены нет».
//
// Решение владельца (2026-07-02, строгое ТЗ): если в ответе должна была быть цена (клиент
// спрашивал цену ИЛИ наличие), а розничной цены в 1С нет / данные недоступны — бот отвечает
// фиксированной фразой и РЕАЛЬНО передаёт диалог консультанту (bot_enabled=false). Передачу
// выполняет КОД (оркестратор, по образцу handoffMedia), а НЕ модель: правило «передача только в
// двух случаях» для LLM-инструмента escalate_to_manager не ослабляется.
//
// НЕ передаём: товар не определён (not_found — уточняющий вопрос), товара нет в наличии
// (out_of_stock — аналог), вопрос без интента цены/наличия (подбор «нужен тонометр для мамы»),
// сбой резолвера товара (ранний unknown без product — консервативно, эскалация дорогая).
//
// Известное ограничение v1: интент считается ТОЛЬКО по текущему сообщению/пачке агрегации.
// Сценарий «— сколько стоит X? — уточните модель — [модель]» на третьем ходу интента цены не
// имеет → передача не сработает, модель ответит о наличии без цены. Принято осознанно, чтобы
// не ловить ложные передачи по старому интенту.

import type { Language, ToolInvocation } from '../domain/index.js';
import { classifyIntent } from './guardrails.js';
import { extractModelTokens, productIdentityMatches } from './productIdentity.js';

/** Фраза КЛИЕНТУ при передаче из-за отсутствия цены (формулировка владельца из ТЗ; ru/kz). */
export function priceHandoffReply(language: Language): string {
  if (language === 'kz') {
    return (
      'Өкінішке қарай, дәл қазір бағасын айта алмаймын. Хабарласқаныңызға рахмет — жақын арада ' +
      'сізбен консультантымыз хабарласады.'
    );
  }
  return (
    'К сожалению, не могу назвать цену. Спасибо за обращение — с вами свяжется наш консультант ' +
    'в ближайшее время.'
  );
}

/** Заметка КОНСУЛЬТАНТУ (внутренняя, уходит в «Комментарий» уведомления). Клиенту не видна. */
export function priceHandoffNote(subject: string | null): string {
  const what = subject !== null && subject.trim().length > 0 ? `«${subject.trim()}»` : 'товара';
  return (
    `Клиент спрашивает цену/наличие ${what} — розничной цены нет в 1С (или данные о ценах ` +
    'недоступны). Нужно назвать цену и продолжить диалог.'
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Нужна ли детерминированная передача «цены нет» по итогам прогона агента.
 *
 * Условие: (интент цены ИЛИ наличия) И среди успешных инвокаций check_availability НИ ОДНА не
 * вернула цену (retailPrice/categoryPriceRange) И хотя бы одна вернула маркер priceMissing:true
 * (его ставит инструмент: товар в наличии без цены / категория в наличии без цен / наличие не
 * подтверждено; при PRICE_ENABLED=false маркер не ставится вовсе — фича выключается целиком).
 *
 * @returns null — передача не нужна; иначе { subject } для заметки консультанту.
 */
export function detectPriceHandoff(
  userMessage: string,
  invocations: readonly ToolInvocation[],
): { subject: string | null } | null {
  const intent = classifyIntent(userMessage);
  if (!intent.asksPrice && !intent.asksAvailability) return null;

  let missing: { subject: string | null } | null = null;
  for (const invocation of invocations) {
    if (invocation.name !== 'check_availability' || invocation.error) continue;
    const result = isRecord(invocation.result) ? invocation.result : null;
    if (result === null) continue;

    const product = isRecord(result['product']) ? result['product'] : null;
    const name = product !== null && typeof product['name'] === 'string' ? product['name'] : null;
    const query = typeof invocation.args['query'] === 'string' ? invocation.args['query'] : null;
    const hasRetail = typeof result['retailPrice'] === 'number';
    const hasRange = isRecord(result['categoryPriceRange']);

    if (hasRetail || hasRange) {
      // Гард личности (фикс инцидента 2026-07-02): цена/диапазон ЕСТЬ, но валидны ли они для
      // ЗАПРОШЕННОГО товара? (a) точная цена конкретного товара, не совпавшего с запросом по
      // модели/категории — это ЧУЖАЯ цена; (b) диапазон по КАТЕГОРИИ в ответ на КОНКРЕТНУЮ модель —
      // не ответ (подтвердил бы несуществующую модель ценой категории). В обоих случаях цену клиенту
      // назвать нельзя → передаём консультанту, а не считаем «цену модель назвала».
      const wrongItemPrice = hasRetail && name !== null && !productIdentityMatches(userMessage, name);
      const rangeForSpecificModel =
        hasRange && !hasRetail && extractModelTokens(userMessage).length > 0;
      if (wrongItemPrice || rangeForSpecificModel) {
        missing = { subject: query ?? name ?? userMessage.trim() };
        continue;
      }
      // Легитимная цена запрошенного товара → модель её назвала (гейт проверил) — передача не нужна.
      return null;
    }

    if (result['priceMissing'] === true) {
      missing = { subject: name ?? query };
    }
  }
  return missing;
}

/**
 * Нужна ли автоматическая передача диалога консультанту по итогам проверки прайс-справочника:
 *   - товар не найден в прайсе (напр., «слуховые аппараты»);
 *   - запрошена конкретная модель/бренд не из прайса (напр., «ингалятор Omron»);
 *   - фотолампа от желтушки («только в аренду»).
 * Если модель уже сама вызвала escalate_to_manager в этом же ходу — повторно не эскалируем.
 */
export function detectCatalogConsultantHandoff(
  invocations: readonly ToolInvocation[],
): { subject: string; disposition: string } | null {
  const alreadyEscalated = invocations.some(
    (inv) => inv.name === 'escalate_to_manager' && !inv.error,
  );
  if (alreadyEscalated) return null;

  for (const invocation of invocations) {
    if (invocation.name !== 'check_availability' || invocation.error) continue;
    const result = isRecord(invocation.result) ? invocation.result : null;
    if (!result) continue;
    if (result['requiresConsultantHandoff'] === true) {
      const subjectRaw =
        typeof result['handoffSubject'] === 'string' && result['handoffSubject'].trim().length > 0
          ? result['handoffSubject'].trim()
          : typeof invocation.args['query'] === 'string'
            ? invocation.args['query'].trim()
            : 'запрос по товару/модели';
      const disposition =
        typeof result['disposition'] === 'string' ? result['disposition'] : 'out_of_scope';
      return { subject: subjectRaw, disposition };
    }
  }
  return null;
}
