import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  collectContestItems,
  computeDaysRemaining,
  DACON_API_URL,
  enrichWevityDetails,
  normalizeContestId,
  parseDaconListJson,
  parseWevityDetailHtml,
  parseWevityListHtml,
  runContestJob,
  WEVITY_LIST_URLS,
  type EnrichWevityDetailsOptions,
  type RunContestJobOptions,
} from '../src/jobs/contest.js';
import { DiscordWebhookError } from '../src/shared/discord.js';
import { LlmFormatError } from '../src/shared/llm.js';
import { createLogger } from '../src/shared/logger.js';
import type { RawContestItem, StateFile } from '../src/shared/types.js';

const NOW = new Date('2026-12-28T00:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const API_KEY = 'gemini-secret-key-123';
// 로거의 Discord 경로 패턴이 아니라 secrets 목록으로 가려지는지 보려고 다른 경로를 쓴다.
const WEBHOOK = 'https://discord.example/hooks/webhook-secret-token';

const wevityId = (ix: number) => `wevity:https://www.wevity.com/?c=find&gbn=view&ix=${ix}`;
const wevityLink = (ix: number) => wevityId(ix).slice('wevity:'.length);
const daconId = (cptId: number) =>
  `dacon:https://dacon.io/competitions/official/${cptId}/overview/description`;

const HEADER_ROW =
  '<li class="top"><div class="tit">공모전명</div><div class="organ">주최사</div><div class="day">현황</div></li>';

const listRow = (ix: number, { title = `공모전 ${ix}`, day = 'D-14 접수중' } = {}) => `<li>
  <div class="tit">
    <a href="?c=find&s=1&gub=1&cidx=20&gbn=view&gp=1&ix=${ix}">${title}</a>
    <div class="sub-tit">분야 : 웹/모바일/IT</div>
  </div>
  <div class="organ">주최 ${ix}</div>
  <div class="day">${day}</div>
</li>`;

const listHtml = (...rows: string[]) => `<ul class="list">${HEADER_ROW}${rows.join('')}</ul>`;

const detailHtml = (fields: Record<string, string>) =>
  `<ul class="cd-info-list">${Object.entries(fields)
    .map(([label, value]) => `<li><span class="tit">${label}</span> ${value}</li>`)
    .join('')}</ul>`;

const DETAIL = detailHtml({
  응모대상: '대학생',
  접수기간: '2026-12-01 ~ 2027-01-07',
  '주최/주관': '상세 주최',
  '총 상금': '1,000만원',
});

const htmlResponse = (body: string) =>
  new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8' } });

const redirect = (location: string) => new Response(null, { status: 302, headers: { location } });

const daconEntry = (cptId: number, extra: Record<string, unknown> = {}) => ({
  cpt_id: cptId,
  name: `데이콘 ${cptId}`,
  practice: 0,
  on_going: 1,
  period_end: '2027-01-20 18:00:00',
  keyword: 'AI',
  prize_info: '500만원',
  sponsor: '데이콘',
  ...extra,
});

const wevityItem = (ix: number, extra: Partial<RawContestItem> = {}): RawContestItem => ({
  id: wevityId(ix),
  source: 'wevity',
  sourceName: '위비티',
  title: `공모전 ${ix}`,
  link: wevityLink(ix),
  daysRemaining: 14,
  ...extra,
});

interface MockFetchOptions {
  lists?: [string, string];
  dacon?: unknown[];
  detail?: (url: string) => Response | Promise<Response>;
  /** Gemini 응답 본문. 객체면 JSON으로 직렬화한다. */
  llm?: unknown;
  discord?: (call: number) => Response;
}

function mockFetch(options: MockFetchOptions = {}) {
  const { lists = [listHtml(), listHtml()], dacon = [], llm = { selected: [] } } = options;
  const details: string[] = [];
  const gemini: string[] = [];
  const sent: Array<{ embeds: unknown[] }> = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const url = String(input);
    const listIndex = WEVITY_LIST_URLS.findIndex((listUrl) => listUrl === url);
    if (listIndex >= 0) return htmlResponse(lists[listIndex]!);
    if (url === DACON_API_URL) return Response.json({ data: dacon });
    if (url.startsWith('https://www.wevity.com/')) {
      details.push(url);
      return options.detail ? options.detail(url) : htmlResponse(DETAIL);
    }
    if (url.includes('generativelanguage')) {
      gemini.push(String(init?.body));
      const text = typeof llm === 'string' ? llm : JSON.stringify(llm);
      return Response.json({ candidates: [{ content: { parts: [{ text }] } }] });
    }
    if (url === WEBHOOK) {
      sent.push(JSON.parse(String(init?.body)) as { embeds: unknown[] });
      return options.discord ? options.discord(sent.length) : new Response(null, { status: 204 });
    }
    throw new Error('예상하지 못한 URL');
  });
  return { fetch, details, gemini, sent };
}

