// OWNER: ACT (вкл/выкл бота) — автовключение бота после эскалации (пауза с автоснятием).
//
// При передаче консультанту бот замолкает по диалогу (bot_enabled=false), а EscalationService
// записывает в conversations.bot_reactivate_at момент автоматического включения
// (= момент эскалации + окно ESCALATION_REACTIVATE_MS, по умолчанию 24 ч). Пока метка в будущем —
// бот полностью молчит (диалог ведёт консультант). Как только момент наступил, паузу снимает
// ПЕРВЫЙ из двух механизмов:
//   • гейт входящего сообщения (VPS orchestrator.process / cf-worker routeIncomingMessage):
//     клиент написал после истечения окна → autoReactivateIfDue включает бота, и это же
//     сообщение получает обычный ответ;
//   • фоновый sweep (таймер оркестратора на VPS / 5-минутный cron cf-worker):
//     sweepDueReactivations включает бота и БЕЗ нового сообщения клиента («срабатывает всегда»).
//
// Атомарность: включение — условный UPDATE с guard'ом по прежнему значению метки; из гонки
// (входящее + sweep, два рантайма) побеждает ровно один вызов — без двойных событий.
// Ручное вкл/выкл менеджером ОЧИЩАЕТ метку (ConversationService.setBotEnabled / CRM botState):
// ручное решение отменяет автотаймер; ручное включение РАНЬШЕ срока остаётся как было.
// Watermark: при автовключении bot_enabled_at = bot_reactivate_at → бот не «догоняет» сообщения,
// пришедшие во время паузы (см. core/watermark.ts), но отвечает на всё, что пришло позже метки.
//
// Пауза действует ТОЛЬКО на диалог эскалированного клиента (ключ — conversations.id); модуль
// общий для обоих рантаймов (cf-worker импортирует из bot-core/dist).

import type { SupabaseClient } from '@supabase/supabase-js';

const CONVERSATIONS_TABLE = 'conversations';
const ESCALATIONS_TABLE = 'escalations';
const EVENTS_TABLE = 'events';

/** За один проход sweep снимаем не больше этого числа пауз (страховка от аномального хвоста). */
const SWEEP_BATCH_LIMIT = 200;

