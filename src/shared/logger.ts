export type LogLevel = 'INFO' | 'WARN' | 'ERROR';

export type LogFieldValue = string | number | boolean | undefined;

export type LogFields = Readonly<Record<string, LogFieldValue>>;

export type LogSink = Pick<Console, 'log' | 'warn' | 'error'>;

export interface CreateLoggerOptions {
  sink?: LogSink;
  secrets?: readonly (string | undefined)[];
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
}

export interface AppLogger {
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
  child(subScope: string): AppLogger;
  redact(text: string): string;
}

export const ENV_SECRET_KEYS = [
  'GEMINI_API_KEY',
  'DISCORD_WEBHOOK_NEWS',
  'DISCORD_WEBHOOK_GMAIL',
  'DISCORD_WEBHOOK_CONTEST',
  'GMAIL_USER',
  'GMAIL_APP_PASSWORD',
] as const;

const WEBHOOK_PATH_PATTERN = /\/api\/webhooks\/\d+\/[^/\s?#]+/gi;
const SENSITIVE_QUERY_PATTERN = /([?&](?:key|token|api_key|apikey|secret|password|sig)=)[^&\s#]+/gi;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function redactText(
  text: string,
  extraSecrets: readonly (string | undefined)[] = [],
  env: NodeJS.ProcessEnv = process.env,
): string {
  const secrets = [...ENV_SECRET_KEYS.map((key) => env[key]), ...extraSecrets];
  let result = secrets.reduce<string>((acc, secret) => {
    const trimmed = secret?.trim();
    if (!trimmed) return acc;
    // 이메일 형태(GMAIL_USER 등)는 대소문자가 달라도 동일 주소이므로 대소문자 무관하게 마스킹한다.
    if (trimmed.includes('@')) return acc.replace(new RegExp(escapeRegExp(trimmed), 'gi'), '***');
    return acc.replaceAll(trimmed, '***');
  }, text);
  result = result.replace(WEBHOOK_PATH_PATTERN, '/api/webhooks/***/***');
  result = result.replace(SENSITIVE_QUERY_PATTERN, '$1***');
  return result;
}

export function safeUrlTarget(rawUrl: string): { host?: string; path?: string } {
  const url = URL.parse(rawUrl);
  if (!url) return {};
  return {
    host: url.hostname || undefined,
    path: redactText(url.pathname),
  };
}

export function extractResponseDiagnostics(response: Response): LogFields {
  const location = response.headers.get('location')?.trim();
  const locationHost = location ? URL.parse(location)?.hostname || undefined : undefined;
  const contentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  const via = response.headers.get('via')?.trim();

  return {
    status: response.status,
    contentType: contentType || undefined,
    server: response.headers.get('server')?.trim() || undefined,
    via: via ? via.slice(0, 80) : undefined,
    xCache: response.headers.get('x-cache')?.trim() || undefined,
    wafAction: response.headers.get('x-amzn-waf-action')?.trim() || undefined,
    cfRay: response.headers.get('cf-ray')?.trim() || undefined,
    retryAfter: response.headers.get('retry-after')?.trim() || undefined,
    locationHost,
  };
}

function formatFieldValue(
  value: Exclude<LogFieldValue, undefined>,
  redact: (text: string) => string,
): string {
  if (typeof value !== 'string') return String(value);
  const cleaned = redact(value.replace(/[\r\n\t]+/g, ' ').trim());
  return /[\s="]/.test(cleaned) || cleaned === '' ? JSON.stringify(cleaned) : cleaned;
}

function formatFields(fields: LogFields | undefined, redact: (text: string) => string): string {
  if (!fields) return '';
  const parts: string[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    parts.push(`${key}=${formatFieldValue(value, redact)}`);
  }
  return parts.join(' ');
}

export const NOOP_LOGGER: AppLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => NOOP_LOGGER,
  redact: (text) => redactText(text),
};

export function createLogger(scope: string, options: CreateLoggerOptions = {}): AppLogger {
  const sink = options.sink ?? console;
  const secrets = options.secrets ?? [];
  const env = options.env ?? process.env;
  const now = options.now ?? (() => new Date());
  const redact = (text: string) => redactText(text, secrets, env);

  const emit = (level: LogLevel, event: string, fields?: LogFields): void => {
    const prefix = `[${now().toISOString()}] [${level}] [${scope}] ${event}`;
    const serialized = formatFields(fields, redact);
    const line = serialized ? `${prefix} ${serialized}` : prefix;
    if (level === 'ERROR') sink.error(line);
    else if (level === 'WARN') sink.warn(line);
    else sink.log(line);
  };

  return {
    info: (event, fields) => emit('INFO', event, fields),
    warn: (event, fields) => emit('WARN', event, fields),
    error: (event, fields) => emit('ERROR', event, fields),
    child: (subScope) => createLogger(`${scope}.${subScope}`, { sink, secrets, env, now }),
    redact,
  };
}
