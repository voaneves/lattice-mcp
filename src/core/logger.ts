export type LogLevel = 'silent' | 'error' | 'warn' | 'info' | 'debug';

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  silent: 0,
  error: 1,
  warn: 2,
  info: 3,
  debug: 4,
};

/**
 * Structured logger that ALWAYS writes to stderr so stdout remains 100% pure for MCP JSON-RPC.
 */
export class Logger {
  private level: LogLevel;
  private readonly jsonMode: boolean;

  constructor(level: LogLevel = 'info', jsonMode = false) {
    this.level = level;
    this.jsonMode = jsonMode;
  }

  setLevel(level: LogLevel): void {
    this.level = level;
  }

  error(message: string, meta?: Record<string, unknown>): void {
    this.write('error', message, meta);
  }

  warn(message: string, meta?: Record<string, unknown>): void {
    this.write('warn', message, meta);
  }

  info(message: string, meta?: Record<string, unknown>): void {
    this.write('info', message, meta);
  }

  debug(message: string, meta?: Record<string, unknown>): void {
    this.write('debug', message, meta);
  }

  private write(level: Exclude<LogLevel, 'silent'>, message: string, meta?: Record<string, unknown>): void {
    if (LEVEL_WEIGHT[level] > LEVEL_WEIGHT[this.level]) {
      return;
    }
    if (this.jsonMode) {
      const payload = JSON.stringify({
        ts: new Date().toISOString(),
        level,
        message,
        ...(meta ? { meta } : {}),
      });
      process.stderr.write(`${payload}\n`);
      return;
    }
    const suffix = meta ? ` ${JSON.stringify(meta)}` : '';
    process.stderr.write(`[lattice:${level}] ${message}${suffix}\n`);
  }
}

export const defaultLogger = new Logger('warn', false);
