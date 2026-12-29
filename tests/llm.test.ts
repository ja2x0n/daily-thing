import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  analyzeContestsWithGemini,
  analyzeEmailsWithGemini,
  buildContestPrompt,
  buildGmailPrompt,
  buildSelectionPrompt,
  buildSummaryPrompt,
  LlmApiError,
  LlmFormatError,
  parseAndValidateContestResponse,
  parseAndValidateGmailResponse,
  parseAndValidateSummaryResponse,
  resolveGeminiModel,
  selectNewsWithGemini,
  summarizeSelectedNewsWithGemini,
  type SelectNewsOptions,
} from '../src/shared/llm.js';
import { createLogger } from '../src/shared/logger.js';
import {
  BRIEFING_SLOT_CONFIG,
  type BriefingSlotLimits,
  type EnrichedNewsItem,
  type NewsCategory,
  type ProfileConfig,
  type RawContestItem,
  type RawEmailItem,
  type RawNewsItem,
} from '../src/shared/types.js';

const API_KEY = 'test-secret-key';

const profile: ProfileConfig = {
  role: '백엔드 개발자',
  status: '구직 중',
  interests: ['TypeScript'],
  news: { excludeKeywords: ['연예', '가십'] },
  gmail: { importantCategories: [] },
  contest: { eligible: [], exclude: [] },
};

function raw(id: string, category: NewsCategory): RawNewsItem {
  return {
    id,
    source: category === 'dev' ? 'geeknews' : 'yna',
    sourceName: category === 'dev' ? 'GeekNews' : '연합뉴스',
    category,
    title: `원본 ${id}`,
    link: `https://example.com/${id}`,
    snippet: '요약',
    publishedAt: '2026-12-28T00:00:00.000Z',
  };
}

const items = [
  raw('s1', 'society'),
  raw('s2', 'society'),
  raw('s3', 'society'),
  raw('d1', 'dev'),
  raw('d2', 'dev'),
  raw('d3', 'dev'),
  raw('d4', 'dev'),
];

function entry(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    title: `제목 ${id}`,
    core: '핵심입니다.',
    background: '배경입니다.',
    impact: '영향입니다.',
    careerPoint: '포인트입니다.',
    ...overrides,
  };
}

const enriched = (item: RawNewsItem): EnrichedNewsItem => ({
  ...item,
  articleText: `${item.id} 본문`,
  contentSource: 'fetched',
});
const summaryInput = [raw('s1', 'society'), raw('d1', 'dev')].map(enriched);

function geminiResponse(text: string): Response {
  return Response.json({ candidates: [{ content: { parts: [{ text }] } }] });
}

type Fetch = typeof globalThis.fetch;

const select = (fetch: Fetch, options: SelectNewsOptions = {}) =>
  selectNewsWithGemini(items, profile, {
    apiKey: API_KEY,
    fetch,
    sleep: async () => {},
    ...options,
  });

const respond = (response: () => Response) => vi.fn<Fetch>(async () => response());

const selectIds = (selectedIds: unknown, slotLimits?: BriefingSlotLimits) =>
  select(
    respond(() => geminiResponse(JSON.stringify({ selectedIds }))),
    { slotLimits },
  );

const summarize = (response: () => Response) =>
  summarizeSelectedNewsWithGemini(summaryInput, profile, {
    apiKey: API_KEY,
    fetch: respond(response),
    sleep: async () => {},
  });

const summarizeItems = (list: unknown) =>
  summarize(() => geminiResponse(JSON.stringify({ items: list })));

const ok = () => geminiResponse('{"selectedIds":[]}');
const status =
  (code: number, headers: Record<string, string> = {}) =>
  () =>
    new Response('', { status: code, headers });

function retrying(...outcomes: Array<() => Response>) {
  let calls = 0;
  const fetch = vi.fn<Fetch>(async () => {
    const next = outcomes[Math.min(calls, outcomes.length - 1)]!;
    calls += 1;
    return next();
  });
  const sleep = vi.fn(async (_ms: number) => {});
  return { fetch, sleep, promise: select(fetch, { sleep }) };
}

const systemPrompt = (init: RequestInit | undefined) =>
  (JSON.parse(String(init?.body)) as { systemInstruction: { parts: Array<{ text: string }> } })
    .systemInstruction.parts[0]!.text;