const selection = (id: string) => ({
  id,
  title: '정리된 대회',
  eligibility: '대학생',
  summary: '대회 요약입니다.',
  fitReason: '관심사에 맞습니다.',
});

let dir: string;
let statePath: string;
let profilePath: string;
let lines: string[];

const record = (...args: unknown[]) => void lines.push(args.map(String).join(' '));
const sink = { log: record, warn: record, error: record };

beforeEach(async () => {
  for (const key of ['GEMINI_API_KEY', 'GEMINI_MODEL', 'DISCORD_WEBHOOK_CONTEST']) {
    vi.stubEnv(key, '');
  }
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.reject(new Error('실제 네트워크 호출 금지'))),
  );
  lines = [];
  dir = await mkdtemp(join(tmpdir(), 'daily-thing-contest-'));
  statePath = join(dir, 'state-contest.json');
  profilePath = join(dir, 'profile.json');
  await writeFile(
    profilePath,
    JSON.stringify({
      role: '학생',
      status: '재학',
      interests: ['TypeScript'],
      news: { excludeKeywords: [] },
      gmail: { importantCategories: [] },
      contest: { eligible: ['대학생'], exclude: [] },
    }),
  );
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});

const run = (options: RunContestJobOptions = {}) =>
  runContestJob({
    profilePath,
    statePath,
    webhookUrl: WEBHOOK,
    geminiApiKey: API_KEY,
    now: NOW,
    sleep: async () => {},
    logger: sink,
    ...options,
  });

/** 압축 JSON으로 심어, 저장이 한 번이라도 일어나면 원문이 달라지게 한다. */
async function seedState(items: StateFile['items']): Promise<string> {
  const text = JSON.stringify({ version: 1, items });
  await writeFile(statePath, text);
  return text;
}

const readStateText = () => readFile(statePath, 'utf8');
const readState = async () => (JSON.parse(await readStateText()) as StateFile).items;

describe('computeDaysRemaining', () => {
  it('KST 날짜 경계를 기준으로 계산한다', () => {
    const now = new Date('2026-12-28T15:30:00Z');
    expect(computeDaysRemaining('2026-12-29', now)).toBe(0);
    expect(computeDaysRemaining('2027-01-12', now)).toBe(14);
    expect(computeDaysRemaining('2026-12-28', now)).toBe(-1);
  });

  it.each(['2026-02-31', '2026/12/29', '12-29', '2026-12-29T00:00:00Z', '', undefined])(
    '무효한 마감일 %s는 undefined',
    (deadline) => {
      expect(computeDaysRemaining(deadline, NOW)).toBeUndefined();
    },
  );
});

describe('normalizeContestId', () => {
  it('위비티 부가 쿼리를 제거한다', () => {
    const raw = 'http://wevity.com/index.php?c=find&s=1&gub=1&cidx=20&gp=3&gbn=view&ix=12345';
    expect(normalizeContestId('wevity', raw)).toBe(wevityId(12345));
  });

  it('데이콘 cpt_id를 정규화한다', () => {
    const raw = 'https://dacon.io/competitions/official/236001/data?tab=1#x';
    expect(normalizeContestId('dacon', raw)).toBe(daconId(236001));
  });

  it.each([
    ['wevity', 'javascript:alert(1)'],
    ['wevity', 'ftp://www.wevity.com/?ix=1'],
    ['dacon', 'ftp://dacon.io/competitions/official/1'],
    ['wevity', 'https://www.wevity.com/?c=find&gbn=view'],
    ['wevity', 'https://www.wevity.com/?ix=abc'],
    ['dacon', 'https://dacon.io/competitions/open'],
    ['wevity', 'https://ads.example/?ix=1'],
    ['wevity', 'https://evilwevity.com/?ix=1'],
    ['dacon', 'https://evil.example/competitions/official/1'],
    ['dacon', 'https://dacon.io/competitions/official/123abc'],
  ] as const)('%s %s는 throw', (source, link) => {
    expect(() => normalizeContestId(source, link)).toThrow();
  });
});

