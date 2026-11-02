import makeWASocket, {
  useMultiFileAuthState,
  Browsers,
  fetchLatestBaileysVersion,
} from '@whiskeysockets/baileys';
import qrcode from 'qrcode-terminal';
import { execSync } from 'child_process';

const SESSION = '/opt/apps/bot-core/.baileys_auth';
const { state, saveCreds } = await useMultiFileAuthState(SESSION);
const { version } = await fetchLatestBaileysVersion();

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
  const { connection, qr } = u;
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
    console.log('\n✅ УСПЕШНО ПОДКЛЮЧЕНО! Запускаем бота...');
    try {
      execSync('pm2 start /opt/apps/bot-core/dist/index.js --name bot-core');
    } catch (e) {
      console.log('PM2 start info:', e.message);
    }
    setTimeout(() => process.exit(0), 1000);
  }
});

setTimeout(() => {
  process.exit(0);
}, 180000);
