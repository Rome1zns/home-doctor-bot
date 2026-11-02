// OWNER: PROMPT 2 — тесты нормализации Cloud-вебхука. Ключевое (аудит §5.7): gif (video с
// маркером анимации) → kind 'gif' (позитивная реакция), реальное video → 'image' (эскалация).

import { describe, expect, it } from 'vitest';
import { normalizeWhatsAppCloud } from '../normalize.js';

/** Обернуть одно Cloud-сообщение в структуру вебхука. */
function wrap(message: Record<string, unknown>): unknown {
  return { entry: [{ changes: [{ value: { messages: [message] } }] }] };
}

const base = { from: '77010000001', id: 'm-1', timestamp: '1700000000' };

describe('normalizeWhatsAppCloud — маппинг типов', () => {
  it('video с animated → gif (позитивная реакция, не эскалация)', () => {
    const out = normalizeWhatsAppCloud(
      wrap({ ...base, type: 'video', video: { id: 'v1', mime_type: 'video/mp4', animated: true } }),
    );
    expect(out[0]?.kind).toBe('gif');
  });

  it('video с gif_playback → gif', () => {
    const out = normalizeWhatsAppCloud(
      wrap({ ...base, type: 'video', video: { id: 'v1', gif_playback: true } }),
    );
    expect(out[0]?.kind).toBe('gif');
  });

  it('реальное video без маркера → image (принудительная эскалация)', () => {
    const out = normalizeWhatsAppCloud(
      wrap({ ...base, type: 'video', video: { id: 'v1', mime_type: 'video/mp4' } }),
    );
    expect(out[0]?.kind).toBe('image');
  });

  it('text/audio/sticker/image маппятся корректно', () => {
    expect(normalizeWhatsAppCloud(wrap({ ...base, type: 'text', text: { body: 'привет' } }))[0]).toMatchObject({
      kind: 'text',
      text: 'привет',
    });
    expect(
      normalizeWhatsAppCloud(wrap({ ...base, type: 'audio', audio: { id: 'a1', voice: true } }))[0]?.kind,
    ).toBe('voice');
    expect(
      normalizeWhatsAppCloud(wrap({ ...base, type: 'sticker', sticker: { id: 's1' } }))[0]?.kind,
    ).toBe('sticker');
    expect(
      normalizeWhatsAppCloud(wrap({ ...base, type: 'image', image: { id: 'i1' } }))[0]?.kind,
    ).toBe('image');
  });

  it('audio voice:true → voice (в Whisper)', () => {
    const out = normalizeWhatsAppCloud(
      wrap({ ...base, type: 'audio', audio: { id: 'a1', mime_type: 'audio/ogg', voice: true } }),
    );
    expect(out[0]?.kind).toBe('voice');
  });

  it('audio voice:false (форварднутый mp3) → image (эскалация, не Whisper)', () => {
    const out = normalizeWhatsAppCloud(
      wrap({ ...base, type: 'audio', audio: { id: 'a1', mime_type: 'audio/mpeg', voice: false } }),
    );
    expect(out[0]?.kind).toBe('image');
  });

  it('audio без флага voice → image (безопасный фолбэк в эскалацию)', () => {
    const out = normalizeWhatsAppCloud(
      wrap({ ...base, type: 'audio', audio: { id: 'a1', mime_type: 'audio/mpeg' } }),
    );
    expect(out[0]?.kind).toBe('image');
  });

  it('невалидный payload → пустой список', () => {
    expect(normalizeWhatsAppCloud({})).toEqual([]);
    expect(normalizeWhatsAppCloud(null)).toEqual([]);
  });
});
