// Добор неуведомлённых эскалаций (VPS-only sweep).
//
// Зачем: Instagram-рантайм (cf-worker) создаёт эскалацию в общей Supabase и выключает бота, но
// отправить консультанту WhatsApp-сообщение НЕ может (WhatsApp-транспорт живёт только на VPS с
// Baileys; gateway не развёрнут) — manager_notified_at у таких эскалаций остаётся NULL. Этот sweep
// на VPS периодически подбирает активные неуведомлённые эскалации и рассылает команде консультантов
// тот же текст уведомления (с «Канал: Instagram/WhatsApp»), что и прямой путь. Заодно он добирает
// и WhatsApp-эскалации, у которых немедленная отправка сорвалась (ретрай после сбоя Baileys).
//
// Идемпотентность — та же, что в escalation.ts: атомарный захват manager_notified_at
// (UPDATE … WHERE manager_notified_at IS NULL RETURNING). Параллельный прямой путь и sweep не
// задвоят уведомление. Контекст уведомления (суть/город/канал) восстанавливается из события
// воронки 'escalated' (payload.context), контакт клиента — из clients по conversation_id.
//
// Запускается ТОЛЬКО из bot-core/index.ts (долгоживущий Node-процесс VPS). В cf-worker модуль
// не импортируется: setTimeout-циклы в serverless не живут.

import type { SupabaseClient } from '@supabase/supabase-js';
import type { AppConfig } from '../config/env.js';
import type { Logger } from '../config/logger.js';
import { getSupabase } from '../db/client.js';
import type {
  ChannelAdapter,
  ConversationService,
  EscalationReason,
  IsoDateString,
  Uuid,
} from '../domain/index.js';
import {
  buildManagerMessage,
  resolveEscalationRecipients,
  scheduleStaggeredTeamNotifications,
} from './escalation.js';

export interface EscalationNotifySweepDeps {
  config: AppConfig;
  logger: Logger;
  /** WhatsApp-канал (Baileys) — им уведомляем консультантов. */
  channel: ChannelAdapter;
  /** Для чтения клиента диалога (канал/контакт/имя). */
  conversations: ConversationService;
}

/** Период прохода. Сдвиг команды (25с) короче периода — рассылка не накладывается на следующий тик. */
const SWEEP_INTERVAL_MS = 60_000;
/** Не трогать совсем свежие строки: прямой путь ещё может уведомлять сам, а событие с контекстом дописывается. */
const MIN_AGE_MS = 90_000;
/** Бэкстоп по давности: не будить консультантов эскалациями старше двух суток. */
const LOOKBACK_MS = 48 * 60 * 60 * 1000;
/** Максимум эскалаций за проход (защита от лавины после простоя). */
const BATCH_LIMIT = 10;

interface UnnotifiedRow {
  id: Uuid;
  conversation_id: Uuid;
  reason: EscalationReason;
  created_at: IsoDateString;
}

interface DbResult<T> {
  data: T;
  error: { message: string } | null;
}

async function runQuery<T>(query: PromiseLike<unknown>): Promise<DbResult<T>> {
  return (await query) as DbResult<T>;
}

