import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import Parser from 'rss-parser';

import {
  DEFAULT_MAX_ARTICLE_CHARS,
  enrichSelectedArticles,
  extractFirstHtmlImageUrl,
  isSafePublicHttpUrl,
  stripHtmlToText,
} from '../shared/article.js';
import { buildNewsEmbeds, sendDiscordWebhook } from '../shared/discord.js';
import { selectNewsWithGemini, summarizeSelectedNewsWithGemini } from '../shared/llm.js';
import {
  createLogger,
  extractResponseDiagnostics,
  NOOP_LOGGER,
  safeUrlTarget,
} from '../shared/logger.js';
import type { AppLogger } from '../shared/logger.js';
import { loadProfile } from '../shared/profile.js';
import {
  appendStateItems,
  getStateFilePath,
  loadState,
  pruneExpiredItems,
  saveState,
} from '../shared/state.js';
import { BRIEFING_SLOT_CONFIG, resolveBriefingSlot } from '../shared/types.js';
import type {
  BaseStateItem,
  BriefingSlot,
  NewsFeedConfig,
  NewsSourceId,
  RawNewsItem,
} from '../shared/types.js';

export const NEWS_FEEDS: readonly NewsFeedConfig[] = [
  {
    id: 'geeknews',
    name: 'GeekNews',
    url: 'https://feeds.feedburner.com/geeknews-feed',
    category: 'dev',
  },
  {
    id: 'toss-tech',
    name: '토스 테크',
    url: 'https://toss.tech/rss.xml',
    category: 'dev',
  },
  {
    id: 'google-news',
    name: 'Google 뉴스',
    url: 'https://news.google.com/rss?hl=ko&gl=KR&ceid=KR:ko',
    category: 'society',
  },
  {
    id: 'yna',
    name: '연합뉴스',
    url: 'https://www.yna.co.kr/rss/news.xml',
    category: 'society',
  },
];

export const DEFAULT_MAX_ITEMS_PER_FEED = 40;
export const DEFAULT_FEED_TIMEOUT_MS = 15_000;
export const MAX_SNIPPET_LENGTH = 400;
const MAX_ID_LENGTH = 128;

export interface CollectNewsOptions {
  feeds?: readonly NewsFeedConfig[];
  maxItemsPerFeed?: number;
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
  logger?: AppLogger;
}

export interface CollectNewsResult {
  items: RawNewsItem[];
  succeededFeeds: NewsSourceId[];
  failedFeeds: Array<{ id: NewsSourceId; reason: string }>;
}

export interface RunNewsJobOptions {
  profilePath?: string;
  statePath?: string;
  webhookUrl?: string;
  geminiApiKey?: string;
  geminiModel?: string;
  slot?: BriefingSlot | 'auto';
  feeds?: readonly NewsFeedConfig[];
  maxItemsPerFeed?: number;
  now?: Date;
  fetch?: typeof globalThis.fetch;
  sleep?: (ms: number) => Promise<void>;
  logger?: Pick<Console, 'log' | 'warn' | 'error'>;
}

export interface RunNewsJobResult {
  status: 'no_new_items' | 'selected_zero' | 'sent';
  slot: BriefingSlot;
  collectedCount: number;
  newCount: number;
  selectedCount: number;
  rejectedCount: number;
  sentCount: number;
  succeededFeeds: NewsSourceId[];
  failedFeeds: NewsSourceId[];
}

function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 24);
}

function normalizeHttpUrl(value: string): string {
  const url = URL.parse(value);
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) return value;

  const params = [...url.searchParams]
    .filter(([key]) => !/^(utm_.*|fbclid|gclid|oc)$/i.test(key))
    .toSorted(([aKey, aValue], [bKey, bValue]) => {
      const [a, b] = aKey === bKey ? [aValue, bValue] : [aKey, bKey];
      return a < b ? -1 : a > b ? 1 : 0;
    });
  url.search = new URLSearchParams(params).toString();
  url.hash = '';
  url.pathname = url.pathname.replace(/\/+$/, '') || '/';
  return url.href;
}

