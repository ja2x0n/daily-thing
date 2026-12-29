import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  buildGmailWebUrl,
  extractEmailAttachments,
  fetchUnreadRecentEmails,
  normalizeGmailMessageId,
  resolveGmailAccountIndex,
  resolveTriggerSource,
  runGmailJob,
  type ImapClientConfig,
  type ImapFetchMessage,
  type ImapMailboxClient,
  type RunGmailJobOptions,
} from '../src/jobs/gmail.js';
import { DiscordWebhookError } from '../src/shared/discord.js';
import { LlmFormatError } from '../src/shared/llm.js';
import type { StateFile } from '../src/shared/types.js';

const NOW = new Date('2026-12-28T00:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const USER = 'me-secret@gmail.com';
const APP_PASSWORD = 'abcdsecretpass12';
const API_KEY = 'gemini-secret-key-123';
const WEBHOOK = 'https://discord.example/api/webhooks/123/webhook-secret-token';
const SECRET_SUBJECT = '비밀제목-SECRET-SUBJECT';
const SECRET_BODY = '비밀본문-SECRET-BODY';
const SECRET_SENDER = '민감발신자 <sender-secret@school.kr>';
const EXPIRED = { recordedAt: '2026-11-01T00:00:00.000Z', decision: 'selected' as const };
const FRESH = { recordedAt: '2026-12-27T00:00:00.000Z', decision: 'selected' as const };

const sha = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 24);
const idOf = (key: string) => `gmail:sha256:${sha(key)}`;
const ago = (hours: number) => new Date(NOW.getTime() - hours * HOUR);

const encodeWord = (text: string) => `=?UTF-8?B?${Buffer.from(text).toString('base64')}?=`;

interface MailOptions {
  messageId?: string;
  subject?: string;
  body?: string;
  from?: string;
  html?: boolean;
  hoursAgo?: number;
}

function mail(uid: number, options: MailOptions = {}): ImapFetchMessage {
  const {
    messageId = `<m${uid}@x>`,
    subject = `제목 ${uid}`,
    body = `본문 ${uid}`,
    from = '보낸이 <from@school.kr>',
    html = false,
    hoursAgo = 1,
  } = options;
  const [, name = '', address = from] = /^(.*?)\s*<(.+)>$/.exec(from) ?? [];
  const source = [
    ...(messageId ? [`Message-ID: ${messageId}`] : []),
    `From: ${encodeWord(name)} <${address}>`,
    `Subject: ${encodeWord(subject)}`,
    `Content-Type: text/${html ? 'html' : 'plain'}; charset=utf-8`,
    'Content-Transfer-Encoding: 8bit',
    '',
    body,
  ].join('\r\n');
  return { uid, internalDate: ago(hoursAgo), source: Buffer.from(source) };
}

interface FakeImapOptions {
  search?: number[] | false;
  connectError?: Error;
  fetchError?: Error;
  logoutError?: Error;
}

function fakeImap(messages: ImapFetchMessage[] = [], options: FakeImapOptions = {}) {
  const release = vi.fn();
  const client = {
    mailbox: { uidValidity: 7n },
    connect: vi.fn(async () => {
      if (options.connectError) throw options.connectError;
    }),
    getMailboxLock: vi.fn<ImapMailboxClient['getMailboxLock']>(async () => ({ release })),
    search: vi.fn<ImapMailboxClient['search']>(
      async () => options.search ?? messages.map(({ uid }) => uid),
    ),
    fetch: vi.fn<ImapMailboxClient['fetch']>(async function* (range) {
      if (options.fetchError) throw options.fetchError;
      yield* messages.filter(({ uid }) => range.includes(uid));
    }),
    logout: vi.fn(async () => {
      if (options.logoutError) throw options.logoutError;
    }),
    close: vi.fn(),
  };
  const factory = vi.fn<(config: ImapClientConfig) => ImapMailboxClient>(() => client);
  return { client, factory, release };
}

const selection = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  importance: 'high',
  category: '학교',
  subject: '정리된 제목',
  summaryLine1: '핵심입니다.',
  summaryLine2: '세부입니다.',
  actionRequired: '',
  ...extra,
});

interface MockFetchOptions {
  /** Gemini 응답 본문. 객체면 JSON으로 직렬화한다. */
  llm?: unknown;
  discord?: (call: number) => Response;
}

