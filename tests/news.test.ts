import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  collectNewsItems,
  NEWS_FEEDS,
  normalizeNewsItemId,
  runNewsJob,
  type RunNewsJobOptions,
} from '../src/jobs/news.js';
import { DiscordWebhookError } from '../src/shared/discord.js';
import { LlmFormatError } from '../src/shared/llm.js';
import type { NewsSourceId, StateFile } from '../src/shared/types.js';

const WEBHOOK = 'https://discord.example/webhook';
const NOW = new Date('2026-12-28T00:00:00.000Z');
const EXPIRED = { recordedAt: '2026-11-01T00:00:00.000Z', decision: 'selected' as const };
const FRESH = { recordedAt: '2026-12-27T00:00:00.000Z', decision: 'selected' as const };
const GOOGLE_GUID = `CBMi${'x'.repeat(326)}`;

const sha = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 24);

const rss = (items: string) =>
  `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><title>t</title>${items}</channel></rss>`;

const rssItem = (link: string, title: string) =>
  `<item><title>${title}</title><link>${link}</link><guid>${link}</guid><description>본문</description></item>`;

const atom = (entries: string) =>
  `<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom"><title>t</title>${entries}</feed>`;

const atomEntry = (id: string) =>
  `<entry><title>개발 ${id}</title><link rel="alternate" href="https://news.hada.io/link/${id}"/><id>https://news.hada.io/topic?id=${id}&amp;utm_source=rss</id><updated>2026-12-28T00:00:00Z</updated><content type="html">본문</content></entry>`;

const geekId = (id: string) => `geeknews:https://news.hada.io/topic?id=${id}`;
const ynaLink = (id: string) => `https://www.yna.co.kr/view/${id}`;
const ynaId = (id: string) => `yna:${ynaLink(id)}`;

const FIXTURES: Record<NewsSourceId, string> = {
  geeknews: atom(atomEntry('1')),
  'toss-tech': rss(
    '<item><title>토스 글</title><link>https://toss.tech/article/paper-zero-6/</link><guid>https://toss.tech/article/paper-zero-6/</guid><description>짧은 설명</description><content:encoded><![CDATA[<p>전체 본문</p>]]></content:encoded></item>',
  ),
  'google-news': rss(
    `<item><title>속보 - 언론사</title><link>https://news.google.com/rss/articles/${GOOGLE_GUID}?oc=5</link><guid isPermaLink="false">${GOOGLE_GUID}</guid><pubDate>Sun, 27 Dec 2026 04:46:22 GMT</pubDate><description>관련 기사</description><source url="https://press.example">언론사</source></item>`,
  ),
  yna: rss(
    rssItem(ynaLink('A'), '기사 A') +
      rssItem(ynaLink('A'), '기사 A 중복') +
      rssItem(ynaLink('B'), '기사 B'),
  ),
};

interface MockOptions {
  feeds?: Partial<Record<NewsSourceId, string | number | Error>>;
  /** 1차 선별 응답 */
  llm?: unknown;
  /** 2차 요약 응답. 없으면 요청받은 기사 전부를 요약해 돌려준다. */
  summary?: unknown;
  summaryFiller?: string;
  article?: () => Response;
  discord?: (call: number) => Promise<Response> | Response;
}

/** URL로 피드·Gemini·Discord를 분기하고 호출마다 새 Response를 만든다. */
function mockFetch({
  feeds = {},
  llm,
  summary,
  summaryFiller = '',
  article,
  discord,
}: MockOptions = {}) {
  let discordCalls = 0;
  const gemini: string[] = [];
  const sent: Array<{ embeds: unknown[] }> = [];
  const articles: string[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const url = String(input);
    const feed = NEWS_FEEDS.find((candidate) => candidate.url === url);
    if (feed) {
      const body = feeds[feed.id] ?? FIXTURES[feed.id];
      if (body instanceof Error) throw body;
      return typeof body === 'number' ? new Response('', { status: body }) : new Response(body);
    }
    if (url.includes('generativelanguage')) {
      gemini.push(String(init?.body));
      const reply = String(init?.body).includes('요약할 기사:')
        ? (summary ?? summarizeAll(String(init?.body), summaryFiller))
        : llm;
      return Response.json({
        candidates: [{ content: { parts: [{ text: JSON.stringify(reply) }] } }],
      });
    }
    if (url === WEBHOOK) {
      sent.push(JSON.parse(String(init?.body)) as { embeds: unknown[] });
      discordCalls += 1;
      return discord ? discord(discordCalls) : new Response(null, { status: 204 });
    }
    if (article) {
      articles.push(url);
      return article();
    }
    throw new Error(`예상하지 못한 URL: ${url}`);
  });
  return { fetch, gemini, sent, articles };
}

