// Проверка канала Instagram Direct через respond.io.
//   npx tsx scripts/test-respond-io.ts                          — токен и канал (GET /space/channel)
//   npx tsx scripts/test-respond-io.ts --spoof                  — поддельный вебхук: бот отвечает 200, но отклоняет его сверкой с API
//   npx tsx scripts/test-respond-io.ts --replay --contact=<id>  — повтор вебхука на последнее входящее контакта: бот ответит ему
//   npx tsx scripts/test-respond-io.ts --send --contact=<id> "текст" — прямая отправка в Direct
// Env: RESPOND_IO_API_TOKEN, RESPOND_IO_CHANNEL_ID, BOT_WEBHOOK_URL (полный URL вебхука, с секретом).

import { createRespondIoClient } from '../src/channels/respondIoClient.js';
import { createLogger } from '../src/config/logger.js';

const TEST_QUESTION = 'Здравствуйте, есть ли в наличии аспирин и парацетамол?';

const token = process.env.RESPOND_IO_API_TOKEN ?? '';
const channelId = Number(process.env.RESPOND_IO_CHANNEL_ID);
const webhookUrl = process.env.BOT_WEBHOOK_URL ?? '';

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const contactArg = args.find((a) => a.startsWith('--contact='));
const contactId = contactArg ? Number(contactArg.slice('--contact='.length)) : NaN;
const text = args.filter((a) => !a.startsWith('--')).join(' ').trim();

const client = createRespondIoClient({ apiToken: token, logger: createLogger({ level: 'warn' }) });

async function postWebhook(payload: unknown): Promise<void> {
  if (!webhookUrl) throw new Error('BOT_WEBHOOK_URL не задан');
  const res = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  console.log(`Вебхук → HTTP ${res.status}: ${await res.text()}`);
}

function webhookPayload(contact: number, messageId: number, messageText?: string) {
  return {
    event_type: 'message.received',
    event_id: `test-${Date.now()}`,
    contact: { id: contact },
    message: {
      messageId,
      contactId: contact,
      channelId,
      traffic: 'incoming',
      timestamp: Date.now(),
      message: { type: 'text', text: messageText },
    },
    channel: { id: channelId, source: 'instagram' },
  };
}

async function main(): Promise<void> {
  if (!token || !Number.isInteger(channelId)) {
    throw new Error('Нужны RESPOND_IO_API_TOKEN и RESPOND_IO_CHANNEL_ID');
  }

  const channels = await client.listChannels();
  const own = channels.find((c) => c.id === channelId);
  console.log('Каналы workspace:', channels.map((c) => `${c.id} ${c.source} «${c.name}»`).join(', '));
  if (!own) throw new Error(`Канал ${channelId} не найден в workspace`);
  console.log(`OK: токен валиден, канал ${channelId} (${own.source}) найден`);

  if (flag('spoof')) {
    console.log(`Поддельный вебхук с вопросом «${TEST_QUESTION}» — в логах бота ждём «не прошёл сверку»`);
    await postWebhook(webhookPayload(Number.isInteger(contactId) ? contactId : 1, 999_999_999, TEST_QUESTION));
  }

  if (flag('replay') || flag('send')) {
    if (!Number.isInteger(contactId)) throw new Error('Укажите --contact=<id контакта respond.io>');
  }

  if (flag('replay')) {
    const incoming = (await client.listMessages(contactId, 50))
      .filter((m) => m.traffic === 'incoming' && Number(m.channelId) === channelId)
      .sort((a, b) => b.messageId - a.messageId)[0];
    if (!incoming) throw new Error(`У контакта ${contactId} нет входящих в канале ${channelId}`);
    console.log(`Повтор вебхука для сообщения ${incoming.messageId}: «${incoming.message.text ?? incoming.message.type}»`);
    console.log('Если бот уже отвечал на это сообщение, дедупликация его пропустит.');
    await postWebhook(webhookPayload(contactId, incoming.messageId));
  }

  if (flag('send')) {
    const result = await client.sendMessage(contactId, channelId, {
      type: 'text',
      text: text || 'Тестовое сообщение от home-doctor-bot (respond.io)',
    });
    console.log('Отправлено:', result);
  }
}

main().catch((error) => {
  console.error('Ошибка:', error instanceof Error ? error.message : error);
  process.exit(1);
});
