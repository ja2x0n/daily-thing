import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  buildContestEmbeds,
  buildGmailEmbeds,
  buildNewsEmbeds,
  chunkEmbeds,
  countEmbedChars,
  DiscordWebhookError,
  sanitizeEmbed,
  sendDiscordWebhook,
} from '../src/shared/discord.js';
import { createLogger } from '../src/shared/logger.js';
import { resolveBriefingSlot } from '../src/shared/types.js';
import type {
  BriefingSlot,
  DiscordWebhookPayload,
  SummarizedContestItem,
  SummarizedEmailItem,
  SummarizedNewsItem,
  TrackedDiscordEmbed,
} from '../src/shared/types.js';

const URL_SECRET = 'https://discord.invalid/api/webhooks/1/super-secret-token';

const news = (overrides: Partial<SummarizedNewsItem> = {}): SummarizedNewsItem => ({
  id: 'geeknews:1',
  source: 'geeknews',
  sourceName: 'GeekNews',
  category: 'dev',
  title: '제목',
  link: 'https://example.com/1',
  summaryLines: ['하나', '둘', '셋'],
  careerPoint: '관점',
  publishedAt: '2026-12-27T09:00:00+09:00',
  ...overrides,
});

const tracked = (count: number, size = 1): TrackedDiscordEmbed[] =>
  Array.from({ length: count }, (_, i) => ({
    itemId: `id-${i}`,
    embed: { description: 'x'.repeat(size) },
  }));

const reply = (status: number, body?: unknown, headers?: Record<string, string>) =>
  new Response(body === undefined ? null : JSON.stringify(body), { status, headers });

/** 순서대로 응답하고, 마지막 항목을 반복한다. Error는 reject한다. */
function mockFetch(...steps: (number | Error | (() => Response))[]) {
  let call = 0;
  return vi.fn<typeof fetch>(async () => {
    const step = steps[Math.min(call++, steps.length - 1)] ?? 204;
    if (step instanceof Error) throw step;
    return typeof step === 'number' ? reply(step) : step();
  });
}
const kst = (time: string) => new Date(`2026-12-28T${time}:00+09:00`);
const mockSleep = () => vi.fn<(ms: number) => Promise<void>>(async () => {});