function mockFetch({ llm = { selected: [] }, discord }: MockFetchOptions = {}) {
  const gemini: string[] = [];
  const sent: Array<{ embeds: unknown[] }> = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const url = String(input);
    if (url.includes('generativelanguage')) {
      gemini.push(String(init?.body));
      const text = typeof llm === 'string' ? llm : JSON.stringify(llm);
      return Response.json({ candidates: [{ content: { parts: [{ text }] } }] });
    }
    if (url === WEBHOOK) {
      sent.push(JSON.parse(String(init?.body)) as { embeds: unknown[] });
      return discord ? discord(sent.length) : new Response(null, { status: 204 });
    }
    throw new Error('예상하지 못한 URL');
  });
  return { fetch, gemini, sent };
}

let dir: string;
let statePath: string;
let profilePath: string;
let lines: string[];

const record = (...args: unknown[]) => void lines.push(args.map(String).join(' '));
const sink = { log: record, warn: record, error: record };

beforeEach(async () => {
  for (const key of [
    'GEMINI_API_KEY',
    'GEMINI_MODEL',
    'DISCORD_WEBHOOK_GMAIL',
    'GMAIL_USER',
    'GMAIL_APP_PASSWORD',
    'GMAIL_TRIGGER_SOURCE',
  ]) {
    vi.stubEnv(key, '');
  }
  vi.stubEnv('GMAIL_ACCOUNT_INDEX', '');
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.reject(new Error('실제 네트워크 호출 금지'))),
  );
  lines = [];
  dir = await mkdtemp(join(tmpdir(), 'daily-thing-gmail-'));
  statePath = join(dir, 'state-gmail.json');
  profilePath = join(dir, 'profile.json');
  await writeFile(
    profilePath,
    JSON.stringify({
      role: '학생',
      status: '재학',
      interests: ['TypeScript'],
      news: { excludeKeywords: [] },
      gmail: { importantCategories: ['학교'] },
      contest: { eligible: [], exclude: [] },
    }),
  );
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});

const run = (options: RunGmailJobOptions = {}) =>
  runGmailJob({
    profilePath,
    statePath,
    webhookUrl: WEBHOOK,
    geminiApiKey: API_KEY,
    gmailUser: USER,
    gmailAppPassword: APP_PASSWORD,
    now: NOW,
    sleep: async () => {},
    logger: sink,
    ...options,
  });

const fetchEmails = (imap: ReturnType<typeof fakeImap>, maxItems?: number) =>
  fetchUnreadRecentEmails({
    user: USER,
    appPassword: APP_PASSWORD,
    now: NOW,
    maxItems,
    clientFactory: imap.factory,
  });

/** 압축 JSON으로 심어, 저장이 한 번이라도 일어나면 원문이 달라지게 한다. */
async function seedState(items: StateFile['items']): Promise<string> {
  const text = JSON.stringify({ version: 1, items });
  await writeFile(statePath, text);
  return text;
}

const readStateText = () => readFile(statePath, 'utf8');
const readState = async () => (JSON.parse(await readStateText()) as StateFile).items;

describe('normalizeGmailMessageId', () => {
  it('꺾쇠·대소문자·공백을 정규화해 같은 sha256 ID를 만든다', () => {
    const expected = idOf('abc@mail.com');
    expect(expected).toMatch(/^gmail:sha256:[0-9a-f]{24}$/);
    for (const raw of ['<ABC@Mail.com>', '  abc@mail.com  ', '< abc@MAIL.com >']) {
      expect(normalizeGmailMessageId(raw)).toBe(expected);
    }
  });

  it('messageId가 없으면 uidValidity+uid, 그다음 seed로 폴백한다', () => {
    const fallback = { uidValidity: 7n, uid: 3, seed: 'seed' };
    expect(normalizeGmailMessageId(undefined, fallback)).toBe(idOf('uid:7:3'));
    expect(normalizeGmailMessageId(' <> ', fallback)).toBe(idOf('uid:7:3'));
    expect(normalizeGmailMessageId(undefined, { uid: 3, seed: ' seed ' })).toBe(idOf('seed'));
  });

  it('모두 비어 있으면 throw', () => {
    expect(() => normalizeGmailMessageId()).toThrow();
    expect(() => normalizeGmailMessageId('  <>  ', { seed: '  ' })).toThrow();
  });
});

