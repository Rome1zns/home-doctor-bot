// OWNER: PROMPT 5 (Память + слой данных Supabase) — реализация. Сигнатуры фабрики/портов заморожены.
//
// ConversationService — состояние диалога/клиента и воронка событий CRM в Supabase:
// get-or-create клиента+диалога, флаг bot_enabled (TZ §11), статус, last_message_at,
// данные клиента (save_client_info), события воронки. Отделено от MemoryService («память
// для модели» vs «состояние/аналитика»). Конвенции зеркалят services/escalation.ts:
// нетипизированный клиент → DbResult<T> через runQuery, snake_case-строки + mapRow в домен.

import type { SupabaseClient } from '@supabase/supabase-js';
import type { Logger } from '../config/logger.js';
import type {
  Channel,
  Client,
  ClientInfoPatch,
  Conversation,
  ConversationService,
  ConversationStatus,
  EventType,
  IsoDateString,
  ResolvedConversation,
  Uuid,
} from '../domain/index.js';

export interface ConversationServiceDeps {
  db: SupabaseClient;
  logger: Logger;
}

const CLIENTS_TABLE = 'clients';
const CONVERSATIONS_TABLE = 'conversations';
const EVENTS_TABLE = 'events';

/** Строка таблицы clients (snake_case ↔ Client, см. db/schema.sql). */
interface ClientRow {
  id: Uuid;
  channel: Channel;
  channel_user_id: string;
  name: string | null;
  phone: string | null;
  city: string | null;
  created_at: IsoDateString;
}

/** Строка таблицы conversations (snake_case ↔ Conversation). */
interface ConversationRow {
  id: Uuid;
  client_id: Uuid;
  channel: Channel;
  status: ConversationStatus;
  bot_enabled: boolean;
  bot_enabled_at: IsoDateString | null;
  created_at: IsoDateString;
  last_message_at: IsoDateString;
}

/** Минимальная форма ответа PostgREST, к которой приводим нетипизированный клиент. */
interface DbResult<T> {
  data: T;
  error: { message: string } | null;
}

/** Выполнить запрос Supabase и привести нетипизированный ответ к DbResult<T>. */
async function runQuery<T>(query: PromiseLike<unknown>): Promise<DbResult<T>> {
  return (await query) as DbResult<T>;
}

function mapClient(row: ClientRow): Client {
  return {
    id: row.id,
    channel: row.channel,
    channelUserId: row.channel_user_id,
    name: row.name,
    phone: row.phone,
    city: row.city,
    createdAt: row.created_at,
  };
}

function mapConversation(row: ConversationRow): Conversation {
  return {
    id: row.id,
    clientId: row.client_id,
    channel: row.channel,
    status: row.status,
    botEnabled: row.bot_enabled,
    botEnabledAt: row.bot_enabled_at ?? null,
    createdAt: row.created_at,
    lastMessageAt: row.last_message_at,
  };
}