describe('buildNewsEmbeds', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const now = new Date('2026-12-27T15:30:00Z'); // KST 2026-12-28 00:30
  const society = (overrides: Partial<SummarizedNewsItem> = {}) =>
    news({ id: 'yna:2', category: 'society', sourceName: '연합뉴스', ...overrides });

  it('빈 배열이면 []', () => {
    expect(buildNewsEmbeds([])).toEqual([]);
  });

  it('헤더 없이 dev → society 순으로 기사별 카드를 만들고 마지막 카드에만 footer를 붙인다', () => {
    const cards = buildNewsEmbeds([society(), news()], { now });

    expect(cards).toEqual([
      {
        itemId: 'geeknews:1',
        embed: {
          color: 0x2563eb,
          description: [
            '-# 01 · 개발·테크 · GeekNews · [원문 보기](https://example.com/1)',
            '### 제목',
            '',
            '`핵심` **하나**',
            '',
            '`배경` 둘',
            '',
            '`영향` 셋',
            '',
            '> **관점** · 관점',
          ].join('\n'),
        },
      },
      {
        itemId: 'yna:2',
        embed: {
          color: 0x0d9488,
          description: [
            '-# 02 · 사회·경제 · 연합뉴스 · [원문 보기](https://example.com/1)',
            '### 제목',
            '',
            '`핵심` **하나**',
            '',
            '`배경` 둘',
            '',
            '`영향` 셋',
            '',
            '> **관점** · 관점',
          ].join('\n'),
          footer: { text: '아침 브리핑 · 2026-12-28 · 총 2건' },
        },
      },
    ]);
    expect(cards.every((card) => card.embed.title === undefined)).toBe(true);
    expect(cards[0]?.embed.footer).toBeUndefined();
  });

  it.each([
    ['dev', news()],
    ['society', society()],
  ])('%s만 1건이면 카드 1장이고 footer를 포함한다', (_category, item) => {
    const cards = buildNewsEmbeds([item], { now });
    expect(cards).toHaveLength(1);
    expect(cards[0]?.embed.footer).toEqual({ text: '아침 브리핑 · 2026-12-28 · 총 1건' });
  });

  it.each<[BriefingSlot, string]>([
    ['morning', '아침 브리핑'],
    ['afternoon', '오후 브리핑'],
    ['evening', '저녁 브리핑'],
  ])('%s 슬롯은 마지막 카드 footer에 %s 라벨을 쓴다', (slot, label) => {
    const [card] = buildNewsEmbeds([news()], { slot, dateLabel: 'D' });
    expect(card?.embed.title).toBeUndefined();
    expect(card?.embed.footer?.text).toBe(`${label} · D · 총 1건`);
  });

  it('slot 미지정 시 now 기준이며 process.env.NEWS_SLOT을 읽지 않는다', () => {
    vi.stubEnv('NEWS_SLOT', 'evening');
    const [card] = buildNewsEmbeds([news()], { now });
    expect(card?.embed.footer?.text).toBe('아침 브리핑 · 2026-12-28 · 총 1건');
  });

  it('비-HTTP URL은 원문 링크를 생략하고, 괄호는 이스케이프하며, 줄바꿈은 공백으로 바꾼다', () => {
    const [first, second] = buildNewsEmbeds([
      news({ link: 'javascript:alert(1)' }),
      news({
        id: 'geeknews:2',
        link: 'https://example.com/a_(b)',
        title: '첫 줄\n둘째 줄',
        summaryLines: ['하\r\n나', '둘\n\n셋', ' 넷 '],
        careerPoint: '관\n점',
      }),
    ]);

    expect(first?.embed.description?.split('\n')[0]).toBe('-# 01 · 개발·테크 · GeekNews');
    expect(second?.embed.description).toBe(
      [
        '-# 02 · 개발·테크 · GeekNews · [원문 보기](https://example.com/a_%28b%29)',
        '### 첫 줄 둘째 줄',
        '',
        '`핵심` **하 나**',
        '',
        '`배경` 둘 셋',
        '',
        '`영향` 넷',
        '',
        '> **관점** · 관 점',
      ].join('\n'),
    );
  });

  it('공백이 있는 링크는 정규화해 원문 보기 링크로 만든다', () => {
    const [card] = buildNewsEmbeds([news({ link: 'https://example.com/a b' })]);
    expect(card?.embed.description).toContain('[원문 보기](https://example.com/a%20b)');
  });

  it('10건 이상이면 번호를 01~12로 패딩하고 chunkEmbeds가 10장/2장으로 나눈다', () => {
    const items = Array.from({ length: 12 }, (_, idx) => news({ id: `id-${idx + 1}` }));
    const cards = buildNewsEmbeds(items, { slot: 'morning', dateLabel: 'D' });

    expect(cards).toHaveLength(12);
    expect(cards.map((c) => c.embed.description?.match(/^-# (\d+)/)?.[1])).toEqual([
      '01',
      '02',
      '03',
      '04',
      '05',
      '06',
      '07',
      '08',
      '09',
      '10',
      '11',
      '12',
    ]);
    expect(cards.slice(0, 11).every((c) => c.embed.footer === undefined)).toBe(true);
    expect(cards[11]?.embed.footer?.text).toBe('아침 브리핑 · D · 총 12건');

    const batches = chunkEmbeds(cards);
    expect(batches.map((b) => b.embeds.length)).toEqual([10, 2]);
    expect(batches.flatMap((b) => b.itemIds)).toEqual(items.map((item) => item.id));
  });

  it('블록 하나가 4,096자를 넘으면 잘라서 카드 1장에 담는다', () => {
    const cards = buildNewsEmbeds([news({ careerPoint: 'x'.repeat(5_000) })]);
    expect(cards).toHaveLength(1);
    expect(cards[0]?.embed.description).toHaveLength(4_096);
  });
});

const mail = (overrides: Partial<SummarizedEmailItem> = {}): SummarizedEmailItem => ({
  id: 'gmail:1',
  importance: 'urgent',
  category: '대회',
  senderDisplay: '발신처',
  subject: '제목',
  summaryLines: ['핵심입니다.', '세부입니다.'],
  actionRequired: '신청서를 제출합니다.',
  receivedAt: '2026-12-27T15:05:00.000Z', // KST 12/28 00:05
  ...overrides,
});

const gmailDescription = (number: string, label: string) =>
  [
    `-# ${number} · ${label} · 대회 · 12/28 00:05`,
    '### 제목',
    '',
    '`발신` 발신처',
    '',
    '`요약` **핵심입니다.**',
    '',
    '`세부` 세부입니다.',
    '',
    '> **할 일** · 신청서를 제출합니다.',
  ].join('\n');