export function normalizeNewsItemId(source: NewsSourceId, rawId: string): string {
  const trimmed = rawId.trim();
  if (!trimmed) throw new Error('뉴스 항목 ID가 비어 있습니다.');
  // Google 뉴스 guid는 최대 330자의 불투명 토큰이라 항상 압축한다.
  if (source === 'google-news') return `${source}:sha256:${shortHash(trimmed)}`;

  const normalized = normalizeHttpUrl(trimmed);
  return normalized.length > MAX_ID_LENGTH
    ? `${source}:sha256:${shortHash(normalized)}`
    : `${source}:${normalized}`;
}

function isValidHttpUrl(value: string): boolean {
  const protocol = URL.parse(value)?.protocol;
  return protocol === 'http:' || protocol === 'https:';
}

/** 속성만 있는 XML 태그는 객체로 파싱되므로 문자열만 받는다. */
function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** 속성이 있는 태그(`media:*`)는 `{ $: { url } }` 또는 그 배열로 파싱된다. */
function extractMediaUrls(field: unknown): string[] {
  return (Array.isArray(field) ? field : [field]).flatMap((entry: unknown) => {
    const url =
      typeof entry === 'string'
        ? entry
        : (entry as { $?: { url?: unknown } } | null | undefined)?.$?.url;
    return text(url) ? [text(url)] : [];
  });
}

