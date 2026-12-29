import { extractResponseDiagnostics, NOOP_LOGGER, safeUrlTarget } from './logger.js';
import type { AppLogger } from './logger.js';
import type { EnrichedNewsItem, NewsSourceId, RawNewsItem } from './types.js';

export const DEFAULT_ARTICLE_TIMEOUT_MS = 8_000;
export const DEFAULT_MAX_ARTICLE_CHARS = 1_500;
export const DEFAULT_MAX_ARTICLE_BYTES = 512 * 1024;
export const MIN_RICH_CONTENT_LENGTH = 200;
export const MIN_FETCHED_ARTICLE_LENGTH = 40;
export const MAX_ARTICLE_REDIRECTS = 3;
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

/**
 * 실측상 자동 HTTP 추출이 불가능한 소스:
 * - google-news: 611KB JS 리다이렉트 셸 HTML 반환
 * - geeknews: HTTP 403 차단 (우회 금지, RSS <content> 활용)
 */
export const SKIP_FETCH_SOURCES: ReadonlySet<NewsSourceId> = new Set(['google-news', 'geeknews']);

/** 요청을 허용하는 호스트. 항목이 없는 소스는 어떤 호스트도 요청하지 않는다. */
const ALLOWED_FETCH_HOSTS: Partial<Record<NewsSourceId, RegExp>> = {
  yna: /(^|\.)yna\.co\.kr$/,
  'toss-tech': /^toss\.tech$/,
};

export interface EnrichArticlesOptions {
  timeoutMs?: number;
  maxChars?: number;
  maxBytes?: number;
  fetch?: typeof globalThis.fetch;
  logger?: AppLogger;
}

/**
 * 주석과 지정 태그 블록을 한 번에 지운다. 닫히지 않은 블록은 끝까지 지워, 악의적인 입력에도
 * 정규식이 선형 시간에 끝나게 한다.
 */
const blockPattern = (tags: string) =>
  new RegExp(
    `<!--[\\s\\S]*?(?:-->|$)|<(${tags})(?=[\\s/>])[^<>]*(?<!/)>[\\s\\S]*?(?:</\\1\\s*>|$)`,
    'gi',
  );
const HIDDEN_BLOCKS = blockPattern('script|style|noscript|svg');
const NON_BODY_BLOCKS = blockPattern(
  'script|style|noscript|svg|aside|nav|footer|header|figcaption',
);

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  ldquo: '“',
  rdquo: '”',
  lsquo: '‘',
  rsquo: '’',
  middot: '·',
  hellip: '…',
  mdash: '—',
  ndash: '–',
};

const BOILERPLATE =
  /^[\s▶◆■※ⓒ©([<]*(?:제보는 카카오톡|저작권자|무단 ?전재|연합뉴스만의)|재판매 및 DB 금지\s*\]?$/;

function sliceCodePoints(text: string, max: number): string {
  return Array.from(text).slice(0, max).join('');
}

/** 한 번의 치환으로 디코딩해 `&amp;lt;`가 `<`까지 풀리지 않게 한다. */
function decodeEntities(text: string): string {
  return text.replace(
    /&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi,
    (token: string, decimal?: string, hex?: string, name?: string) => {
      if (name) {
        const key = name.toLowerCase();
        return Object.hasOwn(NAMED_ENTITIES, key) ? NAMED_ENTITIES[key]! : token;
      }
      const codePoint = decimal ? Number(decimal) : Number.parseInt(hex!, 16);
      return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : token;
    },
  );
}

export function stripHtmlToText(html: string): string {
  const stripped = html
    .replace(HIDDEN_BLOCKS, ' ')
    .replace(/<br\b[^<>]*>|<\/(?:p|div|li|h[1-6]|section|article|blockquote)\s*>/gi, '\n')
    .replace(/<[/!]?[a-z][^<>]*>/gi, ' ');
  return decodeEntities(stripped)
    .replace(/[ \t\r\f\v\u00a0]+/g, ' ')
    .replace(/ ?\n[ \n]*/g, '\n')
    .trim();
}

function dropBoilerplate(text: string): string {
  return text
    .split('\n')
    .filter((line) => !BOILERPLATE.test(line))
    .join('\n');
}

function joinParagraphs(html: string): string {
  return Array.from(html.matchAll(/<p(?=[\s/>])[^<>]*(?<!\/)>([\s\S]*?)(?=<\/p\s*>|<p[\s/>]|$)/gi))
    .map((match) => dropBoilerplate(stripHtmlToText(match[1]!)))
    .filter((paragraph) => paragraph.length >= 20)
    .join('\n');
}

const longer = (a: string, b: string) => (b.length > a.length ? b : a);

function longestBlockText(html: string, tag: 'article' | 'main'): string {
  const pattern = new RegExp(
    `<${tag}(?=[\\s/>])[^<>]*(?<!/)>([\\s\\S]*?)(?:</${tag}\\s*>|$)`,
    'gi',
  );
  return Array.from(html.matchAll(pattern))
    .map(([, block]) => joinParagraphs(block!) || dropBoilerplate(stripHtmlToText(block!)))
    .reduce(longer, '');
}

function metaTags(html: string): Map<string, string>[] {
  return Array.from(
    html.matchAll(/<meta(?=[\s/])(?:"[^"]*"|'[^']*'|[^'"<>])*>/gi),
    ([tag]) =>
      new Map(
        Array.from(tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g), (attr) => [
          attr[1]!.toLowerCase(),
          attr[2] ?? attr[3] ?? '',
        ]),
      ),
  );
}