describe('fetchUnreadRecentEmails', () => {
  it('TLS 설정, read-only 잠금, UID 검색·조회 인자를 지킨다', async () => {
    const imap = fakeImap([mail(1)]);
    const result = await fetchEmails(imap);

    expect(imap.factory.mock.calls[0]![0]).toMatchObject({
      host: 'imap.gmail.com',
      port: 993,
      secure: true,
      logger: false,
      auth: { user: USER, pass: APP_PASSWORD },
    });
    expect(imap.client.getMailboxLock).toHaveBeenCalledWith('INBOX', { readOnly: true });
    expect(imap.client.search).toHaveBeenCalledWith({ seen: false, since: ago(96) }, { uid: true });
    expect(imap.client.fetch).toHaveBeenCalledWith(
      [1],
      { uid: true, envelope: true, internalDate: true, threadId: true, source: true },
      { uid: true },
    );
    expect(result.items).toEqual([
      {
        id: idOf('m1@x'),
        senderDisplay: expect.stringContaining('from@school.kr') as string,
        subject: '제목 1',
        snippet: '본문 1',
        bodyText: '본문 1',
        receivedAt: ago(1).toISOString(),
        webUrl: 'https://mail.google.com/mail/u/0/#search/rfc822msgid%3Am1%40x',
      },
    ]);
    expect(imap.release).toHaveBeenCalledOnce();
    expect(imap.client.logout).toHaveBeenCalledOnce();
    expect(imap.client.close).not.toHaveBeenCalled();
  });

  it('UID 최신순 상한과 72시간 필터를 적용한다', async () => {
    const imap = fakeImap([mail(1), mail(2, { hoursAgo: 72 }), mail(3, { hoursAgo: 73 }), mail(4)]);
    const result = await fetchEmails(imap, 3);

    expect(imap.client.fetch.mock.calls[0]![0]).toEqual([4, 3, 2]);
    expect(result).toMatchObject({ matchedUidCount: 4, fetchedCount: 3, filtered72hCount: 1 });
    expect(result.items.map(({ id }) => id).toSorted()).toEqual(
      [idOf('m2@x'), idOf('m4@x')].toSorted(),
    );
  });

  it('기본 상한은 50건이다', async () => {
    const imap = fakeImap([], { search: Array.from({ length: 60 }, (_, i) => i + 1) });
    await fetchEmails(imap);

    const range = imap.client.fetch.mock.calls[0]![0];
    expect(range).toHaveLength(50);
    expect(range[0]).toBe(60);
    expect(range.at(-1)).toBe(11);
  });

  it('HTML 전용 메일은 태그 없는 텍스트로 뽑고 코드 포인트 단위로 자른다', async () => {
    const imap = fakeImap([
      mail(1, {
        html: true,
        body: '<html><body><script>alert(1)</script><p>안내 <b>본문</b></p></body></html>',
      }),
      mail(2, { body: '😀'.repeat(2_000) }),
    ]);
    const { items } = await fetchEmails(imap);
    const html = items.find(({ id }) => id === idOf('m1@x'))!;
    const long = items.find(({ id }) => id === idOf('m2@x'))!;

    expect(html.bodyText).toContain('안내 본문');
    expect(html.bodyText).not.toContain('alert(1)');
    expect(html.bodyText).not.toContain('<');
    expect(long.bodyText).toBe('😀'.repeat(1_500));
    expect(long.snippet).toBe('😀'.repeat(300));
  });

  it('source 누락 메일은 parseFailedCount로 격리한다', async () => {
    const imap = fakeImap([{ uid: 2, internalDate: ago(1) }, mail(1)]);
    const result = await fetchEmails(imap);

    expect(result).toMatchObject({ fetchedCount: 2, parseFailedCount: 1 });
    expect(result.items.map(({ id }) => id)).toEqual([idOf('m1@x')]);
  });

  it('maxItems 음수/0, 빈 parsed.messageId 폴백, lock.release 예외, 긴 제목·발신자 절단을 안전 처리한다', async () => {
    const emptyImap = fakeImap([mail(1)]);
    const zeroResult = await fetchEmails(emptyImap, 0);
    expect(zeroResult.items).toEqual([]);
    expect(emptyImap.client.fetch).not.toHaveBeenCalled();

    const negImap = fakeImap([mail(1)]);
    const negResult = await fetchEmails(negImap, -5);
    expect(negResult.items).toEqual([]);
    expect(negImap.client.fetch).not.toHaveBeenCalled();

    const fallbackImap = fakeImap([
      {
        ...mail(5, {
          messageId: '',
          subject: '제'.repeat(300),
          from: `${'가'.repeat(200)} <a@school.kr>`,
        }),
        envelope: { messageId: '<env-id@school.kr>' },
      },
    ]);
    const fallbackResult = await fetchEmails(fallbackImap);
    expect(fallbackResult.items[0]?.id).toBe(idOf('env-id@school.kr'));
    expect(Array.from(fallbackResult.items[0]?.subject ?? '')).toHaveLength(200);
    expect(Array.from(fallbackResult.items[0]?.senderDisplay ?? '')).toHaveLength(120);

    const releaseImap = fakeImap([mail(1)]);
    releaseImap.release.mockImplementation(() => {
      throw new Error('release boom');
    });
    await expect(fetchEmails(releaseImap)).resolves.toMatchObject({ fetchedCount: 1 });
    expect(releaseImap.client.logout).toHaveBeenCalledTimes(1);
  });

  it('Message-ID가 없으면 uidValidity+uid로 ID를 만든다', async () => {
    const { items } = await fetchEmails(fakeImap([mail(5, { messageId: '' })]));

    expect(items[0]!.id).toBe(idOf('uid:7:5'));
  });

  it('조회 중 예외가 나도 잠금 해제와 logout을 한다', async () => {
    const imap = fakeImap([mail(1)], { fetchError: new Error('fetch 실패') });

    await expect(fetchEmails(imap)).rejects.toThrow('IMAP 메일 조회에 실패했습니다.');
    expect(imap.release).toHaveBeenCalledOnce();
    expect(imap.client.logout).toHaveBeenCalledOnce();
  });

  it('logout이 실패하면 close하고 원래 결과·오류를 유지한다', async () => {
    const ok = fakeImap([mail(1)], { logoutError: new Error('logout 실패') });
    await expect(fetchEmails(ok)).resolves.toMatchObject({ fetchedCount: 1 });
    expect(ok.client.close).toHaveBeenCalledOnce();

    const failed = fakeImap([], {
      connectError: new Error('connect 실패'),
      logoutError: new Error('logout 실패'),
    });
    await expect(fetchEmails(failed)).rejects.toThrow('IMAP 메일 조회에 실패했습니다.');
    expect(failed.client.close).toHaveBeenCalledOnce();
  });

  it('검색 결과가 비면 fetch하지 않고, false면 throw', async () => {
    const empty = fakeImap([]);
    await expect(fetchEmails(empty)).resolves.toMatchObject({ matchedUidCount: 0, items: [] });
    expect(empty.client.fetch).not.toHaveBeenCalled();

    const failed = fakeImap([], { search: false });
    await expect(fetchEmails(failed)).rejects.toThrow('검색');
    expect(failed.client.fetch).not.toHaveBeenCalled();
    expect(failed.release).toHaveBeenCalledOnce();
    expect(failed.client.logout).toHaveBeenCalledOnce();
  });
});

