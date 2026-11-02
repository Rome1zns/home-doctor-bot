// OWNER: PROMPT 1 (фундамент) — ЗАМОРОЖЕНО. Не менять в промтах 2–12.
//
// Бочка (barrel) домена: единая точка импорта всех замороженных контрактов и типов.
// Реализации (промты 2–12) импортируют контракты отсюда: `import type { ... } from '../domain/index.js'`.

export * from './ids.js';
export * from './enums.js';
export * from './entities.js';
export * from './messaging.js';
export * from './channel.js';
export * from './inventory.js';
export * from './knowledge.js';
export * from './memory.js';
export * from './cart.js';
export * from './escalation.js';
export * from './speech.js';
export * from './tools.js';
export * from './agent.js';
export * from './orchestrator.js';
export * from './admin.js';
