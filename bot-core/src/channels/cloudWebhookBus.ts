// OWNER: PROMPT 2 (Каналы + Ingress + HTTP-сервер ядра).
//
// Внутренний шина-мост: admin/server.ts принимает POST вебхука Cloud API (транспорт + проверка
// подписи), а channels/whatsappCloud.ts регистрирует здесь обработчик (нормализация + эмит в
// onMessage). Так заморожённые фабрики (у admin нет ссылки на канал) остаются нетронутыми, а
// связка делается через процесс-локальный реестр в пределах зоны PROMPT 2.

/** Обработчик уже провалидированного (по подписи) и распарсенного payload вебхука. */
export type CloudInboundHandler = (payload: unknown) => Promise<void> | void;

let handler: CloudInboundHandler | null = null;

export function setCloudInboundHandler(next: CloudInboundHandler | null): void {
  handler = next;
}

export function getCloudInboundHandler(): CloudInboundHandler | null {
  return handler;
}
