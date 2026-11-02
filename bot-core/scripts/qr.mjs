import makeWASocket, {
  useMultiFileAuthState,
  Browsers,
  fetchLatestBaileysVersion,
  DisconnectReason,
} from '@whiskeysockets/baileys';
import qrcode from 'qrcode-terminal';

const SESSION = './.baileys_auth';
const { state, saveCreds } = await useMultiFileAuthState(SESSION);
const { version } = await fetchLatestBaileysVersion();

console.log('Инициализация генерации QR-кода...');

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
    const { connection, lastDisconnect, qr } = u;
    if (qr) {
      console.log('\n=================================================================');
      console.log('         ОТСКАНИРУЙТЕ ЭТОТ QR-КОД В ПРИЛОЖЕНИИ WHATSAPP          ');
      console.log('=================================================================\n');
      qrcode.generate(qr, { small: true });
      console.log('\n=================================================================');
      console.log('Откройте WhatsApp -> Связанные устройства -> Привязать устройство');
      console.log('=================================================================\n');
    }
    if (connection === 'open') {
      console.log('\n✅ ПОДКЛЮЧЕНО УСПЕШНО! Сессия зарегистрирована.');
      console.log('Запускаем бота в PM2...\n');
      setTimeout(() => process.exit(0), 1500);
    }
    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      if (statusCode === DisconnectReason.restartRequired || statusCode === 515) {
        console.log('🔄 Сканирование прошло успешно! Финализируем регистрацию...');
        start().catch(console.error);
      }
    }
  });
}

start().catch(console.error);

setTimeout(() => {
  console.log('\n⏱ Время ожидания (60 сек) истекло.');
  process.exit(0), 100;
}, 60000);
