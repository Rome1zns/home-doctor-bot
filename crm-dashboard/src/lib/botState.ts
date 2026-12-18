// Прямое управление флагом conversations.bot_enabled в Supabase — БЕЗ обращения к admin-серверу
// ядра. CRM работает на Cloudflare Worker и не может достучаться до bot-core на VPS (localhost:3000,
// порт не выставлен наружу), поэтому пишем флаг в общий источник правды напрямую.
//
// Почему это СОБЛЮДАЕТ бот: оба рантайма читают bot_enabled из Supabase ПЕРЕД ответом —
//   • WhatsApp (VPS bot-core): orchestrator на ingress / перед flush агрегации / в recovery sweep;
//   • Instagram (cf-worker): Durable Object перед flush и при реконструкции памяти.
// Выключенный диалог → бот молчит (статус «На менеджере»); включённый → отвечает.
//
// Доступ: serverный Supabase-клиент CRM использует service-key (RLS bypass) — он уже в секретах
// Worker (SUPABASE_SECRET_KEY). Возвращаемые формы совпадают с прежним coreApi (ToggleResult/
// BulkToggleResult), чтобы роуты и фронт не менялись.

import { getSupabaseClient } from './supabase';
import type { BulkToggleResult, ToggleResult } from './coreApi';

const CONVERSATIONS_TABLE = 'conversations';
const EVENTS_TABLE = 'events';
// created_at > эпохи истинно для всех строк — явный WHERE для bulk-UPDATE (PostgREST запрещает
// беспривязочный UPDATE). См. bot-core ConversationService.setAllBotEnabled.
const EPOCH_ISO = '1970-01-01T00:00:00.000Z';

/** Текущее состояние бота по диалогу (для GET-роута). */
export async function getBotEnabledFromStore(conversationId: string): Promise<ToggleResult> {
  const sb = getSupabaseClient();
  if (!sb) {
    return { ok: false, status: 503, conversationId, error: 'core_not_configured' };
  }
  const { data, error } = await sb
    .from(CONVERSATIONS_TABLE)
    .select('bot_enabled')
    .eq('id', conversationId)
    .maybeSingle();
  if (error) {
    console.error('[crm] чтение bot_enabled из Supabase не удалось:', error);
    return { ok: false, status: 502, conversationId, error: 'storage_error' };
  }
  if (!data) {
    return { ok: false, status: 404, conversationId, error: 'conversation_not_found' };
  }
  return {
    ok: true,
    status: 200,
    conversationId,
    enabled: Boolean((data as { bot_enabled: boolean }).bot_enabled),
  };
}

