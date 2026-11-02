// OWNER: приветствие (детерминированный скрипт). ОБЩИЙ модуль ядра — одни и те же тексты и логика
// для ОБОИХ рантаймов: VPS-оркестратор (orchestrator.process) и Cloudflare Worker
// (routeIncomingMessage). Так каналы WhatsApp и Instagram не разъезжаются.
//
// ТЕКСТЫ — ИСТОЧНИК ПРАВДЫ, заданы владельцем ДОСЛОВНО. Они НЕ генерируются и НЕ переписываются LLM
// (отправляются в обход агента и sanitizeClientReply). Менять только по согласованию с владельцем.
//
// КОГДА здороваемся (правило 24 часов, детерминированно, не через LLM): на входящем сообщении бот
// отправляет приветствие ОТДЕЛЬНЫМ сообщением, если это ПЕРВЫЙ контакт ИЛИ с ПОСЛЕДНЕГО сообщения
// клиента в этом диалоге прошло БОЛЕЕ 24 часов (см. shouldGreet). После приветствия идёт обычный
// ответ модели по сути — БЕЗ повторного приветствия (правило в системном промпте, core/prompt.ts).
// Если с последнего сообщения клиента ≤ 24 ч — приветствие НЕ шлём, отвечаем сразу по делу.
//
// Без миграции схемы и без изменения замороженного домена: «время последнего сообщения клиента» —
// это created_at новейшей строки messages с sender='client' (текущее входящее на момент проверки
// ещё НЕ записано, поэтому видно именно ПРЕДЫДУЩЕЕ сообщение клиента).

import type { SupabaseClient } from '@supabase/supabase-js';
import type { Language } from '../domain/index.js';

/** Порог «давно не писал»: приветствуем снова, если с последнего сообщения клиента прошло больше. */
export const GREETING_GAP_MS = 24 * 60 * 60 * 1000;

/** Казахский скрипт-приветствие — ДОСЛОВНО (владелец). НЕ редактировать без согласования. */
export const GREETING_KZ =
  'Қайырлы күн, менің атым Айгүл, мен ЖИ чат-ботпын. Қандай көмек керек?';

/** Русский скрипт-приветствие — ДОСЛОВНО (владелец). НЕ редактировать без согласования. */
export const GREETING_RU =
  'Здравствуйте, меня зовут Айгуль, я ИИ чат-бот. Чем могу помочь?';

/**
 * Выбор скрипта по языку клиента: казахоспецифичный (kz) → KZ-скрипт; иначе (ru/unknown/прочее) →
 * RU-скрипт. Фолбэк по умолчанию — русский (как detectLanguage в orchestrator/pipeline).
 */
export function buildGreeting(language: Language): string {
  return language === 'kz' ? GREETING_KZ : GREETING_RU;
}

/**
 * Нужно ли поздороваться на текущем входящем (правило 24 часов). true, если у диалога ещё НЕТ ни
 * одного сообщения клиента (первый контакт) ИЛИ новейшее сообщение клиента старше GREETING_GAP_MS.
 *
 * Вызывать ДО записи текущего входящего (recordIncoming) — иначе «последним» окажется само текущее
 * сообщение и разрыв всегда будет 0. Лёгкий запрос: новейшая строка messages с sender='client' по
 * индексу messages(conversation_id, created_at).
 *
 * Fail-safe: ЛЮБАЯ ошибка/недоступность БД либо неразбираемая метка → false (НЕ здороваемся; двойное
 * приветствие хуже отсутствующего). На VPS гонку залпа снимает строгая сериализация по диалогу
 * (runExclusive); на Worker — атомарный claimGreeting поверх DO диалога.
 */
export async function shouldGreet(
  db: SupabaseClient,
  conversationId: string,
  nowMs: number,
): Promise<boolean> {
  try {
    const { data, error } = (await db
      .from('messages')
      .select('created_at')
      .eq('conversation_id', conversationId)
      .eq('sender', 'client')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()) as {
      data: { created_at: string } | null;
      error: { message: string } | null;
    };
    if (error) return false;
    if (!data) return true; // нет ни одного сообщения клиента → первый контакт
    const lastMs = Date.parse(data.created_at);
    if (!Number.isFinite(lastMs)) return false;
    return nowMs - lastMs > GREETING_GAP_MS;
  } catch {
    return false;
  }
}
