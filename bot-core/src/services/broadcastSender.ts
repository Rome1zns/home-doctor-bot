// OWNER: Модуль Instagram-рассылок — отправитель (адаптер порта BroadcastSender).
//
// DryRunSender — отправитель БЕЗ сети: ничего не шлёт в Instagram, только логирует и возвращает
// синтетический channelMessageId. Нужен, чтобы весь модуль (выборка аудитории, темп, статусы,
// статистика, ответ→стоп) был полностью реализован и протестирован ДО подключения живого
// канала. Живой InstagramBroadcastSender (официальный Graph API, только в окне 24ч/opt-in)
// подключается позже сменой реализации — сервис/планировщик не меняются (Ports & Adapters).

import type { Logger } from '../config/logger.js';
import type { Channel } from '../domain/index.js';
import type { BroadcastSendInput, BroadcastSendResult, BroadcastSender } from '../domain/broadcast.js';

export interface DryRunSenderDeps {
  logger: Logger;
  /** Канал, который «обслуживает» отправитель. По умолчанию 'instagram'. */
  channel?: Channel;
}

/**
 * Отправитель-заглушка (dry-run). Контракт BroadcastSender: НЕ бросает на ошибке —
 * всегда возвращает ok=true (сети нет, отправлять нечем). Идентификатор сообщения —
 * детерминированный синтетический (без сети/времени), удобно для аудита и тестов.
 */
export function createDryRunSender(deps: DryRunSenderDeps): BroadcastSender {
  const channel: Channel = deps.channel ?? 'instagram';
  const log = deps.logger.child({ service: 'broadcast-sender', mode: 'dry-run', channel });
  let seq = 0;

  return {
    channel,
    async send(input: BroadcastSendInput): Promise<BroadcastSendResult> {
      seq += 1;
      log.info('dry-run отправка (без сети)', {
        to: input.to,
        channel: input.channel,
        hasImage: Boolean(input.imageUrl),
        hasLink: Boolean(input.linkUrl),
        bodyLength: input.body.length,
      });
      await Promise.resolve();
      return { ok: true, channelMessageId: `dryrun-${input.to}-${seq}` };
    },
  };
}