function summarizeAll(body: string, filler: string) {
  const request = JSON.parse(body) as { contents: Array<{ parts: Array<{ text: string }> }> };
  const prompt = request.contents[0]!.parts[0]!.text;
  const inputs = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)) as Array<{ id: string }>;
  return {
    items: inputs.map(({ id }) => ({
      id,
      title: `제목 ${id}`,
      core: `핵심${filler}`,
      background: `배경${filler}`,
      impact: `영향${filler}`,
      careerPoint: `포인트${filler}${filler}`,
    })),
  };
}

const ARTICLE_HTML = `<article><p>${'연합뉴스 본문 문장입니다. '.repeat(10)}</p></article>`;
const okArticle = () => new Response(ARTICLE_HTML, { headers: { 'Content-Type': 'text/html' } });

let dir: string;
let statePath: string;
let profilePath: string;

beforeEach(async () => {
  vi.stubEnv('GEMINI_API_KEY', '');
  vi.stubEnv('GEMINI_MODEL', '');
  vi.stubEnv('DISCORD_WEBHOOK_NEWS', '');
  vi.stubEnv('NEWS_SLOT', '');
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.reject(new Error('실제 네트워크 호출 금지'))),
  );
  dir = await mkdtemp(join(tmpdir(), 'daily-thing-news-'));
  statePath = join(dir, 'state-news.json');
  profilePath = join(dir, 'profile.json');
  await writeFile(
    profilePath,
    JSON.stringify({
      role: '개발자',
      status: '재직',
      interests: ['TypeScript'],
      news: { excludeKeywords: [] },
      gmail: { importantCategories: [] },
      contest: { eligible: [], exclude: [] },
    }),
  );
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});

const run = (fetch: typeof globalThis.fetch, options: RunNewsJobOptions = {}) =>
  runNewsJob({
    profilePath,
    statePath,
    webhookUrl: WEBHOOK,
    geminiApiKey: 'test-key',
    now: NOW,
    fetch,
    sleep: async () => {},
    logger: { log: () => {}, warn: () => {}, error: () => {} },
    ...options,
  });

/** 압축 JSON·비정렬 키로 심어, 저장이 한 번이라도 일어나면 원문이 달라지게 한다. */
async function seedState(items: StateFile['items']): Promise<string> {
  const text = JSON.stringify({ version: 1, items });
  await writeFile(statePath, text);
  return text;
}

const readStateText = () => readFile(statePath, 'utf8');
const readState = async () => (JSON.parse(await readStateText()) as StateFile).items;

describe('normalizeNewsItemId', () => {
  it('UTM 제거, 쿼리 정렬, 해시·말미 슬래시 제거', () => {
    expect(
      normalizeNewsItemId('geeknews', 'https://news.hada.io/topic/?b=2&utm_source=x&a=1#top'),
    ).toBe('geeknews:https://news.hada.io/topic?a=1&b=2');
    // 추적 파라미터 때문에만 긴 URL은 해시하지 않는다.
    expect(
      normalizeNewsItemId('geeknews', `https://a.example/x?utm_campaign=${'c'.repeat(200)}`),
    ).toBe('geeknews:https://a.example/x');
  });

  it('토스 테크 일반 URL은 유지한다', () => {
    expect(normalizeNewsItemId('toss-tech', 'https://toss.tech/article/paper-zero-6/')).toBe(
      'toss-tech:https://toss.tech/article/paper-zero-6',
    );
  });

  it('Google 뉴스 토큰과 128자 초과 URL은 sha256으로 압축한다', () => {
    expect(normalizeNewsItemId('google-news', GOOGLE_GUID)).toBe(
      `google-news:sha256:${sha(GOOGLE_GUID)}`,
    );
    const long = `https://a.example/${'p'.repeat(150)}`;
    expect(normalizeNewsItemId('yna', long)).toBe(`yna:sha256:${sha(long)}`);
  });

  it('빈 문자열은 throw', () => {
    expect(() => normalizeNewsItemId('yna', '  ')).toThrow();
  });
});