describe('runGmailJob', () => {
  it.each([{ gmailUser: '' }, { gmailAppPassword: '' }])(
    '계정 정보 누락(%o) 시 IMAP·LLM 없이 실패',
    async (missing) => {
      const imap = fakeImap([mail(1)]);
      const { fetch } = mockFetch();

      await expect(run({ ...missing, clientFactory: imap.factory, fetch })).rejects.toThrow(
        'GMAIL_USER',
      );
      expect(imap.factory).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it('신규 0건이면 LLM·Discord·저장 없이 no_new_items', async () => {
    const before = await seedState({ [idOf('m1@x')]: FRESH });
    const { fetch } = mockFetch();
    const result = await run({ clientFactory: fakeImap([mail(1)]).factory, fetch });

    expect(result).toMatchObject({ status: 'no_new_items', newCount: 0, sentCount: 0 });
    expect(fetch).not.toHaveBeenCalled();
    expect(await readStateText()).toBe(before);
  });

  it('웹훅이 없으면 LLM을 호출하지 않고 실패', async () => {
    const { fetch } = mockFetch();

    await expect(
      run({ webhookUrl: '', clientFactory: fakeImap([mail(1)]).factory, fetch }),
    ).rejects.toThrow('DISCORD_WEBHOOK_GMAIL');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('LlmFormatError면 전송하지 않고 상태 파일을 그대로 둔다', async () => {
    const before = await seedState({ 'gmail:sha256:old': EXPIRED });
    const { fetch, sent } = mockFetch({ llm: 'not json' });

    await expect(run({ clientFactory: fakeImap([mail(1)]).factory, fetch })).rejects.toBeInstanceOf(
      LlmFormatError,
    );
    expect(sent).toHaveLength(0);
    expect(await readStateText()).toBe(before);
  });

  it('선별 0건이면 전송 없이 탈락 ID를 저장하고 만료 항목을 정리한다', async () => {
    await seedState({ 'gmail:sha256:old': EXPIRED, 'gmail:sha256:fresh': FRESH });
    const { fetch, sent } = mockFetch();
    const result = await run({ clientFactory: fakeImap([mail(1)]).factory, fetch });

    expect(result).toMatchObject({ status: 'selected_zero', rejectedCount: 1, sentCount: 0 });
    expect(sent).toHaveLength(0);
    const items = await readState();
    expect(Object.keys(items).toSorted()).toEqual(['gmail:sha256:fresh', idOf('m1@x')].toSorted());
    expect(items[idOf('m1@x')]!.decision).toBe('rejected');
  });

  it('수집·중복 제거·분석·전송·저장까지 동작한다', async () => {
    await seedState({ 'gmail:sha256:old': EXPIRED, [idOf('m3@x')]: FRESH });
    const imap = fakeImap([
      mail(1),
      mail(2),
      mail(3),
      // 같은 Message-ID가 받은편지함에 두 번 있는 경우
      mail(4, { messageId: '<M1@X>' }),
    ]);
    const { fetch, gemini, sent } = mockFetch({ llm: { selected: [selection(idOf('m1@x'))] } });
    const result = await run({ clientFactory: imap.factory, fetch });

    expect(result).toMatchObject({
      status: 'sent',
      fetchedCount: 4,
      newCount: 2,
      selectedCount: 1,
      rejectedCount: 1,
      sentCount: 1,
    });
    expect(gemini).toHaveLength(1);
    expect(gemini[0]).not.toContain(idOf('m3@x'));
    expect(sent).toHaveLength(1);
    expect(sent[0]!.embeds).toHaveLength(1);
    const items = await readState();
    expect(items[idOf('m1@x')]!.decision).toBe('selected');
    expect(items[idOf('m2@x')]!.decision).toBe('rejected');
    expect(items).not.toHaveProperty(['gmail:sha256:old']);
  });

  it('2배치 실패 시 1배치만 저장하고 재실행에서 제외한다', async () => {
    const messages = Array.from({ length: 12 }, (_, i) => mail(i + 1));
    const ids = messages.map(({ uid }) => idOf(`m${uid}@x`));
    const rejected = ids[11]!;
    const first = mockFetch({
      llm: { selected: ids.slice(0, 11).map((id) => selection(id)) },
      discord: (call) => new Response(null, { status: call === 1 ? 204 : 400 }),
    });

    await expect(
      run({ clientFactory: fakeImap(messages).factory, fetch: first.fetch }),
    ).rejects.toBeInstanceOf(DiscordWebhookError);
    expect(first.sent.map(({ embeds }) => embeds.length)).toEqual([10, 1]);
    const saved = Object.keys(await readState());
    expect(saved).toHaveLength(10);
    expect(saved).not.toContain(rejected);

    const remaining = ids.slice(0, 11).filter((id) => !saved.includes(id));
    const second = mockFetch({ llm: { selected: remaining.map((id) => selection(id)) } });
    const result = await run({
      clientFactory: fakeImap(messages).factory,
      fetch: second.fetch,
    });

    expect(result).toMatchObject({ newCount: 2, sentCount: 1, rejectedCount: 1 });
    for (const id of saved) expect(second.gemini[0]).not.toContain(id);
    expect(second.sent[0]!.embeds).toHaveLength(1);
    expect(Object.keys(await readState())).toHaveLength(12);
  });

  it('보안: 로그와 상태 파일에 메일 원문·시크릿이 남지 않는다', async () => {
    vi.stubEnv('GMAIL_USER', USER);
    vi.stubEnv('GMAIL_APP_PASSWORD', APP_PASSWORD);
    vi.stubEnv('GEMINI_API_KEY', API_KEY);
    vi.stubEnv('DISCORD_WEBHOOK_GMAIL', WEBHOOK);
    for (const method of ['log', 'warn', 'error'] as const) {
      vi.spyOn(console, method).mockImplementation(record);
    }
    const sensitive = {
      subject: SECRET_SUBJECT,
      body: SECRET_BODY,
      from: SECRET_SENDER,
    };
    const messages = () => [
      mail(1, sensitive),
      mail(2, sensitive),
      { uid: 3, internalDate: ago(1) },
    ];
    const llm = {
      selected: [
        selection(idOf('m1@x'), {
          subject: SECRET_SUBJECT,
          summaryLine1: SECRET_BODY,
          summaryLine2: SECRET_SENDER,
        }),
      ],
    };
    const fromEnv = {
      gmailUser: undefined,
      gmailAppPassword: undefined,
      webhookUrl: undefined,
      geminiApiKey: undefined,
    };
    const attempt = (fetch: typeof globalThis.fetch, imap = fakeImap(messages())) =>
      run({ ...fromEnv, clientFactory: imap.factory, fetch });

    // 실패 경로: IMAP 인증/원문 오류(GmailImapError로 안전 래핑), LLM 형식 오류, Discord 오류
    const leaky = new Error(
      `auth failed ${SECRET_SUBJECT} sender-secret@school.kr ${USER} ${APP_PASSWORD} ${API_KEY} ${WEBHOOK}`,
    );
    await expect(attempt(mockFetch().fetch, fakeImap([], { connectError: leaky }))).rejects.toThrow(
      'IMAP 메일 조회에 실패했습니다.',
    );
    await expect(
      attempt(mockFetch({ llm: `${SECRET_SUBJECT} ${SECRET_BODY}` }).fetch),
    ).rejects.toThrow();
    await expect(
      attempt(mockFetch({ llm, discord: () => new Response(SECRET_BODY, { status: 400 }) }).fetch),
    ).rejects.toThrow();
    // 성공 경로
    const ok = mockFetch({ llm });
    await expect(attempt(ok.fetch)).resolves.toMatchObject({ status: 'sent' });

    // 민감 문자열이 실제로 파이프라인을 통과했는지 확인한다.
    expect(ok.gemini[0]).toContain(SECRET_SUBJECT);
    expect(ok.gemini[0]).toContain(SECRET_BODY);
    expect(ok.gemini[0]).toContain('sender-secret@school.kr');
    expect(JSON.stringify(ok.sent)).toContain(SECRET_SUBJECT);
    expect(lines.join('\n')).toContain('job.end');

    const output = `${lines.join('\n')}\n${await readStateText()}`;
    for (const secret of [
      SECRET_SUBJECT,
      SECRET_BODY,
      SECRET_SENDER,
      '민감발신자',
      'sender-secret',
      USER,
      APP_PASSWORD,
      API_KEY,
      WEBHOOK,
      'webhook-secret-token',
    ]) {
      expect(output).not.toContain(secret);
    }
  });
});

describe('resolveTriggerSource', () => {
  it.each(['schedule', 'manual', 'gas_realtime', 'workflow_dispatch'] as const)(
    '허용 값 %s는 공백·대소문자를 정규화한다',
    (source) => {
      expect(resolveTriggerSource(source, {})).toBe(source);
      expect(resolveTriggerSource(`  ${source.toUpperCase()} `, {})).toBe(source);
      expect(resolveTriggerSource(undefined, { GMAIL_TRIGGER_SOURCE: ` ${source} ` })).toBe(source);
    },
  );

  it('explicit이 env보다 우선하고, 비어 있으면 env로 폴백한다', () => {
    const env = { GMAIL_TRIGGER_SOURCE: 'schedule' };
    expect(resolveTriggerSource('manual', env)).toBe('manual');
    expect(resolveTriggerSource(undefined, env)).toBe('schedule');
    expect(resolveTriggerSource('  ', env)).toBe('schedule');
  });

  it('허용 목록 밖의 값은 undefined다', () => {
    expect(resolveTriggerSource(SECRET_SUBJECT, {})).toBeUndefined();
    expect(
      resolveTriggerSource(SECRET_SUBJECT, { GMAIL_TRIGGER_SOURCE: 'manual' }),
    ).toBeUndefined();
    expect(
      resolveTriggerSource(undefined, { GMAIL_TRIGGER_SOURCE: SECRET_SUBJECT }),
    ).toBeUndefined();
    expect(resolveTriggerSource(undefined, {})).toBeUndefined();
  });
});

const startLine = async (triggerSource: string) => {
  vi.stubEnv('GMAIL_TRIGGER_SOURCE', '');
  await run({ triggerSource, clientFactory: fakeImap([]).factory, fetch: mockFetch().fetch });
  return lines.find((line) => line.includes('job.start'));
};

describe('runGmailJob triggerSource', () => {
  it('허용 값은 job.start 로그에 남긴다', async () => {
    expect(await startLine('gas_realtime')).toContain('triggerSource=gas_realtime');
  });

  it('options가 없으면 GMAIL_TRIGGER_SOURCE env를 job.start 로그에 남긴다', async () => {
    vi.stubEnv('GMAIL_TRIGGER_SOURCE', 'gas_realtime');
    await run({ clientFactory: fakeImap([]).factory, fetch: mockFetch().fetch });
    expect(lines.find((line) => line.includes('job.start'))).toContain(
      'triggerSource=gas_realtime',
    );
  });

  it('미허용 env 값은 job.start 로그에 남기지 않는다', async () => {
    vi.stubEnv('GMAIL_TRIGGER_SOURCE', SECRET_SUBJECT);
    await run({ clientFactory: fakeImap([]).factory, fetch: mockFetch().fetch });
    expect(lines.find((line) => line.includes('job.start'))).toBeDefined();
    expect(lines.join('\n')).not.toContain('triggerSource=');
    expect(lines.join('\n')).not.toContain(SECRET_SUBJECT);
  });

  it('미허용 값은 job.start 로그에 남기지 않는다', async () => {
    const line = await startLine(SECRET_SUBJECT);
    expect(line).toBeDefined();
    expect(line).not.toContain('triggerSource=');
    expect(lines.join('\n')).not.toContain(SECRET_SUBJECT);
  });
});

describe('resolveGmailAccountIndex', () => {
  it('0~9 숫자·문자열은 그대로 쓴다', () => {
    for (let index = 0; index <= 9; index += 1) {
      expect(resolveGmailAccountIndex(index, {})).toBe(index);
      expect(resolveGmailAccountIndex(String(index), {})).toBe(index);
    }
  });

  it('explicit이 없으면 env를 쓰고, explicit이 env보다 우선한다', () => {
    expect(resolveGmailAccountIndex(undefined, { GMAIL_ACCOUNT_INDEX: '3' })).toBe(3);
    expect(resolveGmailAccountIndex(1, { GMAIL_ACCOUNT_INDEX: '3' })).toBe(1);
    expect(resolveGmailAccountIndex(undefined, {})).toBe(0);
  });

  it.each([-1, 10, 1.5, '-1', '10', 'abc', ''])('범위 밖 %j는 0이다', (value) => {
    expect(resolveGmailAccountIndex(value, {})).toBe(0);
    expect(resolveGmailAccountIndex(undefined, { GMAIL_ACCOUNT_INDEX: String(value) })).toBe(0);
  });
});

describe('buildGmailWebUrl', () => {
  const base = 'https://mail.google.com/mail/u';

  it('10진수 threadId를 정밀도 손실 없이 16진수로 바꾼다', () => {
    const threadId = '1820000000000000001';
    expect(buildGmailWebUrl({ threadId, messageId: '<a@b>' })).toBe(
      `${base}/0/#all/${BigInt(threadId).toString(16)}`,
    );
    expect(buildGmailWebUrl({ threadId: '255', accountIndex: 2 })).toBe(`${base}/2/#all/ff`);
  });

  it.each([undefined, '', 'abc', '0x1f'])(
    'threadId가 %j면 꺾쇠를 뗀 messageId 검색으로 폴백한다',
    (threadId) => {
      expect(buildGmailWebUrl({ threadId, messageId: ' <a+1@b.com> ', accountIndex: 1 })).toBe(
        `${base}/1/#search/rfc822msgid%3Aa%2B1%40b.com`,
      );
    },
  );

  it('bigint·number threadId도 16진수로 바꾼다', () => {
    expect(buildGmailWebUrl({ threadId: 255n })).toBe(`${base}/0/#all/ff`);
    expect(buildGmailWebUrl({ threadId: 255, accountIndex: '3' })).toBe(`${base}/3/#all/ff`);
  });

  it.each(['0', '000', 0, 0n, -1, -1n, 1.5, 2 ** 53])(
    '양의 정수가 아닌 threadId %s는 messageId 검색으로 폴백한다',
    (threadId) => {
      expect(buildGmailWebUrl({ threadId, messageId: '<a@b>' })).toBe(
        `${base}/0/#search/rfc822msgid%3Aa%40b`,
      );
    },
  );

  it('accountIndex가 없으면 env와 무관하게 u/0이다', () => {
    vi.stubEnv('GMAIL_ACCOUNT_INDEX', '5');
    expect(buildGmailWebUrl({ threadId: '255' })).toBe(`${base}/0/#all/ff`);
  });

  it('둘 다 없으면 undefined다', () => {
    expect(buildGmailWebUrl({})).toBeUndefined();
    expect(buildGmailWebUrl({ threadId: 'abc', messageId: ' <> ' })).toBeUndefined();
  });
});

const names = (parts: Parameters<typeof extractEmailAttachments>[0]) =>
  extractEmailAttachments(parts).map(({ filename }) => filename);

describe('extractEmailAttachments', () => {
  it('본문에 박힌 이미지는 빼고 명시적 첨부는 남긴다', () => {
    expect(
      names([
        { filename: 'embedded.png', related: true },
        { filename: 'inline.png', contentDisposition: 'INLINE', cid: 'sig@x' },
        { filename: 'kept.png', contentDisposition: 'attachment', related: true },
      ]),
    ).toEqual(['kept.png']);
  });

  it('10건 상한과 필드 정리를 적용한다', () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ filename: `f${i}` }));
    expect(extractEmailAttachments(many)).toHaveLength(10);
    expect(extractEmailAttachments([{ size: 1.9, contentType: 'a/\r\nb' }])).toEqual([
      { filename: '첨부파일', sizeBytes: 1, contentType: 'a/ b' },
    ]);
  });
});