function metaContent(metas: Map<string, string>[], key: string, value: string): string | undefined {
  return metas.find((meta) => meta.get(key)?.toLowerCase() === value)?.get('content');
}

function metaDescription(html: string): string {
  const metas = metaTags(html);
  for (const [key, value] of [
    ['property', 'og:description'],
    ['name', 'description'],
  ] as const) {
    const content = metaContent(metas, key, value);
    const text = content ? stripHtmlToText(content) : '';
    if (text) return text;
  }
  return '';
}

/** 후보를 순서대로 보고 첫 안전한 공개 HTTP(S) URL을 돌려준다. */
function firstSafeUrl(candidates: readonly string[], baseUrl?: string): string | undefined {
  for (const raw of candidates) {
    const decoded = decodeEntities(raw).trim();
    // 빈 문자열은 baseUrl 자체로 해석되므로 먼저 거른다.
    if (!decoded) continue;
    const href = URL.parse(decoded, baseUrl)?.href;
    if (href && isSafePublicHttpUrl(href)) return href;
  }
  return undefined;
}

export function extractOgImageUrl(html: string, baseUrl?: string): string | undefined {
  const metas = metaTags(html.replace(HIDDEN_BLOCKS, ' '));
  const contents = (key: string, value: string) =>
    metas
      .filter((meta) => meta.get(key)?.toLowerCase() === value)
      .map((meta) => meta.get('content') ?? '');
  return firstSafeUrl(
    [...contents('property', 'og:image'), ...contents('name', 'twitter:image')],
    baseUrl,
  );
}

export function extractFirstHtmlImageUrl(html: string, baseUrl?: string): string | undefined {
  const tags = html
    .replace(HIDDEN_BLOCKS, ' ')
    .matchAll(/<img(?=[\s/])(?:"[^"]*"|'[^']*'|[^'"<>])*>/gi);
  const sources = Array.from(tags, ([tag]) => {
    const src = /(?<![\w-])src\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(tag);
    return src?.[1] ?? src?.[2] ?? src?.[3] ?? '';
  });
  return firstSafeUrl(sources, baseUrl);
}

export function extractMainArticleText(
  html: string,
  // 소스별 추출 규칙이 생길 때를 위해 시그니처에 유지한다.
  _source: NewsSourceId,
  maxChars = DEFAULT_MAX_ARTICLE_CHARS,
): string {
  const body = html.replace(NON_BODY_BLOCKS, ' ');
  let text = longestBlockText(body, 'article');
  if (text.length < 100) text = longer(text, longestBlockText(body, 'main'));
  if (text.length < 100) text = longer(text, joinParagraphs(body));
  if (text.length < 50) text = longer(text, metaDescription(body));
  return sliceCodePoints(text, maxChars);
}

const normalizeHost = (url: URL) =>
  url.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');

