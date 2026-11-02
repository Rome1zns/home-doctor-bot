// OWNER: PROMPT 2 (Каналы + Ingress + HTTP-сервер ядра) — DEV-ХАРНЕСС.
//
// Локальная проверка Baileys БЕЗ замороженного оркестратора (index.ts не трогаем).
// Подключает канал, печатает QR, и работает как эхо-бот поверх готового IncomingMessage:
//   text   → «Эхо: …»
//   voice  → downloadMedia → отвечает размером/типом расшифровываемых байтов
//   image  → downloadMedia → сообщает, что по правилам передаёт менеджеру (без разбора)
//   sticker/gif → позитивная реакция 👍 (или текстом, если канал не умеет реакции)
// Белый список и дедуп применяются ВНУТРИ адаптера: контакты не из WHATSAPP_WHITELIST
// до этого хендлера не доходят.
//
// Запуск:  npx tsx bot-core/src/dev/baileysHarness.ts
// Требует в .env как минимум: OPENAI_API_KEY, SUPABASE_URL, SUPABASE_SECRET_KEY (валидация env),
// BAILEYS_SESSION_PATH, WHATSAPP_WHITELIST (тестовый контакт).

import { loadConfig } from '../config/env.js';
import { createLogger } from '../config/logger.js';
import { createBaileysAdapter } from '../channels/baileys.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger({
    level: config.logLevel ?? 'debug',
    bindings: { harness: 'baileys-echo' },
  });
  const adapter = createBaileysAdapter({ config, logger });

  adapter.onMessage(async (message) => {
    logger.info('IncomingMessage', {
      id: message.id,
      from: message.from,
      kind: message.kind,
      text: message.text,
      hasAttachment: message.attachment !== undefined,
    });

    switch (message.kind) {
      case 'text':
        await adapter.sendText(message.from, `Эхо: ${message.text ?? ''}`);
        break;
      case 'voice': {
        const media = await adapter.downloadMedia(message);
        await adapter.sendText(
          message.from,
          `Голосовое получено: ${media.data.byteLength} байт (${media.mimeType}). На проде → Whisper.`,
        );
        break;
      }
      case 'image': {
        const media = await adapter.downloadMedia(message);
        await adapter.sendText(
          message.from,
          `Фото получено: ${media.data.byteLength} байт. По правилам передаю консультанту (без разбора).`,
        );
        break;
      }
      case 'sticker':
      case 'gif':
        if (adapter.sendReaction) {
          await adapter.sendReaction(message.from, message.id, '👍');
        } else {
          await adapter.sendText(message.from, '👍');
        }
        break;
    }
  });

  const shutdown = (signal: string): void => {
    logger.info('остановка харнесса', { signal });
    void adapter.stop().finally(() => process.exit(0));
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  logger.info('старт харнесса: ожидаем QR/подключение…', {
    whitelist: config.baileys.whitelist,
    session: config.baileys.sessionPath,
  });
  await adapter.start();
  logger.info('харнесс готов: пишите боту с разрешённого контакта');
}

main().catch((error: unknown) => {
  const logger = createLogger({ bindings: { harness: 'baileys-echo' } });
  logger.error('фатальная ошибка харнесса', { error });
  process.exitCode = 1;
});
