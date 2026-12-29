import { realpathSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import * as cheerio from 'cheerio';

import { isSafePublicHttpUrl } from '../shared/article.js';
import { buildContestEmbeds, sendDiscordWebhook } from '../shared/discord.js';
import { analyzeContestsWithGemini } from '../shared/llm.js';
import {
  createLogger,
  extractResponseDiagnostics,
  NOOP_LOGGER,
  safeUrlTarget,
} from '../shared/logger.js';
import type { AppLogger, LogFields } from '../shared/logger.js';
import { loadProfile } from '../shared/profile.js';
import {
  appendStateItems,
  getStateFilePath,
  loadState,
  pruneExpiredItems,
  saveState,
} from '../shared/state.js';
import type { ContestSourceId, ContestStateItem, RawContestItem } from '../shared/types.js';

export const WEVITY_LIST_URLS = [
  'https://www.wevity.com/?c=find&s=1&gub=1&cidx=20',
  'https://www.wevity.com/?c=find&s=1&gub=1&cidx=21',
] as const;
export const DACON_API_URL =
  'https://app.dacon.io/api/v1/competition/list?offset=0&range=30&category=all';
export const DEFAULT_CONTEST_TIMEOUT_MS = 15_000;
export const DEFAULT_MAX_DETAIL_FETCHES = 20;
export const DEFAULT_DETAIL_CONCURRENCY = 3;
export const DEFAULT_MAX_DETAIL_BYTES = 512 * 1024;
export const DEFAULT_MAX_LIST_BYTES = 1024 * 1024;
export const MAX_CONTEST_REDIRECTS = 3;
export const ALLOWED_DETAIL_HOSTS: Partial<Record<ContestSourceId, RegExp>> = {
  wevity: /^www\.wevity\.com$/,
};

const DACON_API_HOST = /^app\.dacon\.io$/;
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const DETAIL_CONTENT_TYPES = ['text/html', 'application/xhtml+xml', 'text/plain'];
const DAY_MS = 24 * 60 * 60 * 1000;
const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

export interface WevityDetailInfo {
  eligibility?: string;
  deadline?: string;
  organizer?: string;
  prize?: string;
  posterUrl?: string;
}

export interface EnrichWevityDetailsOptions {
  now?: Date;
  maxFetches?: number;
  concurrency?: number;
  timeoutMs?: number;
  maxBytes?: number;
  fetch?: typeof globalThis.fetch;
  logger?: AppLogger;
}

export interface CollectContestsOptions {
  now?: Date;
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
  logger?: AppLogger;
}

export interface CollectContestsResult {
  items: RawContestItem[];
  rawCount: number;
  filteredClosedCount: number;
  failedSourceCount: number;
}

export interface RunContestJobOptions {
  profilePath?: string;
  statePath?: string;
  webhookUrl?: string;
  geminiApiKey?: string;
  geminiModel?: string;
  maxDetailFetches?: number;
  detailConcurrency?: number;
  timeoutMs?: number;
  now?: Date;
  fetch?: typeof globalThis.fetch;
  sleep?: (ms: number) => Promise<void>;
  logger?: Pick<Console, 'log' | 'warn' | 'error'>;
}

export interface RunContestJobResult {
  status: 'no_new_items' | 'selected_zero' | 'sent';
  collectedCount: number;
  newCount: number;
  selectedCount: number;
  rejectedCount: number;
  sentCount: number;
  filteredClosedCount: number;
  failedSourceCount: number;
}

interface ParsedList {
  items: RawContestItem[];
  rawCount: number;
  filteredClosedCount: number;
}

function errorNameOf(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const normalizeText = (text: string) => text.replace(/\s+/g, ' ').trim();

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 2026-02-31처럼 다음 달로 넘어가는 날짜는 무효로 본다. */
function isCalendarDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const day = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().startsWith(date);
}

export function computeDaysRemaining(deadline: string | undefined, now: Date): number | undefined {
  if (!deadline || !isCalendarDate(deadline)) return undefined;
  const today = new Date(now.getTime() + KST_OFFSET_MS).toISOString().slice(0, 10);
  return (Date.parse(`${deadline}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / DAY_MS;
}

export function normalizeContestId(source: ContestSourceId, rawLink: string): string {
  const url = URL.parse(rawLink);
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
    throw new Error('http/https 대회 링크가 아닙니다.');
  }
  const host = url.hostname.toLowerCase().replace(/\.+$/, '');
  const sourceHost = source === 'wevity' ? /(^|\.)wevity\.com$/ : /(^|\.)dacon\.io$/;
  if (!sourceHost.test(host)) throw new Error('허용되지 않은 대회 링크 호스트입니다.');
  if (source === 'wevity') {
    const ix = url.searchParams.get('ix') ?? '';
    if (!/^\d+$/.test(ix)) throw new Error('위비티 링크에 ix가 없습니다.');
    return `wevity:https://www.wevity.com/?c=find&gbn=view&ix=${ix}`;
  }
  const cptId = /^\/competitions\/official\/(\d+)(?:\/|$)/.exec(url.pathname)?.[1];
  if (!cptId) throw new Error('데이콘 링크에 cpt_id가 없습니다.');
  return `dacon:https://dacon.io/competitions/official/${cptId}/overview/description`;
}

function parseWevityListHtmlWithStats(html: string): ParsedList {
  const $ = cheerio.load(html);
  const result: ParsedList = { items: [], rawCount: 0, filteredClosedCount: 0 };
  for (const element of $('ul.list > li').toArray()) {
    const row = $(element);
    const anchor = row.find('.tit a').first();
    if (anchor.length === 0) continue;
    result.rawCount += 1;

    // '마감임박'은 접수 중이므로 제외하지 않는다.
    const dayText = normalizeText(row.find('.day').text());
    const isClosed =
      /D\+\d+/i.test(dayText) ||
      /(?:^|[\s/·|-]|접수|모집|조기)마감(?!임박)(?:$|[\s/·|-]|종료)/.test(dayText);
    if (isClosed) {
      result.filteredClosedCount += 1;
      continue;
    }

    const titleNode = anchor.clone();
    titleNode.find('.stat').remove();
    const title = normalizeText(titleNode.text());
    const href = URL.parse(anchor.attr('href') ?? '', 'https://www.wevity.com/');
    if (!title || !href) continue;
    let id: string;
    try {
      id = normalizeContestId('wevity', href.href);
    } catch {
      continue;
    }

    const categoryText = normalizeText(row.find('.sub-tit').text()).replace(/분야\s*:\s*/, '');
    const organizer = normalizeText(row.find('.organ').text());
    const days = /D-(\d+)/i.exec(dayText)?.[1];
    const daysRemaining = days ? Number(days) : /D-day/i.test(dayText) ? 0 : undefined;
    result.items.push({
      id,
      source: 'wevity',
      sourceName: '위비티',
      title,
      link: id.slice('wevity:'.length),
      ...(categoryText && { categoryText }),
      ...(organizer && { organizer }),
      ...(daysRemaining !== undefined && { daysRemaining }),
    });
  }
  return result;
}

export function parseWevityListHtml(html: string): RawContestItem[] {
  return parseWevityListHtmlWithStats(html).items;
}

export function parseWevityDetailHtml(html: string): WevityDetailInfo {
  const $ = cheerio.load(html);
  const info: WevityDetailInfo = {};
  for (const element of $('ul.cd-info-list > li').toArray()) {
    const row = $(element).clone();
    const label = row.find('.tit').text().replace(/\s+/g, '');
    row.find('.tit').remove();
    const value = normalizeText(row.text());
    if (!value) continue;
    if (label === '응모대상') info.eligibility = value;
    else if (label === '주최/주관') info.organizer = value;
    else if (label === '총상금') info.prize = value;
    else if (label === '접수기간') {
      const dates = value.match(/\d{4}-\d{2}-\d{2}/g);
      const deadline = dates?.at(-1);
      if (deadline && isCalendarDate(deadline)) info.deadline = deadline;
    }
  }
  const candidates = [
    ...$('meta[property="og:image"]')
      .toArray()
      .map((meta) => $(meta).attr('content')),
    ...$('.thumb img')
      .toArray()
      .map((img) => $(img).attr('src')),
  ];
  for (const candidate of candidates) {
    const raw = candidate?.trim();
    if (!raw) continue;
    const poster = URL.parse(raw, 'https://www.wevity.com/');
    if (
      poster &&
      !poster.pathname.toLowerCase().includes('images/btn_') &&
      isSafePublicHttpUrl(poster.href)
    ) {
      info.posterUrl = poster.href;
      break;
    }
  }
  return info;
}

/** 상한을 넘으면 읽기를 취소하고 undefined를 반환한다. */
async function readLimited(res: Response, maxBytes: number): Promise<string | undefined> {
  if (!res.body) {
    const buffer = await res.arrayBuffer();
    return buffer.byteLength > maxBytes ? undefined : new TextDecoder().decode(buffer);
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

interface GuardedFetchOptions {
  event: 'source' | 'detail';
  source: ContestSourceId;
  allowedHost: RegExp;
  timeoutMs: number;
  maxBytes: number;
  contentTypes?: readonly string[];
  fetch: typeof globalThis.fetch;
  logger: AppLogger;
  logFields?: LogFields;
}

/** 리다이렉트를 포함한 모든 요청 주소를 요청 전에 검사한다. 실패는 예외로 알린다. */
async function fetchGuardedText(startUrl: string, options: GuardedFetchOptions): Promise<string> {
  const { event, source, allowedHost, maxBytes, contentTypes, logger, logFields } = options;
  // 타임아웃은 리다이렉트와 본문 읽기 전체에 한 번만 적용한다.
  const signal = AbortSignal.timeout(options.timeoutMs);
  let url = startUrl;
  let res: Response;
  for (let hop = 0; ; hop += 1) {
    const parsed = URL.parse(url);
    const host = parsed?.hostname.toLowerCase().replace(/\.+$/, '') ?? '';
    const safe =
      parsed !== null &&
      parsed.protocol === 'https:' &&
      parsed.port === '' &&
      isSafePublicHttpUrl(url) &&
      allowedHost.test(host);
    if (!safe) {
      throw new Error('unsafe_url');
    }
    const startedAt = Date.now();
    logger.info(`${event}.request`, { source, ...logFields, hop, ...safeUrlTarget(url) });
    res = await options.fetch(url, {
      signal,
      redirect: 'manual',
      headers: { 'User-Agent': 'daily-thing/0.1' },
    });
    const fields = {
      source,
      ...logFields,
      hop,
      durationMs: Date.now() - startedAt,
      ...extractResponseDiagnostics(res),
    };
    if (res.ok || REDIRECT_STATUSES.has(res.status)) logger.info(`${event}.response`, fields);
    else logger.warn(`${event}.response`, fields);

    if (!REDIRECT_STATUSES.has(res.status)) break;
    await res.body?.cancel();
    const location = res.headers.get('location');
    const next = location ? URL.parse(location, url) : null;
    if (!next) throw new Error('invalid_redirect');
    if (hop >= MAX_CONTEST_REDIRECTS) throw new Error('too_many_redirects');
    url = next.href;
  }

  const type = res.headers.get('content-type')?.split(';')[0]!.trim().toLowerCase();
  const rejected =
    res.status !== 200
      ? `http_status_${res.status}`
      : contentTypes && type && !contentTypes.includes(type)
        ? 'unsupported_content_type'
        : Number(res.headers.get('content-length')) > maxBytes
          ? 'content_length_limit'
          : undefined;
  if (rejected) {
    await res.body?.cancel();
    throw new Error(rejected);
  }
  const text = await readLimited(res, maxBytes);
  if (text === undefined) throw new Error('stream_size_limit');
  return text;
}

export async function enrichWevityDetails(
  items: readonly RawContestItem[],
  options: EnrichWevityDetailsOptions = {},
): Promise<RawContestItem[]> {
  const logger = options.logger ?? NOOP_LOGGER;
  const now = options.now ?? new Date();
  const startedAt = Date.now();
  const result = [...items];
  const targets = items
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => item.source === 'wevity')
    .slice(0, Math.max(0, options.maxFetches ?? DEFAULT_MAX_DETAIL_FETCHES));
  let enrichedCount = 0;
  let failedCount = 0;

  const queue = targets.values();
  const worker = async (): Promise<void> => {
    // 모든 worker가 같은 iterator를 나눠 소비한다.
    for (const { item, index } of queue) {
      const itemStartedAt = Date.now();
      const contestIx = URL.parse(item.link)?.searchParams.get('ix') ?? undefined;
      try {
        const html = await fetchGuardedText(item.link, {
          event: 'detail',
          source: item.source,
          allowedHost: ALLOWED_DETAIL_HOSTS.wevity!,
          timeoutMs: options.timeoutMs ?? DEFAULT_CONTEST_TIMEOUT_MS,
          maxBytes: options.maxBytes ?? DEFAULT_MAX_DETAIL_BYTES,
          contentTypes: DETAIL_CONTENT_TYPES,
          fetch: options.fetch ?? globalThis.fetch,
          logger,
          logFields: { contestIx },
        });
        const info = parseWevityDetailHtml(html);
        // 포스터만 있는 페이지(오류·안내 화면 등)는 상세 추출 실패로 본다.
        if (Object.keys(info).every((key) => key === 'posterUrl')) throw new Error('empty_detail');
        const daysRemaining = computeDaysRemaining(info.deadline, now);
        result[index] = {
          ...item,
          ...info,
          ...(daysRemaining !== undefined && { daysRemaining }),
        };
        enrichedCount += 1;
      } catch (error) {
        failedCount += 1;
        logger.warn('detail.error', {
          source: item.source,
          contestIx,
          durationMs: Date.now() - itemStartedAt,
          errorName: errorNameOf(error),
          reason: reasonOf(error),
        });
      }
    }
  };
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? DEFAULT_DETAIL_CONCURRENCY));
  await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, worker));

  logger.info('detail.summary', {
    enrichedCount,
    failedCount,
    durationMs: Date.now() - startedAt,
  });
  return result;
}

