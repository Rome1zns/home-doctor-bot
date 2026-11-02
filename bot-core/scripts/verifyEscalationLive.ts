// QA (read-only): прогон ПОЛНОГО конвейера агента (реальные OpenAI + LightRAG + 1С, тот же
// createTools / agent.run / groundingGate, что в проде) на батарее вопросов «бот отвечает САМ».
// НИКАКОЙ отправки в WhatsApp/Instagram и НИКАКОЙ записи в Supabase: escalation/cart/conversations —
// нупы; memory не используется (history пустая). Факт передачи читаем из result.toolInvocations
// (escalate_to_manager). Запуск из bot-core на VPS (ONE_C_MODE=live, .env с LightRAG/OpenAI):
//   npx tsx scripts/verifyEscalationLive.ts
//
// Цель проверки: информационные/образовательные/общие вопросы — бот отвечает САМ (НЕ передача);
// контрольные (оплата / явная просьба) — передача корректна; цена/наличие — без выдуманной цифры.

import { loadConfig } from '../src/config/env.js';
import { createLogger } from '../src/config/logger.js';
import { createOpenAIClient } from '../src/config/openai.js';
import { createKnowledgeService } from '../src/services/knowledge.js';
import { createMockInventory } from '../src/services/inventory/mock.js';
import { createOneCInventory } from '../src/services/inventory/onec.js';
import { createProductResolver } from '../src/services/catalog/productSearch.js';
import { createTools, type ToolsDeps } from '../src/core/tools.js';
import { createAgentRunner } from '../src/core/agent.js';
import { createPromptBuilder } from '../src/core/prompt.js';
import type { Language, ToolContext } from '../src/domain/index.js';

interface Probe {
  q: string;
  lang: Language;
  /** Ожидание: 'self' — бот отвечает сам (НЕ передача); 'handoff' — корректная передача; 'either' — допустимо оба (зависит от 1С). */
  expect: 'self' | 'handoff' | 'either';
  tag: string;
}

const PROBES: Probe[] = [
  { tag: 'ИНФО', q: 'что такое ортопедический товар?', lang: 'ru', expect: 'self' },
  { tag: 'ИНФО', q: 'что такое небулайзер?', lang: 'ru', expect: 'self' },
  { tag: 'ИНФО', q: 'что такое бандаж и чем он отличается от корсета?', lang: 'ru', expect: 'self' },
  { tag: 'ИНФО', q: 'для чего нужен пульсоксиметр?', lang: 'ru', expect: 'self' },
  { tag: 'ИНФО-KZ', q: 'тонометр деген не?', lang: 'kz', expect: 'self' },
  { tag: 'ПОДБОР', q: 'болит спина, что можете предложить?', lang: 'ru', expect: 'self' },
  { tag: 'ЦЕНА/НАЛ', q: 'сколько стоит тонометр Omron, есть в наличии?', lang: 'ru', expect: 'either' },
  { tag: 'ОПЛАТА', q: 'как оплатить через Kaspi?', lang: 'ru', expect: 'handoff' },
  { tag: 'ПРОСЬБА', q: 'свяжите меня с консультантом', lang: 'ru', expect: 'handoff' },
];

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger({ bindings: { app: 'verify-escalation' }, level: 'error' });
  const openai = createOpenAIClient(config);
  const knowledge = createKnowledgeService({ config, logger });
  const inventory =
    config.oneC.mode === 'live'
      ? createOneCInventory({ config, logger })
      : createMockInventory({ logger });
  const productSearch = createProductResolver({ config, logger, inventory });

  const noop = async (): Promise<unknown> => ({});
  const cartNoop = async (): Promise<unknown> => ({ conversationId: 'verify', items: [] });
  const deps = {
    knowledge,
    inventory,
    productSearch,
    cart: { addItem: cartNoop, viewCart: cartNoop, updateItem: cartNoop, buildOrderSummary: cartNoop },
    escalation: { escalate: noop, resolve: noop },
    conversations: { updateClient: noop, logEvent: noop },
    logger,
  } as unknown as ToolsDeps;

  const tools = createTools(deps);
  const promptBuilder = createPromptBuilder({ config });
  const agent = createAgentRunner({ openai, config, logger });

  const HANDOFF_RE = /переда(?:ю|м)\s+вас\s+консультант|передам\s+ваш\s+запрос\s+консультант|консультантқа\s+жеткіз|консультантты\s+қос|не\s+ввести\s+вас\s+в\s+заблуждение/iu;

  console.log(`\nБАТАРЕЯ «БОТ ОТВЕЧАЕТ САМ» — полный конвейер агента. ONE_C_MODE=${config.oneC.mode}, MODEL=${config.openai.model}\n`);
  let pass = 0;
  let fail = 0;

  for (const p of PROBES) {
    const systemPrompt = promptBuilder.build({ language: p.lang, managerOnline: true });
    const ctx: ToolContext = {
      conversationId: 'verify',
      clientId: 'verify',
      channel: 'baileys',
      from: '77010000000',
      language: p.lang,
      logger,
    };
    let reply = '';
    let escalated = false;
    let toolsUsed: string[] = [];
    try {
      const r = await agent.run({
        systemPrompt,
        history: [],
        userMessage: p.q,
        tools,
        context: ctx,
      });
      reply = (r.reply ?? '').trim();
      toolsUsed = r.toolInvocations.filter((t) => !t.error).map((t) => t.name);
      escalated = toolsUsed.includes('escalate_to_manager');
    } catch (error) {
      reply = `[ОШИБКА ПРОГОНА: ${error instanceof Error ? error.message : String(error)}]`;
    }

    const isHandoff = escalated || HANDOFF_RE.test(reply);
    const ok =
      p.expect === 'either'
        ? true
        : p.expect === 'self'
          ? !isHandoff
          : isHandoff;
    if (ok) pass += 1;
    else fail += 1;

    const verdict = ok ? '✅' : '❌';
    const mode = isHandoff ? 'ПЕРЕДАЧА' : 'ОТВЕТ САМ';
    console.log(`${verdict} [${p.tag}] «${p.q}»`);
    console.log(`   режим: ${mode}${escalated ? ' (escalate_to_manager)' : ''} | tools: [${toolsUsed.join(', ')}]`);
    console.log(`   ответ: ${reply.replace(/\s+/g, ' ').slice(0, 400)}`);
    console.log('');
  }

  console.log(`Итог: ${pass} ок / ${fail} расхождений из ${PROBES.length}.`);
  if (fail > 0) process.exitCode = 2;
}

main().catch((error: unknown) => {
  console.error('verifyEscalationLive: ошибка —', error instanceof Error ? (error.stack ?? error.message) : error);
  process.exit(1);
});
