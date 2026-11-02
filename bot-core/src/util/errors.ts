// OWNER: PROMPT 1 (фундамент) — ЗАМОРОЖЕНО. Не менять в промтах 2–12.
//
// Общие ошибки. notImplemented() — маркер незаполненного стаба: компилируется в любом
// возвращаемом типе (возвращает never) и громко падает в рантайме, чтобы пропуск реализации
// был заметен. Промты 2–12 заменяют тела методов и удаляют эти вызовы.

/** Ошибка нереализованного стаба. */
export class NotImplementedError extends Error {
  readonly code = 'NOT_IMPLEMENTED';
  constructor(what: string) {
    super(`NOT_IMPLEMENTED: ${what}`);
    this.name = 'NotImplementedError';
  }
}

/** Бросить NotImplementedError. Тип возврата `never` — подходит под любую сигнатуру. */
export function notImplemented(what: string): never {
  throw new NotImplementedError(what);
}
