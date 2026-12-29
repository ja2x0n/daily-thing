import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';

import { stripHtmlToText } from '../shared/article.js';
import { buildGmailEmbeds, sendDiscordWebhook } from '../shared/discord.js';
import { analyzeEmailsWithGemini } from '../shared/llm.js';
import { createLogger, NOOP_LOGGER } from '../shared/logger.js';
import type { AppLogger } from '../shared/logger.js';
import { loadProfile } from '../shared/profile.js';
import {
  appendStateItems,
  getStateFilePath,
  loadState,
  pruneExpiredItems,
  saveState,
} from '../shared/state.js';
import type { BaseStateItem, EmailAttachmentMeta, RawEmailItem } from '../shared/types.js';

export const GMAIL_IMAP_HOST = 'imap.gmail.com';
export const GMAIL_IMAP_PORT = 993;
export const GMAIL_LOOKBACK_MS = 72 * 60 * 60 * 1000;
export const DEFAULT_MAX_EMAILS_PER_RUN = 50;
export const DEFAULT_EMAIL_BODY_MAX_CHARS = 1_500;
export const DEFAULT_EMAIL_SNIPPET_MAX_CHARS = 300;
export const DEFAULT_EMAIL_SENDER_MAX_CHARS = 120;
export const DEFAULT_EMAIL_SUBJECT_MAX_CHARS = 200;
export const DEFAULT_IMAP_TIMEOUT_MS = 20_000;
export const DEFAULT_GMAIL_ACCOUNT_INDEX = 0;
export const MAX_GMAIL_ATTACHMENTS = 10;

export class GmailImapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GmailImapError';
  }
}

/** IMAP SINCE는 날짜 단위이고 서버 타임존을 따르므로 하루 넓게 조회한다. */
const SINCE_MARGIN_MS = 24 * 60 * 60 * 1000;

export interface ImapClientConfig {
  host: string;
  port: number;
  secure: true;
  auth: { user: string; pass: string };
  logger: false;
  connectionTimeout: number;
  greetingTimeout: number;
  socketTimeout: number;
}

export interface ImapFetchMessage {
  uid: number;
  envelope?: { messageId?: string; date?: Date };
  internalDate?: Date | string;
  threadId?: string | number | bigint;
  source?: Buffer | Uint8Array;
}

export interface ImapMailboxClient {
  mailbox?: { uidValidity?: bigint | number } | false;
  connect(): Promise<void>;
  getMailboxLock(path: string, options: { readOnly: boolean }): Promise<{ release(): void }>;
  search(query: { seen: boolean; since: Date }, options: { uid: true }): Promise<number[] | false>;
  fetch(
    range: number[],
    query: { uid: true; envelope: true; internalDate: true; threadId: true; source: true },
    options: { uid: true },
  ): AsyncIterable<ImapFetchMessage>;
  logout(): Promise<void>;
  close(): void;
}

export interface FetchEmailsOptions {
  user: string;
  appPassword: string;
  now?: Date;
  maxItems?: number;
  lookbackMs?: number;
  accountIndex?: number | string;
  timeoutMs?: number;
  clientFactory?: (config: ImapClientConfig) => ImapMailboxClient;
  logger?: AppLogger;
}

export interface FetchEmailsResult {
  items: RawEmailItem[];
  matchedUidCount: number;
  fetchedCount: number;
  filtered72hCount: number;
  parseFailedCount: number;
}

export type GmailTriggerSource = 'schedule' | 'manual' | 'gas_realtime' | 'workflow_dispatch';

const TRIGGER_SOURCES: readonly GmailTriggerSource[] = [
  'schedule',
  'manual',
  'gas_realtime',
  'workflow_dispatch',
];

export interface RunGmailJobOptions {
  triggerSource?: string;
  profilePath?: string;
  statePath?: string;
  webhookUrl?: string;
  geminiApiKey?: string;
  geminiModel?: string;
  gmailUser?: string;
  gmailAppPassword?: string;
  maxItems?: number;
  accountIndex?: number | string;
  now?: Date;
  clientFactory?: (config: ImapClientConfig) => ImapMailboxClient;
  fetch?: typeof globalThis.fetch;
  sleep?: (ms: number) => Promise<void>;
  logger?: Pick<Console, 'log' | 'warn' | 'error'>;
}