describe('collectNewsItems', () => {
  it('4개 피드 픽스처를 파싱한다', async () => {
    const { fetch } = mockFetch();
    const result = await collectNewsItems({ fetch, maxItemsPerFeed: 2 });

    expect(result.failedFeeds).toEqual([]);
    // 연합뉴스: 상한 2를 중복 제거보다 먼저 적용하므로 B는 빠진다.
    expect(result.items.map(({ id }) => id)).toEqual([
      geekId('1'),
      'toss-tech:https://toss.tech/article/paper-zero-6',
      `google-news:sha256:${sha(GOOGLE_GUID)}`,
      ynaId('A'),
    ]);
    const [geek, toss, google] = result.items;
    expect(geek?.link).toBe('https://news.hada.io/link/1');
    expect(geek?.publishedAt).toBe('2026-12-28T00:00:00.000Z');
    expect(toss?.publishedAt).toBeUndefined();
    expect(toss?.snippet).toBe('짧은 설명');
    expect(toss?.richContent).toBe('전체 본문');
    expect(geek?.richContent).toBe('본문');
    expect(google?.richContent).toBeUndefined();
    expect(result.items[3]?.richContent).toBeUndefined();
    expect(google).toMatchObject({
      sourceName: 'Google 뉴스',
      title: '속보 - 언론사',
      publishedAt: '2026-12-27T04:46:22.000Z',
    });
  });

  it.each<[NonNullable<MockOptions['feeds']>, NewsSourceId[]]>([
    [{ geeknews: 500 }, ['geeknews']],
    [{ geeknews: 500, 'toss-tech': new TypeError('network') }, ['geeknews', 'toss-tech']],
    [
      { geeknews: 500, 'toss-tech': new TypeError('network'), 'google-news': '<rss><broken' },
      ['geeknews', 'toss-tech', 'google-news'],
    ],
  ])('일부 피드가 실패해도 나머지를 수집한다 (%#)', async (feeds, failed) => {
    const result = await collectNewsItems({ fetch: mockFetch({ feeds }).fetch });

    expect(result.failedFeeds.map(({ id }) => id)).toEqual(failed);
    expect(result.succeededFeeds).toHaveLength(4 - failed.length);
    expect(result.items.map(({ id }) => id)).toContain(ynaId('A'));
  });

  it('4곳 모두 실패하면 잡이 오류로 끝나고 상태를 바꾸지 않는다', async () => {
    const seeded = await seedState({ old: EXPIRED });
    const { fetch, gemini, sent } = mockFetch({
      feeds: { geeknews: 500, 'toss-tech': 500, 'google-news': 500, yna: new TypeError('network') },
    });

    await expect(run(fetch)).rejects.toThrow('모든 뉴스 피드 수집에 실패');
    expect(gemini).toHaveLength(0);
    expect(sent).toHaveLength(0);
    expect(await readStateText()).toBe(seeded);
  });
});

/** 피드를 geeknews·yna만 채운다. */
const onlyFeeds = (devIds: string[], societyIds: string[]) => ({
  geeknews: atom(devIds.map(atomEntry).join('')),
  'toss-tech': rss(''),
  'google-news': rss(''),
  yna: rss(societyIds.map((id) => rssItem(ynaLink(id), `기사 ${id}`)).join('')),
});