export function isSafePublicHttpUrl(rawUrl: string): boolean {
  const url = URL.parse(rawUrl);
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) return false;
  if (url.username || url.password) return false;

  const host = normalizeHost(url);
  if (host === 'localhost' || /\.(localhost|local|internal)$/.test(host)) return false;
  if (host.includes(':')) return !/^(::|64:ff9b:|100::|fe[89ab]|f[cdf])/.test(host);

  // URL 파서가 10진·16진 표기 IPv4를 점 표기로 정규화한다.
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(host)) return true;
  const [a, b, c] = host.split('.').map(Number) as [number, number, number];
  return !(
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

function isSafeArticleUrl(rawUrl: string, source: NewsSourceId): boolean {
  const url = URL.parse(rawUrl);
  return (
    url !== null &&
    isSafePublicHttpUrl(rawUrl) &&
    (ALLOWED_FETCH_HOSTS[source]?.test(normalizeHost(url)) ?? false)
  );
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

function snippetFallback(
  item: RawNewsItem,
  logger: AppLogger,
  fallbackReason: string,
  startedAt: number,
): EnrichedNewsItem {
  logger.info('article.enrich.done', {
    source: item.source,
    contentSource: 'snippet_fallback',
    fallbackReason,
    durationMs: Date.now() - startedAt,
  });
  return { ...item, articleText: item.snippet, contentSource: 'snippet_fallback' };
}

async function enrichArticle(
  item: RawNewsItem,
  options: EnrichArticlesOptions,
): Promise<EnrichedNewsItem> {
  const {
    timeoutMs = DEFAULT_ARTICLE_TIMEOUT_MS,
    maxChars = DEFAULT_MAX_ARTICLE_CHARS,
    maxBytes = DEFAULT_MAX_ARTICLE_BYTES,
    fetch: request = globalThis.fetch,
    logger = NOOP_LOGGER,
  } = options;
  const startedAt = Date.now();

  const rich = item.richContent?.trim();
  if (rich && Array.from(rich).length >= MIN_RICH_CONTENT_LENGTH) {
    const articleText = sliceCodePoints(rich, maxChars);
    logger.info('article.enrich.done', {
      source: item.source,
      contentSource: 'rss_rich',
      chars: Array.from(articleText).length,
      durationMs: Date.now() - startedAt,
    });
    return { ...item, articleText, contentSource: 'rss_rich' };
  }
  if (SKIP_FETCH_SOURCES.has(item.source)) {
    return snippetFallback(item, logger, 'skip_source', startedAt);
  }

  // 타임아웃은 리다이렉트 전체에 한 번만 적용한다.
  const signal = AbortSignal.timeout(timeoutMs);
  let url = item.link;
  let res: Response;
  // 자동 리다이렉트는 검사 전에 요청이 나가므로, 다음 주소를 매번 확인한 뒤 직접 따라간다.
  for (let hop = 0; ; hop += 1) {
    if (!isSafeArticleUrl(url, item.source)) {
      return snippetFallback(item, logger, 'unsafe_url', startedAt);
    }
    const hopStartedAt = Date.now();
    logger.info('article.request', { source: item.source, hop, ...safeUrlTarget(url) });
    res = await request(url, {
      signal,
      redirect: 'manual',
      headers: { 'User-Agent': 'daily-thing/0.1', Accept: 'text/html,application/xhtml+xml' },
    });
    const diagnostics = extractResponseDiagnostics(res);
    const hopFields = {
      source: item.source,
      hop,
      durationMs: Date.now() - hopStartedAt,
      ...diagnostics,
    };
    if (res.ok || REDIRECT_STATUSES.has(res.status)) logger.info('article.response', hopFields);
    else logger.warn('article.response', hopFields);

    if (!REDIRECT_STATUSES.has(res.status)) break;
    await res.body?.cancel();
    const location = res.headers.get('location');
    const next = location ? URL.parse(location, url) : null;
    if (!next) return snippetFallback(item, logger, 'invalid_redirect', startedAt);
    if (hop >= MAX_ARTICLE_REDIRECTS) {
      return snippetFallback(item, logger, 'too_many_redirects', startedAt);
    }
    url = next.href;
  }
  const type = res.headers.get('content-type')?.split(';')[0]!.trim().toLowerCase();
  if (!res.ok) {
    await res.body?.cancel();
    return snippetFallback(item, logger, 'http_status', startedAt);
  }
  if (type && !['text/html', 'application/xhtml+xml', 'text/plain'].includes(type)) {
    await res.body?.cancel();
    return snippetFallback(item, logger, 'non_html', startedAt);
  }
  if (Number(res.headers.get('content-length')) > maxBytes) {
    await res.body?.cancel();
    return snippetFallback(item, logger, 'content_length_limit', startedAt);
  }

  const html = await readLimited(res, maxBytes);
  if (html === undefined) return snippetFallback(item, logger, 'stream_size_limit', startedAt);

  const thumbnailUrl = item.thumbnailUrl || extractOgImageUrl(html, url);
  const thumbnail = thumbnailUrl ? { thumbnailUrl } : {};
  const extracted = extractMainArticleText(html, item.source, maxChars);
  const extractedLength = Array.from(extracted).length;
  if (extractedLength >= MIN_FETCHED_ARTICLE_LENGTH && extracted.length > item.snippet.length) {
    logger.info('article.enrich.done', {
      source: item.source,
      contentSource: 'fetched',
      chars: extractedLength,
      durationMs: Date.now() - startedAt,
    });
    return { ...item, ...thumbnail, articleText: extracted, contentSource: 'fetched' };
  }
  return { ...snippetFallback(item, logger, 'short_body', startedAt), ...thumbnail };
}

export async function enrichSelectedArticles(
  items: readonly RawNewsItem[],
  options: EnrichArticlesOptions = {},
): Promise<EnrichedNewsItem[]> {
  const logger = options.logger ?? NOOP_LOGGER;
  const startedAt = Date.now();
  logger.info('article.enrich.start', { itemCount: items.length });
  const results = await Promise.allSettled(items.map((item) => enrichArticle(item, options)));
  const enriched = results.map((result, index) => {
    if (result.status === 'fulfilled') return result.value;
    const item = items[index]!;
    logger.warn('article.enrich.error', {
      source: item.source,
      errorName: result.reason instanceof Error ? result.reason.name : 'unknown',
      reason: result.reason instanceof Error ? result.reason.message : String(result.reason),
    });
    return snippetFallback(item, logger, 'fetch_error', startedAt);
  });
  const count = (source: EnrichedNewsItem['contentSource']) =>
    enriched.filter((item) => item.contentSource === source).length;
  logger.info('article.enrich.summary', {
    rssRich: count('rss_rich'),
    fetched: count('fetched'),
    snippetFallback: count('snippet_fallback'),
    durationMs: Date.now() - startedAt,
  });
  return enriched;
}
