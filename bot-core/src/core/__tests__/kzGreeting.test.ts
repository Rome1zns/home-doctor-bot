import { describe, expect, it } from 'vitest';
import type { AppConfig } from '../../config/env.js';
import { buildFormatMenuReply } from '../dialogFormat.js';
import { GREETING_KZ } from '../greeting.js';
import {
  enforceKazakhOnlyGreeting,
  sanitizeClientReply,
  usesForbiddenKzGreeting,
} from '../guardrails.js';
import { createPromptBuilder } from '../prompt.js';

function makeConfig(workStartHour = 9, workEndHour = 18): AppConfig {
  return { manager: { workStartHour, workEndHour } } as unknown as AppConfig;
}

describe('строгий запрет на альтернативные казахские приветствия — только «Қайырлы күн»', () => {
  it('системный промпт требует ТОЛЬКО «Қайырлы күн» на казахском и не разрешает «немесе Сәлеметсіз бе»', () => {
    const kzPrompt = createPromptBuilder({ config: makeConfig() }).build({ language: 'kz' });
    expect(kzPrompt).toContain('СТРОЖАЙШИЙ ЗАПРЕТ НА ДРУГИЕ КАЗАХСКИЕ ПРИВЕТСТВИЯ');
    expect(kzPrompt).toContain('Единственно допустимое приветствие на казахском — «Қайырлы күн»');
    expect(kzPrompt).toContain('СТРОГО ТОЛЬКО «Қайырлы күн»');
    expect(kzPrompt).not.toContain('немесе «Сәлеметсіз бе');

    const unknownPrompt = createPromptBuilder({ config: makeConfig() }).build({
      language: 'unknown',
    });
    expect(unknownPrompt).toContain('СТРОГО ТОЛЬКО «Қайырлы күн»');
  });

  it('детерминированные шаблоны на казахском используют «Қайырлы күн»', () => {
    expect(GREETING_KZ.startsWith('Қайырлы күн')).toBe(true);
    expect(buildFormatMenuReply('kz').startsWith('Қайырлы күн')).toBe(true);
  });

  it('usesForbiddenKzGreeting детектирует запрещённые казахские приветствия без ложных срабатываний', () => {
    expect(usesForbiddenKzGreeting('Сәлеметсіз бе! Мен Айгүлмін.')).toBe(true);
    expect(usesForbiddenKzGreeting('Сәлеметсіздер ме! Қандай көмек керек?')).toBe(true);
    expect(usesForbiddenKzGreeting('Саламатсыз ба! Тонометр бар.')).toBe(true);
    expect(usesForbiddenKzGreeting('Сәлем! Қандай көмек керек?')).toBe(true);
    expect(usesForbiddenKzGreeting('Салем, не керек?')).toBe(true);
    expect(usesForbiddenKzGreeting('Қайырлы таң! Тауар бар.')).toBe(true);
    expect(usesForbiddenKzGreeting('Қайырлы кеш! Қош келдіңіз.')).toBe(true);
    expect(usesForbiddenKzGreeting('Қайырлы түн! Тауар бар.')).toBe(true);
    expect(usesForbiddenKzGreeting('Ассалаумағалейкум, тонометр керек пе?')).toBe(true);
    expect(usesForbiddenKzGreeting('Армысыз! Қандай көмек керек?')).toBe(true);

    expect(usesForbiddenKzGreeting('Қайырлы күн! Сізге қалай көмектесе аламын?')).toBe(false);
    expect(usesForbiddenKzGreeting('Сәлемдеме Қазпошта арқылы жіберіледі.')).toBe(false);
  });

  it('sanitizeClientReply заменяет любые альтернативные казахские приветствия на «Қайырлы күн»', () => {
    expect(sanitizeClientReply('Сәлеметсіз бе! Менің атым Айгүл.', 'kz')).toBe(
      'Қайырлы күн! Менің атым Айгүл.',
    );
    expect(sanitizeClientReply('Сәлем, қандай тауар керек?', 'kz')).toBe(
      'Қайырлы күн, қандай тауар керек?',
    );
    expect(sanitizeClientReply('Қайырлы таң! Тонометр 15 000 ₸ тұрады.', 'kz')).toBe(
      'Қайырлы күн! Тонометр 15 000 ₸ тұрады.',
    );
    expect(sanitizeClientReply('Қайырлы кеш! Иә, бар.', 'ru')).toBe('Қайырлы күн! Иә, бар.');
    expect(sanitizeClientReply('Ассалаумағалейкум! Көмектесемін.', 'kz')).toBe(
      'Қайырлы күн! Көмектесемін.',
    );
    expect(sanitizeClientReply('Саламатсыз ба!\nТонометр 15 000 ₸\nИнгалятор 20 000 ₸', 'kz')).toBe(
      'Қайырлы күн!\nТонометр 15 000 ₸\nИнгалятор 20 000 ₸',
    );
  });

  it('схлопывает дубль и сохраняет регистр/обычный русский текст', () => {
    expect(enforceKazakhOnlyGreeting('Қайырлы күн! Сәлеметсіз бе! Қандай көмек керек?')).toBe(
      'Қайырлы күн! Қандай көмек керек?',
    );
    expect(enforceKazakhOnlyGreeting('Иә, сәлеметсіз бе, бізде бар.')).toBe(
      'Иә, қайырлы күн, бізде бар.',
    );
    expect(sanitizeClientReply('Здравствуйте, меня зовут Айгуль.', 'ru')).toBe(
      'Здравствуйте, меня зовут Айгуль.',
    );
  });
});