describe('parseWevityListHtml', () => {
  it('헤더와 마감 항목을 제외하고 마감임박은 유지한다', () => {
    const items = parseWevityListHtml(
      listHtml(
        listRow(1, { day: 'D-3 마감임박' }),
        listRow(2, { day: '마감' }),
        listRow(3, { day: 'D+3 접수중' }),
        listRow(4, { day: 'D-day 마감임박' }),
      ),
    );
    expect(items.map(({ id }) => id)).toEqual([wevityId(1), wevityId(4)]);
    expect(items.map(({ daysRemaining }) => daysRemaining)).toEqual([3, 0]);
  });

  it.each([
    'D-3 접수마감',
    '모집마감',
    '조기마감',
    '마감종료',
    '<span>접수</span><span>마감</span>',
    'D+1 마감임박',
  ])('%s은 제외한다', (dayText) => {
    expect(parseWevityListHtml(listHtml(listRow(1, { day: dayText })))).toEqual([]);
  });

  it.each(['마감임박', '오늘마감'])('%s은 유지한다', (dayText) => {
    expect(parseWevityListHtml(listHtml(listRow(1, { day: dayText })))).toHaveLength(1);
  });

  it('외부 광고 href는 제외한다', () => {
    const ad =
      '<li><div class="tit"><a href="https://ads.example/?ix=9">광고</a></div><div class="day">D-3</div></li>';
    expect(parseWevityListHtml(listHtml(ad, listRow(1))).map(({ id }) => id)).toEqual([
      wevityId(1),
    ]);
  });

  it('배지를 제거하고 분야·주최·D-day를 추출한다', () => {
    const title =
      '좋은 공모전 <span class="stat">SPECIAL</span><span class="stat">IDEA</span><span class="stat">신규</span>';
    expect(parseWevityListHtml(listHtml(listRow(7, { title })))).toEqual([
      {
        id: wevityId(7),
        source: 'wevity',
        sourceName: '위비티',
        title: '좋은 공모전',
        link: wevityLink(7),
        categoryText: '웹/모바일/IT',
        organizer: '주최 7',
        daysRemaining: 14,
      },
    ]);
  });
});

describe('parseWevityDetailHtml', () => {
  it('응모대상·접수 마감일·주최·상금을 추출한다', () => {
    expect(parseWevityDetailHtml(DETAIL)).toEqual({
      eligibility: '대학생',
      deadline: '2027-01-07',
      organizer: '상세 주최',
      prize: '1,000만원',
    });
  });

  it.each([
    ['2026-12-01 ~ 2026-12-20 (연장: 2027-01-15)', '2027-01-15'],
    ['2026-12-01 ~ 2026-12-15 / 2026-12-16 ~ 2027-01-10', '2027-01-10'],
  ])('%s는 마지막 날짜를 마감일로 쓴다', (period, deadline) => {
    expect(parseWevityDetailHtml(detailHtml({ 접수기간: period }))).toEqual({ deadline });
  });

  it('날짜가 하나면 그 날짜를 쓰고 달력상 무효 날짜는 제외한다', () => {
    expect(parseWevityDetailHtml(detailHtml({ 접수기간: '2027-02-01 까지' }))).toEqual({
      deadline: '2027-02-01',
    });
    expect(parseWevityDetailHtml(detailHtml({ 접수기간: '2026-02-01 ~ 2026-02-31' }))).toEqual({});
  });
});

const og = (url: string) => `<meta property="og:image" content="${url}">`;
const thumb = (...srcs: string[]) =>
  `<div class="thumb">${srcs.map((src) => `<img src="${src}">`).join('')}</div>`;
const poster = (html: string) => parseWevityDetailHtml(html).posterUrl;

describe('parseWevityDetailHtml 포스터', () => {
  it('og:image를 .thumb보다 먼저 쓴다', () => {
    expect(poster(og('https://img.example/og.jpg') + thumb('/upload/t.jpg'))).toBe(
      'https://img.example/og.jpg',
    );
  });

  it('og:image가 없으면 버튼 이미지를 건너뛴 .thumb img를 쓴다', () => {
    expect(poster(thumb('/images/btn_zoom.png', '/upload/t.jpg'))).toBe(
      'https://www.wevity.com/upload/t.jpg',
    );
    expect(poster(thumb('images/btn_zoom.png'))).toBeUndefined();
  });

  it.each([
    '/images/btn_share.png',
    '/IMAGES/BTN_share.png',
    'http://10.0.0.1/a.jpg',
    'data:image/png;base64,AAAA',
  ])('og:image %s가 차단되면 .thumb img로 폴백한다', (url) => {
    expect(poster(og(url) + thumb('/upload/t.jpg'))).toBe('https://www.wevity.com/upload/t.jpg');
  });

  it('첫 .thumb img가 차단되면 다음 것을 쓴다', () => {
    expect(poster(thumb('http://192.168.0.1/a.jpg', '/upload/t.jpg'))).toBe(
      'https://www.wevity.com/upload/t.jpg',
    );
  });

  it.each(['/upload/a.jpg', 'upload/a.jpg', '//www.wevity.com/upload/a.jpg'])(
    '상대 경로 %s를 위비티 기준으로 해석한다',
    (src) => {
      expect(poster(og(src))).toBe('https://www.wevity.com/upload/a.jpg');
    },
  );

  it.each([
    'http://127.0.0.1/a.jpg',
    'http://192.168.0.1/a.jpg',
    'http://localhost/a.jpg',
    'javascript:alert(1)',
    'data:image/png;base64,AAAA',
    'ftp://img.example/a.jpg',
  ])('%s는 버린다', (url) => {
    expect(parseWevityDetailHtml(og(url))).toEqual({});
    expect(parseWevityDetailHtml(thumb(url))).toEqual({});
  });
});