export interface RunGmailJobResult {
  status: 'no_new_items' | 'selected_zero' | 'sent';
  matchedUidCount: number;
  fetchedCount: number;
  newCount: number;
  selectedCount: number;
  rejectedCount: number;
  sentCount: number;
  filtered72hCount: number;
  parseFailedCount: number;
}

function errorNameOf(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}

/** 허용 목록 값만 돌려줘 임의 문자열이 로그에 들어가지 않게 한다. */
export function resolveTriggerSource(
  explicit?: string,
  env: NodeJS.ProcessEnv = process.env,
): GmailTriggerSource | undefined {
  const value = explicit?.trim().toLowerCase() || env.GMAIL_TRIGGER_SOURCE?.trim().toLowerCase();
  return TRIGGER_SOURCES.find((source) => source === value);
}

export function resolveGmailAccountIndex(
  explicit?: string | number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = explicit ?? env.GMAIL_ACCOUNT_INDEX;
  const value = typeof raw === 'string' && /^[0-9]$/.test(raw.trim()) ? Number(raw.trim()) : raw;
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 9
    ? value
    : DEFAULT_GMAIL_ACCOUNT_INDEX;
}

export function buildGmailWebUrl(params: {
  threadId?: string | number | bigint;
  messageId?: string;
  accountIndex?: number | string;
}): string | undefined {
  // env 해석은 호출 경계에서 끝내므로 빈 env를 넘겨 순수 함수로 둔다.
  const base = `https://mail.google.com/mail/u/${resolveGmailAccountIndex(params.accountIndex, {})}`;
  const raw = params.threadId;
  let threadId: bigint | undefined;
  if (typeof raw === 'bigint') threadId = raw;
  else if (typeof raw === 'number') {
    if (Number.isSafeInteger(raw)) threadId = BigInt(raw);
  } else if (raw !== undefined && /^\d+$/.test(raw.trim())) threadId = BigInt(raw.trim());
  // IMAP X-GM-THRID는 10진수지만 Gmail 웹 URL은 16진수를 쓴다.
  if (threadId !== undefined && threadId > 0n) return `${base}/#all/${threadId.toString(16)}`;
  const cleanId = params.messageId
    ?.trim()
    .replace(/^<+|>+$/g, '')
    .trim();
  return cleanId ? `${base}/#search/${encodeURIComponent(`rfc822msgid:${cleanId}`)}` : undefined;
}

export function normalizeGmailMessageId(
  messageId?: string,
  fallback?: { uidValidity?: bigint | number; uid?: number; seed?: string },
): string {
  let key = messageId
    ?.trim()
    .toLowerCase()
    .replace(/^<+|>+$/g, '')
    .trim();
  if (!key) {
    key =
      fallback?.uidValidity !== undefined && fallback.uid !== undefined
        ? `uid:${fallback.uidValidity}:${fallback.uid}`
        : fallback?.seed?.trim();
  }
  if (!key) throw new Error('메일 항목 ID가 비어 있습니다.');
  return `gmail:sha256:${createHash('sha256').update(key).digest('hex').slice(0, 24)}`;
}

function truncate(value: string, maxChars: number): string {
  // 코드 포인트 단위로 잘라 서로게이트 쌍이 깨지지 않게 한다.
  return Array.from(value).slice(0, maxChars).join('');
}

function singleLine(value: string | undefined): string {
  return value?.replace(/[\r\n]+/g, ' ').trim() ?? '';
}

export function extractEmailAttachments(
  parsedAttachments: ReadonlyArray<{
    contentDisposition?: string;
    cid?: string;
    related?: boolean;
    filename?: string;
    size?: number;
    contentType?: string;
  }>,
): EmailAttachmentMeta[] {
  return (
    parsedAttachments
      // 본문에 박힌 서명 이미지는 첨부파일로 보지 않는다.
      .filter((att) => {
        const disposition = att.contentDisposition?.toLowerCase();
        return !(
          (disposition === 'inline' && Boolean(att.cid || att.related === true)) ||
          (disposition !== 'attachment' && att.related === true)
        );
      })
      .slice(0, MAX_GMAIL_ATTACHMENTS)
      .map((att) => ({
        filename: truncate(singleLine(att.filename) || '첨부파일', 80),
        ...(typeof att.size === 'number' && Number.isFinite(att.size) && att.size >= 0
          ? { sizeBytes: Math.floor(att.size) }
          : {}),
        ...(singleLine(att.contentType) ? { contentType: singleLine(att.contentType) } : {}),
      }))
  );
}