/** Минимальный структурный логгер: bot-core Logger подходит как есть; cron cf-worker — адаптер. */
export interface ReactivationLog {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

/** Минимальная форма ответа PostgREST (клиент намеренно без generic Database — см. db/client.ts). */
interface DbResult<T> {
  data: T;
  error: { message: string } | null;
}

async function runQuery<T>(query: PromiseLike<unknown>): Promise<DbResult<T>> {
  return (await query) as DbResult<T>;
}

/**
 * Итог проверки/снятия паузы для гейта входящего.
 * botEnabled=true означает «бот включён ПО ФАКТУ» — этим вызовом (reactivatedNow=true) или
 * параллельным (sweep/другой рантайм успел первым): гейт в обоих случаях обрабатывает сообщение,
 * а не глушит живое сообщение клиента из-за проигранной гонки. watermark — bot_enabled_at.
 */
export interface ReactivationCheck {
  botEnabled: boolean;
  watermark: string | null;
  /** Включение выполнил именно ЭТОТ вызов (для sweep-счётчика и события воронки). */
  reactivatedNow: boolean;
}

const STILL_PAUSED: ReactivationCheck = { botEnabled: false, watermark: null, reactivatedNow: false };

/**
 * Атомарно снять ИСТЁКШУЮ паузу эскалации одного диалога: bot_enabled=true, watermark
 * bot_enabled_at = метке автовключения, метка bot_reactivate_at очищается. ПЕРЕД включением
 * закрывается активная эскалация (resolved_at) — чтобы СЛЕДУЮЩАЯ передача этого клиента создала
 * новую запись и снова уведомила консультанта (иначе converge по старой строке молча проглотил бы
 * уведомление). Если закрыть эскалацию НЕ удалось — включение ОТКЛАДЫВАЕТСЯ (метка цела, sweep
 * повторит через минуту): лучше лишняя минута паузы, чем открытая «уведомлённая» эскалация при
 * включённом боте.
 *
 * Гонки: включение — условный UPDATE с guard'ом по прежнему значению метки; из параллельных
 * вызовов (гейт + sweep, VPS + cf-worker) строку переводит ровно один. Проигравший перечитывает
 * состояние и honestly сообщает botEnabled=true — его сообщение будет обработано, не заглушено.
 * Никогда не бросает — при любом сбое БД возвращает «пауза продолжается» (fail-safe: молчим).
 */
export async function autoReactivateIfDue(
  db: SupabaseClient,
  conversationId: string,
  nowMs: number,
  log: ReactivationLog,
): Promise<ReactivationCheck> {
  try {
    const { data, error } = await runQuery<{
      bot_enabled: boolean;
      bot_enabled_at: string | null;
      bot_reactivate_at: string | null;
    } | null>(
      db
        .from(CONVERSATIONS_TABLE)
        .select('bot_enabled, bot_enabled_at, bot_reactivate_at')
        .eq('id', conversationId)
        .maybeSingle(),
    );
    if (error) {
      log.warn('автовключение: чтение метки не удалось — бот остаётся выключен', {
        conversationId,
        error: error.message,
      });
      return STILL_PAUSED;
    }
    if (!data) return STILL_PAUSED;
    if (data.bot_enabled) {
      // Параллельный вызов (sweep/другой рантайм/менеджер) уже включил бота.
      return { botEnabled: true, watermark: data.bot_enabled_at ?? null, reactivatedNow: false };
    }
    const dueIso = data.bot_reactivate_at ?? null;
    if (!dueIso) return STILL_PAUSED; // обычное ручное выключение — автовключения нет
    const dueMs = Date.parse(dueIso);
    if (!Number.isFinite(dueMs)) {
      log.warn('автовключение: невалидная метка bot_reactivate_at — пропуск', {
        conversationId,
        dueIso,
      });
      return STILL_PAUSED;
    }
    if (nowMs < dueMs) return STILL_PAUSED; // пауза ещё идёт — молчим (диалог у консультанта)

    // Закрыть активную эскалацию ДО включения. Сбой → включение откладываем (sweep повторит,
    // метка цела): включение при открытой «уведомлённой» эскалации проглотило бы уведомление
    // следующей передачи (converge в escalation.ts не шлёт повторно).
    const { error: resolveErr } = await runQuery<unknown>(
      db
        .from(ESCALATIONS_TABLE)
        .update({ resolved_at: new Date(nowMs).toISOString() })
        .eq('conversation_id', conversationId)
        .is('resolved_at', null),
    );
    if (resolveErr) {
      log.warn('автовключение: не удалось закрыть активную эскалацию — включение отложено', {
        conversationId,
        error: resolveErr.message,
      });
      return STILL_PAUSED;
    }

    // Атомарное включение: guard по прежнему значению метки — из параллельных вызовов
    // (гейт + sweep, VPS + cf-worker) строку переведёт ровно один; проигравший получит 0 строк.
    const { data: updated, error: updErr } = await runQuery<Array<{ id: string }> | null>(
      db
        .from(CONVERSATIONS_TABLE)
        .update({ bot_enabled: true, bot_enabled_at: dueIso, bot_reactivate_at: null })
        .eq('id', conversationId)
        .eq('bot_enabled', false)
        .eq('bot_reactivate_at', dueIso)
        .select('id'),
    );
    if (updErr) {
      log.error('автовключение: UPDATE включения не удался — бот остаётся выключен', {
        conversationId,
        error: updErr.message,
      });
      return STILL_PAUSED;
    }
    if (!Array.isArray(updated) || updated.length === 0) {
      // Гонку выиграл параллельный вызов — перечитать фактическое состояние, чтобы гейт
      // не заглушил живое сообщение при уже включённом боте.
      const { data: current } = await runQuery<{
        bot_enabled: boolean;
        bot_enabled_at: string | null;
      } | null>(
        db
          .from(CONVERSATIONS_TABLE)
          .select('bot_enabled, bot_enabled_at')
          .eq('id', conversationId)
          .maybeSingle(),
      );
      if (current?.bot_enabled) {
        return { botEnabled: true, watermark: current.bot_enabled_at ?? null, reactivatedNow: false };
      }
      return STILL_PAUSED;
    }

    // Аудит воронки — best-effort (сбой аналитики не отменяет уже выполненное включение).
    const { error: evErr } = await runQuery<unknown>(
      db.from(EVENTS_TABLE).insert({
        conversation_id: conversationId,
        type: 'bot_enabled',
        payload_json: { source: 'auto_reactivation', dueAt: dueIso },
      }),
    );
    if (evErr) {
      log.warn('автовключение: событие воронки bot_enabled не записано', {
        conversationId,
        error: evErr.message,
      });
    }

    log.info('пауза эскалации истекла — бот автоматически включён', { conversationId, dueAt: dueIso });
    return { botEnabled: true, watermark: dueIso, reactivatedNow: true };
  } catch (error) {
    log.error('автовключение: непредвиденный сбой — бот остаётся выключен', {
      conversationId,
      error: error instanceof Error ? error.message : String(error),
    });
    return STILL_PAUSED;
  }
}

/**
 * Фоновый проход: найти диалоги с истёкшей паузой (bot_enabled=false и bot_reactivate_at ≤ now)
 * и включить каждый через autoReactivateIfDue — автовключение срабатывает и БЕЗ нового сообщения
 * клиента. Возвращает число включённых диалогов; никогда не бросает.
 */
export async function sweepDueReactivations(
  db: SupabaseClient,
  nowMs: number,
  log: ReactivationLog,
): Promise<number> {
  try {
    const nowIso = new Date(nowMs).toISOString();
    const { data, error } = await runQuery<Array<{ id: string }> | null>(
      db
        .from(CONVERSATIONS_TABLE)
        .select('id')
        .eq('bot_enabled', false)
        .not('bot_reactivate_at', 'is', null)
        .lte('bot_reactivate_at', nowIso)
        .limit(SWEEP_BATCH_LIMIT),
    );
    if (error) {
      log.warn('sweep автовключения: выборка не удалась', { error: error.message });
      return 0;
    }
    let reactivated = 0;
    for (const row of data ?? []) {
      if ((await autoReactivateIfDue(db, row.id, nowMs, log)).reactivatedNow) reactivated++;
    }
    if (reactivated > 0) {
      log.info('sweep автовключения: паузы эскалации сняты', { reactivated });
    }
    return reactivated;
  } catch (error) {
    log.error('sweep автовключения: непредвиденный сбой', {
      error: error instanceof Error ? error.message : String(error),
    });
    return 0;
  }
}
