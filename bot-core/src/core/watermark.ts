// OWNER: ACT (вкл/выкл бота) — «водяной знак» включения (enabled_at).
//
// Назначение: при ПОВТОРНОМ включении бот не должен «догонять» хвост сообщений, накопившийся пока
// он был выключен. Источник истины — conversations.bot_enabled_at: момент последнего включения бота
// (ставится при enable; см. ConversationService.setBotEnabled / CRM botState). Правило:
//   бот отвечает ТОЛЬКО на сообщения, пришедшие ПОСЛЕ bot_enabled_at; на пришедшие до/в момент
//   включения — не отвечает никогда (ни на последнее, ни на предыдущие).
//
// Здесь — только ЧИСТЫЕ предикаты сравнения (без БД/каналов), общие для обоих рантаймов
// (bot-core/VPS и cf-worker импортирует из dist) — единый протестированный источник правды.

/** ISO момента включения бота → epoch ms; null, если не задан/невалиден (ограничения нет). */
export function enabledAtMs(botEnabledAt: string | null | undefined): number | null {
  if (!botEnabledAt) return null;
  const ms = Date.parse(botEnabledAt);
  return Number.isFinite(ms) ? ms : null;
}

// Порог «правдоподобного» epoch-ms (~2001-09). Транспортные метки времени каналов (Baileys/Meta)
// приходят в ms; если метка меньше порога (секунды/0/мусор) — НЕ блокируем (fail-open), чтобы из-за
// расхождения единиц времени бот не замолчал на живых сообщениях. Главный гард — по DB created_at.
const PLAUSIBLE_MS_EPOCH = 1_000_000_000_000;

/**
 * Пришло ли сообщение ДО включения бота — по транспортной метке времени канала (epoch ms).
 * Используется на ingress как защита от поздней пере-доставки старого сообщения (реплей Baileys
 * на реконнекте, ретрай вебхука Meta). Fail-open при отсутствии watermark или неправдоподобной метке.
 */
export function isBeforeEnableByTimestamp(tsMs: number, wm: number | null): boolean {
  if (wm === null) return false;
  if (!Number.isFinite(tsMs) || tsMs <= PLAUSIBLE_MS_EPOCH) return false;
  return tsMs <= wm;
}

/**
 * Пришло ли сообщение ДО включения бота — по его DB-времени (created_at, ISO). Один и тот же
 * источник времени, что и watermark (Supabase), поэтому сравнение надёжно. Используется в recovery
 * (осиротевший хвост из памяти) и при отбраковке пачки на flush.
 */
export function isBeforeEnableByCreatedAt(createdAtIso: string, wm: number | null): boolean {
  if (wm === null) return false;
  const ms = Date.parse(createdAtIso);
  if (!Number.isFinite(ms)) return false;
  return ms <= wm;
}