/** Контекст уведомления из события воронки 'escalated' (пишется создателем эскалации). */
async function readEventContext(
  db: SupabaseClient,
  row: UnnotifiedRow,
  log: Logger,
): Promise<{ context: Record<string, string>; note: string | undefined }> {
  try {
    const { data, error } = await runQuery<Array<{ payload_json: unknown }> | null>(
      db
        .from('events')
        .select('payload_json')
        .eq('conversation_id', row.conversation_id)
        .eq('type', 'escalated')
        .order('created_at', { ascending: false })
        .limit(5),
    );
    if (error || !Array.isArray(data)) return { context: {}, note: undefined };
    for (const event of data) {
      const payload = event.payload_json as
        | { escalationId?: unknown; note?: unknown; context?: unknown }
        | null;
      if (!payload || payload.escalationId !== row.id) continue;
      const context =
        payload.context && typeof payload.context === 'object'
          ? (payload.context as Record<string, string>)
          : {};
      const note = typeof payload.note === 'string' && payload.note.length > 0 ? payload.note : undefined;
      return { context, note };
    }
  } catch (error) {
    log.warn('добор эскалаций: событие с контекстом не прочитано — уведомим без сути', {
      escalationId: row.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return { context: {}, note: undefined };
}

/** Атомарный захват права уведомить (как claimNotification в escalation.ts). */
async function claimNotification(db: SupabaseClient, id: Uuid, log: Logger): Promise<boolean> {
  const { data, error } = await runQuery<UnnotifiedRow[] | null>(
    db
      .from('escalations')
      .update({ manager_notified_at: new Date().toISOString() })
      .eq('id', id)
      .is('manager_notified_at', null)
      .select('*'),
  );
  if (error) {
    log.error('добор эскалаций: захват уведомления не удался', { id, error: error.message });
    return false;
  }
  return Array.isArray(data) && data.length > 0;
}

async function releaseClaim(db: SupabaseClient, id: Uuid, log: Logger): Promise<void> {
  const { error } = await runQuery<unknown>(
    db.from('escalations').update({ manager_notified_at: null }).eq('id', id),
  );
  if (error) {
    log.error('добор эскалаций: не удалось освободить захват', { id, error: error.message });
  }
}

async function markNotified(db: SupabaseClient, id: Uuid, at: IsoDateString, log: Logger): Promise<void> {
  const { error } = await runQuery<unknown>(
    db.from('escalations').update({ manager_notified_at: at }).eq('id', id),
  );
  if (error) {
    log.error('добор эскалаций: не удалось проставить фактическое время уведомления', {
      id,
      error: error.message,
    });
  }
}

/**
 * Один проход добора: активные эскалации без уведомления (не свежее MIN_AGE, не старше LOOKBACK) →
 * захват → текст (канал/клиент/суть) → команда консультантов (первый сразу, остальные со сдвигом).
 * Возвращает число фактически отправленных уведомлений (для логов/тестов).
 */
export async function sweepUnnotifiedEscalations(
  db: SupabaseClient,
  deps: EscalationNotifySweepDeps,
  log: Logger,
  now: number = Date.now(),
): Promise<number> {
  const { data, error } = await runQuery<UnnotifiedRow[] | null>(
    db
      .from('escalations')
      .select('id, conversation_id, reason, created_at')
      .is('resolved_at', null)
      .is('manager_notified_at', null)
      .gte('created_at', new Date(now - LOOKBACK_MS).toISOString())
      .lte('created_at', new Date(now - MIN_AGE_MS).toISOString())
      .order('created_at', { ascending: true })
      .limit(BATCH_LIMIT),
  );
  if (error) {
    log.error('добор эскалаций: выборка не удалась', { error: error.message });
    return 0;
  }
  const rows = data ?? [];
  if (rows.length === 0) return 0;

  let notified = 0;
  for (const row of rows) {
    // Клиент диалога: канал-источник, контакт-ключ, имя. Без клиента уведомление бессмысленно —
    // пропускаем строку (заберёт следующий проход, если данные починятся).
    let client;
    try {
      client = await deps.conversations.getClientByConversation(row.conversation_id);
    } catch (readError) {
      log.error('добор эскалаций: клиент диалога не прочитан — пропуск', {
        escalationId: row.id,
        error: readError instanceof Error ? readError.message : String(readError),
      });
      continue;
    }
    if (!client) {
      log.warn('добор эскалаций: у диалога нет клиента — пропуск', { escalationId: row.id });
      continue;
    }

    const { context: eventContext, note } = await readEventContext(db, row, log);

    if (!(await claimNotification(db, row.id, log))) continue; // уже уведомляют/уведомили — не дублируем

    const message = buildManagerMessage(
      {
        conversationId: row.conversation_id,
        reason: row.reason,
        ...(note ? { note } : {}),
        context: {
          ...eventContext,
          // Телефон: client.channelUserId — это JID («…@lid»/«…@s.whatsapp.net»). Для LID-чата это НЕ
          // номер, поэтому buildManagerMessage его отвергнет; backsup на client.phone (persist-ится из
          // senderPn в orchestrator.ts) восстанавливает реальный номер даже после рестарта VPS/TTL кэша.
          phone: client.phone ?? client.channelUserId,
          // ИМЯ клиента — только из канального сигнала, захваченного в момент прямой эскалации и
          // пережитого в событии 'escalated' (events.payload_json.context.clientName). НЕ берём из
          // client.name: туда ранее LLM могла записать произвольную строку (источник фантомных клиентов).
          // Нет канального имени → buildManagerMessage покажет «Клиент: неизвестен».
          clientName: eventContext['clientName'] ?? undefined,
          city: eventContext['city'] ?? client.city ?? undefined,
          channel: client.channel,
        },
      },
      deps.channel,
      client.channel,
    );

    const recipients = await resolveEscalationRecipients(db, deps.config, log);
    if (recipients.length === 0) {
      log.warn('добор эскалаций: получатели не заданы — захват освобождён', { escalationId: row.id });
      await releaseClaim(db, row.id, log);
      continue;
    }

    const [firstTo, ...rest] = recipients;
    try {
      await deps.channel.sendText(firstTo as string, message);
    } catch (sendError) {
      log.error('добор эскалаций: отправка первому номеру не удалась — захват освобождён (ретрай следующим проходом)', {
        escalationId: row.id,
        error: sendError instanceof Error ? sendError.message : String(sendError),
      });
      await releaseClaim(db, row.id, log);
      continue;
    }
    await markNotified(db, row.id, new Date().toISOString(), log);
    if (rest.length > 0) {
      scheduleStaggeredTeamNotifications(
        deps.channel,
        rest,
        message,
        deps.config.manager.escalationStaggerMs ?? 25_000,
        row.conversation_id,
        log,
      );
    }
    notified++;
    log.info('добор эскалаций: консультанты уведомлены', {
      escalationId: row.id,
      conversationId: row.conversation_id,
      channel: client.channel,
      recipients: recipients.length,
    });
  }
  return notified;
}

/**
 * Запустить периодический добор. Возвращает stop() для корректного завершения процесса.
 * Проходы не накладываются (флаг running); сбой прохода не роняет процесс.
 */
export function startEscalationNotifySweep(deps: EscalationNotifySweepDeps): { stop(): void } {
  const log = deps.logger.child({ service: 'escalation-notify-sweep' });
  const db = getSupabase(deps.config);
  let running = false;
  let stopped = false;

  const tick = (): void => {
    if (stopped || running) return;
    running = true;
    void sweepUnnotifiedEscalations(db, deps, log)
      .catch((error) => {
        log.error('добор эскалаций: проход не выполнен', {
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        running = false;
      });
  };

  const timer = setInterval(tick, SWEEP_INTERVAL_MS);
  if (typeof timer.unref === 'function') timer.unref();
  // Первый проход — сразу после старта (подобрать накопившееся за простой процесса).
  tick();
  log.info('добор неуведомлённых эскалаций запущен', { intervalMs: SWEEP_INTERVAL_MS });

  return {
    stop(): void {
      stopped = true;
      clearInterval(timer);
    },
  };
}