const enrich = (items: RawContestItem[], options: EnrichWevityDetailsOptions) =>
  enrichWevityDetails(items, { now: NOW, logger: createLogger('t', { sink }), ...options });

describe('enrichWevityDetails', () => {
  it('상세 필드를 병합하고 상세 마감일로 daysRemaining을 다시 계산한다', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => htmlResponse(DETAIL));
    const [item] = await enrich([wevityItem(1)], { fetch });

    expect(item).toEqual({
      ...wevityItem(1),
      eligibility: '대학생',
      deadline: '2027-01-07',
      organizer: '상세 주최',
      prize: '1,000만원',
      daysRemaining: 10,
    });
    expect(fetch.mock.calls[0]![1]).toMatchObject({ redirect: 'manual' });
  });

  it('wevity만 maxFetches까지 요청하고 concurrency를 지킨다', async () => {
    let active = 0;
    let peak = 0;
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      peak = Math.max(peak, ++active);
      await new Promise((done) => setTimeout(done, 5));
      active -= 1;
      return htmlResponse(DETAIL);
    });
    const dacon: RawContestItem = {
      id: daconId(9),
      source: 'dacon',
      sourceName: '데이콘',
      title: '데이콘 9',
      link: daconId(9).slice('dacon:'.length),
    };
    const items = [dacon, ...[1, 2, 3, 4, 5, 6].map((ix) => wevityItem(ix))];
    const result = await enrich(items, { fetch, maxFetches: 5, concurrency: 2 });

    expect(fetch).toHaveBeenCalledTimes(5);
    expect(peak).toBe(2);
    expect(result.map(({ id }) => id)).toEqual(items.map(({ id }) => id));
    expect(result[0]).toEqual(dacon);
    expect(result[6]).toEqual(wevityItem(6));
    expect(result.slice(1, 6).every((item) => item.deadline === '2027-01-07')).toBe(true);
  });

  it.each([
    'https://evil.example/?ix=1',
    'https://wevity.com/?ix=1',
    'https://www.wevity.com.evil.example/?ix=1',
    'http://127.0.0.1/?ix=1',
    'http://www.wevity.com/?ix=1',
    'https://www.wevity.com:8080/?ix=1',
  ])('허용되지 않은 %s는 fetch하지 않는다', async (link) => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const items = [wevityItem(1, { link })];

    expect(await enrich(items, { fetch })).toEqual(items);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('리다이렉트는 3-hop까지 따라간다', async () => {
    let calls = 0;
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      ++calls <= 3 ? redirect('/next') : htmlResponse(DETAIL),
    );
    const [item] = await enrich([wevityItem(1)], { fetch });

    expect(fetch).toHaveBeenCalledTimes(4);
    expect(item!.deadline).toBe('2027-01-07');
  });

  it.each([
    ['/loop', 4, 'too_many_redirects'],
    ['https://evil.example/x', 1, 'unsafe_url'],
    ['http://127.0.0.1/admin', 1, 'unsafe_url'],
    ['http://www.wevity.com/next', 1, 'unsafe_url'],
    ['https://www.wevity.com:8080/next', 1, 'unsafe_url'],
  ])('리다이렉트 %s를 차단한다', async (location, calls, reason) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => redirect(location));
    const items = [wevityItem(1)];

    expect(await enrich(items, { fetch })).toEqual(items);
    expect(fetch).toHaveBeenCalledTimes(calls);
    expect(
      fetch.mock.calls.every(([url]) => String(url).startsWith('https://www.wevity.com/')),
    ).toBe(true);
    expect(lines.join('\n')).toContain(`reason=${reason}`);
  });

  it.each([
    [
      'unsupported_content_type',
      () => new Response(DETAIL, { headers: { 'content-type': 'image/png' } }),
    ],
    [
      'content_length_limit',
      () =>
        new Response(DETAIL, {
          headers: { 'content-type': 'text/html', 'content-length': '999999' },
        }),
    ],
    ['stream_size_limit', () => htmlResponse(DETAIL + 'x'.repeat(2_000))],
    ['http_status_500', () => new Response('', { status: 500 })],
    ['empty_detail', () => htmlResponse('<html></html>')],
    ['invalid_redirect', () => new Response(null, { status: 302 })],
    [
      'network-down',
      () => {
        throw new Error('network-down');
      },
    ],
  ])('%s면 목록 정보를 유지한다', async (reason, respond) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => respond());
    const items = [wevityItem(1)];

    expect(await enrich(items, { fetch, maxBytes: 1_000 })).toEqual(items);
    expect(lines.join('\n')).toContain(`reason=${reason}`);
  });

  it('포스터만 있고 상세 메타가 없으면 empty_detail로 처리한다', async () => {
    const html = '<meta property="og:image" content="https://img.example/og.jpg">';
    const items = [wevityItem(1)];

    expect(parseWevityDetailHtml(html)).toEqual({ posterUrl: 'https://img.example/og.jpg' });
    expect(await enrich(items, { fetch: async () => htmlResponse(html) })).toEqual(items);
    expect(lines.join('\n')).toContain('reason=empty_detail');
  });

  it('요청·응답·실패 로그에 contestIx와 durationMs를 남긴다', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response('', { status: 500 }));
    await enrich([wevityItem(7)], { fetch });

    for (const event of ['detail.request', 'detail.response', 'detail.error']) {
      expect(lines.find((line) => line.includes(event))).toContain('contestIx=7');
    }
    expect(lines.find((line) => line.includes('detail.error'))).toMatch(/durationMs=\d+/);
  });

  it('한 건의 실패는 다른 항목 보강에 영향을 주지 않는다', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
      if (String(input) === wevityLink(1)) throw new Error('boom');
      return htmlResponse(DETAIL);
    });
    const [failed, ok] = await enrich([wevityItem(1), wevityItem(2)], { fetch });

    expect(failed).toEqual(wevityItem(1));
    expect(ok!.deadline).toBe('2027-01-07');
  });
});

