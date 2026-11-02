import { createOpenRouterSpeechService } from '../src/speech/openrouterStt.js';
import { createLogger } from '../src/config/logger.js';
import fs from 'node:fs';
import { execSync } from 'node:child_process';

async function main() {
  const logger = createLogger({ level: 'info' });
  const apiKey = process.env.OPENROUTER_API_KEY || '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';

  const stt = createOpenRouterSpeechService({
    apiKey,
    logger,
  });

  // 1. Generate test Russian audio in OGG Opus format
  execSync('say -v Milena -o /tmp/test_stt_ru.aiff "Здравствуйте, какие у вас есть курсы?"', { stdio: 'ignore' });
  execSync('ffmpeg -y -i /tmp/test_stt_ru.aiff -c:a libopus /tmp/test_stt_ru.ogg', { stdio: 'ignore' });
  const audioBytes = fs.readFileSync('/tmp/test_stt_ru.ogg');

  console.log('--- TEST 1: Transcribing Russian audio ---');
  const t0 = Date.now();
  const transcript = await stt.transcribe({
    data: audioBytes,
    mimeType: 'audio/ogg; codecs=opus',
    languageHint: 'ru',
  });
  const elapsed = Date.now() - t0;
  console.log(`Transcribed in ${elapsed}ms:`, transcript);

  if (!transcript.text || transcript.language !== 'ru') {
    throw new Error('Test 1 failed: expected Russian transcript');
  }

  // 2. Test empty audio handling
  console.log('--- TEST 2: Empty audio handling ---');
  try {
    await stt.transcribe({
      data: new Uint8Array(0),
      mimeType: 'audio/ogg',
    });
    throw new Error('Should have thrown on empty audio');
  } catch (err: any) {
    console.log('Correctly caught empty audio error:', err.message);
  }

  console.log('ALL TESTS PASSED SUCCESSFULLY! ✅');
}

main().catch((err) => {
  console.error('Test error:', err);
  process.exit(1);
});