describe('buildGmailEmbeds', () => {
  const now = new Date('2026-12-27T15:30:00Z'); // KST 2026-12-28 00:30

  it('빈 배열이면 []', () => {
    expect(buildGmailEmbeds([])).toEqual([]);
  });

  it('중요도별 색상·라벨·본문을 만들고 마지막 카드에만 footer를 붙인다', () => {
    const cards = buildGmailEmbeds(
      [
        mail(),
        mail({ id: 'gmail:2', importance: 'high' }),
        mail({ id: 'gmail:3', importance: 'normal' }),
      ],
      { now },
    );

    expect(cards).toEqual([
      {
        itemId: 'gmail:1',
        embed: { color: 0xdc2626, description: gmailDescription('01', '긴급') },
      },
      {
        itemId: 'gmail:2',
        embed: { color: 0xd97706, description: gmailDescription('02', '중요') },
      },
      {
        itemId: 'gmail:3',
        embed: {
          color: 0xfbbf24,
          description: gmailDescription('03', '참고'),
          footer: { text: '지메일 요약 · 2026-12-28 · 중요 3건' },
        },
      },
    ]);
  });

  it.each([undefined, '   '])('actionRequired가 %j이면 할 일 줄을 생략한다', (actionRequired) => {
    const [card] = buildGmailEmbeds([mail({ actionRequired })]);
    expect(card?.embed.description).not.toContain('> **할 일**');
    expect(card?.embed.description?.endsWith('`세부` 세부입니다.')).toBe(true);
  });

  it('receivedAt이 유효하지 않으면 시각을 생략한다', () => {
    const [card] = buildGmailEmbeds([mail({ receivedAt: 'invalid' })]);
    expect(card?.embed.description?.split('\n')[0]).toBe('-# 01 · 긴급 · 대회');
  });

  it('필드 안의 개행을 공백으로 바꾼다', () => {
    const [card] = buildGmailEmbeds([
      mail({
        category: '대\n회',
        subject: '첫 줄\r\n둘째 줄',
        senderDisplay: '발신\n처',
        summaryLines: ['핵\n\n심', '세\n부'],
        actionRequired: '제\n출',
      }),
    ]);
    for (const text of [
      '· 대 회 ·',
      '### 첫 줄 둘째 줄\n',
      '`발신` 발신 처\n',
      '**핵 심**',
      '`세부` 세 부\n',
      '· 제 출',
    ]) {
      expect(card?.embed.description).toContain(text);
    }
  });

  it('발신자 표시명의 Discord 마크다운 메타문자를 이스케이프한다', () => {
    const [card] = buildGmailEmbeds([
      mail({ senderDisplay: '[악성](https://evil.example) **굵게** _기울임_ `코드`' }),
    ]);
    expect(card?.embed.description).toContain(
      '`발신` \\[악성\\](https://evil.example) \\*\\*굵게\\*\\* \\_기울임\\_ \\`코드\\`',
    );
  });

  it('설명은 4,096자로 자른다', () => {
    const [card] = buildGmailEmbeds([mail({ actionRequired: 'x'.repeat(5_000) })]);
    expect(card?.embed.description).toHaveLength(4_096);
  });
});

describe('resolveBriefingSlot', () => {
  it.each([
    ['00:00', 'morning'],
    ['11:59', 'morning'],
    ['12:00', 'afternoon'],
    ['18:59', 'afternoon'],
    ['19:00', 'evening'],
    ['23:59', 'evening'],
  ])('KST %s → %s', (time, slot) => {
    expect(resolveBriefingSlot(undefined, {}, kst(time))).toBe(slot);
  });

  it('explicit > NEWS_SLOT > now 순이다', () => {
    const env = { NEWS_SLOT: 'afternoon' };
    expect(resolveBriefingSlot(' Evening ', env, kst('08:00'))).toBe('evening');
    expect(resolveBriefingSlot(undefined, env, kst('08:00'))).toBe('afternoon');
  });

  it.each(['auto', 'AUTO', '', '   '])('%j는 무시한다', (value) => {
    expect(resolveBriefingSlot(value, { NEWS_SLOT: value }, kst('08:00'))).toBe('morning');
    expect(resolveBriefingSlot(value, { NEWS_SLOT: 'evening' }, kst('08:00'))).toBe('evening');
  });

  it('알 수 없는 값은 RangeError', () => {
    expect(() => resolveBriefingSlot('noon', {})).toThrow(RangeError);
    expect(() => resolveBriefingSlot(undefined, { NEWS_SLOT: 'noon' })).toThrow(RangeError);
  });
});