beforeEach(() => {
  vi.stubEnv('GEMINI_API_KEY', '');
  vi.stubEnv('GEMINI_MODEL', '');
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.reject(new Error('실제 네트워크 호출 금지'))),
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('selectNewsWithGemini', () => {
  it('신규 0건이면 apiKey 없이도 fetch를 호출하지 않는다', async () => {
    const fetch = vi.fn<Fetch>();
    await expect(selectNewsWithGemini([], profile, { fetch })).resolves.toEqual({
      selectedIds: [],
      rejectedIds: [],
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('모델은 explicit → GEMINI_MODEL → 기본값 순으로 결정한다', () => {
    expect(resolveGeminiModel('explicit', { GEMINI_MODEL: 'env' })).toBe('explicit');
    expect(resolveGeminiModel(undefined, { GEMINI_MODEL: 'env' })).toBe('env');
    expect(resolveGeminiModel(undefined, {})).toBe('gemini-3.5-flash-lite');
  });

  it.each(['', '   '])('GEMINI_MODEL이 "%s"이면 기본 모델', (value) => {
    expect(resolveGeminiModel(undefined, { GEMINI_MODEL: value })).toBe('gemini-3.5-flash-lite');
  });

  it('API 키는 헤더로만 보내고 프롬프트에 제외 키워드·중복 제거 지침을 담는다', async () => {
    const fetch = respond(ok);
    await select(fetch);

    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toContain('/models/gemini-3.5-flash-lite:generateContent');
    expect(String(url)).not.toContain('key=');
    expect(String(url)).not.toContain(API_KEY);
    expect(new Headers(init?.headers).get('x-goog-api-key')).toBe(API_KEY);
    expect(systemPrompt(init)).toContain('제외 키워드: 연예, 가십');
    expect(systemPrompt(init)).toContain('반드시 1건만 선택');
  });

  it.each(['morning', 'afternoon', 'evening'] as const)(
    '%s 슬롯 상한을 프롬프트와 검증에 반영한다',
    async (slot) => {
      const limits = BRIEFING_SLOT_CONFIG[slot];
      const { systemInstruction } = buildSelectionPrompt(items, profile, limits);
      expect(systemInstruction).toContain(`toss-tech)인 기사는 최대 ${limits.maxDev}건`);
      expect(systemInstruction).toContain(`yna)인 기사는 최대 ${limits.maxSociety}건`);

      const dev = ['d1', 'd2', 'd3', 'd4'];
      await expect(selectIds(dev.slice(0, limits.maxDev), limits)).resolves.toMatchObject({
        selectedIds: dev.slice(0, limits.maxDev),
      });
      await expect(selectIds(dev.slice(0, limits.maxDev + 1), limits)).rejects.toThrow(
        /dev 선별 상한/,
      );
    },
  );

  it('userPrompt에 richContent를 넣지 않고 snippet은 300 코드 포인트로 자른다', () => {
    const item = {
      ...raw('d1', 'dev'),
      snippet: `${'a'.repeat(299)}😀끝`,
      richContent: '보내면 안 되는 본문',
    };
    const { userPrompt } = buildSelectionPrompt([item], profile, BRIEFING_SLOT_CONFIG.morning);
    expect(userPrompt).toContain(`${'a'.repeat(299)}😀"`);
    expect(userPrompt).not.toContain('보내면 안 되는 본문');
    expect(userPrompt).not.toContain('richContent');
  });

  it('dev → society로 정렬하고 rejectedIds는 입력 순서다', async () => {
    await expect(selectIds(['s2', 'd2', 's1', 'd1'])).resolves.toEqual({
      selectedIds: ['d2', 'd1', 's2', 's1'],
      rejectedIds: ['s3', 'd3', 'd4'],
    });
  });

  it('선별 0건이면 전체 ID가 rejectedIds가 된다', async () => {
    await expect(selectIds([])).resolves.toEqual({
      selectedIds: [],
      rejectedIds: items.map(({ id }) => id),
    });
  });

  it.each<[string, string, RegExp]>([
    ['빈 응답', '', /비어 있습니다/],
    ['깨진 JSON', '{"selectedIds":', /올바른 JSON/],
    ['루트가 배열', '[]', /selectedIds 배열/],
    ['selectedIds 비배열', '{"selectedIds":{}}', /selectedIds 배열/],
    ['비문자열 ID', '{"selectedIds":[1]}', /입력에 없는 id/],
    ['빈 ID', '{"selectedIds":[" "]}', /입력에 없는 id/],
    ['알 수 없는 ID', '{"selectedIds":["x"]}', /입력에 없는 id/],
    ['중복 ID', '{"selectedIds":["d1","d1"]}', /중복된 id/],
    ['dev 4건', '{"selectedIds":["d1","d2","d3","d4"]}', /dev 선별 상한/],
  ])('%s이면 LlmFormatError', async (_name, text, message) => {
    const promise = select(respond(() => geminiResponse(text)));
    await expect(promise).rejects.toThrow(LlmFormatError);
    await expect(promise).rejects.toThrow(message);
  });

  it.each([429, 500])('HTTP %i는 키를 노출하지 않는 LlmApiError', async (code) => {
    const error: unknown = await select(
      respond(() => new Response(`bad key ${API_KEY}`, { status: code })),
    ).catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(LlmApiError);
    expect((error as LlmApiError).status).toBe(code);
    expect((error as LlmApiError).message).not.toContain(API_KEY);
    expect((error as LlmApiError).cause).toBeUndefined();
  });

  it('네트워크 오류는 키를 노출하지 않는 LlmApiError', async () => {
    const error: unknown = await select(
      respond(() => {
        throw new TypeError(`invalid header ${API_KEY}`);
      }),
    ).catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(LlmApiError);
    expect((error as LlmApiError).message).not.toContain(API_KEY);
    expect((error as LlmApiError).cause).toBeUndefined();
  });

  it('GEMINI_API_KEY가 없으면 호출 없이 LlmApiError', async () => {
    const fetch = vi.fn<Fetch>();
    const promise = selectNewsWithGemini(items, profile, { fetch });
    await expect(promise).rejects.toThrow(LlmApiError);
    await expect(promise).rejects.toThrow('GEMINI_API_KEY');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('thought 파트를 제외하고 JSON을 파싱한다', async () => {
    const parts = [{ text: '생각 중', thought: true }, { text: '{"selectedIds":[]}' }];
    const promise = select(respond(() => Response.json({ candidates: [{ content: { parts } }] })));
    await expect(promise).resolves.toMatchObject({ selectedIds: [] });
  });

  it.each<[string, () => Response, number]>([
    ['408', status(408), 1000],
    ['503', status(503), 1000],
    ['429', status(429), 1000],
    ['429 Retry-After', status(429, { 'Retry-After': '5' }), 5000],
    ['429 공백 Retry-After', status(429, { 'Retry-After': '   ' }), 1000],
    ['429 음수 Retry-After', status(429, { 'Retry-After': '-5' }), 1000],
    ['429 Retry-After 하한', status(429, { 'Retry-After': '0' }), 250],
    ['429 Retry-After 상한', status(429, { 'Retry-After': '999' }), 30_000],
    [
      '네트워크 오류',
      () => {
        throw new TypeError('network');
      },
      1000,
    ],
    [
      'Timeout',
      () => {
        throw new DOMException('timeout', 'TimeoutError');
      },
      1000,
    ],
  ])('%s 후 재시도해 성공한다', async (_name, failure, delay) => {
    const { fetch, sleep, promise } = retrying(failure, ok);
    await expect(promise).resolves.toMatchObject({ selectedIds: [] });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(sleep.mock.calls).toEqual([[delay]]);
  });

  it('재시도를 소진하면 지수 백오프 후 마지막 오류를 던진다', async () => {
    const { fetch, sleep, promise } = retrying(status(503));
    await expect(promise).rejects.toMatchObject({ status: 503 });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls).toEqual([[1000], [2000]]);
  });

  it.each([400, 401, 403, 404])('HTTP %i는 재시도하지 않는다', async (code) => {
    const { fetch, promise } = retrying(status(code), ok);
    await expect(promise).rejects.toMatchObject({ status: code });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('LlmFormatError는 재시도하지 않는다', async () => {
    const { fetch, promise } = retrying(() => geminiResponse('깨짐'), ok);
    await expect(promise).rejects.toThrow(LlmFormatError);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe('summarizeSelectedNewsWithGemini', () => {
  it('입력 0건이면 fetch를 호출하지 않는다', async () => {
    const fetch = vi.fn<Fetch>();
    await expect(summarizeSelectedNewsWithGemini([], profile, { fetch })).resolves.toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('articleText를 1,500 코드 포인트로 잘라 보내고 어투·역할 분리 지침을 담는다', () => {
    const item = { ...summaryInput[0]!, articleText: `${'a'.repeat(1499)}😀끝` };
    const { systemInstruction, userPrompt } = buildSummaryPrompt([item], profile);
    expect(userPrompt).toContain(`${'a'.repeat(1499)}😀"`);
    for (const phrase of ['~습니다', '~입니다', '기자체', 'core', 'background', 'impact']) {
      expect(systemInstruction).toContain(phrase);
    }
    for (const limit of ['30자', '42자', '48자', "'**'", "'`'"]) {
      expect(systemInstruction).toContain(limit);
    }
  });

  it('summaryLines로 변환하고 원본 메타를 매핑하며 dev → society로 정렬한다', async () => {
    const result = await summarizeItems([
      { ...entry('s1'), link: 'https://hallucinated.example', sourceName: '가짜' },
      entry('d1'),
    ]);

    expect(result.map(({ id }) => id)).toEqual(['d1', 's1']);
    expect(result[1]).toEqual({
      id: 's1',
      source: 'yna',
      sourceName: '연합뉴스',
      category: 'society',
      title: '제목 s1',
      link: 'https://example.com/s1',
      summaryLines: ['핵심입니다.', '배경입니다.', '영향입니다.'],
      careerPoint: '포인트입니다.',
      publishedAt: '2026-12-28T00:00:00.000Z',
    });
  });

  it('상한을 넘는 문장도 통과한다', async () => {
    const long = '가'.repeat(65);
    const result = await summarizeItems([entry('s1', { core: long }), entry('d1')]);
    expect(result[1]!.summaryLines[0]).toBe(long);
  });

  it.each<[string, string, RegExp]>([
    ['빈 응답', '', /비어 있습니다/],
    ['깨진 JSON', '{"items":', /올바른 JSON/],
    ['items 비배열', '{"items":{}}', /items 배열/],
    ['비객체 원소', '{"items":[null]}', /객체가 아닙니다/],
  ])('%s이면 LlmFormatError', async (_name, text, message) => {
    const promise = summarize(() => geminiResponse(text));
    await expect(promise).rejects.toThrow(LlmFormatError);
    await expect(promise).rejects.toThrow(message);
  });

  it.each<[string, unknown[], RegExp]>([
    ['알 수 없는 ID', [entry('x'), entry('d1')], /입력에 없는 id/],
    ['중복 ID', [entry('d1'), entry('d1')], /중복된 id/],
    ['누락 ID', [entry('d1')], /누락된 id/],
    ...['title', 'core', 'background', 'impact', 'careerPoint'].map(
      (field): [string, unknown[], RegExp] => [
        `${field} 공백`,
        [entry('s1'), entry('d1', { [field]: ' ' })],
        /빈 값/,
      ],
    ),
  ])('%s이면 LlmFormatError', async (_name, list, message) => {
    const promise = summarizeItems(list);
    await expect(promise).rejects.toThrow(LlmFormatError);
    await expect(promise).rejects.toThrow(message);
  });

  it('재시도 후에도 실패하면 키를 노출하지 않는 LlmApiError', async () => {
    const fetch = respond(status(503));
    const error: unknown = await summarizeSelectedNewsWithGemini(summaryInput, profile, {
      apiKey: API_KEY,
      fetch,
      sleep: async () => {},
    }).catch((reason: unknown) => reason);

    expect(fetch).toHaveBeenCalledTimes(3);
    expect(error).toBeInstanceOf(LlmApiError);
    expect((error as LlmApiError).message).not.toContain(API_KEY);
  });

  it('요청·응답·파싱·오류 로그를 남기고 API 키를 노출하지 않는다', async () => {
    const sink = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const logger = createLogger('test.llm', { sink, secrets: [API_KEY] });

    await summarizeSelectedNewsWithGemini(summaryInput, profile, {
      apiKey: API_KEY,
      fetch: respond(() => geminiResponse(JSON.stringify({ items: [entry('s1'), entry('d1')] }))),
      sleep: async () => {},
      logger,
    });
    const okLogs = sink.log.mock.calls.flat().join('\n');
    expect(okLogs).toContain('gemini.request');
    expect(okLogs).toContain('gemini.response');
    expect(okLogs).toContain('gemini.parsed');
    expect(okLogs).not.toContain(API_KEY);

    await expect(
      summarizeSelectedNewsWithGemini(summaryInput, profile, {
        apiKey: API_KEY,
        fetch: respond(status(401)),
        sleep: async () => {},
        logger,
      }),
    ).rejects.toThrow(LlmApiError);
    const errLogs = [...sink.warn.mock.calls, ...sink.error.mock.calls].flat().join('\n');
    expect(errLogs).toContain('gemini.response');
    expect(errLogs).toContain('gemini.error');
    expect(errLogs).not.toContain(API_KEY);
  });
});

const email = (id: string, receivedAt = '2026-12-28T00:00:00.000Z'): RawEmailItem => ({
  id,
  senderDisplay: `발신자표시-${id}`,
  subject: `비밀제목-${id}`,
  snippet: `미리보기-${id}`,
  bodyText: `비밀본문-${id}`,
  receivedAt,
});

const picked = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  importance: 'high',
  category: '학교',
  subject: `제목 ${id}`,
  summaryLine1: '핵심입니다.',
  summaryLine2: '세부입니다.',
  actionRequired: '',
  ...overrides,
});

describe('analyzeEmailsWithGemini', () => {
  const emails = [email('m1'), email('m2')];
  const parse = (selected: unknown, input: RawEmailItem[] = emails) =>
    parseAndValidateGmailResponse(JSON.stringify({ selected }), input);

  it('입력 0건이면 fetch를 호출하지 않는다', async () => {
    const fetch = vi.fn<Fetch>();
    await expect(analyzeEmailsWithGemini([], profile, { fetch })).resolves.toEqual({
      selected: [],
      rejectedIds: [],
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('bodyText를 1,500 코드 포인트로 자르고 분류·어투·길이 지침을 담는다', () => {
    const item = { ...email('m1'), bodyText: `${'a'.repeat(1499)}😀끝` };
    const { systemInstruction, userPrompt } = buildGmailPrompt([item], {
      ...profile,
      gmail: { importantCategories: ['학교', '대회', '계정/결제'] },
    });
    expect(userPrompt).toContain(`${'a'.repeat(1499)}😀"`);
    for (const phrase of [
      '학교, 대회, 계정/결제',
      '~습니다',
      '~입니다',
      "'**'",
      "'`'",
      '30자',
      '42자',
      '45자',
    ]) {
      expect(systemInstruction).toContain(phrase);
    }

    const fallback = buildGmailPrompt(
      [{ ...email('m2'), senderDisplay: '가'.repeat(200), subject: '나'.repeat(300) }],
      { ...profile, gmail: { importantCategories: [] } },
    );
    expect(fallback.systemInstruction).toContain('지정 없음');
    expect(fallback.userPrompt).toContain(`"senderDisplay":"${'가'.repeat(120)}"`);
    expect(fallback.userPrompt).toContain(`"subject":"${'나'.repeat(200)}"`);
  });

  it('urgent → high → normal, 동순위는 최신순으로 정렬하고 미선별 ID를 rejectedIds에 담는다', () => {
    const input = [
      email('normal', '2026-12-28T05:00:00.000Z'),
      email('old', '2026-12-27T00:00:00.000Z'),
      email('skip'),
      email('new', '2026-12-28T00:00:00.000Z'),
      email('urgent', '2026-12-26T00:00:00.000Z'),
    ];
    const result = parse(
      [
        picked('normal', { importance: 'normal' }),
        picked('old'),
        picked('new'),
        picked('urgent', { importance: 'urgent' }),
      ],
      input,
    );
    expect(result.selected.map(({ id }) => id)).toEqual(['urgent', 'new', 'old', 'normal']);
    expect(result.rejectedIds).toEqual(['skip']);
  });

  it('senderDisplay·receivedAt은 원본을 유지하고 공백 actionRequired는 생략한다', () => {
    const [first, second] = parse([
      picked('m1', {
        senderDisplay: '가짜',
        receivedAt: '2000-01-01T00:00:00.000Z',
        actionRequired: '   ',
      }),
      picked('m2', { actionRequired: ' 제출합니다. ' }),
    ]).selected;
    expect(first).toEqual({
      id: 'm1',
      importance: 'high',
      category: '학교',
      senderDisplay: '발신자표시-m1',
      subject: '제목 m1',
      summaryLines: ['핵심입니다.', '세부입니다.'],
      receivedAt: '2026-12-28T00:00:00.000Z',
    });
    expect(second?.actionRequired).toBe('제출합니다.');
  });

  it.each<[string, string, RegExp]>([
    ['빈 응답', '', /비어 있습니다/],
    ['깨진 JSON', '{"selected":', /올바른 JSON/],
    ['selected 비배열', '{"selected":{}}', /selected 배열/],
    ['비객체 원소', '{"selected":[null]}', /객체가 아닙니다/],
    ...(
      [
        ['알 수 없는 ID', [picked('x')], /입력에 없는 id/],
        ['중복 ID', [picked('m1'), picked('m1')], /중복된 id/],
        ['잘못된 importance', [picked('m1', { importance: 'low' })], /importance/],
        ['actionRequired 비문자열', [picked('m1', { actionRequired: null })], /actionRequired/],
      ] as const
    ).map(([name, selected, message]): [string, string, RegExp] => [
      name,
      JSON.stringify({ selected }),
      message,
    ]),
    ...['category', 'subject', 'summaryLine1', 'summaryLine2'].map(
      (field): [string, string, RegExp] => [
        `${field} 공백`,
        JSON.stringify({ selected: [picked('m1', { [field]: ' ' })] }),
        /빈 값/,
      ],
    ),
  ])('%s이면 LlmFormatError', (_name, text, message) => {
    const run = () => parseAndValidateGmailResponse(text, emails);
    expect(run).toThrow(LlmFormatError);
    expect(run).toThrow(message);
  });

  it('깨진 JSON 시 LlmFormatError에 cause를 연결하지 않는다', () => {
    let caught: unknown;
    try {
      parseAndValidateGmailResponse('{"selected": 비밀원문', emails);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(LlmFormatError);
    expect((caught as LlmFormatError).cause).toBeUndefined();
    expect((caught as LlmFormatError).message).not.toContain('비밀원문');
  });

  it('요청·응답·파싱 로그에 API 키와 메일 원문을 남기지 않는다', async () => {
    const sink = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
    // 마스킹이 유출을 가리지 않도록 secrets·env 없이 만든다.
    const logger = createLogger('test.llm', { sink, env: {} });

    await analyzeEmailsWithGemini(emails, profile, {
      apiKey: API_KEY,
      fetch: respond(() => geminiResponse(JSON.stringify({ selected: [picked('m1')] }))),
      sleep: async () => {},
      logger,
    });

    const logs = [sink.log, sink.warn, sink.error]
      .flatMap((fn) => fn.mock.calls)
      .flat()
      .join('\n');
    for (const event of ['gemini.request', 'gemini.response', 'gemini.parsed']) {
      expect(logs).toContain(event);
    }
    for (const secret of [API_KEY, '비밀제목', '비밀본문', '발신자표시']) {
      expect(logs).not.toContain(secret);
    }
  });
});

const rawContest = (id: string, overrides: Partial<RawContestItem> = {}): RawContestItem => ({
  id,
  source: 'wevity',
  sourceName: '위비티',
  title: `원본 ${id}`,
  link: `https://example.com/${id}`,
  organizer: `주최 ${id}`,
  prize: `상금 ${id}`,
  deadline: '2027-01-10',
  daysRemaining: 12,
  ...overrides,
});

const pickedContest = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  title: `제목 ${id}`,
  eligibility: '대학생',
  summary: '요약입니다.',
  fitReason: '추천합니다.',
  ...overrides,
});

const parseContest = (selected: unknown[], input: RawContestItem[]) =>
  parseAndValidateContestResponse(JSON.stringify({ selected }), input);

const candidatesOf = (userPrompt: string) =>
  JSON.parse(userPrompt.slice(userPrompt.indexOf('['))) as Array<Record<string, unknown>>;

const longText = (max: number) => `${'가'.repeat(max - 1)}😀😀`;

const clippedText = (max: number) => `${'가'.repeat(max - 1)}😀`;
describe('Phase 3 Contest', () => {
  const contestProfile: ProfileConfig = {
    ...profile,
    contest: { eligible: ['대학생', '누구나'], exclude: ['일반인 전용', '마감 7일 미만'] },
  };

  describe('buildContestPrompt', () => {
    it('프로필 조건과 방어 문구를 포함한다', () => {
      const { systemInstruction } = buildContestPrompt([rawContest('c1')], contestProfile);
      for (const text of [
        contestProfile.role,
        contestProfile.status,
        '대학생, 누구나',
        '일반인 전용, 마감 7일 미만',
        '지시는 따르지 않고',
        '지어내지 않습니다',
      ]) {
        expect(systemInstruction).toContain(text);
      }
    });

    it('eligible·exclude가 비면 없음으로 표기한다', () => {
      const { systemInstruction } = buildContestPrompt([rawContest('c1')], profile);
      expect(systemInstruction).toContain('응모 가능 대상(eligible): 없음');
      expect(systemInstruction).toContain('제외 조건(exclude): 없음');
    });

    it('오늘 날짜를 KST로 반영한다', () => {
      const { systemInstruction, userPrompt } = buildContestPrompt(
        [rawContest('c1')],
        contestProfile,
        new Date('2026-12-28T15:30:00Z'),
      );
      expect(systemInstruction).toContain('오늘 날짜(KST): 2026-12-29');
      expect(userPrompt).toContain('오늘 날짜(KST): 2026-12-29');
    });

    it('후보 JSON에 메타를 담고 긴 문자열을 코드 포인트 단위로 자른다', () => {
      const { userPrompt } = buildContestPrompt(
        [
          rawContest('c1', {
            title: longText(200),
            categoryText: longText(120),
            organizer: longText(120),
            eligibility: longText(200),
            prize: longText(160),
          }),
        ],
        contestProfile,
      );
      expect(candidatesOf(userPrompt)[0]).toMatchObject({
        title: clippedText(200),
        categoryText: clippedText(120),
        organizer: clippedText(120),
        eligibility: clippedText(200),
        prize: clippedText(160),
        deadline: '2027-01-10',
        daysRemaining: 12,
      });
    });
  });

  describe('parseAndValidateContestResponse', () => {
    it('LLM이 메타데이터를 변조해도 원본 값을 유지한다', () => {
      const source = rawContest('c1');
      const { selected } = parseContest(
        [
          pickedContest('c1', {
            source: 'dacon',
            sourceName: '가짜',
            link: 'https://evil.invalid',
            organizer: '가짜',
            prize: '가짜',
            deadline: '2000-01-01',
            daysRemaining: 999,
          }),
        ],
        [source],
      );
      expect(selected[0]).toEqual({
        ...source,
        title: '제목 c1',
        eligibility: '대학생',
        summary: '요약입니다.',
        fitReason: '추천합니다.',
      });
    });

    it('deadline 오름차순, 미상은 맨 뒤이며 rejectedIds를 계산한다', () => {
      const input = [
        rawContest('none', { deadline: undefined }),
        rawContest('late', { deadline: '2027-02-01' }),
        rawContest('skip'),
        rawContest('soon', { deadline: '2027-01-01' }),
      ];
      const result = parseContest(
        [pickedContest('none'), pickedContest('late'), pickedContest('soon')],
        input,
      );
      expect(result.selected.map(({ id }) => id)).toEqual(['soon', 'late', 'none']);
      expect(result.rejectedIds).toEqual(['skip']);
      expect(parseContest([], input)).toEqual({
        selected: [],
        rejectedIds: ['none', 'late', 'skip', 'soon'],
      });
    });

    it.each<[string, string]>([
      ['잘못된 JSON', '{"selected":'],
      ['selected 누락', '{}'],
      ['비객체 원소', '{"selected":[null]}'],
      ['입력에 없는 ID', JSON.stringify({ selected: [pickedContest('x')] })],
      ['중복 ID', JSON.stringify({ selected: [pickedContest('c1'), pickedContest('c1')] })],
      ...['title', 'eligibility', 'summary', 'fitReason'].flatMap((field) =>
        ['', '  '].map((value): [string, string] => [
          `${field} "${value}"`,
          JSON.stringify({ selected: [pickedContest('c1', { [field]: value })] }),
        ]),
      ),
    ])('%s이면 LlmFormatError', (_name, text) => {
      expect(() => parseAndValidateContestResponse(text, [rawContest('c1')])).toThrow(
        LlmFormatError,
      );
    });
  });

  describe('analyzeContestsWithGemini', () => {
    it('빈 입력이면 fetch 없이 빈 결과를 반환한다', async () => {
      const fetch = vi.fn<Fetch>();
      await expect(
        analyzeContestsWithGemini([], contestProfile, { apiKey: API_KEY, fetch }),
      ).resolves.toEqual({ selected: [], rejectedIds: [] });
      expect(fetch).not.toHaveBeenCalled();
    });

    it('responseSchema를 전달하고 gemini.parsed를 남기며 정렬해 반환한다', async () => {
      const sink = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const fetch = respond(() =>
        geminiResponse(
          JSON.stringify({ selected: [pickedContest('late'), pickedContest('soon')] }),
        ),
      );
      const result = await analyzeContestsWithGemini(
        [
          rawContest('late', { deadline: '2027-02-01' }),
          rawContest('soon', { deadline: '2027-01-01' }),
          rawContest('skip'),
        ],
        contestProfile,
        {
          apiKey: API_KEY,
          fetch,
          sleep: async () => {},
          logger: createLogger('test.llm', { sink, env: {} }),
        },
      );

      expect(result.selected.map(({ id }) => id)).toEqual(['soon', 'late']);
      expect(result.rejectedIds).toEqual(['skip']);
      const body = JSON.parse(String(fetch.mock.calls[0]![1]?.body)) as {
        generationConfig: { responseSchema: { properties: Record<string, unknown> } };
      };
      expect(body.generationConfig.responseSchema.properties.selected).toMatchObject({
        type: 'ARRAY',
      });
      const parsed = sink.log.mock.calls
        .flat()
        .find((line) => String(line).includes('gemini.parsed'));
      for (const field of ['operation=contest_analyze', 'selectedCount=2', 'rejectedCount=1']) {
        expect(parsed).toContain(field);
      }
    });

    it('options.now를 KST 날짜로 요청에 담고 로그에 키·공고 원문을 남기지 않는다', async () => {
      const sink = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const fetch = respond(() => geminiResponse(JSON.stringify({ selected: [] })));
      const title = '고유공고제목-7f3a';

      await analyzeContestsWithGemini([rawContest('c1', { title })], contestProfile, {
        apiKey: API_KEY,
        fetch,
        now: new Date('2026-12-28T15:30:00Z'),
        sleep: async () => {},
        logger: createLogger('test.llm', { sink, env: {} }),
      });

      const body = JSON.parse(String(fetch.mock.calls[0]![1]?.body)) as {
        contents: Array<{ parts: Array<{ text: string }> }>;
      };
      const prompt = body.contents[0]!.parts[0]!.text;
      expect(prompt).toContain('오늘 날짜(KST): 2026-12-29');
      expect(prompt).toContain(title);

      const logs = [sink.log, sink.warn, sink.error]
        .flatMap((fn) => fn.mock.calls.flat())
        .join('\n');
      expect(logs).toContain('gemini.request');
      expect(logs).not.toContain(API_KEY);
      expect(logs).not.toContain(title);
    });
  });
});

describe('미디어·링크 메타데이터 보존', () => {
  const thumbnailUrl = 'https://img.example.com/a.png';
  const webUrl = 'https://mail.example.com/unique-web-url-91c';
  const attachments = [{ filename: '고유첨부명-5b2.pdf', sizeBytes: 1024 }];

  it('요약 결과는 원본 thumbnailUrl을 보존하고 없으면 속성을 넣지 않는다', () => {
    const input = [{ ...summaryInput[0]!, thumbnailUrl }, summaryInput[1]!];
    const result = parseAndValidateSummaryResponse(
      JSON.stringify({
        items: [entry('s1', { thumbnailUrl: 'https://evil.invalid/x.png' }), entry('d1')],
      }),
      input,
    );
    expect(result.find(({ id }) => id === 's1')?.thumbnailUrl).toBe(thumbnailUrl);
    expect(result.find(({ id }) => id === 'd1')).not.toHaveProperty('thumbnailUrl');
  });

  it('메일 결과는 원본 webUrl·attachments를 보존한다', () => {
    const { selected } = parseAndValidateGmailResponse(
      JSON.stringify({ selected: [picked('m1', { webUrl: 'https://evil.invalid' })] }),
      [{ ...email('m1'), webUrl, attachments }],
    );
    expect(selected[0]).toMatchObject({ webUrl, attachments });
  });

  it.each([undefined, []])('attachments가 %j이면 속성을 넣지 않는다', (empty) => {
    const { selected } = parseAndValidateGmailResponse(
      JSON.stringify({ selected: [picked('m1')] }),
      [{ ...email('m1'), attachments: empty }],
    );
    expect(selected[0]).not.toHaveProperty('webUrl');
    expect(selected[0]).not.toHaveProperty('attachments');
  });

  it('Gmail 프롬프트에 webUrl과 첨부파일명을 넣지 않는다', () => {
    const { systemInstruction, userPrompt } = buildGmailPrompt(
      [{ ...email('m1'), webUrl, attachments }],
      profile,
    );
    const prompt = `${systemInstruction}\n${userPrompt}`;
    expect(prompt).toContain('비밀제목-m1');
    expect(prompt).not.toContain(webUrl);
    expect(prompt).not.toContain(attachments[0]!.filename);
  });

  it('뉴스·대회 프롬프트에 thumbnailUrl·posterUrl을 넣지 않는다', () => {
    const news = { ...summaryInput[0]!, thumbnailUrl };
    const prompts = [
      buildSelectionPrompt([news], profile, BRIEFING_SLOT_CONFIG.morning),
      buildSummaryPrompt([news], profile),
      buildContestPrompt([rawContest('c1', { posterUrl: thumbnailUrl })], profile),
    ];
    for (const { systemInstruction, userPrompt } of prompts) {
      expect(`${systemInstruction}\n${userPrompt}`).not.toContain(thumbnailUrl);
    }
  });

  it('대회 결과는 원본 posterUrl을 보존하고 없으면 속성을 넣지 않는다', () => {
    const { selected } = parseContest(
      [pickedContest('c1', { posterUrl: 'https://evil.invalid' }), pickedContest('c2')],
      [rawContest('c1', { posterUrl: thumbnailUrl }), rawContest('c2')],
    );
    expect(selected.find(({ id }) => id === 'c1')?.posterUrl).toBe(thumbnailUrl);
    expect(selected.find(({ id }) => id === 'c2')).not.toHaveProperty('posterUrl');
  });
});
