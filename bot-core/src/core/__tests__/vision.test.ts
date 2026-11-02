// OWNER: PROMPT 11 — тесты vision-распознавания (gpt-5.2). Замокан OpenAI.
// Проверяют классификацию product/medical/other, фолбэк на нераспознанный ответ, ошибки.

import { describe, expect, it, vi } from 'vitest';
import type OpenAI from 'openai';
import type { AppConfig } from '../../config/env.js';
import { createLogger } from '../../config/logger.js';
import { recognizeImage, VisionServiceError } from '../vision.js';

interface VisionCall {
  model: string;
  messages: { role: string; content: unknown }[];
}

function setup() {
  const create = vi.fn();
  const openai = { chat: { completions: { create } } } as unknown as OpenAI;
  const config = { openai: { visionModel: 'gpt-5.2' } } as unknown as AppConfig;
  const logger = createLogger({ sink: () => {} });
  return { openai, config, logger, create };
}

const bytes = new Uint8Array([1, 2, 3, 4]);
const input = (data = bytes) => ({ data, mimeType: 'image/jpeg', language: 'ru' as const });

describe('recognizeImage', () => {
  it('парсит JSON {category, description} и зовёт vision-модель с image_url', async () => {
    const { openai, config, logger, create } = setup();
    create.mockResolvedValue({
      choices: [{ message: { content: '{"category":"product","description":"тонометр Omron"}' } }],
    });

    const result = await recognizeImage(openai, config, logger, input());

    expect(result).toEqual({ category: 'product', description: 'тонометр Omron' });
    const call = create.mock.calls[0]?.[0] as VisionCall;
    expect(call.model).toBe('gpt-5.2');
    expect(JSON.stringify(call.messages[1]?.content)).toContain('image_url');
  });

  it('медицинская категория распознаётся', async () => {
    const { openai, config, logger, create } = setup();
    create.mockResolvedValue({
      choices: [{ message: { content: '{"category":"medical","description":"рана на руке"}' } }],
    });
    const result = await recognizeImage(openai, config, logger, input());
    expect(result.category).toBe('medical');
  });

  it('неизвестная категория → other', async () => {
    const { openai, config, logger, create } = setup();
    create.mockResolvedValue({
      choices: [{ message: { content: '{"category":"weird","description":"x"}' } }],
    });
    const result = await recognizeImage(openai, config, logger, input());
    expect(result.category).toBe('other');
  });

  it('не-JSON ответ → устойчивый фолбэк other', async () => {
    const { openai, config, logger, create } = setup();
    create.mockResolvedValue({ choices: [{ message: { content: 'просто текст без json' } }] });
    const result = await recognizeImage(openai, config, logger, input());
    expect(result.category).toBe('other');
  });

  it('пустое изображение → VisionServiceError без запроса', async () => {
    const { openai, config, logger, create } = setup();
    await expect(
      recognizeImage(openai, config, logger, input(new Uint8Array(0))),
    ).rejects.toBeInstanceOf(VisionServiceError);
    expect(create).not.toHaveBeenCalled();
  });

  it('сбой OpenAI → VisionServiceError', async () => {
    const { openai, config, logger, create } = setup();
    create.mockRejectedValue(new Error('api down'));
    await expect(recognizeImage(openai, config, logger, input())).rejects.toBeInstanceOf(
      VisionServiceError,
    );
  });
});