/** 오프셋이 없으면 KST로 해석한다. 형식이나 달력상 날짜가 틀리면 NaN. */
function parseDaconEnd(value: string): number {
  const match =
    /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}:?\d{2})?)?$/i.exec(
      value,
    );
  if (!match) return NaN;
  const [, date, time = '23:59:59', offset = '+09:00'] = match;
  return isCalendarDate(date!) ? Date.parse(`${date}T${time}${offset}`) : NaN;
}

const nonEmptyString = (value: unknown) => (typeof value === 'string' ? normalizeText(value) : '');

function parseDaconListJsonWithStats(raw: unknown, now: Date): ParsedList {
  if (!isPlainObject(raw) || !Array.isArray(raw.data)) {
    throw new Error('데이콘 응답에 data 배열이 없습니다.');
  }
  const result: ParsedList = { items: [], rawCount: raw.data.length, filteredClosedCount: 0 };
  for (const entry of raw.data as unknown[]) {
    if (!isPlainObject(entry)) continue;
    // 종료 대회도 on_going: 1로 내려오므로 practice와 period_end만 믿는다.
    const periodEnd = nonEmptyString(entry.period_end);
    const endMs = parseDaconEnd(periodEnd);
    if (entry.practice !== 0 || !(endMs > now.getTime())) {
      result.filteredClosedCount += 1;
      continue;
    }
    const cptId = String(entry.cpt_id);
    const title = nonEmptyString(entry.name);
    if (!/^\d+$/.test(cptId) || !title) continue;

    const link = `https://dacon.io/competitions/official/${cptId}/overview/description`;
    const deadline = new Date(endMs + KST_OFFSET_MS).toISOString().slice(0, 10);
    const daysRemaining = computeDaysRemaining(deadline, now);
    const categoryText = nonEmptyString(entry.keyword);
    const prize = nonEmptyString(entry.prize_info);
    const organizer = nonEmptyString(entry.sponsor);
    const normalizedLogo =
      typeof entry.logo_cpt === 'string' ? entry.logo_cpt.trim().toLowerCase() : entry.logo_cpt;
    const hasLogo = Boolean(normalizedLogo) && normalizedLogo !== '0' && normalizedLogo !== 'false';
    const posterCandidate = `https://dacon.s3.ap-northeast-2.amazonaws.com/competition/${cptId}/logo_cpt.jpeg`;
    result.items.push({
      id: normalizeContestId('dacon', link),
      source: 'dacon',
      sourceName: '데이콘',
      title,
      link,
      deadline,
      ...(daysRemaining !== undefined && { daysRemaining }),
      ...(categoryText && { categoryText }),
      ...(prize && { prize }),
      ...(organizer && { organizer }),
      ...(hasLogo && isSafePublicHttpUrl(posterCandidate) && { posterUrl: posterCandidate }),
    });
  }
  return result;
}