describe('runNewsJob', () => {
  it('신규 0건이면 LLM·Discord·저장을 호출하지 않는다', async () => {
    const seeded = await seedState({ [geekId('1')]: FRESH, old: EXPIRED });
    const { fetch, gemini, sent } = mockFetch({ feeds: onlyFeeds(['1'], []) });

    await expect(run(fetch)).resolves.toMatchObject({
      status: 'no_new_items',
      newCount: 0,
      failedFeeds: [],
    });
    expect(gemini).toHaveLength(0);
    expect(sent).toHaveLength(0);
    expect(await readStateText()).toBe(seeded);
  });

  it('LlmFormatError면 전송하지 않고 상태 원본을 유지한다', async () => {
    const seeded = await seedState({ old: EXPIRED });
    const { fetch, sent } = mockFetch({ llm: { selectedIds: 'nope' } });

    await expect(run(fetch)).rejects.toThrow(LlmFormatError);
    expect(sent).toHaveLength(0);
    expect(await readStateText()).toBe(seeded);
  });

  it('선별 0건이면 탈락 ID만 기록하고 만료 항목을 정리한다', async () => {
    await seedState({ old: EXPIRED, keep: FRESH });
    const { fetch, sent } = mockFetch({ feeds: onlyFeeds(['1'], ['A']), llm: { selectedIds: [] } });

    await expect(run(fetch)).resolves.toMatchObject({
      status: 'selected_zero',
      rejectedCount: 2,
      sentCount: 0,
      failedFeeds: [],
    });
    expect(sent).toHaveLength(0);
    expect(fetch.mock.calls).toHaveLength(NEWS_FEEDS.length + 1);
    const rejected = { recordedAt: NOW.toISOString(), decision: 'rejected' };
    expect(await readState()).toEqual({
      keep: FRESH,
      [geekId('1')]: rejected,
      [ynaId('A')]: rejected,
    });
  });
});

