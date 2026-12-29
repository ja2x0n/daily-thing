import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';

import { describe, expect, it, vi } from 'vitest';

const SOURCE = readFileSync(new URL('../scripts/gas/gmail-watcher.gs', import.meta.url), 'utf8');

const TOKEN = 'github_pat_SECRET_TOKEN_123';
const QUERY = 'in:inbox is:unread newer_than:3d -category:promotions -category:social';
const URL_DEFAULT =
  'https://api.github.com/repos/Heo-zip/daily-thing/actions/workflows/gmail.yml/dispatches';
const START = Date.parse('2026-12-28T00:00:00.000Z');
const STATE_KEYS = ['WATCHER_SEEN_IDS', 'WATCHER_LAST_DISPATCH_MS', 'WATCHER_DAILY_COUNT'];

interface FetchParams {
  method: string;
  contentType: string;
  headers: Record<string, string>;
  payload: string;
  muteHttpExceptions: boolean;
}

interface Result {
  status: string;
  [key: string]: unknown;
}

interface Watcher {
  checkNewMailAndDispatch(): Result;
  dryRunCheck(): Result;
  seedCurrentUnreadCache(): Result;
  resetWatcherCache(): Result;
  installMinuteTrigger(): Result;
  removeWatcherTriggers(): Result;
}

function message(id: string, unread = true) {
  return {
    getId: () => id,
    isUnread: () => unread,
    getSubject: vi.fn(),
    getPlainBody: vi.fn(),
    getBody: vi.fn(),
    getFrom: vi.fn(),
    markRead: vi.fn(),
  };
}

function load(initialProps: Record<string, string> = {}) {
  const clock = { now: START };
  class FakeDate extends Date {
    constructor(value: number = clock.now) {
      super(value);
    }
    static override now() {
      return clock.now;
    }
  }

  const store = new Map(Object.entries({ GITHUB_TOKEN: TOKEN, ...initialProps }));
  const props = {
    getProperty: (key: string) => store.get(key) ?? null,
    setProperty: vi.fn((key: string, value: string) => void store.set(key, value)),
    deleteProperty: vi.fn((key: string) => void store.delete(key)),
  };

  const mail = { messages: [] as ReturnType<typeof message>[] };
  const search = vi.fn((_query: string, _start: number, _max: number) => [
    { getMessages: () => mail.messages },
  ]);
  const fetch = vi.fn((_url: string, _params: FetchParams) => ({
    getResponseCode: (): number => 204,
  }));
  const lock = { tryLock: vi.fn((_ms: number) => true), releaseLock: vi.fn() };
  const log = vi.fn((_line: string) => {});

  const triggers: { getHandlerFunction: () => string }[] = [];
  const addTrigger = (handler: string) => {
    const trigger = { getHandlerFunction: () => handler };
    triggers.push(trigger);
    return trigger;
  };
  const everyMinutes = vi.fn((_minutes: number) => {});
  const scriptApp = {
    getProjectTriggers: () => [...triggers],
    deleteTrigger: vi.fn((trigger: (typeof triggers)[number]) => {
      triggers.splice(triggers.indexOf(trigger), 1);
    }),
    newTrigger: (handler: string) => ({
      timeBased: () => ({
        everyMinutes: (minutes: number) => {
          everyMinutes(minutes);
          return { create: () => addTrigger(handler) };
        },
      }),
    }),
  };

  const context = createContext({
    Date: FakeDate,
    GmailApp: { search },
    UrlFetchApp: { fetch },
    PropertiesService: { getScriptProperties: () => props },
    LockService: { getScriptLock: () => lock },
    ScriptApp: scriptApp,
    Logger: { log },
  });
  runInContext(SOURCE, context);

  return {
    gas: context as unknown as Watcher,
    clock,
    store,
    props,
    mail,
    search,
    fetch,
    lock,
    triggers,
    addTrigger,
    everyMinutes,
    logs: () => log.mock.calls.map(([line]) => line).join('\n'),
    setUnread: (...ids: string[]) => {
      mail.messages = ids.map((id) => message(id));
    },
    seen: () => JSON.parse(store.get('WATCHER_SEEN_IDS') ?? '[]') as string[],
    daily: () => JSON.parse(store.get('WATCHER_DAILY_COUNT') ?? 'null') as unknown,
    snapshot: () => STATE_KEYS.map((key) => store.get(key)),
  };
}

const range = (prefix: string, length: number) =>
  Array.from({ length }, (_, i) => `${prefix}${i + 1}`);