export function parseDaconListJson(raw: unknown, now: Date = new Date()): RawContestItem[] {
  return parseDaconListJsonWithStats(raw, now).items;
}

export async function collectContestItems(
  options: CollectContestsOptions = {},
): Promise<CollectContestsResult> {
  const logger = options.logger ?? NOOP_LOGGER;
  const now = options.now ?? new Date();
  const sources = [
    ...WEVITY_LIST_URLS.map((url) => ({
      url,
      source: 'wevity' as const,
      sourceLabel: `wevity:cidx=${new URL(url).searchParams.get('cidx')}`,
      allowedHost: ALLOWED_DETAIL_HOSTS.wevity!,
      contentTypes: DETAIL_CONTENT_TYPES,
      parse: parseWevityListHtmlWithStats,
    })),
    {
      url: DACON_API_URL,
      source: 'dacon' as const,
      sourceLabel: 'dacon',
      allowedHost: DACON_API_HOST,
      contentTypes: ['application/json'],
      parse: (text: string) => {
        let raw: unknown;
        try {
          raw = JSON.parse(text);
        } catch {
          // SyntaxError 메시지에는 응답 원문 일부가 담긴다.
          throw new Error('invalid_json');
        }
        return parseDaconListJsonWithStats(raw, now);
      },
    },
  ];

  const settled = await Promise.allSettled(
    sources.map(async ({ url, source, sourceLabel, allowedHost, contentTypes, parse }) => {
      const startedAt = Date.now();
      try {
        const text = await fetchGuardedText(url, {
          event: 'source',
          source,
          allowedHost,
          timeoutMs: options.timeoutMs ?? DEFAULT_CONTEST_TIMEOUT_MS,
          maxBytes: DEFAULT_MAX_LIST_BYTES,
          contentTypes,
          fetch: options.fetch ?? globalThis.fetch,
          logger,
          logFields: { sourceLabel },
        });
        const parsed = parse(text);
        logger.info('source.parsed', {
          source,
          sourceLabel,
          durationMs: Date.now() - startedAt,
          rawCount: parsed.rawCount,
          acceptedCount: parsed.items.length,
          filteredClosedCount: parsed.filteredClosedCount,
        });
        return parsed;
      } catch (error) {
        logger.error('source.error', {
          source,
          sourceLabel,
          durationMs: Date.now() - startedAt,
          ...safeUrlTarget(url),
          errorName: errorNameOf(error),
          reason: reasonOf(error),
        });
        throw error;
      }
    }),
  );

  const succeeded = settled.flatMap((result) =>
    result.status === 'fulfilled' ? [result.value] : [],
  );
  if (succeeded.length === 0) throw new Error('모든 대회 소스 수집에 실패했습니다.');

  const byId = new Map<string, RawContestItem>();
  for (const item of succeeded.flatMap((parsed) => parsed.items)) {
    if (!byId.has(item.id)) byId.set(item.id, item);
  }
  return {
    items: [...byId.values()],
    rawCount: succeeded.reduce((sum, parsed) => sum + parsed.rawCount, 0),
    filteredClosedCount: succeeded.reduce((sum, parsed) => sum + parsed.filteredClosedCount, 0),
    failedSourceCount: settled.length - succeeded.length,
  };
}