describe('링크 검증·웹훅 누락·실패 사유 로그', () => {
  it('http(s)가 아닌 link 항목은 제외한다', async () => {
    const yna = rss(
      rssItem('javascript:alert(1)', '스크립트') +
        rssItem('/view/relative', '상대경로') +
        rssItem(ynaLink('A'), '기사 A'),
    );
    const { fetch } = mockFetch({ feeds: onlyFeeds([], []) });
    const { fetch: withBad } = mockFetch({ feeds: { ...onlyFeeds([], []), yna } });

    expect((await collectNewsItems({ fetch })).items).toEqual([]);
    expect((await collectNewsItems({ fetch: withBad })).items.map(({ id }) => id)).toEqual([
      ynaId('A'),
    ]);
  });

  it('DISCORD_WEBHOOK_NEWS가 없으면 LLM을 호출하지 않는다', async () => {
    const { fetch, gemini } = mockFetch();

    await expect(
      runNewsJob({
        profilePath,
        statePath,
        geminiApiKey: 'test-key',
        fetch,
        logger: { log: () => {}, warn: () => {}, error: () => {} },
      }),
    ).rejects.toThrow('DISCORD_WEBHOOK_NEWS');
    expect(gemini).toHaveLength(0);
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual(NEWS_FEEDS.map(({ url }) => url));
  });

  it('실패 피드의 reason을 시크릿을 지우고 warn으로 남긴다', async () => {
    vi.stubEnv('GEMINI_API_KEY', 'env-secret');
    const warn = vi.fn();
    const { fetch } = mockFetch({
      feeds: { geeknews: new Error(`boom env-secret option-key ${WEBHOOK}`) },
      llm: { selectedIds: [] },
    });

    await runNewsJob({
      profilePath,
      statePath,
      webhookUrl: WEBHOOK,
      geminiApiKey: 'option-key',
      now: NOW,
      fetch,
      logger: { log: () => {}, warn, error: () => {} },
    });

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('[WARN] [news.rss] feed.error'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('source=geeknews'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('***'));
    const allLogs = warn.mock.calls.flat().join('\n');
    expect(allLogs).not.toContain('env-secret');
    expect(allLogs).not.toContain('option-key');
    expect(allLogs).not.toContain(WEBHOOK);
  });
});

describe('runNewsJob 슬롯', () => {
  it.each<[string, RunNewsJobOptions, string, string, number]>([
    ['options.slot', { slot: 'evening' }, 'morning', 'evening', 2],
    ['NEWS_SLOT', {}, 'afternoon', 'afternoon', 1],
    [
      'auto + now KST',
      { slot: 'auto', now: new Date('2026-12-28T04:00:00.000Z') },
      '',
      'afternoon',
      1,
    ],
    ['now KST', {}, '', 'morning', 3],
  ])('%s로 슬롯과 선별 상한을 정한다', async (_name, options, env, slot, maxDev) => {
    vi.stubEnv('NEWS_SLOT', env);
    const { fetch, gemini } = mockFetch({ llm: { selectedIds: [] } });

    await expect(run(fetch, options)).resolves.toMatchObject({ slot });
    expect(gemini[0]).toContain(`toss-tech)인 기사는 최대 ${maxDev}건`);
  });
});

const selectedIds = () => [
  'toss-tech:https://toss.tech/article/paper-zero-6',
  ynaId('A'),
  `google-news:sha256:${sha(GOOGLE_GUID)}`,
];
const sources = (body: string) =>
  ['rss_rich', 'fetched', 'snippet_fallback'].map(
    (source) => body.split(`\\"contentSource\\":\\"${source}\\"`).length - 1,
  );

describe('runNewsJob 2-step', () => {
  const tossFeed = rss(
    `<item><title>토스 글</title><link>https://toss.tech/article/paper-zero-6/</link><description>짧은 설명</description><content:encoded><![CDATA[<p>${'토스 테크 전체 본문입니다. '.repeat(20)}</p>]]></content:encoded></item>`,
  );
  it('선별 → 원문 보강 → 요약 → 3장 전송 → 상태 기록', async () => {
    await seedState({ old: EXPIRED });
    const log = vi.fn();
    const { fetch, gemini, sent, articles } = mockFetch({
      feeds: { 'toss-tech': tossFeed },
      llm: { selectedIds: selectedIds() },
      article: okArticle,
    });

    await expect(
      run(fetch, { logger: { log, warn: () => {}, error: () => {} } }),
    ).resolves.toMatchObject({ status: 'sent', selectedCount: 3, sentCount: 3, rejectedCount: 2 });
    expect(gemini).toHaveLength(2);
    expect(articles).toEqual([ynaLink('A')]);
    expect(sources(gemini[1]!)).toEqual([1, 1, 1]);
    const logs = log.mock.calls.flat().join('\n');
    expect(logs).toContain('article.enrich.summary');
    expect(logs).toContain('rssRich=1');
    expect(logs).toContain('fetched=1');
    expect(logs).toContain('snippetFallback=1');
    for (const event of [
      'job.start',
      'feed.request',
      'gemini.request',
      'discord.request',
      'job.end',
    ]) {
      expect(logs).toContain(event);
    }
    expect(sent.map(({ embeds }) => embeds.length)).toEqual([3]);

    const state = await readState();
    expect(state.old).toBeUndefined();
    expect(Object.values(state).filter(({ decision }) => decision === 'selected')).toHaveLength(3);
    expect(Object.values(state).filter(({ decision }) => decision === 'rejected')).toHaveLength(2);
  });

  it.each<[string, () => Response]>([
    ['403', () => new Response('', { status: 403 })],
    ['500', () => new Response('', { status: 500 })],
    [
      '타임아웃',
      () => {
        throw new DOMException('timeout', 'TimeoutError');
      },
    ],
  ])('원문 보강이 %s로 실패해도 스니펫으로 전송한다', async (_name, article) => {
    const { fetch, gemini } = mockFetch({ llm: { selectedIds: [ynaId('A')] }, article });

    await expect(run(fetch)).resolves.toMatchObject({ status: 'sent', sentCount: 1 });
    expect(sources(gemini[1]!)).toEqual([0, 0, 1]);
  });

  it('2차 요약 형식 오류면 전송하지 않고 상태 원본을 유지한다', async () => {
    const seeded = await seedState({ old: EXPIRED });
    const { fetch, sent } = mockFetch({
      llm: { selectedIds: [ynaId('A')] },
      summary: { items: [] },
      article: okArticle,
    });

    await expect(run(fetch)).rejects.toThrow(LlmFormatError);
    expect(sent).toHaveLength(0);
    expect(await readStateText()).toBe(seeded);
  });
});

describe('runNewsJob 2배치 전송', () => {
  const feeds = onlyFeeds(['1', '2', '3', '4'], ['A', 'B', 'C']);
  // 3장 합이 6,000자 이하이고 4장째에서 6,000자를 넘어 메시지가 3장/3장 2개로 나뉘는 길이
  const summaryFiller = '가'.repeat(320);
  const firstBatch = ['1', '2', '3'].map(geekId);
  const secondBatch = ['A', 'B', 'C'].map(ynaId);
  const rejectedId = geekId('4');
  const options = {
    feeds,
    summaryFiller,
    llm: { selectedIds: [...firstBatch, ...secondBatch] },
    article: okArticle,
  };

  it('성공한 배치의 ID를 즉시 저장하고, 전체 성공 후 탈락 기록과 만료 정리를 한다', async () => {
    await seedState({ old: EXPIRED });
    let midway: StateFile['items'] = {};
    const { fetch, sent } = mockFetch({
      ...options,
      discord: async (call) => {
        if (call === 2) midway = await readState();
        return new Response(null, { status: 204 });
      },
    });

    await expect(run(fetch)).resolves.toMatchObject({
      status: 'sent',
      selectedCount: 6,
      rejectedCount: 1,
      sentCount: 6,
      failedFeeds: [],
    });
    expect(sent.map(({ embeds }) => embeds.length)).toEqual([3, 3]);
    expect(Object.keys(midway).toSorted()).toEqual([...firstBatch, 'old'].toSorted());
    expect(midway[firstBatch[0]!]?.decision).toBe('selected');

    const final = await readState();
    expect(Object.keys(final).toSorted()).toEqual(
      [...firstBatch, ...secondBatch, rejectedId].toSorted(),
    );
    expect(final[secondBatch[0]!]?.decision).toBe('selected');
    expect(final[rejectedId]?.decision).toBe('rejected');
  });

  it('2배치가 실패하면 1배치 ID만 저장하고 재실행 때 제외한다', async () => {
    const failing = mockFetch({
      ...options,
      discord: (call) => new Response(null, { status: call === 1 ? 204 : 500 }),
    });

    await expect(run(failing.fetch)).rejects.toThrow(DiscordWebhookError);
    expect(failing.sent).toHaveLength(5); // 1배치 1회 + 2배치 최초 1회와 재시도 3회
    expect(Object.keys(await readState()).toSorted()).toEqual(firstBatch.toSorted());

    const retry = mockFetch({ feeds, llm: { selectedIds: secondBatch }, article: okArticle });
    await expect(run(retry.fetch)).resolves.toMatchObject({
      status: 'sent',
      newCount: 4,
      sentCount: 3,
    });
    const prompt = retry.gemini[0]!;
    for (const id of firstBatch) expect(prompt).not.toContain(id);
    for (const id of [...secondBatch, rejectedId]) expect(prompt).toContain(id);
  });
});

const thumbItem = (id: string, extra: string) =>
  `<item><title>기사 ${id}</title><link>${ynaLink(id)}</link><guid>${ynaLink(id)}</guid><description>본문</description>${extra}</item>`;
const content = (url: string) => `<media:content url="${url}" medium="image"/>`;
const thumbnail = (url: string) => `<media:thumbnail url="${url}"/>`;
const enclosure = (url: string) => `<enclosure url="${url}" type="image/jpeg" length="1"/>`;
const tossItem = (id: string, html: string) =>
  `<item><title>토스 ${id}</title><link>https://toss.tech/article/${id}</link><guid>https://toss.tech/article/${id}</guid><content:encoded><![CDATA[${html}]]></content:encoded></item>`;
const img = (name: string) => `https://img.example/${name}.jpg`;
const thumbnails = async (feeds: NonNullable<MockOptions['feeds']>, source: NewsSourceId) => {
  const { items } = await collectNewsItems({ fetch: mockFetch({ feeds }).fetch });
  return items.filter((item) => item.source === source).map((item) => item.thumbnailUrl);
};

describe('collectNewsItems 썸네일', () => {
  it('yna는 media:content → media:thumbnail → enclosure 순으로 쓴다', async () => {
    const yna = rss(
      thumbItem('A', enclosure(img('e')) + thumbnail(img('t')) + content(img('c'))) +
        thumbItem('B', enclosure(img('e')) + thumbnail(img('t'))) +
        thumbItem('C', enclosure(img('e'))),
    );

    expect(await thumbnails({ yna }, 'yna')).toEqual([img('c'), img('t'), img('e')]);
  });

  it('toss-tech는 content:encoded의 첫 img를 쓰고 &amp;를 디코딩한다', async () => {
    const toss = rss(
      tossItem(
        'a',
        `<p>글</p><img alt="x" src="${img('first')}?w=1&amp;h=2"><img src="${img('second')}">`,
      ),
    );

    expect(await thumbnails({ 'toss-tech': toss }, 'toss-tech')).toEqual([
      `${img('first')}?w=1&h=2`,
    ]);
  });

  it('사설 IP·javascript: 썸네일은 버린다', async () => {
    const unsafe = ['http://127.0.0.1/a.jpg', 'javascript:alert(1)'];
    const yna = rss(
      unsafe
        .flatMap((url) => [content(url), thumbnail(url), enclosure(url)])
        .map((media, i) => thumbItem(String(i), media))
        .join(''),
    );
    const toss = rss(unsafe.map((url, i) => tossItem(String(i), `<img src="${url}">`)).join(''));
    const { items } = await collectNewsItems({
      fetch: mockFetch({ feeds: { yna, 'toss-tech': toss } }).fetch,
    });
    const targets = items.filter(({ source }) => source === 'yna' || source === 'toss-tech');

    expect(targets).toHaveLength(8);
    for (const item of targets) expect(item).not.toHaveProperty('thumbnailUrl');
  });

  it('yna는 차단 후보를 건너뛰고 다음 media·이미지 enclosure를 쓴다', async () => {
    const blocked = 'http://127.0.0.1/a.jpg';
    const yna = rss(
      thumbItem('A', content(blocked) + thumbnail(img('t'))) +
        thumbItem('B', content(blocked) + thumbnail(blocked) + enclosure(img('e'))) +
        thumbItem('C', content(blocked) + content(img('c2'))),
    );

    expect(await thumbnails({ yna }, 'yna')).toEqual([img('t'), img('e'), img('c2')]);
  });

  it.each(['audio/mpeg', 'application/pdf'])('yna의 %s enclosure는 무시한다', async (type) => {
    const yna = rss(thumbItem('A', `<enclosure url="${img('e')}" type="${type}" length="1"/>`));

    expect(await thumbnails({ yna }, 'yna')).toEqual([undefined]);
  });

  it('toss-tech는 data:·사설 IP·data-src를 건너뛰고 &#38;를 디코딩한다', async () => {
    const toss = rss(
      tossItem(
        'a',
        `<img src="data:image/png;base64,AAAA"><img src="http://10.0.0.1/a.jpg"><img data-src="${img('lazy')}"><img src="${img('real')}?w=1&#38;h=2">`,
      ),
    );

    expect(await thumbnails({ 'toss-tech': toss }, 'toss-tech')).toEqual([
      `${img('real')}?w=1&h=2`,
    ]);
  });

  it.each(['geeknews', 'google-news'] as const)(
    '%s는 이미지 enclosure가 있어도 thumbnailUrl을 생략한다',
    async (source) => {
      const feed = rss(thumbItem('A', enclosure(img('e'))));

      expect(await thumbnails({ [source]: feed }, source)).toEqual([undefined]);
    },
  );

  it('이미지 메타가 없는 피드는 thumbnailUrl 필드를 생략한다', async () => {
    const { items } = await collectNewsItems({ fetch: mockFetch().fetch });

    expect(new Set(items.map(({ source }) => source))).toContain('geeknews');
    expect(new Set(items.map(({ source }) => source))).toContain('google-news');
    for (const item of items) expect(item).not.toHaveProperty('thumbnailUrl');
  });
});
