// Одноразовый помощник: привязка WhatsApp по КОДУ (pairing code) вместо QR.
// НЕ меняет логику бота — отдельный скрипт. Пишет сессию в ту же .baileys_auth, что и bot-core.
// Запуск (бот должен быть остановлен, чтобы не делить сессию):
//   cd /opt/apps/bot-core && node scripts/pairByCode.mjs <НОМЕР_С_КОДОМ_СТРАНЫ_ЦИФРАМИ>
// Пример номера: 77081234567  (без +, без пробелов).
import makeWASocket, {
  useMultiFileAuthState,
  Browsers,
  fetchLatestBaileysVersion,
  DisconnectReason,
} from '@whiskeysockets/baileys';

const number = (process.argv[2] || '').replace(/\D/g, '');
if (number.length < 8 || number.length > 15) {
  console.error('Укажи номер цифрами с кодом страны, напр.: node scripts/pairByCode.mjs 77081234567');
  process.exit(1);
}

const SESSION = '/opt/apps/bot-core/.baileys_auth';
const { state, saveCreds } = await useMultiFileAuthState(SESSION);
const { version } = await fetchLatestBaileysVersion();

let codeRequested = false;

async function start() {
  const sock = makeWASocket({
    version,
    auth: state,
    browser: Browsers.macOS('Desktop'),
    printQRInTerminal: false,
    markOnlineOnConnect: false,
    syncFullHistory: false,
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', (u) => {
    const { connection, lastDisconnect } = u;
    if (connection === 'open') {
      console.log('\n✅ ПОДКЛЮЧЕНО — новая сессия сохранена в .baileys_auth.');
      console.log('Можно закрывать — дальше запустится бот.\n');
      setTimeout(() => process.exit(0), 1500);
      return;
    }
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.restartRequired) {
        console.log('🔄 Код принят, завершаю привязку (перезапуск соединения)...');
        start().catch((e) => {
          console.error('ошибка переподключения:', e?.message ?? e);
          process.exit(1);
        });
        return;
      }
      console.log('соединение закрыто, statusCode=', code ?? lastDisconnect?.error?.message ?? '');
      if (code === 408) console.log('(408 = код не введён вовремя — запроси новый код.)');
      process.exit(1);
    }
  });

  if (typeof sock.requestPairingCode !== 'function') {
    console.error('Эта версия Baileys не поддерживает pairing code — используй QR.');
    process.exit(2);
  }

  if (!state.creds.registered && !codeRequested) {
    codeRequested = true;
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(number);
        const pretty = code.match(/.{1,4}/g)?.join('-') ?? code;
        console.log('\n================= КОД ПРИВЯЗКИ =================');
        console.log('            ' + pretty);
        console.log('===============================================');
        console.log('На НОВОМ телефоне: WhatsApp → Связанные устройства →');
        console.log('«Привязка устройства» → «Связать по номеру телефона»');
        console.log('и введи этот код. Ждём подтверждения...\n');
      } catch (e) {
        console.error('Не удалось получить код привязки:', e?.message ?? e);
        process.exit(1);
      }
    }, 3000);
  }
}

start().catch((e) => {
  console.error('ошибка запуска:', e?.message ?? e);
  process.exit(1);
});