export async function runContestJob(options?: RunContestJobOptions): Promise<RunContestJobResult> {
  const webhookUrl = options?.webhookUrl?.trim() || process.env.DISCORD_WEBHOOK_CONTEST?.trim();
  const log = createLogger('contest', {
    sink: options?.logger ?? console,
    secrets: [webhookUrl, options?.geminiApiKey],
  });
  const startedAt = Date.now();
  const now = options?.now ?? new Date();
  const statePath = options?.statePath ?? getStateFilePath('contest');

  log.info('job.start', { stateFile: basename(statePath) });

  try {
    const profile = await loadProfile(options?.profilePath, { logger: log.child('profile') });
    const stateLogger = log.child('state');
    let state = await loadState<ContestStateItem>(statePath, { logger: stateLogger });

    const collectStartedAt = Date.now();
    const { items, ...counts } = await collectContestItems({
      now,
      timeoutMs: options?.timeoutMs,
      fetch: options?.fetch,
      logger: log.child('source'),
    });
    log.info('collect.done', {
      itemCount: items.length,
      ...counts,
      durationMs: Date.now() - collectStartedAt,
    });
    const newItems = items.filter((item) => !Object.hasOwn(state.items, item.id));

    let activeCount = newItems.length;
    let closedAfterDetailCount = 0;

    const finish = (
      status: RunContestJobResult['status'],
      selectedCount: number,
      rejectedCount: number,
      sentCount: number,
    ): RunContestJobResult => {
      const result = {
        status,
        collectedCount: items.length,
        newCount: activeCount,
        selectedCount,
        rejectedCount,
        sentCount,
        filteredClosedCount: counts.filteredClosedCount + closedAfterDetailCount,
        failedSourceCount: counts.failedSourceCount,
      };
      log.info('job.end', { ...result, durationMs: Date.now() - startedAt });
      return result;
    };

    if (newItems.length === 0) return finish('no_new_items', 0, 0, 0);

    // 전송할 곳이 없으면 상세 수집과 유료 LLM 호출을 하지 않는다.
    if (!webhookUrl) throw new Error('DISCORD_WEBHOOK_CONTEST가 설정되지 않았습니다.');

    const enrichedItems = await enrichWevityDetails(newItems, {
      now,
      maxFetches: options?.maxDetailFetches,
      concurrency: options?.detailConcurrency,
      timeoutMs: options?.timeoutMs,
      fetch: options?.fetch,
      logger: log.child('source'),
    });

    const activeItems = enrichedItems.filter(
      (item) => item.daysRemaining === undefined || item.daysRemaining >= 0,
    );
    activeCount = activeItems.length;
    closedAfterDetailCount = enrichedItems.length - activeItems.length;
    if (closedAfterDetailCount > 0) {
      log.info('detail.filtered_closed', { closedAfterDetailCount, activeCount });
    }
    if (activeItems.length === 0) return finish('no_new_items', 0, 0, 0);

    const deadlineMetaById = Object.fromEntries(
      activeItems.flatMap((item) =>
        item.deadline ? [[item.id, { deadline: item.deadline }]] : [],
      ),
    );
    const { selected, rejectedIds } = await analyzeContestsWithGemini(activeItems, profile, {
      apiKey: options?.geminiApiKey,
      model: options?.geminiModel,
      fetch: options?.fetch,
      sleep: options?.sleep,
      now,
      logger: log.child('llm'),
    });

    let sentCount = 0;
    if (selected.length > 0) {
      const sent = await sendDiscordWebhook(webhookUrl, buildContestEmbeds(selected, { now }), {
        fetch: options?.fetch,
        sleep: options?.sleep,
        logger: log.child('discord'),
        onBatchSuccess: async (batchItemIds) => {
          state = appendStateItems(state, batchItemIds, 'selected', now, deadlineMetaById);
          await saveState(statePath, state, { logger: stateLogger });
        },
      });
      sentCount = sent.sentItemIds.length;
    }

    state = appendStateItems(state, rejectedIds, 'rejected', now, deadlineMetaById);
    state = pruneExpiredItems('contest', state, now, { logger: stateLogger });
    await saveState(statePath, state, { logger: stateLogger });

    return finish(
      selected.length > 0 ? 'sent' : 'selected_zero',
      selected.length,
      rejectedIds.length,
      sentCount,
    );
  } catch (error) {
    log.error('job.error', {
      durationMs: Date.now() - startedAt,
      errorName: errorNameOf(error),
      reason: reasonOf(error),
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
  const cliLog = createLogger('contest.cli');
  runContestJob().then(
    ({ status }) => cliLog.info('cli.done', { status }),
    (error: unknown) => {
      cliLog.error('cli.failed', {
        errorName: errorNameOf(error),
      });
      process.exitCode = 1;
    },
  );
}
