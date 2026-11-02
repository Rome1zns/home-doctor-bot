import makeWASocket, {
  useMultiFileAuthState,
  Browsers,
  fetchLatestBaileysVersion,
  DisconnectReason,
} from '@whiskeysockets/baileys';
import qrcode from 'qrcode-terminal';

const noop = () => {};
const silentLogger = {
  level: 'silent',
  child: () => silentLogger,
  trace: noop,
  debug: noop,
  info: noop,
  warn: noop,
  error: noop,
  fatal: noop,
};

const SESSION_DIR = process.env.BAILEYS_AUTH_DIR || './.baileys_auth';
const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR);
const { version } = await fetchLatestBaileysVersion();

let isConnected = false;

async function start() {
  const sock = makeWASocket({
    version,
    auth: state,
    logger: silentLogger,
    browser: Browsers.macOS('Desktop'),
    printQRInTerminal: false,
    markOnlineOnConnect: false,
    syncFullHistory: false,
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      console.clear();
      console.log('\n╔═════════════════════════════════════════════════════════════════╗');
      console.log('║        ОТСКАНИРУЙТЕ ЭТОТ QR-КОД В ПРИЛОЖЕНИИ WHATSAPP           ║');
      console.log('║                                                                 ║');
      console.log('║ 1. Откройте WhatsApp на телефоне                                ║');
      console.log('║ 2. Перейдите: Настройки -> Связанные устройства                 ║');
      console.log('║ 3. Нажмите «Привязать устройство» и наведите камеру сюда:       ║');
      console.log('╚═════════════════════════════════════════════════════════════════╝\n');
      qrcode.generate(qr, { small: true });
      console.log('\n[Ожидание сканирования... QR обновляется автоматически при истечении]');
    }

    if (connection === 'open') {
      isConnected = true;
      console.log('\n╔═════════════════════════════════════════════════════════════════╗');
      console.log('║  ✅ УСПЕШНО! WhatsApp подключён. Новая сессия зарегистрирована. ║');
      console.log('╚═════════════════════════════════════════════════════════════════╝\n');
      setTimeout(() => {
        sock.end(undefined);
        process.exit(0);
      }, 1500);
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      if (statusCode === DisconnectReason.restartRequired || statusCode === 515) {
        console.log('🔄 Завершение привязки устройства...');
        start().catch(console.error);
      } else if (!isConnected) {
        // Если соединение закрыто до авторизации
        setTimeout(() => start().catch(console.error), 2000);
      }
    }
  });
}

const timeoutId = setTimeout(() => {
  if (!isConnected) {
    console.log('\n⚠️ Время ожидания сканирования (90 секунд) истекло. Повторите запуск.');
    process.exit(1);
  }
}, 90000);

start().catch((err) => {
  clearTimeout(timeoutId);
  console.error('Ошибка инициализации Baileys:', err);
  process.exit(1);
});