function extractFeedThumbnailUrl(
  source: NewsSourceId,
  item: {
    enclosure?: { url?: string; type?: string };
    'content:encoded'?: string;
    mediaContent?: unknown;
    mediaThumbnail?: unknown;
  },
  baseLink: string,
): string | undefined {
  if (source !== 'yna' && source !== 'toss-tech') return undefined;
  if (source === 'toss-tech') {
    return extractFirstHtmlImageUrl(text(item['content:encoded']), baseLink);
  }
  const enclosureUrl = text(item.enclosure?.url);
  const enclosureType = text(item.enclosure?.type);
  const candidates = [
    ...extractMediaUrls(item.mediaContent),
    ...extractMediaUrls(item.mediaThumbnail),
    ...(enclosureUrl && (!enclosureType || /^image\//i.test(enclosureType)) ? [enclosureUrl] : []),
  ];
  for (const candidate of candidates) {
    const resolved = URL.parse(candidate, baseLink);
    if (resolved && isSafePublicHttpUrl(resolved.href)) return resolved.href;
  }
  return undefined;
}

async function fetchFeed(
  feed: NewsFeedConfig,
  maxItemsPerFeed: number,
  timeoutMs: number,
  request: typeof globalThis.fetch,
  logger: AppLogger,
): Promise<RawNewsItem[]> {
  const startedAt = Date.now();
  logger.info('feed.request', { source: feed.id, method: 'GET', ...safeUrlTarget(feed.url) });
  const res = await request(feed.url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { 'User-Agent': 'daily-thing/0.1' },
  });
  const responseFields = {
    source: feed.id,
    durationMs: Date.now() - startedAt,
    ...extractResponseDiagnostics(res),
  };
  if (res.ok) logger.info('feed.response', responseFields);
  else {
    logger.warn('feed.response', responseFields);
    throw new Error(`HTTP ${res.status}`);
  }

  const parser = new Parser<
    Record<string, unknown>,
    {
      id?: string;
      source?: string;
      'content:encoded'?: string;
      mediaContent?: unknown;
      mediaThumbnail?: unknown;
    }
  >({
    customFields: {
      item: [
        ['media:content', 'mediaContent', { keepArray: true }],
        ['media:thumbnail', 'mediaThumbnail', { keepArray: true }],
      ],
    },
  });
  const parsed = await parser.parseString(await res.text());

  const items = parsed.items.slice(0, maxItemsPerFeed).flatMap((item) => {
    const rawId = text(item.guid) || text(item.id) || text(item.link);
    const title = text(item.title);
    const link = text(item.link);
    if (!rawId || !title || !isValidHttpUrl(link)) return [];

    const published = new Date(text(item.isoDate) || text(item.pubDate));
    const richHtml =
      feed.id === 'toss-tech'
        ? item['content:encoded']
        : feed.id === 'geeknews'
          ? item.content
          : '';
    const richContent = Array.from(stripHtmlToText(text(richHtml)))
      .slice(0, DEFAULT_MAX_ARTICLE_CHARS)
      .join('');
    const thumbnailUrl = extractFeedThumbnailUrl(feed.id, item, link);
    return [
      {
        id: normalizeNewsItemId(feed.id, rawId),
        source: feed.id,
        sourceName: feed.name,
        category: feed.category,
        title,
        link,
        // 코드 포인트 단위로 잘라 서로게이트 쌍이 깨지지 않게 한다.
        snippet: Array.from(
          (text(item.contentSnippet) || text(item.summary) || text(item.content)).replace(
            /\s+/g,
            ' ',
          ),
        )
          .slice(0, MAX_SNIPPET_LENGTH)
          .join(''),
        richContent: richContent || undefined,
        publishedAt: Number.isNaN(published.getTime()) ? undefined : published.toISOString(),
        ...(thumbnailUrl && { thumbnailUrl }),
      },
    ];
  });
  logger.info('feed.parsed', {
    source: feed.id,
    rawCount: parsed.items.length,
    acceptedCount: items.length,
    durationMs: Date.now() - startedAt,
  });
  return items;
}

export async function collectNewsItems(options?: CollectNewsOptions): Promise<CollectNewsResult> {
  const feeds = options?.feeds ?? NEWS_FEEDS;
  const logger = options?.logger ?? NOOP_LOGGER;
  const results = await Promise.allSettled(
    feeds.map((feed) =>
      fetchFeed(
        feed,
        options?.maxItemsPerFeed ?? DEFAULT_MAX_ITEMS_PER_FEED,
        options?.timeoutMs ?? DEFAULT_FEED_TIMEOUT_MS,
        options?.fetch ?? globalThis.fetch,
        logger,
      ),
    ),
  );

  const byId = new Map<string, RawNewsItem>();
  const succeededFeeds: NewsSourceId[] = [];
  const failedFeeds: CollectNewsResult['failedFeeds'] = [];

  feeds.forEach((feed, index) => {
    const result = results[index]!;
    if (result.status === 'rejected') {
      const reason = result.reason instanceof Error ? result.reason.message : String(result.reason);
      failedFeeds.push({ id: feed.id, reason });
      logger.warn('feed.error', { source: feed.id, reason });
      return;
    }
    succeededFeeds.push(feed.id);
    for (const item of result.value) {
      if (!byId.has(item.id)) byId.set(item.id, item);
    }
  });

  if (succeededFeeds.length === 0 && feeds.length > 0) {
    throw new Error(`모든 뉴스 피드 수집에 실패했습니다: ${feeds.map(({ id }) => id).join(', ')}`);
  }

  return { items: [...byId.values()], succeededFeeds, failedFeeds };
}

export async function runNewsJob(options?: RunNewsJobOptions): Promise<RunNewsJobResult> {
  const log = createLogger('news', {
    sink: options?.logger ?? console,
    secrets: [options?.geminiApiKey, options?.webhookUrl],
  });
  const startedAt = Date.now();
  const now = options?.now ?? new Date();
  const slot = resolveBriefingSlot(options?.slot, process.env, now);
  const slotConfig = BRIEFING_SLOT_CONFIG[slot];
  const statePath = options?.statePath ?? getStateFilePath('news');

  log.info('job.start', {
    slot,
    slotLabel: slotConfig.label,
    stateFile: basename(statePath),
  });

  try {
    const profile = await loadProfile(options?.profilePath, { logger: log.child('profile') });
    const stateLogger = log.child('state');
    let state = await loadState<BaseStateItem>(statePath, { logger: stateLogger });

    const collectStartedAt = Date.now();
    const collected = await collectNewsItems({
      feeds: options?.feeds,
      maxItemsPerFeed: options?.maxItemsPerFeed,
      fetch: options?.fetch,
      logger: log.child('rss'),
    });
    const failedFeeds = collected.failedFeeds.map(({ id }) => id);
    const newItems = collected.items.filter((item) => !(item.id in state.items));
    log.info('collect.done', {
      succeededFeeds: collected.succeededFeeds.join(',') || 'none',
      failedFeeds: failedFeeds.join(',') || 'none',
      collected: collected.items.length,
      newCount: newItems.length,
      dedupedExisting: collected.items.length - newItems.length,
      durationMs: Date.now() - collectStartedAt,
    });

    const base = {
      slot,
      collectedCount: collected.items.length,
      newCount: newItems.length,
      succeededFeeds: collected.succeededFeeds,
      failedFeeds,
    };
    if (newItems.length === 0) {
      log.info('job.end', {
        status: 'no_new_items',
        slot,
        durationMs: Date.now() - startedAt,
        collected: collected.items.length,
        newCount: 0,
        selected: 0,
        rejected: 0,
        sent: 0,
        failedFeeds: failedFeeds.length,
      });
      return { status: 'no_new_items', selectedCount: 0, rejectedCount: 0, sentCount: 0, ...base };
    }

    // 전송할 곳이 없으면 유료 LLM을 호출하지 않는다.
    const webhookUrl = options?.webhookUrl?.trim() || process.env.DISCORD_WEBHOOK_NEWS?.trim();
    if (!webhookUrl) throw new Error('DISCORD_WEBHOOK_NEWS가 설정되지 않았습니다.');

    const llmLogger = log.child('llm');
    const llmOptions = {
      apiKey: options?.geminiApiKey,
      model: options?.geminiModel,
      fetch: options?.fetch,
      sleep: options?.sleep,
      logger: llmLogger,
    };
    const { selectedIds, rejectedIds } = await selectNewsWithGemini(newItems, profile, {
      ...llmOptions,
      slotLimits: slotConfig,
    });

    let sentCount = 0;
    if (selectedIds.length > 0) {
      const newById = new Map(newItems.map((item) => [item.id, item]));
      const enriched = await enrichSelectedArticles(
        selectedIds.map((id) => newById.get(id)!),
        { fetch: options?.fetch, logger: log.child('article') },
      );

      const summarized = await summarizeSelectedNewsWithGemini(enriched, profile, llmOptions);
      const embeds = buildNewsEmbeds(summarized, { slot, now });
      const sent = await sendDiscordWebhook(webhookUrl, embeds, {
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
    state = pruneExpiredItems('news', state, now, { logger: stateLogger });
    await saveState(statePath, state, { logger: stateLogger });

    const status = selectedIds.length > 0 ? 'sent' : 'selected_zero';
    log.info('job.end', {
      status,
      slot,
      durationMs: Date.now() - startedAt,
      collected: collected.items.length,
      newCount: newItems.length,
      selected: selectedIds.length,
      rejected: rejectedIds.length,
      sent: sentCount,
      failedFeeds: failedFeeds.length,
    });

    return {
      status,
      selectedCount: selectedIds.length,
      rejectedCount: rejectedIds.length,
      sentCount,
      ...base,
    };
  } catch (error) {
    log.error('job.error', {
      slot,
      durationMs: Date.now() - startedAt,
      errorName: error instanceof Error ? error.name : 'unknown',
      reason: error instanceof Error ? error.message : String(error),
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
  const cliLog = createLogger('news.cli');
  runNewsJob().then(
    ({ status, slot }) => cliLog.info('cli.done', { status, slot }),
    (error: unknown) => {
      cliLog.error('cli.failed', {
        errorName: error instanceof Error ? error.name : 'unknown',
        reason: error instanceof Error ? error.message : String(error),
      });
      process.exitCode = 1;
    },
  );
}