async function toEmailItem(
  message: ImapFetchMessage & { source: Buffer | Uint8Array },
  uidValidity: bigint | number | undefined,
  accountIndex: number,
): Promise<{ item: Omit<RawEmailItem, 'receivedAt'>; date: Date | string | undefined }> {
  // HTML 전용 메일은 직접 stripHtmlToText를 거치도록 mailparser 자동 변환을 끈다.
  const parsed = await simpleParser(Buffer.from(message.source), {
    skipHtmlToText: true,
    skipImageLinks: true,
    skipTextToHtml: true,
  });
  const body =
    parsed.text?.trim() || (typeof parsed.html === 'string' ? stripHtmlToText(parsed.html) : '');
  const senderDisplay = truncate(
    singleLine(parsed.from?.text) || '알 수 없음',
    DEFAULT_EMAIL_SENDER_MAX_CHARS,
  );
  const subject = truncate(
    singleLine(parsed.subject) || '(제목 없음)',
    DEFAULT_EMAIL_SUBJECT_MAX_CHARS,
  );
  const date = message.internalDate ?? parsed.date ?? message.envelope?.date;
  const messageId = parsed.messageId?.trim() || message.envelope?.messageId?.trim();
  const webUrl = buildGmailWebUrl({ threadId: message.threadId, messageId, accountIndex });
  const attachments = extractEmailAttachments(parsed.attachments);
  return {
    date,
    item: {
      id: normalizeGmailMessageId(messageId, {
        uidValidity,
        uid: message.uid,
        seed: `${String(date)}:${senderDisplay}:${subject}`,
      }),
      senderDisplay,
      subject,
      snippet: truncate(body.replace(/\s+/g, ' ').trim(), DEFAULT_EMAIL_SNIPPET_MAX_CHARS),
      bodyText: truncate(body, DEFAULT_EMAIL_BODY_MAX_CHARS),
      ...(webUrl && { webUrl }),
      ...(attachments.length > 0 && { attachments }),
    },
  };
}

function createImapClient(config: ImapClientConfig, logger: AppLogger): ImapMailboxClient {
  const client = new ImapFlow(config);
  // 리스너가 없으면 소켓 오류가 uncaughtException이 되어 원문이 그대로 출력된다.
  client.on('error', (error: unknown) => {
    logger.warn('imap.socket.error', { errorName: errorNameOf(error) });
  });
  return client as unknown as ImapMailboxClient;
}

