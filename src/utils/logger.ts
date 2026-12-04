export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogEntry {
  timestamp: string;
  level: LogLevel;
  scope: string;
  message: string;
  data?: unknown;
}

const MAX_RING_LOGS = 300;
const logBuffer: LogEntry[] = [];

export function log(level: LogLevel, scope: string, message: string, data?: unknown): void {
  const entry: LogEntry = {
    timestamp: new Date().toISOString(),
    level,
    scope,
    message,
    data,
  };
  logBuffer.push(entry);
  if (logBuffer.length > MAX_RING_LOGS) {
    logBuffer.shift();
  }
  const prefix = `[ThreadVault:${scope}]`;
  if (level === 'error') {
    console.error(prefix, message, data ?? '');
  } else if (level === 'warn') {
    console.warn(prefix, message, data ?? '');
  } else if (level === 'info') {
    console.info(prefix, message, data ?? '');
  }
}

export function getRecentLogs(): LogEntry[] {
  return [...logBuffer];
}