describe('parseDaconListJson', () => {
  it('practice와 KST period_end로만 접수 중 대회를 고른다', () => {
    const items = parseDaconListJson(
      {
        data: [
          daconEntry(1, { on_going: 1, period_end: '2026-11-30 18:00:00' }),
          daconEntry(2, { practice: 1 }),
          // KST 08:00은 NOW(KST 09:00) 이전이다. UTC로 읽으면 잘못 채택된다.
          daconEntry(3, { period_end: '2026-12-28 08:00:00' }),
          daconEntry(4, { period_end: '2026-12-28 10:00:00' }),
          daconEntry(5, { on_going: 0 }),
        ],
      },
      NOW,
    );

    expect(items.map(({ id }) => id)).toEqual([daconId(4), daconId(5)]);
    expect(items[0]).toMatchObject({ deadline: '2026-12-28', daysRemaining: 0, prize: '500만원' });
  });

  it('Z·비-KST 오프셋의 period_end는 KST 날짜로 바꾸고 무효 날짜는 제외한다', () => {
    const items = parseDaconListJson(
      {
        data: [
          daconEntry(1, { period_end: '2026-12-28T20:00:00Z' }),
          daconEntry(2, { period_end: '2026-12-29T23:00:00-05:00' }),
          daconEntry(3, { period_end: '2026-02-31 18:00:00' }),
          daconEntry(4, { period_end: '2027-02-31 18:00:00' }),
        ],
      },
      new Date('2026-12-28T16:00:00Z'),
    );

    expect(items.map((item) => [item.id, item.deadline, item.daysRemaining])).toEqual([
      [daconId(1), '2026-12-29', 0],
      [daconId(2), '2026-12-30', 1],
    ]);
  });

  it.each([1, true, '1', 'logo.jpeg'])('logo_cpt가 %j면 posterUrl을 만든다', (logo) => {
    const [item] = parseDaconListJson({ data: [daconEntry(7, { logo_cpt: logo })] }, NOW);

    expect(item!.posterUrl).toBe(
      'https://dacon.s3.ap-northeast-2.amazonaws.com/competition/7/logo_cpt.jpeg',
    );
  });

  it.each([
    { logo_cpt: 0 },
    { logo_cpt: '0' },
    { logo_cpt: 'false' },
    { logo_cpt: ' FALSE ' },
    { logo_cpt: '' },
    { logo_cpt: null },
    { logo_cpt: false },
    {},
  ])('%j면 posterUrl을 생략한다', (extra) => {
    const [item] = parseDaconListJson({ data: [daconEntry(7, extra)] }, NOW);

    expect(item).not.toHaveProperty('posterUrl');
  });

  it.each([null, [], {}, { data: {} }])('data 배열이 없는 %j는 throw', (raw) => {
    expect(() => parseDaconListJson(raw, NOW)).toThrow('data 배열');
  });
});

