import { describe, expect, it, vi } from 'vitest';
import type OpenAI from 'openai';
import { createOpenRouterChatCompletions } from '../openai.js';

describe('createOpenRouterChatCompletions', () => {
  it('добавляет reasoning: { effort: "none" } по умолчанию, не затирая остальные поля', async () => {
    const create = vi.fn().mockResolvedValue({ id: 'c1', choices: [] });
    const wrapped = createOpenRouterChatCompletions({ create });

    await wrapped.create({
      model: 'qwen/qwen3.7-flash',
      max_completion_tokens: 800,
      messages: [{ role: 'user', content: 'Привет' }],
    });

    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]?.[0]).toEqual({
      model: 'qwen/qwen3.7-flash',
      max_completion_tokens: 800,
      messages: [{ role: 'user', content: 'Привет' }],
      reasoning: { effort: 'none' },
    });
  });

  it('сохраняет явный параметр reasoning, если передан вызывающей стороной', async () => {
    const create = vi.fn().mockResolvedValue({ id: 'c2', choices: [] });
    const wrapped = createOpenRouterChatCompletions({ create });

    await wrapped.create({
      model: 'qwen/qwen3.7-plus',
      messages: [{ role: 'user', content: 'Тест' }],
      reasoning: { effort: 'low' },
    } as unknown as OpenAI.ChatCompletionCreateParamsNonStreaming);

    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]?.[0]).toEqual({
      model: 'qwen/qwen3.7-plus',
      messages: [{ role: 'user', content: 'Тест' }],
      reasoning: { effort: 'low' },
    });
  });
});