/** 로그에는 허용 필드(건수·연결 대상·errorName·durationMs)만 남기고 메일 원문은 절대 넣지 않는다. */
export async function fetchUnreadRecentEmails(
  options: FetchEmailsOptions,
): Promise<FetchEmailsResult> {
  const logger = options.logger ?? NOOP_LOGGER;
  const now = options.now ?? new Date();
  const lookbackMs = options.lookbackMs ?? GMAIL_LOOKBACK_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_IMAP_TIMEOUT_MS;
  const config: ImapClientConfig = {
    host: GMAIL_IMAP_HOST,
    port: GMAIL_IMAP_PORT,
    secure: true,
    auth: { user: options.user, pass: options.appPassword },
    logger: false,
    connectionTimeout: timeoutMs,
    greetingTimeout: timeoutMs,
    socketTimeout: timeoutMs,
  };
  const accountIndex = resolveGmailAccountIndex(options.accountIndex);
  const client = options.clientFactory?.(config) ?? createImapClient(config, logger);

  const startedAt = Date.now();
  const result: FetchEmailsResult = {
    items: [],
    matchedUidCount: 0,
    fetchedCount: 0,
    filtered72hCount: 0,
    parseFailedCount: 0,
  };
  let parseErrorName: string | undefined;
  let lock: { release(): void } | undefined;

  logger.info('imap.connect', {
    host: GMAIL_IMAP_HOST,
    port: GMAIL_IMAP_PORT,
    mailbox: 'INBOX',
    readOnly: true,
    lookbackHours: lookbackMs / (60 * 60 * 1000),
  });
  try {
    await client.connect();
    lock = await client.getMailboxLock('INBOX', { readOnly: true });
    logger.info('imap.open', {
      mailbox: 'INBOX',
      readOnly: true,
      durationMs: Date.now() - startedAt,
    });

    const since = new Date(now.getTime() - (lookbackMs + SINCE_MARGIN_MS));
    const matched = await client.search({ seen: false, since }, { uid: true });
    // imapflow는 검색 실패를 예외 대신 false로 알린다. 0건으로 처리하면 실패가 숨는다.
    if (!matched) throw new GmailImapError('IMAP 메일 검색에 실패했습니다.');
    result.matchedUidCount = matched.length;
    logger.info('imap.search', {
      matchedUidCount: matched.length,
      durationMs: Date.now() - startedAt,
    });

    const maxItems = Math.max(0, Math.floor(options.maxItems ?? DEFAULT_MAX_EMAILS_PER_RUN));
    const selectedUids = matched.toSorted((a, b) => b - a).slice(0, maxItems);
    if (selectedUids.length > 0) {
      const uidValidity = client.mailbox ? client.mailbox.uidValidity : undefined;
      for await (const message of client.fetch(
        selectedUids,
        { uid: true, envelope: true, internalDate: true, threadId: true, source: true },
        { uid: true },
      )) {
        result.fetchedCount += 1;
        const { source } = message;
        if (!source) {
          result.parseFailedCount += 1;
          parseErrorName = 'MissingSource';
          continue;
        }
        try {
          const { item, date } = await toEmailItem(
            { ...message, source },
            uidValidity,
            accountIndex,
          );
          const receivedMs = date === undefined ? NaN : new Date(date).getTime();
          if (Number.isNaN(receivedMs) || now.getTime() - receivedMs > lookbackMs) {
            result.filtered72hCount += 1;
            continue;
          }
          result.items.push({ ...item, receivedAt: new Date(receivedMs).toISOString() });
        } catch (error) {
          // 예외 메시지에 메일 원문이 섞일 수 있어 이름만 남긴다.
          result.parseFailedCount += 1;
          parseErrorName = errorNameOf(error);
        }
      }
    }

    if (result.parseFailedCount > 0) {
      logger.warn('imap.parse.failed', {
        parseFailedCount: result.parseFailedCount,
        errorName: parseErrorName,
      });
    }
    logger.info('imap.done', {
      matchedUidCount: result.matchedUidCount,
      fetchedCount: result.fetchedCount,
      filtered72hCount: result.filtered72hCount,
      parseFailedCount: result.parseFailedCount,
      durationMs: Date.now() - startedAt,
    });
    return result;
  } catch (error) {
    logger.error('imap.error', {
      errorName: errorNameOf(error),
      durationMs: Date.now() - startedAt,
    });
    // 원본 imapflow 오류 메시지에 메일 원문이나 인증 응답이 섞이지 않도록 안전 오류로 감싼다.
    throw error instanceof GmailImapError
      ? error
      : new GmailImapError('IMAP 메일 조회에 실패했습니다.');
  } finally {
    try {
      lock?.release();
    } catch {
      // release 실패가 logout/close 정리를 막지 않게 한다.
    }
    await client.logout().catch(() => client.close());
  }
}