describe('sanitizeEmbed', () => {
  const long = 'x'.repeat(7_000);

  it('필드별 상한으로 자른다', () => {
    const title = sanitizeEmbed({ title: long }).title;
    expect(title).toHaveLength(256);
    expect(title?.endsWith('…')).toBe(true);
    expect(sanitizeEmbed({ description: long }).description).toHaveLength(4_096);
    expect(sanitizeEmbed({ footer: { text: long } }).footer?.text).toHaveLength(2_048);
    const [field] = sanitizeEmbed({ fields: [{ name: long, value: long }] }).fields ?? [];
    expect(field?.name).toHaveLength(256);
    expect(field?.value).toHaveLength(1_024);
  });

  it.each(['javascript:alert(1)', 'not-a-url', '/news/1', ''])(
    '유효하지 않은 url %j은 제거한다',
    (url) => {
      expect(sanitizeEmbed({ title: 't', url })).toEqual({ title: 't' });
    },
  );

  it.each(['https://example.com/1', 'http://example.com/1'])('%s은 유지한다', (url) => {
    expect(sanitizeEmbed({ url }).url).toBe(url);
  });

  it('총합을 6,000자 이하로 줄인다', () => {
    const input = {
      title: long,
      description: long,
      footer: { text: long },
      fields: [
        { name: 'n', value: long },
        { name: 'm', value: long },
      ],
    };
    const snapshot = structuredClone(input);

    expect(countEmbedChars(sanitizeEmbed(input))).toBeLessThanOrEqual(6_000);
    expect(input).toEqual(snapshot);
  });

  it('긴 field name만으로 넘쳐도 6,000자 이하이고 빈 value를 남기지 않는다', () => {
    const result = sanitizeEmbed({
      fields: Array.from({ length: 30 }, () => ({ name: long, value: long })),
    });

    expect(countEmbedChars(result)).toBeLessThanOrEqual(6_000);
    expect(result.fields?.length).toBeGreaterThan(0);
    expect(result.fields?.every((field) => field.value.length > 0)).toBe(true);
  });
});

