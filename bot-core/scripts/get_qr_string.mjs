import makeWASocket, {
  useMultiFileAuthState,
  Browsers,
  fetchLatestBaileysVersion,
} from '@whiskeysockets/baileys';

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
    console.log('--- RAW QR START ---');
    console.log(qr);
    console.log('--- RAW QR END ---');
    process.exit(0);
  }
});

setTimeout(() => {
  process.exit(1);
}, 15000);