/** Вкл/выкл бота по одному диалогу. Пишет флаг + best-effort аудит-событие воронки. */
export async function setBotEnabledInStore(
  conversationId: string,
  enabled: boolean,
  managerId: string,
): Promise<ToggleResult> {
  const sb = getSupabaseClient();
  if (!sb) {
    return { ok: false, status: 503, conversationId, error: 'core_not_configured' };
  }

  // Прежнее состояние: для oldEnabled и проверки существования диалога (404, если нет).
  const { data: before, error: readErr } = await sb
    .from(CONVERSATIONS_TABLE)
    .select('bot_enabled')
    .eq('id', conversationId)
    .maybeSingle();
  if (readErr) {
    console.error('[crm] чтение bot_enabled перед переключением не удалось:', readErr);
    return { ok: false, status: 502, conversationId, error: 'storage_error' };
  }
  if (!before) {
    return { ok: false, status: 404, conversationId, error: 'conversation_not_found' };
  }
  const oldEnabled = Boolean((before as { bot_enabled: boolean }).bot_enabled);

  // При ВКЛЮЧЕНИИ ставим watermark bot_enabled_at=now() → бот не «догоняет» сообщения, накопившиеся
  // пока был выключен (отвечает только на пришедшие позже метки; оба рантайма читают её перед ответом).
  // При ВЫКЛЮЧЕНИИ метку не трогаем. См. bot-core/src/core/watermark.ts.
  // Метку автовключения bot_reactivate_at (пауза после эскалации, bot-core/src/core/reactivation.ts)
  // очищаем в ОБЕ стороны: ручное решение менеджера отменяет автотаймер.
  const patch = enabled
    ? { bot_enabled: true, bot_enabled_at: new Date().toISOString(), bot_reactivate_at: null }
    : { bot_enabled: false, bot_reactivate_at: null };
  const { error: updErr } = await sb
    .from(CONVERSATIONS_TABLE)
    .update(patch)
    .eq('id', conversationId);
  if (updErr) {
    console.error('[crm] обновление bot_enabled не удалось:', updErr);
    return { ok: false, status: 502, conversationId, error: 'storage_error' };
  }

  // ВКЛЮЧЕНИЕ = диалог возвращён боту → закрыть активную эскалацию (best-effort, зеркалит
  // bot-core ConversationService.setBotEnabled). Иначе следующая передача этого клиента сойдётся
  // на старую «уведомлённую» строку и консультант НЕ получит уведомления.
  if (enabled) {
    const { error: resolveErr } = await sb
      .from('escalations')
      .update({ resolved_at: new Date().toISOString() })
      .eq('conversation_id', conversationId)
      .is('resolved_at', null);
    if (resolveErr) {
      console.warn('[crm] включение выполнено, но активная эскалация не закрыта:', resolveErr.message);
    }
  }

  // Аудит воронки — best-effort (как safeLogEvent в ядре): не валим тоггл при ошибке записи.
  let auditRecorded = true;
  const { error: evErr } = await sb.from(EVENTS_TABLE).insert({
    conversation_id: conversationId,
    type: enabled ? 'bot_enabled' : 'bot_disabled',
    payload_json: { source: 'crm_admin', managerId, oldEnabled, newEnabled: enabled },
  });
  if (evErr) {
    auditRecorded = false;
    console.warn('[crm] тоггл выполнен, но аудит-событие не записано:', evErr.message);
  }

  return { ok: true, status: 200, conversationId, enabled, oldEnabled, auditRecorded };
}

/** Глобально вкл/выкл бота во ВСЕХ диалогах. Возвращает число затронутых строк. */
export async function setAllBotEnabledInStore(
  enabled: boolean,
  managerId: string,
): Promise<BulkToggleResult> {
  const sb = getSupabaseClient();
  if (!sb) {
    return { ok: false, status: 503, error: 'core_not_configured' };
  }
  // При ВКЛЮЧЕНИИ — общий watermark now() во все диалоги (см. setBotEnabledInStore). Метки
  // автовключения bot_reactivate_at очищаем в обе стороны: глобальный тумблер отменяет автотаймеры.
  const patch = enabled
    ? { bot_enabled: true, bot_enabled_at: new Date().toISOString(), bot_reactivate_at: null }
    : { bot_enabled: false, bot_reactivate_at: null };
  const { data, error } = await sb
    .from(CONVERSATIONS_TABLE)
    .update(patch)
    .gt('created_at', EPOCH_ISO)
    .select('id');
  if (error) {
    console.error('[crm] массовое обновление bot_enabled не удалось:', error);
    return { ok: false, status: 502, error: 'storage_error' };
  }

  // Глобальное ВКЛЮЧЕНИЕ = все диалоги возвращены боту → закрыть активные эскалации (best-effort,
  // зеркалит bot-core setAllBotEnabled): иначе следующие передачи молча сойдутся на старые строки.
  if (enabled) {
    const { error: resolveErr } = await sb
      .from('escalations')
      .update({ resolved_at: new Date().toISOString() })
      .is('resolved_at', null);
    if (resolveErr) {
      console.warn('[crm] массовое включение выполнено, но активные эскалации не закрыты:', resolveErr.message);
    }
  }
  const updated = Array.isArray(data) ? data.length : 0;
  console.info('[crm] массовое переключение бота', { enabled, updated, managerId });
  return { ok: true, status: 200, enabled, updated };
}
