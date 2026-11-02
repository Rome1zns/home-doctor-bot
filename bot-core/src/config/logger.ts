// OWNER: PROMPT 1 (фундамент) — ЗАМОРОЖЕНО. Не менять в промтах 2–12.
//
// Структурный логгер без внешних зависимостей: JSON-строки в stdout (одна строка = одно
// событие), уровни, дочерние логгеры с привязанными полями. ARCHITECTURE §10 («структурные
// логи»). НЕ логировать секреты.

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/** Произвольные структурные поля события (без секретов/PII там, где не нужно). */
export type LogFields = Record<string, unknown>;

export interface Logger {
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
  /** Дочерний логгер с дополнительными постоянными полями (например, conversationId). */
  child(bindings: LogFields): Logger;
}

export interface LoggerOptions {
  /** Минимальный уровень вывода. По умолчанию из LOG_LEVEL или 'info'. */
  level?: LogLevel;
  /** Поля, добавляемые к каждой записи (имя сервиса, версия и т.п.). */
  bindings?: LogFields;
  /** Куда писать (по умолчанию process.stdout.write). Для тестов можно подменить. */
  sink?: (line: string) => void;
}

const LEVEL_WEIGHT: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

function resolveDefaultLevel(): LogLevel {
  const raw = process.env['LOG_LEVEL']?.toLowerCase();
  if (raw === 'debug' || raw === 'info' || raw === 'warn' || raw === 'error') return raw;
  return 'info';
}

function serialize(value: unknown): unknown {
  if (value instanceof Error) {
    return { name: value.name, message: value.message, stack: value.stack };
  }
  return value;
}

class StructuredLogger implements Logger {
  private readonly level: LogLevel;
  private readonly bindings: LogFields;
  private readonly sink: (line: string) => void;

  constructor(options: LoggerOptions = {}) {
    this.level = options.level ?? resolveDefaultLevel();
    this.bindings = options.bindings ?? {};
    this.sink = options.sink ?? ((line) => process.stdout.write(line + '\n'));
  }

  private write(level: LogLevel, message: string, fields?: LogFields): void {
    if (LEVEL_WEIGHT[level] < LEVEL_WEIGHT[this.level]) return;
    const record: LogFields = {
      level,
      time: new Date().toISOString(),
      msg: message,
      ...this.bindings,
    };
    if (fields) {
      for (const [key, value] of Object.entries(fields)) {
        record[key] = serialize(value);
      }
    }
    try {
      this.sink(JSON.stringify(record));
    } catch {
      // Падение логгера не должно ронять бизнес-поток.
      this.sink(JSON.stringify({ level, time: record['time'], msg: message }));
    }
  }

  debug(message: string, fields?: LogFields): void {
    this.write('debug', message, fields);
  }
  info(message: string, fields?: LogFields): void {
    this.write('info', message, fields);
  }
  warn(message: string, fields?: LogFields): void {
    this.write('warn', message, fields);
  }
  error(message: string, fields?: LogFields): void {
    this.write('error', message, fields);
  }

  child(bindings: LogFields): Logger {
    return new StructuredLogger({
      level: this.level,
      bindings: { ...this.bindings, ...bindings },
      sink: this.sink,
    });
  }
}

export function createLogger(options: LoggerOptions = {}): Logger {
  return new StructuredLogger(options);
}