export function createConversationService(deps: ConversationServiceDeps): ConversationService {
  const log = deps.logger.child({ service: 'conversation' });
  const db = deps.db;

  /** Записать событие воронки. Бросает на ошибке — критичные вызыватели оборачивают (safeLogEvent). */
  async function logEvent(
    conversationId: Uuid,
    type: EventType,
    payload?: Record<string, unknown>,
  ): Promise<void> {
    const { error } = await runQuery<unknown>(
      db
        .from(EVENTS_TABLE)
        .insert({ conversation_id: conversationId, type, payload_json: payload ?? null }),
    );
    if (error) {
      throw new Error(`events: не удалось записать событие ${type}: ${error.message}`);
    }
  }

  /** Событие воронки best-effort: сбой аналитики не должен валить основной поток. */
  async function safeLogEvent(
    conversationId: Uuid,
    type: EventType,
    payload?: Record<string, unknown>,
  ): Promise<void> {
    try {
      await logEvent(conversationId, type, payload);
    } catch (error) {
      log.error('не удалось записать событие воронки', { conversationId, type, error });
    }
  }

  return {
    async resolve(params: {
      channel: Channel;
      channelUserId: string;
    }): Promise<ResolvedConversation> {
      log.debug('resolve', { channel: params.channel });

      // (1) Клиент: upsert по уникальному ключу (channel, channel_user_id). Атомарно против гонки
      // двух первых сообщений; name/phone/city НЕ передаём, чтобы не обнулить уже собранные данные.
      const { data: clientRow, error: clientErr } = await runQuery<ClientRow | null>(
        db
          .from(CLIENTS_TABLE)
          .upsert(
            { channel: params.channel, channel_user_id: params.channelUserId },
            { onConflict: 'channel,channel_user_id', ignoreDuplicates: false },
          )
          .select('*')
          .single(),
      );
      if (clientErr || !clientRow) {
        throw new Error(
          `clients: не удалось разрешить клиента: ${clientErr?.message ?? 'пустой ответ'}`,
        );
      }

      // (2) Диалог: одна «катящаяся» беседа на клиента — берём новейшую, иначе создаём.
      const { data: existingConv, error: convErr } = await runQuery<ConversationRow | null>(
        db
          .from(CONVERSATIONS_TABLE)
          .select('*')
          .eq('client_id', clientRow.id)
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle(),
      );
      if (convErr) {
        throw new Error(`conversations: не удалось найти диалог: ${convErr.message}`);
      }

      let convRow = existingConv;
      if (!convRow) {
        const inserted = await runQuery<ConversationRow | null>(
          db
            .from(CONVERSATIONS_TABLE)
            .insert({
              client_id: clientRow.id,
              channel: params.channel,
              status: 'open',
              bot_enabled: true,
            })
            .select('*')
            .single(),
        );
        if (inserted.error || !inserted.data) {
          throw new Error(
            `conversations: не удалось создать диалог: ${inserted.error?.message ?? 'пустой ответ'}`,
          );
        }
        convRow = inserted.data;
        // Воронка: старт нового диалога — best-effort.
        await safeLogEvent(convRow.id, 'conversation_started', { channel: params.channel });
      }

      return { client: mapClient(clientRow), conversation: mapConversation(convRow) };
    },

    async getById(conversationId: Uuid): Promise<Conversation | null> {
      const { data, error } = await runQuery<ConversationRow | null>(
        db.from(CONVERSATIONS_TABLE).select('*').eq('id', conversationId).maybeSingle(),
      );
      if (error) {
        throw new Error(`conversations: не удалось прочитать диалог: ${error.message}`);
      }
      return data ? mapConversation(data) : null;
    },

    async getClientByConversation(conversationId: Uuid): Promise<Client | null> {
      // Диалог → client_id → клиент (нужен channelUserId/канал для доставки ответа менеджера из CRM).
      const { data: convRow, error: convErr } = await runQuery<{ client_id: Uuid } | null>(
        db.from(CONVERSATIONS_TABLE).select('client_id').eq('id', conversationId).maybeSingle(),
      );
      if (convErr) {
        throw new Error(`conversations: не удалось прочитать диалог: ${convErr.message}`);
      }
      if (!convRow) return null;

      const { data: clientRow, error: clientErr } = await runQuery<ClientRow | null>(
        db.from(CLIENTS_TABLE).select('*').eq('id', convRow.client_id).maybeSingle(),
      );
      if (clientErr) {
        throw new Error(`clients: не удалось прочитать клиента: ${clientErr.message}`);
      }
      return clientRow ? mapClient(clientRow) : null;
    },

    async isBotEnabled(conversationId: Uuid): Promise<boolean> {
      const { data, error } = await runQuery<{ bot_enabled: boolean } | null>(
        db
          .from(CONVERSATIONS_TABLE)
          .select('bot_enabled')
          .eq('id', conversationId)
          .maybeSingle(),
      );
      if (error) {
        throw new Error(`conversations: не удалось прочитать bot_enabled: ${error.message}`);
      }
      if (!data) {
        // Неизвестный диалог: безопаснее молчать (не рискуем двойным ответом), чем «пускать».
        log.warn('isBotEnabled: диалог не найден — считаем бота выключенным', { conversationId });
        return false;
      }
      return data.bot_enabled;
    },

    async setBotEnabled(conversationId: Uuid, enabled: boolean): Promise<void> {
      // При ВКЛЮЧЕНИИ ставим watermark bot_enabled_at=now() → бот не «догоняет» хвост, накопившийся
      // пока был выключен (отвечает только на сообщения позже этой метки). При ВЫКЛЮЧЕНИИ метку не
      // трогаем (она неактуальна, пока бот молчит). См. core/watermark.ts.
      // Метку автовключения bot_reactivate_at очищаем в ОБЕ стороны: любое явное переключение
      // (ручное из CRM/admin, закрытие диалога) отменяет автотаймер паузы эскалации; саму метку
      // ставит только EscalationService ПОСЛЕ выключения (см. core/reactivation.ts).
      const patch = enabled
        ? { bot_enabled: true, bot_enabled_at: new Date().toISOString(), bot_reactivate_at: null }
        : { bot_enabled: false, bot_reactivate_at: null };
      const { error } = await runQuery<unknown>(
        db.from(CONVERSATIONS_TABLE).update(patch).eq('id', conversationId),
      );
      if (error) {
        throw new Error(`conversations: не удалось обновить bot_enabled: ${error.message}`);
      }
      // ВКЛЮЧЕНИЕ = диалог возвращён боту → закрыть активную эскалацию (best-effort). Иначе
      // СЛЕДУЮЩАЯ передача этого клиента сойдётся (converge) на старую «уведомлённую» строку и
      // консультант НЕ получит уведомления (escalation.ts шлёт только при manager_notified_at=null).
      // Явное закрытие эскалации без включения бота остаётся отдельным действием (resolve/close).
      if (enabled) {
        const { error: resolveErr } = await runQuery<unknown>(
          db
            .from('escalations')
            .update({ resolved_at: new Date().toISOString() })
            .eq('conversation_id', conversationId)
            .is('resolved_at', null),
        );
        if (resolveErr) {
          log.error('setBotEnabled: не удалось закрыть активную эскалацию при включении', {
            conversationId,
            error: resolveErr.message,
          });
        }
      }
      // Воронка вкл/выкл — best-effort.
      await safeLogEvent(conversationId, enabled ? 'bot_enabled' : 'bot_disabled');
    },

    async setAllBotEnabled(enabled: boolean): Promise<number> {
      // Один UPDATE по всем диалогам. Явный WHERE (created_at > эпохи — истинно для всех строк),
      // чтобы не делать беспривязочный UPDATE; .select('id') возвращает изменённые строки → их число.
      // При ВКЛЮЧЕНИИ — общий watermark now() во все диалоги (см. setBotEnabled). Метки
      // автовключения очищаем в обе стороны: глобальный тумблер отменяет автотаймеры пауз.
      const patch = enabled
        ? { bot_enabled: true, bot_enabled_at: new Date().toISOString(), bot_reactivate_at: null }
        : { bot_enabled: false, bot_reactivate_at: null };
      const { data, error } = await runQuery<Array<{ id: string }>>(
        db
          .from(CONVERSATIONS_TABLE)
          .update(patch)
          .gt('created_at', '1970-01-01T00:00:00.000Z')
          .select('id'),
      );
      if (error) {
        throw new Error(`conversations: не удалось массово обновить bot_enabled: ${error.message}`);
      }
      // Глобальное ВКЛЮЧЕНИЕ = все диалоги возвращены боту → закрыть активные эскалации
      // (best-effort), иначе следующие передачи молча сойдутся на старые строки без уведомления.
      if (enabled) {
        const { error: resolveErr } = await runQuery<unknown>(
          db
            .from('escalations')
            .update({ resolved_at: new Date().toISOString() })
            .is('resolved_at', null),
        );
        if (resolveErr) {
          log.error('setAllBotEnabled: не удалось закрыть активные эскалации при включении', {
            error: resolveErr.message,
          });
        }
      }
      const updated = Array.isArray(data) ? data.length : 0;
      log.info('setAllBotEnabled: массовое переключение бота', { enabled, updated });
      return updated;
    },

    async setStatus(conversationId: Uuid, status: ConversationStatus): Promise<void> {
      const { error } = await runQuery<unknown>(
        db.from(CONVERSATIONS_TABLE).update({ status }).eq('id', conversationId),
      );
      if (error) {
        throw new Error(`conversations: не удалось обновить статус: ${error.message}`);
      }
    },

    async touch(conversationId: Uuid): Promise<void> {
      const { error } = await runQuery<unknown>(
        db
          .from(CONVERSATIONS_TABLE)
          .update({ last_message_at: new Date().toISOString() })
          .eq('id', conversationId),
      );
      if (error) {
        throw new Error(`conversations: не удалось обновить last_message_at: ${error.message}`);
      }
    },

    async updateClient(clientId: Uuid, patch: ClientInfoPatch): Promise<Client> {
      log.debug('updateClient', { clientId, fields: Object.keys(patch) });

      // Sparse-обновление: только заданные поля, чтобы не затереть уже собранные данные.
      const updates: Partial<Pick<ClientRow, 'name' | 'phone' | 'city'>> = {};
      if (patch.name !== undefined) updates.name = patch.name;
      if (patch.phone !== undefined) updates.phone = patch.phone;
      if (patch.city !== undefined) updates.city = patch.city;

      if (Object.keys(updates).length === 0) {
        // Нечего обновлять — возвращаем текущего клиента (PostgREST отклоняет пустой update).
        const { data, error } = await runQuery<ClientRow | null>(
          db.from(CLIENTS_TABLE).select('*').eq('id', clientId).single(),
        );
        if (error || !data) {
          throw new Error(`clients: клиент не найден: ${error?.message ?? 'пустой ответ'}`);
        }
        return mapClient(data);
      }

      const { data, error } = await runQuery<ClientRow | null>(
        db.from(CLIENTS_TABLE).update(updates).eq('id', clientId).select('*').single(),
      );
      if (error || !data) {
        throw new Error(`clients: не удалось обновить клиента: ${error?.message ?? 'пустой ответ'}`);
      }
      return mapClient(data);
    },

    logEvent,
  };
}