const collect = (fetch: typeof globalThis.fetch) =>
  collectContestItems({ now: NOW, fetch, logger: createLogger('t', { sink }) });

describe('collectContestItems', () => {
  const lists: [string, string] = [
    listHtml(listRow(1, { title: '선행' })),
    listHtml(listRow(1, { title: '후행' }), listRow(2)),
  ];

  const failing = (urls: readonly string[]) => {
    const { fetch } = mockFetch({ lists, dacon: [daconEntry(3)] });
    return vi.fn<typeof globalThis.fetch>(async (input, init) =>
      urls.includes(String(input)) ? new Response('', { status: 500 }) : fetch(input, init),
    );
  };

  it('3개 소스를 병렬 수집하고 선행 항목을 남겨 중복 제거한다', async () => {
    const { fetch } = mockFetch({ lists, dacon: [daconEntry(3)] });
    const pending = collectContestItems({ now: NOW, fetch });

    // 첫 응답을 기다리기 전에 3개 요청이 모두 시작되어야 한다.
    expect(fetch).toHaveBeenCalledTimes(3);
    const result = await pending;
    expect(result.items.map(({ id }) => id)).toEqual([wevityId(1), wevityId(2), daconId(3)]);
    expect(result.items[0]!.title).toBe('선행');
    expect(result).toMatchObject({ rawCount: 4, failedSourceCount: 0 });
  });

  it.each([
    [[WEVITY_LIST_URLS[0]], [wevityId(1), wevityId(2), daconId(3)]],
    [[WEVITY_LIST_URLS[1], DACON_API_URL], [wevityId(1)]],
  ])('%j 실패를 격리한다', async (urls, ids) => {
    const result = await collectContestItems({ now: NOW, fetch: failing(urls) });

    expect(result.failedSourceCount).toBe(urls.length);
    expect(result.items.map(({ id }) => id)).toEqual(ids);
  });

  const overriding = (target: string, respond: () => Response) => {
    const { fetch } = mockFetch({ lists, dacon: [daconEntry(3)] });
    return vi.fn<typeof globalThis.fetch>(async (input, init) =>
      String(input) === target ? respond() : fetch(input, init),
    );
  };

  it.each([
    ['unsupported_content_type', 'text/html'],
    ['invalid_json', 'application/json'],
  ])('데이콘 %s를 원문 노출 없이 격리한다', async (reason, type) => {
    const fetch = overriding(
      DACON_API_URL,
      () => new Response('<html>raw-snippet', { headers: { 'content-type': type } }),
    );

    await expect(collect(fetch)).resolves.toMatchObject({ failedSourceCount: 1 });
    expect(lines.join('\n')).toContain(`reason=${reason}`);
    expect(lines.join('\n')).not.toContain('raw-snippet');
  });

  it.each([
    'http://127.0.0.1/admin',
    'https://evil.example/x',
    'http://www.wevity.com/',
    'https://www.wevity.com:8080/',
  ])('목록 리다이렉트 %s를 요청 전에 차단한다', async (location) => {
    const fetch = overriding(WEVITY_LIST_URLS[0], () => redirect(location));

    await expect(collect(fetch)).resolves.toMatchObject({ failedSourceCount: 1 });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(lines.join('\n')).toContain('reason=unsafe_url');
  });

  it('소스별 로그에 sourceLabel과 durationMs를 남긴다', async () => {
    await collect(failing([DACON_API_URL]));

    for (const label of ['"wevity:cidx=20"', '"wevity:cidx=21"', 'dacon']) {
      // 값에 `=`가 있으면 로거가 따옴표로 감싼다.
      expect(lines.join('\n')).toContain(`sourceLabel=${label}`);
    }
    const summaries = lines.filter((line) => /source\.(parsed|error)/.test(line));
    expect(summaries).toHaveLength(3);
    expect(summaries.every((line) => /durationMs=\d+/.test(line))).toBe(true);
  });

  it('3개 모두 실패하면 throw', async () => {
    const fetch = failing([...WEVITY_LIST_URLS, DACON_API_URL]);
    await expect(collectContestItems({ now: NOW, fetch })).rejects.toThrow('모든 대회 소스');
  });
});