describe('gmail-watcher.gs', () => {
  it('1. 신규 메일이면 dispatch하고 204 뒤에 상태를 저장한다', () => {
    const w = load();
    w.setUnread('a', 'b');

    const result = w.gas.checkNewMailAndDispatch();

    expect(result).toEqual({ status: 'dispatched', newCount: 2, dailyCount: 1 });
    expect(w.search.mock.calls).toEqual([[QUERY, 0, 30]]);
    expect(w.fetch).toHaveBeenCalledOnce();
    const [url, params] = w.fetch.mock.calls[0]!;
    expect(url).toBe(URL_DEFAULT);
    expect(params).toMatchObject({
      method: 'post',
      contentType: 'application/json',
      muteHttpExceptions: true,
    });
    expect(params.headers).toEqual({
      Authorization: `Bearer ${TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': expect.stringMatching(/\S/) as string,
    });
    expect(JSON.parse(params.payload)).toEqual({
      ref: 'main',
      inputs: { trigger_source: 'gas_realtime' },
    });
    expect(w.seen()).toEqual(['a', 'b']);
    expect(w.store.get('WATCHER_LAST_DISPATCH_MS')).toBe(String(START));
    expect(w.daily()).toEqual({ date: '2026-12-28', count: 1 });
  });

  it('2. 메일 원문을 읽거나 읽음 처리하지 않고 토큰을 로그에 남기지 않는다', () => {
    const w = load();
    w.mail.messages = [message('unread'), message('read', false)];

    w.gas.dryRunCheck();
    w.gas.checkNewMailAndDispatch();
    w.gas.seedCurrentUnreadCache();

    expect(w.seen()).toEqual(['unread']);
    for (const msg of w.mail.messages) {
      for (const method of ['getSubject', 'getPlainBody', 'getBody', 'getFrom'] as const) {
        expect(msg[method]).not.toHaveBeenCalled();
      }
      expect(msg.markRead).not.toHaveBeenCalled();
    }
    expect(w.logs()).toContain('watcher.dispatch.ok');
    expect(w.logs()).not.toContain(TOKEN);
  });

  it('3. 같은 안 읽은 메일로는 다시 트리거하지 않는다', () => {
    const w = load();
    w.setUnread('a');
    w.gas.checkNewMailAndDispatch();
    w.clock.now += 120_000;

    const result = w.gas.checkNewMailAndDispatch();

    expect(result).toMatchObject({ status: 'no_new_mail', newCount: 0 });
    expect(w.fetch).toHaveBeenCalledOnce();
  });

  it.each([401, 403, 422, 500, 'throw'] as const)(
    '4. dispatch 실패(%s)면 캐시를 갱신하지 않는다',
    (failure) => {
      const w = load({
        WATCHER_SEEN_IDS: '["old"]',
        WATCHER_LAST_DISPATCH_MS: '1',
        WATCHER_DAILY_COUNT: '{"date":"2026-12-28","count":3}',
      });
      const getContentText = vi.fn(() => 'SECRET_GITHUB_BODY');
      w.fetch.mockImplementation(() => {
        if (failure === 'throw') throw new Error(`network down Bearer ${TOKEN}`);
        return { getResponseCode: () => failure, getContentText };
      });
      w.setUnread('new');
      const before = w.snapshot();

      const result = w.gas.checkNewMailAndDispatch();

      expect(result.status).toBe('dispatch_failed');
      expect(w.fetch).toHaveBeenCalledOnce();
      expect(w.snapshot()).toEqual(before);
      expect(w.props.setProperty).not.toHaveBeenCalled();
      expect(w.logs()).toContain('watcher.dispatch.error');
      expect(w.logs()).not.toContain(TOKEN);
      expect(w.logs()).not.toContain('network down');
      expect(result.httpStatus).toBe(failure === 'throw' ? undefined : failure);
      expect(getContentText).not.toHaveBeenCalled();
      expect(w.logs()).not.toContain('SECRET_GITHUB_BODY');

      w.fetch.mockImplementation(() => ({ getResponseCode: () => 204 }));
      w.clock.now += 60_000;
      expect(w.gas.checkNewMailAndDispatch()).toMatchObject({
        status: 'dispatched',
        dailyCount: 4,
      });
      expect(w.seen()).toEqual(['old', 'new']);
    },
  );

  it('5. 60초 쿨다운 동안은 보류하고 지나면 dispatch한다', () => {
    const w = load();
    w.setUnread('a');
    w.gas.checkNewMailAndDispatch();
    const before = w.snapshot();
    w.setUnread('a', 'b');

    w.clock.now = START + 30_000;
    expect(w.gas.checkNewMailAndDispatch()).toMatchObject({ status: 'cooldown' });
    expect(w.fetch).toHaveBeenCalledOnce();
    expect(w.snapshot()).toEqual(before);

    w.clock.now = START + 60_000;
    expect(w.gas.checkNewMailAndDispatch()).toMatchObject({ status: 'dispatched', newCount: 1 });
    expect(w.fetch).toHaveBeenCalledTimes(2);
    expect(w.seen()).toEqual(['a', 'b']);
  });

  it('6. 일일 상한 40회를 지키고 KST 자정에 리셋한다', () => {
    const w = load({ WATCHER_DAILY_COUNT: '{"date":"2026-12-28","count":40}' });
    w.setUnread('a');
    const before = w.snapshot();

    w.clock.now = Date.parse('2026-12-28T14:59:59.999Z');
    expect(w.gas.checkNewMailAndDispatch()).toMatchObject({ status: 'daily_limit' });
    expect(w.fetch).not.toHaveBeenCalled();
    expect(w.snapshot()).toEqual(before);

    w.clock.now = Date.parse('2026-12-28T15:00:00.000Z');
    expect(w.gas.checkNewMailAndDispatch()).toMatchObject({ status: 'dispatched', dailyCount: 1 });
    expect(w.daily()).toEqual({ date: '2026-12-29', count: 1 });
  });

  it('7. 처리한 ID는 최근 200개만 FIFO로 유지한다', () => {
    const old = range('old', 199);
    const fresh = range('new', 3);
    const w = load({ WATCHER_SEEN_IDS: JSON.stringify(old) });
    w.setUnread(...fresh);

    w.gas.checkNewMailAndDispatch();

    expect(w.seen()).toHaveLength(200);
    expect(w.seen()).toEqual([...old.slice(2), ...fresh]);
  });

  it('8. 락을 못 잡으면 아무것도 하지 않고, 예외가 나도 락을 푼다', () => {
    const busy = load();
    busy.lock.tryLock.mockReturnValue(false);
    expect(busy.gas.checkNewMailAndDispatch()).toEqual({ status: 'lock_busy' });
    expect(busy.search).not.toHaveBeenCalled();
    expect(busy.fetch).not.toHaveBeenCalled();
    expect(busy.lock.releaseLock).not.toHaveBeenCalled();

    const broken = load();
    broken.search.mockImplementation(() => {
      throw new Error('Gmail down');
    });
    expect(() => broken.gas.checkNewMailAndDispatch()).toThrow('Gmail down');
    expect(broken.lock.releaseLock).toHaveBeenCalledOnce();
  });

  it.each(['', '   '])('9. 토큰이 비어 있으면(%j) 호출·저장하지 않는다', (token) => {
    const w = load({ GITHUB_TOKEN: token });
    w.setUnread('a');

    expect(w.gas.checkNewMailAndDispatch()).toMatchObject({ status: 'missing_token' });
    expect(w.fetch).not.toHaveBeenCalled();
    expect(w.props.setProperty).not.toHaveBeenCalled();
  });

  it('9. 토큰 속성이 없어도 missing_token이다', () => {
    const w = load();
    w.store.delete('GITHUB_TOKEN');
    w.setUnread('a');

    expect(w.gas.checkNewMailAndDispatch()).toMatchObject({ status: 'missing_token' });
    expect(w.fetch).not.toHaveBeenCalled();
    expect(w.props.setProperty).not.toHaveBeenCalled();
  });

  it('9. 깨진 JSON 상태는 복구한다', () => {
    const w = load({ WATCHER_SEEN_IDS: '{broken', WATCHER_DAILY_COUNT: 'not json' });
    w.setUnread('a');

    expect(w.gas.checkNewMailAndDispatch()).toMatchObject({ status: 'dispatched', dailyCount: 1 });
    expect(w.seen()).toEqual(['a']);
    expect(w.daily()).toEqual({ date: '2026-12-28', count: 1 });
    expect(w.logs()).toContain('watcher.state.corrupt');
  });

  it('9. 저장소·워크플로·ref 속성 오버라이드를 반영한다', () => {
    const w = load({
      GITHUB_OWNER: 'me',
      GITHUB_REPO: 'repo',
      GITHUB_WORKFLOW_FILE: 'other.yml',
      GITHUB_REF: 'dev',
    });
    w.setUnread('a');
    w.gas.checkNewMailAndDispatch();

    const [url, params] = w.fetch.mock.calls[0]!;
    expect(url).toBe('https://api.github.com/repos/me/repo/actions/workflows/other.yml/dispatches');
    expect(JSON.parse(params.payload)).toMatchObject({ ref: 'dev' });
  });

  it('10. dryRunCheck는 호출·쓰기 없이 건수만 알려준다', () => {
    const w = load({ WATCHER_SEEN_IDS: '["a","gone"]' });
    w.setUnread('a', 'b', 'c');

    expect(w.gas.dryRunCheck()).toEqual({
      status: 'dry_run',
      unreadCount: 3,
      newCount: 2,
      seenCount: 2,
      wouldDispatch: true,
    });
    w.setUnread('a');
    expect(w.gas.dryRunCheck()).toMatchObject({ newCount: 0, wouldDispatch: false });
    expect(w.fetch).not.toHaveBeenCalled();
    expect(w.props.setProperty).not.toHaveBeenCalled();
    expect(w.props.deleteProperty).not.toHaveBeenCalled();
  });

  it('10. seedCurrentUnreadCache는 dispatch 없이 현재 ID를 저장한다', () => {
    const w = load();
    w.setUnread('a', 'b');

    expect(w.gas.seedCurrentUnreadCache()).toEqual({
      status: 'seeded',
      seededCount: 2,
      seenCount: 2,
    });
    expect(w.seen()).toEqual(['a', 'b']);
    expect(w.fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['속성 없음', {}],
    ['빈 문자열', Object.fromEntries(STATE_KEYS.map((key) => [key, '']))],
    ['공백', Object.fromEntries(STATE_KEYS.map((key) => [key, '   ']))],
  ])('11. 초기 상태(%s)는 corrupt 경고를 남기지 않는다', (_name, initial) => {
    const w = load(initial);
    w.setUnread('a');

    w.gas.dryRunCheck();
    expect(w.gas.checkNewMailAndDispatch()).toMatchObject({ status: 'dispatched', dailyCount: 1 });
    expect(w.logs()).not.toContain('watcher.state.corrupt');
    expect(w.logs()).not.toMatch(/\[(WARN|ERROR)\]/);
  });

  it.each([
    ['WATCHER_SEEN_IDS', '{}'],
    ['WATCHER_SEEN_IDS', 'null'],
    ['WATCHER_SEEN_IDS', '[123, null, "", "a"]'],
    ['WATCHER_DAILY_COUNT', '{"date":"2026-12-28","count":-5}'],
    ['WATCHER_DAILY_COUNT', '{"date":"2026-12-28","count":1.5}'],
    ['WATCHER_LAST_DISPATCH_MS', 'NaN'],
    ['WATCHER_LAST_DISPATCH_MS', '-1'],
    ['WATCHER_LAST_DISPATCH_MS', 'Infinity'],
    ['WATCHER_LAST_DISPATCH_MS', String(START + 1)],
  ])('11. 비정상 상태 %s=%s는 경고 후 복구한다', (key, value) => {
    const w = load({ [key]: value });
    w.setUnread('b');

    expect(w.gas.checkNewMailAndDispatch()).toMatchObject({ status: 'dispatched', dailyCount: 1 });
    expect(w.logs()).toContain(`[WARN] [gas.gmail-watcher] watcher.state.corrupt key=${key}`);
    expect(w.daily()).toEqual({ date: '2026-12-28', count: 1 });
    expect(w.store.get('WATCHER_LAST_DISPATCH_MS')).toBe(String(START));
  });

  it('11. 섞인 seen 배열은 유효한 문자열 ID만 남긴다', () => {
    const w = load({ WATCHER_SEEN_IDS: '[123, null, "", "a"]' });
    w.setUnread('a', 'b');

    expect(w.gas.checkNewMailAndDispatch()).toMatchObject({ newCount: 1 });
    expect(w.seen()).toEqual(['a', 'b']);
  });

  it('11. 오버라이드의 앞뒤 공백을 제거하고, 공백뿐이면 기본값을 쓴다', () => {
    const padded = load({
      GITHUB_OWNER: ' me ',
      GITHUB_REPO: '\trepo\n',
      GITHUB_WORKFLOW_FILE: ' other.yml ',
      GITHUB_REF: ' dev ',
    });
    const blank = load({
      GITHUB_OWNER: '  ',
      GITHUB_REPO: '  ',
      GITHUB_WORKFLOW_FILE: '  ',
      GITHUB_REF: '  ',
    });
    for (const w of [padded, blank]) {
      w.setUnread('a');
      w.gas.checkNewMailAndDispatch();
    }

    const [url, params] = padded.fetch.mock.calls[0]!;
    expect(url).toBe('https://api.github.com/repos/me/repo/actions/workflows/other.yml/dispatches');
    expect(JSON.parse(params.payload)).toMatchObject({ ref: 'dev' });
    const [blankUrl, blankParams] = blank.fetch.mock.calls[0]!;
    expect(blankUrl).toBe(URL_DEFAULT);
    expect(JSON.parse(blankParams.payload)).toMatchObject({ ref: 'main' });
  });

  it('11. 쿨다운 59999ms까지는 차단한다', () => {
    const w = load({ WATCHER_LAST_DISPATCH_MS: String(START - 59_999) });
    w.setUnread('a');

    expect(w.gas.checkNewMailAndDispatch()).toMatchObject({ status: 'cooldown' });
    expect(w.fetch).not.toHaveBeenCalled();
  });

  it('11. 여러 스레드에 겹친 메시지 ID는 한 번만 센다', () => {
    const w = load();
    w.search.mockReturnValue([
      { getMessages: () => [message('a'), message('b')] },
      { getMessages: () => [message('b')] },
    ]);

    expect(w.gas.checkNewMailAndDispatch()).toMatchObject({ newCount: 2 });
    expect(w.seen()).toEqual(['a', 'b']);
  });

  it('11. 건너뛴 사유 로그에 durationMs를 남긴다', () => {
    const idle = load();
    const cooling = load({ WATCHER_LAST_DISPATCH_MS: String(START) });
    const capped = load({ WATCHER_DAILY_COUNT: '{"date":"2026-12-28","count":40}' });
    cooling.setUnread('a');
    capped.setUnread('a');

    for (const [w, reason] of [
      [idle, 'no_new_mail'],
      [cooling, 'cooldown'],
      [capped, 'daily_limit'],
    ] as const) {
      w.gas.checkNewMailAndDispatch();
      expect(w.logs()).toMatch(new RegExp(`watcher\\.skip reason=${reason} .*durationMs=0`));
    }
  });

  it('11. 가득 찬 캐시에 다시 seed해도 지금 안 읽은 ID는 보존한다', () => {
    const old = range('old', 200);
    const w = load({ WATCHER_SEEN_IDS: JSON.stringify(old) });
    w.setUnread('old1', 'old2', 'fresh');

    expect(w.gas.seedCurrentUnreadCache()).toEqual({
      status: 'seeded',
      seededCount: 3,
      seenCount: 200,
    });
    expect(w.seen()).toEqual([...old.slice(3), 'old1', 'old2', 'fresh']);
  });

  it.each([
    ['토큰 없음', { GITHUB_TOKEN: '  ' }],
    ['쿨다운', { WATCHER_LAST_DISPATCH_MS: String(START - 59_999) }],
    ['일일 상한', { WATCHER_DAILY_COUNT: '{"date":"2026-12-28","count":40}' }],
  ])('11. dryRunCheck는 %s이면 wouldDispatch=false다', (_name, initial) => {
    const w = load(initial);
    w.setUnread('a');

    expect(w.gas.dryRunCheck()).toMatchObject({ newCount: 1, wouldDispatch: false });
    expect(w.fetch).not.toHaveBeenCalled();
    expect(w.props.setProperty).not.toHaveBeenCalled();
    expect(w.props.deleteProperty).not.toHaveBeenCalled();
  });

  it('10. resetWatcherCache는 상태 키 3개만 지운다', () => {
    const w = load({
      WATCHER_SEEN_IDS: '[]',
      WATCHER_LAST_DISPATCH_MS: '1',
      WATCHER_DAILY_COUNT: '{}',
    });

    w.gas.resetWatcherCache();

    expect(w.props.deleteProperty.mock.calls.map(([key]) => key)).toEqual(STATE_KEYS);
    expect([...w.store]).toEqual([['GITHUB_TOKEN', TOKEN]]);
  });

  it('10. installMinuteTrigger는 워처 트리거만 교체한다', () => {
    const w = load();
    const other = w.addTrigger('otherHandler');
    w.addTrigger('checkNewMailAndDispatch');
    w.addTrigger('checkNewMailAndDispatch');

    expect(w.gas.installMinuteTrigger()).toMatchObject({ removedCount: 2 });

    expect(w.triggers.map((t) => t.getHandlerFunction())).toEqual([
      'otherHandler',
      'checkNewMailAndDispatch',
    ]);
    expect(w.triggers[0]).toBe(other);
    expect(w.everyMinutes.mock.calls).toEqual([[1]]);
  });

  it('10. removeWatcherTriggers는 다른 핸들러 트리거를 남긴다', () => {
    const w = load();
    const other = w.addTrigger('otherHandler');
    w.addTrigger('checkNewMailAndDispatch');

    expect(w.gas.removeWatcherTriggers()).toMatchObject({ removedCount: 1 });
    expect(w.triggers).toEqual([other]);
  });
});