const part = (headers: string[], body = 'aGVsbG8=') =>
  ['--b', ...headers, 'Content-Transfer-Encoding: base64', '', body].join('\r\n');

describe('MIME 첨부와 프라이버시', () => {
  const file = (filename: string) =>
    part([
      `Content-Type: application/pdf; name="${filename}"`,
      `Content-Disposition: attachment; filename="${filename}"`,
    ]);
  const signature = part([
    'Content-Type: image/png; name="signature.png"',
    'Content-Disposition: inline; filename="signature.png"',
    'Content-ID: <sig@x>',
  ]);

  const mailWith = (parts: string[], threadId = '1820000000000000001'): ImapFetchMessage => ({
    uid: 1,
    internalDate: ago(1),
    threadId,
    source: Buffer.from(
      [
        'Message-ID: <att@x>',
        'From: from@school.kr',
        'Subject: attach',
        'MIME-Version: 1.0',
        'Content-Type: multipart/mixed; boundary="b"',
        '',
        part(['Content-Type: text/plain; charset=utf-8']),
        ...parts,
        '--b--',
        '',
      ].join('\r\n'),
    ),
  });

  it('일반 첨부는 추출하고 Content-ID 인라인 이미지는 제외한다', async () => {
    const { items } = await fetchEmails(fakeImap([mailWith([file('report.pdf'), signature])]));

    expect(items[0]!.attachments).toEqual([
      { filename: 'report.pdf', sizeBytes: 5, contentType: 'application/pdf' },
    ]);
    expect(items[0]!.webUrl).toBe(
      `https://mail.google.com/mail/u/0/#all/${BigInt('1820000000000000001').toString(16)}`,
    );
  });

  it('인라인 이미지만 있으면 attachments 필드를 생략한다', async () => {
    const { items } = await fetchEmails(fakeImap([mailWith([signature])]));

    expect(items[0]).not.toHaveProperty('attachments');
  });

  it('첨부는 10건까지만 담는다', async () => {
    const files = Array.from({ length: 12 }, (_, i) => file(`f${i}.pdf`));
    const { items } = await fetchEmails(fakeImap([mailWith(files)]));

    expect(items[0]!.attachments?.map(({ filename }) => filename)).toEqual(
      Array.from({ length: 10 }, (_, i) => `f${i}.pdf`),
    );
  });

  it('filename·webUrl·threadId·messageId는 로그와 상태 파일에 남기지 않는다', async () => {
    for (const method of ['log', 'warn', 'error'] as const) {
      vi.spyOn(console, method).mockImplementation(record);
    }
    const filename = 'SECRET-FILENAME.pdf';
    const threadId = '1820000000000000001';
    const hex = BigInt(threadId).toString(16);
    const imap = () => fakeImap([mailWith([file(filename)], threadId)]).factory;
    const llm = { selected: [selection(idOf('att@x'))] };

    const failed = mockFetch({
      llm,
      discord: () => new Response(`${filename} ${hex}`, { status: 400 }),
    });
    await expect(
      run({ clientFactory: imap(), fetch: failed.fetch, accountIndex: 4 }),
    ).rejects.toBeInstanceOf(DiscordWebhookError);
    const ok = mockFetch({ llm });
    await run({ clientFactory: imap(), fetch: ok.fetch, accountIndex: 4 });

    // 값이 실제로 파이프라인을 통과했는지 확인한다.
    const sent = JSON.stringify(ok.sent);
    expect(sent).toContain(filename);
    expect(sent).toContain(`https://mail.google.com/mail/u/4/#all/${hex}`);
    const output = lines.join('\n');
    expect(output).toContain('job.end');
    const stateText = await readStateText();
    expect(stateText).toContain(idOf('att@x'));
    for (const secret of ['SECRET-FILENAME', 'mail.google.com', threadId, hex, 'att@x']) {
      expect(output).not.toContain(secret);
      expect(stateText).not.toContain(secret);
    }
  });
});