describe('chunkEmbeds', () => {
  it('itemId와 itemIds를 순서대로 중복 없이 수집한다', () => {
    const embed = { description: 'x' };
    const [batch] = chunkEmbeds([
      { itemId: 'a', embed },
      { itemIds: ['b', 'c'], embed },
      { itemId: 'd', itemIds: ['d', 'a', 'e'], embed },
    ]);
    expect(batch?.itemIds).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('같은 itemId는 배치 안에서 한 번만 담는다', () => {
    const [batch] = chunkEmbeds([...tracked(1), ...tracked(1)]);
    expect(batch?.embeds).toHaveLength(2);
    expect(batch?.itemIds).toEqual(['id-0']);
  });

  it('10개 단위로 나누고 itemId를 빠짐·중복 없이 담는다', () => {
    const items = tracked(23);
    const batches = chunkEmbeds(items);

    expect(batches.map((batch) => batch.embeds.length)).toEqual([10, 10, 3]);
    expect(batches.flatMap((batch) => batch.itemIds)).toEqual(items.map((i) => i.itemId));
  });

  it('6,000자를 넘으면 조기 분할하고 정확히 6,000자는 한 배치다', () => {
    expect(chunkEmbeds(tracked(2, 3_000)).map((b) => b.totalChars)).toEqual([6_000]);
    const batches = chunkEmbeds(tracked(3, 3_000).concat({ embed: { description: 'h' } }));

    expect(batches.map((b) => b.totalChars)).toEqual([6_000, 3_001]);
    expect(batches.map((b) => b.itemIds)).toEqual([['id-0', 'id-1'], ['id-2']]);
  });
});

describe('sendDiscordWebhook', () => {
  it('모든 payload에 allowed_mentions { parse: [] }를 넣는다', async () => {
    const fetch = mockFetch(204);
    await sendDiscordWebhook(URL_SECRET, tracked(11), { fetch, sleep: mockSleep() });

    expect(fetch).toHaveBeenCalledTimes(2);
    for (const [, init] of fetch.mock.calls) {
      const payload = JSON.parse(String(init?.body)) as DiscordWebhookPayload;
      expect(payload.allowed_mentions).toEqual({ parse: [] });
    }
  });

  it.each([200, 204])('HTTP %i 성공 직후 onBatchSuccess를 호출한다', async (status) => {
    const events: string[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      events.push('fetch');
      return reply(status);
    });
    const result = await sendDiscordWebhook(URL_SECRET, tracked(11), {
      fetch,
      sleep: mockSleep(),
      onBatchSuccess: async (ids) => {
        events.push(`saved:${ids.length}`);
      },
    });

    expect(events).toEqual(['fetch', 'saved:10', 'fetch', 'saved:1']);
    expect(result).toEqual({
      totalBatches: 2,
      sentBatches: 2,
      sentItemIds: tracked(11).map((i) => i.itemId),
    });
  });

  it('itemId가 없는 배치는 콜백을 호출하지 않는다', async () => {
    const onBatchSuccess = vi.fn(async () => {});
    await sendDiscordWebhook(URL_SECRET, [{ embed: { title: 'h' } }], {
      fetch: mockFetch(204),
      sleep: mockSleep(),
      onBatchSuccess,
    });
    expect(onBatchSuccess).not.toHaveBeenCalled();
  });

  it.each([
    ['Retry-After 헤더(소수 초)', () => reply(429, undefined, { 'Retry-After': '1.5' }), 1_500],
    ['body retry_after', () => reply(429, { retry_after: 0.75 }), 750],
  ])('429는 %s만큼 대기 후 재시도한다', async (_name, limited, delay) => {
    const fetch = mockFetch(limited, 204);
    const sleep = mockSleep();
    const result = await sendDiscordWebhook(URL_SECRET, tracked(1), { fetch, sleep });

    expect(sleep.mock.calls).toEqual([[delay]]);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(result.sentItemIds).toEqual(['id-0']);
  });

  it.each([
    ['0', 250],
    ['3600', 60_000],
  ])('429 Retry-After %s초는 %ims로 제한한다', async (seconds, delay) => {
    const sleep = mockSleep();
    await sendDiscordWebhook(URL_SECRET, tracked(1), {
      fetch: mockFetch(() => reply(429, undefined, { 'Retry-After': seconds }), 204),
      sleep,
    });
    expect(sleep.mock.calls).toEqual([[delay]]);
  });

  it.each([500, 503, new TypeError('network down')])(
    '%s는 지수 백오프로 재시도해 성공한다',
    async (failure) => {
      const fetch = mockFetch(failure, failure, 204);
      const sleep = mockSleep();
      await sendDiscordWebhook(URL_SECRET, tracked(1), { fetch, sleep });

      expect(fetch).toHaveBeenCalledTimes(3);
      expect(sleep.mock.calls).toEqual([[1_000], [2_000]]);
    },
  );

  it('재시도를 소진하면 retryable 오류를 던진다', async () => {
    const fetch = mockFetch(500);
    const sleep = mockSleep();

    await expect(
      sendDiscordWebhook(URL_SECRET, tracked(1), { fetch, sleep }),
    ).rejects.toMatchObject({ status: 500, retryable: true });
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(sleep.mock.calls).toEqual([[1_000], [2_000], [4_000]]);
  });

  it.each([400, 404])('%i는 즉시 실패한다', async (status) => {
    const fetch = mockFetch(status);
    const sleep = mockSleep();

    await expect(
      sendDiscordWebhook(URL_SECRET, tracked(1), { fetch, sleep }),
    ).rejects.toMatchObject({ status, retryable: false });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it.each([400, new TypeError(`fetch failed: ${URL_SECRET}`)])(
    '2번째 배치 실패(%s) 시 1번째 ID만 담고 URL을 노출하지 않는다',
    async (failure) => {
      const error: unknown = await sendDiscordWebhook(URL_SECRET, tracked(11), {
        fetch: mockFetch(204, failure),
        sleep: mockSleep(),
      }).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(DiscordWebhookError);
      const webhookError = error as DiscordWebhookError;
      expect(webhookError.batchIndex).toBe(1);
      expect(webhookError.sentItemIds).toEqual(tracked(10).map((i) => i.itemId));
      expect(webhookError.message).not.toContain(URL_SECRET);
      expect(webhookError.message).not.toContain('super-secret-token');
      expect(webhookError.cause).toBeUndefined();
    },
  );

  it('onBatchSuccess가 예외를 던지면 그대로 전파하고 이후 배치를 중단한다', async () => {
    const failure = new Error('save failed');
    const fetch = mockFetch(204);

    await expect(
      sendDiscordWebhook(URL_SECRET, tracked(11), {
        fetch,
        sleep: mockSleep(),
        onBatchSuccess: async () => {
          throw failure;
        },
      }),
    ).rejects.toBe(failure);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('요청·응답·저장·오류 로그를 남기고 webhook URL을 노출하지 않는다', async () => {
    const sink = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const logger = createLogger('test.discord', { sink, secrets: [URL_SECRET] });

    await sendDiscordWebhook(URL_SECRET, tracked(1), {
      fetch: mockFetch(204),
      sleep: mockSleep(),
      onBatchSuccess: async () => {},
      logger,
    });
    const okLogs = sink.log.mock.calls.flat().join('\n');
    expect(okLogs).toContain('discord.prepare');
    expect(okLogs).toContain('discord.request');
    expect(okLogs).toContain('discord.response');
    expect(okLogs).toContain('discord.batch_saved');
    expect(okLogs).not.toContain(URL_SECRET);
    expect(okLogs).not.toContain('super-secret-token');

    await expect(
      sendDiscordWebhook(URL_SECRET, tracked(1), {
        fetch: mockFetch(400),
        sleep: mockSleep(),
        logger,
      }),
    ).rejects.toThrow(DiscordWebhookError);
    const errLogs = [...sink.warn.mock.calls, ...sink.error.mock.calls].flat().join('\n');
    expect(errLogs).toContain('discord.response');
    expect(errLogs).toContain('discord.error');
    expect(errLogs).not.toContain(URL_SECRET);
    expect(errLogs).not.toContain('super-secret-token');
  });
});

const summarizedContest = (
  overrides: Partial<SummarizedContestItem> = {},
): SummarizedContestItem => ({
  id: 'wevity:1',
  source: 'wevity',
  sourceName: '위비티',
  title: '대회 제목',
  link: 'https://example.com/c',
  organizer: '주최사',
  eligibility: '대학생',
  prize: '상금 100만원',
  deadline: '2027-01-10',
  daysRemaining: 12,
  summary: '요약입니다.',
  fitReason: '추천합니다.',
  ...overrides,
});

describe('Phase 3 Contest buildContestEmbeds', () => {
  const now = new Date('2026-12-28T15:30:00Z'); // KST 2026-12-29 00:30
  const describeOf = (overrides: Partial<SummarizedContestItem>) =>
    buildContestEmbeds([summarizedContest(overrides)], { now })[0]!.embed.description!;
  const headerOf = (overrides: Partial<SummarizedContestItem>) =>
    describeOf(overrides).split('\n')[0];

  it('빈 배열이면 []', () => {
    expect(buildContestEmbeds([])).toEqual([]);
  });

  it.each<[number | undefined, number]>([
    [0, 0x7c3aed],
    [14, 0x7c3aed],
    [15, 0xa78bfa],
    [undefined, 0xa78bfa],
    [-1, 0xa78bfa],
    [-3, 0xa78bfa],
  ])('daysRemaining %s의 색상', (daysRemaining, color) => {
    expect(
      buildContestEmbeds([summarizedContest({ daysRemaining })], { now })[0]!.embed.color,
    ).toBe(color);
  });

  it.each<[string | undefined, number | undefined, string]>([
    ['2027-01-10', 0, ' · D-Day (2027-01-10 마감)'],
    ['2027-01-10', 12, ' · D-12 (2027-01-10 마감)'],
    ['2027-01-10', -3, ' · D+3 (2027-01-10 마감)'],
    ['2027-01-10', undefined, ' · 2027-01-10 마감'],
    [undefined, 5, ' · D-5'],
    [undefined, undefined, ''],
  ])('마감 문구: deadline %s, daysRemaining %s', (deadline, daysRemaining, label) => {
    expect(headerOf({ deadline, daysRemaining })).toBe(
      `-# 01 · 위비티${label} · [공고 보기](https://example.com/c)`,
    );
  });

  it('외부 HTML 필드의 마크다운을 이스케이프한다', () => {
    const description = describeOf({
      sourceName: '[출처]',
      eligibility: '**대상**',
      organizer: '_주최_',
      prize: '`상금`',
    });
    for (const escaped of ['\\[출처\\]', '\\*\\*대상\\*\\*', '\\_주최\\_', '\\`상금\\`']) {
      expect(description).toContain(escaped);
    }
  });

  it.each(['title', 'summary', 'fitReason'] as const)(
    '%s의 마크다운·링크 문법을 이스케이프한다',
    (field) => {
      const description = describeOf({
        [field]: '[무료 신청](https://phishing.example) **강조** [제10회] SW_AI *특별*',
      });
      expect(description).toContain(
        '\\[무료 신청\\](https://phishing.example) \\*\\*강조\\*\\* \\[제10회\\] SW\\_AI \\*특별\\*',
      );
      expect(description).not.toContain('[무료 신청](');
    },
  );

  it.each([undefined, '   '])('organizer·prize가 %o이면 생략한다', (value) => {
    const description = describeOf({ organizer: value, prize: value });
    expect(description).not.toContain('주최');
    expect(description).not.toContain('혜택');
  });

  it('URL을 정규화하고 괄호를 인코딩한다', () => {
    expect(headerOf({ link: 'https://example.com/a b(1)' })).toContain(
      '[공고 보기](https://example.com/a%20b%281%29)',
    );
  });

  it('비-HTTP 링크는 생략한다', () => {
    expect(describeOf({ link: 'javascript:alert(1)' })).not.toContain('공고 보기');
  });

  it('카드마다 itemId를 담고 마지막 카드에만 footer를 붙인다', () => {
    const items = [summarizedContest(), summarizedContest({ id: 'dacon:2' })];
    const cards = buildContestEmbeds(items, { now });

    expect(cards.map(({ itemId }) => itemId)).toEqual(['wevity:1', 'dacon:2']);
    expect(cards[0]!.embed.footer).toBeUndefined();
    expect(cards[1]!.embed.footer).toEqual({ text: '대회 알림 · 2026-12-29 · 신규 2건' });
    expect(buildContestEmbeds(items, { now, dateLabel: '라벨' })[1]!.embed.footer).toEqual({
      text: '대회 알림 · 라벨 · 신규 2건',
    });
  });
});

const INVALID_MEDIA_URLS = ['javascript:alert(1)', '', 'not-a-url'];

describe('sanitizeEmbed thumbnail·image', () => {
  it.each(['thumbnail', 'image'] as const)('%s.url은 정규화해 유지한다', (key) => {
    const embed = sanitizeEmbed({ [key]: { url: 'HTTPS://Example.com/a b.png' } });
    expect(embed[key]).toEqual({ url: 'https://example.com/a%20b.png' });
  });

  it.each(INVALID_MEDIA_URLS)('url %j이면 thumbnail·image를 삭제한다', (url) => {
    expect(sanitizeEmbed({ title: 't', thumbnail: { url }, image: { url } })).toEqual({
      title: 't',
    });
  });
});

const newsEmbedOf = (thumbnailUrl?: string) => buildNewsEmbeds([news({ thumbnailUrl })])[0]!.embed;

describe('buildNewsEmbeds thumbnail', () => {
  it('유효한 thumbnailUrl을 thumbnail로 설정한다', () => {
    expect(newsEmbedOf('https://img.example.com/a.png').thumbnail).toEqual({
      url: 'https://img.example.com/a.png',
    });
  });

  it.each([undefined, ...INVALID_MEDIA_URLS])('%j이면 thumbnail을 생략한다', (url) => {
    expect(newsEmbedOf(url)).not.toHaveProperty('thumbnail');
  });
});

const contestEmbedOf = (posterUrl?: string) =>
  buildContestEmbeds([summarizedContest({ posterUrl })])[0]!.embed;

describe('buildContestEmbeds image', () => {
  it('유효한 posterUrl을 image로 설정한다', () => {
    expect(contestEmbedOf('https://img.example.com/p.png').image).toEqual({
      url: 'https://img.example.com/p.png',
    });
  });

  it.each([undefined, ...INVALID_MEDIA_URLS])('%j이면 image를 생략한다', (url) => {
    expect(contestEmbedOf(url)).not.toHaveProperty('image');
  });
});

const mailDescriptionOf = (overrides: Partial<SummarizedEmailItem>) =>
  buildGmailEmbeds([mail(overrides)])[0]!.embed.description!;
const attachmentLineOf = (attachments: SummarizedEmailItem['attachments']) =>
  mailDescriptionOf({ attachments })
    .split('\n')
    .find((line) => line.startsWith('`첨부`'));

describe('buildGmailEmbeds 링크·첨부', () => {
  it('webUrl이 있으면 첫 줄에 메일 열기 링크를 붙인다', () => {
    expect(mailDescriptionOf({ webUrl: 'https://mail.example.com/1' }).split('\n')[0]).toBe(
      '-# 01 · 긴급 · 대회 · 12/28 00:05 · [메일 열기](https://mail.example.com/1)',
    );
  });

  it('링크의 괄호를 퍼센트 인코딩한다', () => {
    expect(mailDescriptionOf({ webUrl: 'https://mail.example.com/a(1)' })).toContain(
      '[메일 열기](https://mail.example.com/a%281%29)',
    );
  });

  it.each([undefined, ...INVALID_MEDIA_URLS])('webUrl %j이면 링크를 생략한다', (webUrl) => {
    expect(mailDescriptionOf({ webUrl })).not.toContain('메일 열기');
  });

  it('첨부 줄을 세부와 할 일 사이에 둔다', () => {
    expect(mailDescriptionOf({ attachments: [{ filename: 'a.pdf' }] })).toContain(
      '`세부` 세부입니다.\n\n`첨부` a.pdf\n\n> **할 일**',
    );
  });

  it.each<[number | undefined, string]>([
    [512, 'a.pdf (512B)'],
    [24 * 1024, 'a.pdf (24KB)'],
    [1.5 * 1024 * 1024, 'a.pdf (1.5MB)'],
    [undefined, 'a.pdf'],
  ])('sizeBytes %s → %s', (sizeBytes, label) => {
    expect(attachmentLineOf([{ filename: 'a.pdf', sizeBytes }])).toBe(`\`첨부\` ${label}`);
  });

  it('파일명의 마크다운 특수문자를 이스케이프한다', () => {
    expect(attachmentLineOf([{ filename: '[a]_*b*`c`~|.pdf' }])).toBe(
      '`첨부` \\[a\\]\\_\\*b\\*\\`c\\`\\~\\|.pdf',
    );
  });

  it('60자를 넘는 파일명은 말줄임해 60자로 자른다', () => {
    expect(attachmentLineOf([{ filename: 'a'.repeat(60) }])).toBe(`\`첨부\` ${'a'.repeat(60)}`);
    expect(attachmentLineOf([{ filename: 'a'.repeat(61) }])).toBe(`\`첨부\` ${'a'.repeat(59)}…`);
  });

  it('4개 이상이면 앞 3개와 외 N건만 보인다', () => {
    const files = ['1', '2', '3', '4', '5'].map((filename) => ({ filename }));
    expect(attachmentLineOf(files.slice(0, 3))).toBe('`첨부` 1, 2, 3');
    expect(attachmentLineOf(files)).toBe('`첨부` 1, 2, 3 외 2건');
  });

  it.each([undefined, []])('attachments가 %j이면 첨부 줄을 생략한다', (attachments) => {
    expect(attachmentLineOf(attachments)).toBeUndefined();
  });
});

const UNSAFE_HOST_URLS = [
  'http://127.0.0.1/a.png',
  'http://10.0.0.1/a.png',
  'http://192.168.0.1/a.png',
  'http://169.254.169.254/a.png',
  'http://[::1]/a.png',
  'http://localhost/a.png',
  'http://api.internal/a.png',
  'https://user:pass@example.com/a.png',
];

describe('비공개 호스트 URL 차단', () => {
  it.each(UNSAFE_HOST_URLS)('%s는 thumbnail·image·링크에서 제거한다', (url) => {
    expect(sanitizeEmbed({ title: 't', thumbnail: { url }, image: { url } })).toEqual({
      title: 't',
    });

    const newsEmbed = buildNewsEmbeds([news({ link: url, thumbnailUrl: url })])[0]!.embed;
    expect(newsEmbed).not.toHaveProperty('thumbnail');
    expect(newsEmbed.description).not.toContain('원문 보기');

    const contest = summarizedContest({ link: url, posterUrl: url });
    const contestEmbed = buildContestEmbeds([contest])[0]!.embed;
    expect(contestEmbed).not.toHaveProperty('image');
    expect(contestEmbed.description).not.toContain('공고 보기');

    expect(mailDescriptionOf({ webUrl: url })).not.toContain('메일 열기');
  });
});

describe('buildGmailEmbeds 첨부 경계값', () => {
  it.each<[number, string]>([
    [0, 'a (0B)'],
    [1023, 'a (1023B)'],
    [1024, 'a (1KB)'],
    [1_048_063, 'a (1023KB)'],
    [1_048_575, 'a (1.0MB)'],
    [10.4, 'a (10B)'],
    [-1, 'a'],
    [Number.NaN, 'a'],
  ])('sizeBytes %s → %s', (sizeBytes, label) => {
    expect(attachmentLineOf([{ filename: 'a', sizeBytes }])).toBe(`\`첨부\` ${label}`);
  });

  it.each([
    ['  a   b.pdf ', 'a b.pdf'],
    [`${' '.repeat(70)}a.pdf`, 'a.pdf'],
    ['   ', '첨부파일'],
  ])('파일명 %j → %s', (filename, label) => {
    expect(attachmentLineOf([{ filename }])).toBe(`\`첨부\` ${label}`);
  });
});