export async function runGmailJob(options?: RunGmailJobOptions): Promise<RunGmailJobResult> {
  const gmailUser = options?.gmailUser?.trim() || process.env.GMAIL_USER?.trim();
  const gmailAppPassword =
    options?.gmailAppPassword?.trim() || process.env.GMAIL_APP_PASSWORD?.trim();
  const webhookUrl = options?.webhookUrl?.trim() || process.env.DISCORD_WEBHOOK_GMAIL?.trim();
  const log = createLogger('gmail', {
    sink: options?.logger ?? console,
    secrets: [gmailUser, gmailAppPassword, webhookUrl, options?.geminiApiKey],
  });
  const startedAt = Date.now();
  const now = options?.now ?? new Date();
  const statePath = options?.statePath ?? getStateFilePath('gmail');

  const triggerSource = resolveTriggerSource(options?.triggerSource);
  log.info('job.start', {
    stateFile: basename(statePath),
    ...(triggerSource && { triggerSource }),
  });

  try {
    const profile = await loadProfile(options?.profilePath, { logger: log.child('profile') });
    const stateLogger = log.child('state');
    let state = await loadState<BaseStateItem>(statePath, { logger: stateLogger });

    if (!gmailUser || !gmailAppPassword) {
      throw new Error('GMAIL_USER 또는 GMAIL_APP_PASSWORD가 설정되지 않았습니다.');
    }

    const { items, ...counts } = await fetchUnreadRecentEmails({
      user: gmailUser,
      appPassword: gmailAppPassword,
      now,
      maxItems: options?.maxItems,
      accountIndex: options?.accountIndex,
      clientFactory: options?.clientFactory,
      logger: log.child('imap'),
    });
    // 같은 Message-ID가 받은편지함에 두 번 있어도 한 번만 판단한다.
    const newItems = [...new Map(items.map((item) => [item.id, item])).values()].filter(
      (item) => !(item.id in state.items),
    );

    const finish = (
      status: RunGmailJobResult['status'],
      selectedCount: number,
      rejectedCount: number,
      sentCount: number,
    ): RunGmailJobResult => {
      const result = {
        status,
        ...counts,
        newCount: newItems.length,
        selectedCount,
        rejectedCount,
        sentCount,
      };
      log.info('job.end', { ...result, durationMs: Date.now() - startedAt });
      return result;
    };

    if (newItems.length === 0) return finish('no_new_items', 0, 0, 0);

    // 전송할 곳이 없으면 유료 LLM을 호출하지 않는다.
    if (!webhookUrl) throw new Error('DISCORD_WEBHOOK_GMAIL이 설정되지 않았습니다.');

    const { selected, rejectedIds } = await analyzeEmailsWithGemini(newItems, profile, {
      apiKey: options?.geminiApiKey,
      model: options?.geminiModel,
      fetch: options?.fetch,
      sleep: options?.sleep,
      logger: log.child('llm'),
    });

    let sentCount = 0;
    if (selected.length > 0) {
      const sent = await sendDiscordWebhook(webhookUrl, buildGmailEmbeds(selected, { now }), {
        sleep: options?.sleep,
        fetch: options?.fetch,
        logger: log.child('discord'),
        onBatchSuccess: async (batchItemIds) => {
          state = appendStateItems(state, batchItemIds, 'selected', now);
          await saveState(statePath, state, { logger: stateLogger });
        },
      });
      sentCount = sent.sentItemIds.length;
    }

    state = appendStateItems(state, rejectedIds, 'rejected', now);
    state = pruneExpiredItems('gmail', state, now, { logger: stateLogger });
    await saveState(statePath, state, { logger: stateLogger });

    return finish(
      selected.length > 0 ? 'sent' : 'selected_zero',
      selected.length,
      rejectedIds.length,
      sentCount,
    );
  } catch (error) {
    // 예외 메시지에 메일 원문이 섞일 위험을 막기 위해 허용 필드(errorName, durationMs)만 기록한다.
    log.error('job.error', {
      durationMs: Date.now() - startedAt,
      errorName: errorNameOf(error),
    });
    throw error;
  }
}

function isThisModule(path: string): boolean {
  return pathToFileURL(path).href === import.meta.url;
}

/** import.meta.url은 실제 경로이므로 심볼릭 링크로 실행한 경우도 비교한다. */
function isEntryPoint(entry: string | undefined): boolean {
  if (!entry) return false;
  if (isThisModule(resolve(entry))) return true;
  try {
    return isThisModule(realpathSync(entry));
  } catch {
    return false;
  }
}

if (isEntryPoint(process.argv[1])) {
  const cliLog = createLogger('gmail.cli');
  runGmailJob().then(
    ({ status }) => cliLog.info('cli.done', { status }),
    (error: unknown) => {
      cliLog.error('cli.failed', {
        errorName: errorNameOf(error),
      });
      process.exitCode = 1;
    },
  );
}