const day = (id: number) => `2027-01-${String(id).padStart(2, '0')}`;

const agedItem = (daysAgo: number, deadline?: string) => ({
  recordedAt: new Date(NOW.getTime() - daysAgo * DAY).toISOString(),
  decision: 'rejected' as const,
  ...(deadline && { deadline }),
});

const closedDetail = () => htmlResponse(detailHtml({ 접수기간: '2026-12-01 ~ 2026-12-27' }));
const serverError = () => new Response('', { status: 500 });

describe('runContestJob', () => {
  const lists: [string, string] = [listHtml(listRow(1)), listHtml()];

  it('신규가 없으면 상세·Gemini·Discord를 호출하지 않는다', async () => {
    const recorded = { recordedAt: NOW.toISOString(), decision: 'selected' as const };
    const before = await seedState({ [wevityId(1)]: recorded, [daconId(2)]: recorded });
    const mock = mockFetch({ lists, dacon: [daconEntry(2)] });

    await expect(run({ fetch: mock.fetch })).resolves.toMatchObject({
      status: 'no_new_items',
      collectedCount: 2,
      newCount: 0,
    });
    expect(mock.fetch).toHaveBeenCalledTimes(3);
    expect(await readStateText()).toBe(before);
  });

  it('webhook이 없으면 Gemini 호출 전에 throw', async () => {
    const mock = mockFetch({ lists });

    await expect(run({ fetch: mock.fetch, webhookUrl: '' })).rejects.toThrow(
      'DISCORD_WEBHOOK_CONTEST',
    );
    expect(mock.details).toHaveLength(0);
    expect(mock.gemini).toHaveLength(0);
    expect(mock.sent).toHaveLength(0);
    await expect(readStateText()).rejects.toThrow('ENOENT');
  });

  it('상세에서 마감이 확인되면 두 번 실행해도 Gemini·Discord를 호출하지 않는다', async () => {
    const mock = mockFetch({ lists, detail: closedDetail });

    for (let i = 0; i < 2; i += 1) {
      await expect(run({ fetch: mock.fetch })).resolves.toMatchObject({
        status: 'no_new_items',
        newCount: 0,
        filteredClosedCount: 1,
      });
    }
    expect(mock.gemini).toHaveLength(0);
    expect(mock.sent).toHaveLength(0);
    expect(lines.join('\n')).toContain('detail.filtered_closed');
  });

  it('마감 항목이 섞이면 유효한 항목만 LLM에 전달한다', async () => {
    const mock = mockFetch({
      lists: [listHtml(listRow(1), listRow(2)), listHtml()],
      detail: (url) => (url === wevityLink(1) ? closedDetail() : htmlResponse(DETAIL)),
      llm: { selected: [selection(wevityId(2))] },
    });

    await expect(run({ fetch: mock.fetch })).resolves.toMatchObject({
      status: 'sent',
      newCount: 1,
      rejectedCount: 0,
      filteredClosedCount: 1,
    });
    expect(mock.gemini[0]).toContain('공모전 2');
    expect(mock.gemini[0]).not.toContain('공모전 1');
    expect(Object.keys(await readState())).toEqual([wevityId(2)]);
  });

  it('상세 실패로 마감일을 모르면 deadline 없이 저장하고 90일 보관한다', async () => {
    const runAt = (ix: number, daysLater: number) =>
      run({
        now: new Date(NOW.getTime() + daysLater * DAY),
        fetch: mockFetch({ lists: [listHtml(listRow(ix)), listHtml()], detail: serverError }).fetch,
      });

    await runAt(1, 0);
    expect((await readState())[wevityId(1)]).toEqual({
      recordedAt: NOW.toISOString(),
      decision: 'rejected',
    });
    await runAt(2, 89);
    expect(await readState()).toHaveProperty([wevityId(1)]);
    await runAt(3, 91);
    expect(await readState()).not.toHaveProperty([wevityId(1)]);
  });

  it('LlmFormatError면 전송하지 않고 state를 바꾸지 않는다', async () => {
    const before = await seedState({});
    const mock = mockFetch({ lists, llm: 'not json' });

    await expect(run({ fetch: mock.fetch })).rejects.toThrow(LlmFormatError);
    expect(mock.sent).toHaveLength(0);
    expect(await readStateText()).toBe(before);
  });

  it('sent: selected·rejected를 deadline과 함께 저장한다', async () => {
    const mock = mockFetch({
      lists,
      dacon: [daconEntry(2)],
      llm: { selected: [selection(wevityId(1))] },
    });

    await expect(run({ fetch: mock.fetch })).resolves.toMatchObject({
      status: 'sent',
      selectedCount: 1,
      rejectedCount: 1,
      sentCount: 1,
    });
    expect(mock.details).toEqual([wevityLink(1)]);
    expect(mock.sent).toHaveLength(1);
    expect(await readState()).toEqual({
      [wevityId(1)]: {
        recordedAt: NOW.toISOString(),
        decision: 'selected',
        deadline: '2027-01-07',
      },
      [daconId(2)]: { recordedAt: NOW.toISOString(), decision: 'rejected', deadline: '2027-01-20' },
    });
  });

  it('추출한 posterUrl을 Discord embed 이미지로 보낸다', async () => {
    const mock = mockFetch({
      lists,
      dacon: [daconEntry(2, { logo_cpt: 'logo.jpeg' })],
      detail: () => htmlResponse(DETAIL + og('https://img.example/og.jpg')),
      llm: { selected: [selection(wevityId(1)), selection(daconId(2))] },
    });

    await run({ fetch: mock.fetch });

    const embeds = mock.sent[0]!.embeds as Array<{ image?: { url: string } }>;
    expect(embeds.map(({ image }) => image?.url).toSorted()).toEqual(
      [
        'https://dacon.s3.ap-northeast-2.amazonaws.com/competition/2/logo_cpt.jpeg',
        'https://img.example/og.jpg',
      ].toSorted(),
    );
  });

  it('selected_zero: 전송 없이 rejected를 deadline과 함께 저장한다', async () => {
    const mock = mockFetch({ lists, dacon: [daconEntry(2)] });

    await expect(run({ fetch: mock.fetch })).resolves.toMatchObject({
      status: 'selected_zero',
      rejectedCount: 2,
      sentCount: 0,
    });
    expect(mock.sent).toHaveLength(0);
    expect(await readState()).toMatchObject({
      [wevityId(1)]: { decision: 'rejected', deadline: '2027-01-07' },
      [daconId(2)]: { decision: 'rejected', deadline: '2027-01-20' },
    });
  });

  it('2배치 전송이 실패하면 1배치 selected만 저장한다 (NON_NEGOTIABLES #10/#11)', async () => {
    const ids = Array.from({ length: 12 }, (_, i) => i + 1);
    const mock = mockFetch({
      dacon: ids.map((id) => daconEntry(id, { period_end: `${day(id)} 18:00:00` })),
      // 12번은 rejected로 남긴다.
      llm: { selected: ids.slice(0, 11).map((id) => selection(daconId(id))) },
      discord: (call) => new Response(null, { status: call === 1 ? 204 : 400 }),
    });

    await expect(run({ fetch: mock.fetch })).rejects.toThrow(DiscordWebhookError);
    expect(mock.sent.map(({ embeds }) => embeds.length)).toEqual([10, 1]);
    expect(await readState()).toEqual(
      Object.fromEntries(
        ids
          .slice(0, 10)
          .map((id) => [
            daconId(id),
            { recordedAt: NOW.toISOString(), decision: 'selected', deadline: day(id) },
          ]),
      ),
    );
  });

  it('마감 경과·보관 기간 초과 항목만 정리한다 (NON_NEGOTIABLES #12)', async () => {
    await seedState({
      expired: agedItem(1, '2026-12-27'),
      today: agedItem(1, '2026-12-28'),
      'future-old': agedItem(120, '2027-01-10'),
      'unknown-89': agedItem(89),
      'unknown-91': agedItem(91),
    });
    const mock = mockFetch({ lists });

    await run({ fetch: mock.fetch });

    expect(Object.keys(await readState()).toSorted()).toEqual(
      ['future-old', 'today', 'unknown-89', wevityId(1)].toSorted(),
    );
  });

  it('로그에 webhookUrl·geminiApiKey 평문을 남기지 않는다 (DR-014)', async () => {
    const leak = () => new Error(`실패 ${WEBHOOK} ${API_KEY}`);
    const mock = mockFetch({
      lists,
      detail: () => {
        throw leak();
      },
      llm: { selected: [selection(wevityId(1))] },
      discord: () => {
        throw leak();
      },
    });

    await expect(run({ fetch: mock.fetch })).rejects.toThrow(DiscordWebhookError);

    const output = lines.join('\n');
    expect(output).toContain('detail.error');
    expect(output).toContain('***');
    expect(output).not.toContain(API_KEY);
    expect(output).not.toContain('webhook-secret-token');
  });
});
