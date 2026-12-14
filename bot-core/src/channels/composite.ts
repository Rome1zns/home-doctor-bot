// OWNER: PROMPT 2 (Каналы + Ingress + HTTP-сервер ядра).
//
// CompositeChannelAdapter — объединяет WhatsApp (Baileys) и Instagram Direct (respond.io)
// в один ChannelAdapter для одновременного параллельного обслуживания клиентов в обоих каналах.

import type { Logger } from '../config/logger.js';
import type {
  ChannelAdapter,
  IncomingMessage,
  IncomingMessageHandler,
  MediaPayload,
} from '../domain/index.js';

export interface CompositeAdapterDeps {
  baileys: ChannelAdapter;
  instagram: ChannelAdapter;
  logger: Logger;
}

function isWhatsAppDestination(to: string): boolean {
  if (to.includes('@')) return true;
  if (to.startsWith('+')) return true;
  const digits = to.replace(/\D/g, '');
  // Номера телефонов РК/РФ (11 цифр, начинаются с 7 или 8) — это всегда WhatsApp
  if (digits.length === 11 && (digits.startsWith('7') || digits.startsWith('8'))) {
    return true;
  }
  // Номера менеджеров или эскалации (10-12 цифр)
  if (digits.length >= 10 && digits.length <= 12 && (digits.startsWith('7') || digits.startsWith('8'))) {
    return true;
  }
  return false;
}

export function createCompositeAdapter(deps: CompositeAdapterDeps): ChannelAdapter {
  const log = deps.logger.child({ adapter: 'composite' });
  let currentHandler: IncomingMessageHandler | null = null;

  deps.baileys.onMessage(async (message) => {
    if (currentHandler) {
      await currentHandler(message);
    }
  });

  deps.instagram.onMessage(async (message) => {
    if (currentHandler) {
      await currentHandler(message);
    }
  });

  const adapter: ChannelAdapter = {
    onMessage(next: IncomingMessageHandler): void {
      currentHandler = next;
    },

    async start(): Promise<void> {
      log.info('Запуск мульти-канального адаптера (WhatsApp + Instagram)');
      await Promise.all([
        deps.baileys.start(),
        deps.instagram.start(),
      ]);
    },

    async stop(): Promise<void> {
      log.info('Остановка мульти-канального адаптера');
      await Promise.allSettled([
        deps.baileys.stop(),
        deps.instagram.stop(),
      ]);
    },

    async sendText(to: string, text: string): Promise<void> {
      // Маршрутизация:
      // Если адресат явно помечен ig: -> отправляем в Instagram
      if (to.startsWith('ig:')) {
        log.info('Маршрутизация исходящего сообщения в Instagram Direct (явный префикс)', { to });
        await deps.instagram.sendText(to, text);
        return;
      }

      // Если это телефонный номер или JID WhatsApp -> отправляем в Baileys
      if (isWhatsAppDestination(to)) {
        log.info('Маршрутизация исходящего сообщения в WhatsApp (Baileys)', { to });
        await deps.baileys.sendText(to, text);
        return;
      }

      // Все остальные числовые ID (ID контакта respond.io) -> в Instagram
      log.info('Маршрутизация исходящего сообщения в Instagram Direct', { to });
      await deps.instagram.sendText(to, text);
    },

    async sendVoice(to: string, audio: Uint8Array | Buffer): Promise<void> {
      if (to.startsWith('ig:')) {
        if (!deps.instagram.sendVoice) {
          throw new Error('sendVoice: Instagram adapter has no sendVoice');
        }
        log.info('Маршрутизация голосового сообщения в Instagram Direct', { to });
        await deps.instagram.sendVoice(to, audio);
        return;
      }

      if (isWhatsAppDestination(to)) {
        if (deps.baileys.sendVoice) {
          log.info('Маршрутизация голосового PTT-сообщения в WhatsApp (Baileys)', { to });
          await deps.baileys.sendVoice(to, audio);
        } else {
          log.error('sendVoice: в адаптере Baileys отсутствует метод sendVoice!');
        }
        return;
      }

      log.warn('sendVoice: неизвестный адресат, отправка пропущена', { to });
    },

    async sendTyping(to: string): Promise<void> {
      if (isWhatsAppDestination(to)) {
        await deps.baileys.sendTyping?.(to);
      }
    },

    async sendReaction(to: string, messageId: string, emoji: string): Promise<void> {
      if (isWhatsAppDestination(to)) {
        await deps.baileys.sendReaction?.(to, messageId, emoji);
      }
    },

    async downloadMedia(message: IncomingMessage): Promise<MediaPayload> {
      if (message.channel === 'instagram' || message.from.startsWith('ig:')) {
        return deps.instagram.downloadMedia(message);
      }
      return deps.baileys.downloadMedia(message);
    },
  };

  // Проброс поддержки голосового ответа по адресату (ChatPlace отвечает только текстом).
  (adapter as any).supportsVoice = (to: string): boolean => {
    if (isWhatsAppDestination(to)) {
      return Boolean(deps.baileys.sendVoice);
    }
    return Boolean(deps.instagram.sendVoice);
  };

  // Проброс поддержки onManagerMessage с обоих каналов (для автопаузы при ответе оператора).
  if ('onManagerMessage' in deps.baileys || 'onManagerMessage' in deps.instagram) {
    (adapter as any).onManagerMessage = (next: (event: unknown) => Promise<void> | void) => {
      if ('onManagerMessage' in deps.baileys && typeof (deps.baileys as any).onManagerMessage === 'function') {
        (deps.baileys as any).onManagerMessage(next);
      }
      if ('onManagerMessage' in deps.instagram && typeof (deps.instagram as any).onManagerMessage === 'function') {
        (deps.instagram as any).onManagerMessage(next);
      }
    };
  }

  // Проброс getContactInfo: WhatsApp → Baileys, Instagram → UChat/Instagram adapter
  (adapter as any).getContactInfo = (jid: string) => {
    if (isWhatsAppDestination(jid)) {
      return (deps.baileys as any).getContactInfo?.(jid);
    }
    return (deps.instagram as any).getContactInfo?.(jid);
  };

  return adapter;
}
