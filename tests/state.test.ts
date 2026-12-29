import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  appendStateItems,
  getStateFilePath,
  loadState,
  pruneExpiredItems,
  saveState,
  StateValidationError,
} from '../src/shared/state.js';
import type { ContestStateItem, StateFile } from '../src/shared/types.js';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = new Date('2026-12-28T00:00:00.000Z');
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();

function stateOf(items: Record<string, ContestStateItem>): StateFile<ContestStateItem> {
  return { version: 1, items };
}
const item = (recordedAt: string, deadline?: string): ContestStateItem => ({
  recordedAt,
  decision: 'selected',
  ...(deadline === undefined ? {} : { deadline }),
});

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'state-test-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('loadState', () => {
  it('파일이 없으면 빈 상태를 반환한다', async () => {
    await expect(loadState(join(dir, 'none.json'))).resolves.toEqual({ version: 1, items: {} });
  });

  const ok = { recordedAt: NOW.toISOString(), decision: 'selected' };
  it.each([
    ['깨진 JSON', '{'],
    ['version !== 1', JSON.stringify({ version: 2, items: {} })],
    ['items가 객체가 아님', JSON.stringify({ version: 1, items: [] })],
    ['recordedAt 누락', JSON.stringify({ version: 1, items: { a: { decision: 'selected' } } })],
    ['잘못된 decision', JSON.stringify({ version: 1, items: { a: { ...ok, decision: 'maybe' } } })],
    [
      '문자열이 아닌 deadline',
      JSON.stringify({ version: 1, items: { a: { ...ok, deadline: 1 } } }),
    ],
  ])('%s이면 StateValidationError', async (_name, content) => {
    const path = join(dir, 'state.json');
    await writeFile(path, content);
    await expect(loadState(path)).rejects.toThrow(StateValidationError);
  });
});

describe('getStateFilePath', () => {
  it('baseDir 또는 cwd 아래 data/state-<job>.json을 반환한다', () => {
    expect(getStateFilePath('news', dir)).toBe(join(dir, 'data', 'state-news.json'));
    expect(getStateFilePath('gmail')).toBe(join(process.cwd(), 'data', 'state-gmail.json'));
  });

  it('ENOENT가 아닌 읽기 오류는 그대로 전파한다', async () => {
    await expect(loadState(dir)).rejects.toMatchObject({ code: 'EISDIR' });
  });
});

const entry = (key: string) =>
  `    "${key}": {\n      "recordedAt": "t",\n      "decision": "selected"\n    }`;

describe('saveState', () => {
  it('부모 디렉터리를 만들고 ASCII순 정렬, 2칸 들여쓰기, 끝 개행으로 저장한다', async () => {
    const path = join(dir, 'nested', 'deep', 'state.json');
    const value = item('t');
    await saveState(path, stateOf({ 'a:2': value, 'B:1': value, 'a:1': value }));

    await expect(readFile(path, 'utf8')).resolves.toBe(
      `{\n  "version": 1,\n  "items": {\n${['B:1', 'a:1', 'a:2'].map(entry).join(',\n')}\n  }\n}\n`,
    );
  });

  it('기존 파일을 교체하고 임시 파일을 남기지 않는다', async () => {
    const path = join(dir, 'state.json');
    await writeFile(path, 'old');
    await saveState(path, stateOf({}));

    await expect(loadState(path)).resolves.toEqual(stateOf({}));
    await expect(readdir(dir)).resolves.toEqual(['state.json']);
  });

  it('rename에 실패해도 임시 파일을 정리하고 예외를 전파한다', async () => {
    const path = join(dir, 'state.json');
    await mkdir(path);
    await expect(saveState(path, stateOf({}))).rejects.toThrow();
    await expect(readdir(dir)).resolves.toEqual(['state.json']);
  });
});

describe('appendStateItems', () => {
  const first = ago(5 * DAY);

  it('입력 state를 변경하지 않는다', () => {
    const input = stateOf({ a: { recordedAt: first, decision: 'rejected' } });
    const snapshot = structuredClone(input);
    const result = appendStateItems(input, ['a', 'b'], 'selected', NOW);

    expect(input).toEqual(snapshot);
    expect(result.items).toEqual({ a: item(NOW.toISOString()), b: item(NOW.toISOString()) });
  });

  it('selected를 rejected로 강등하지 않는다', () => {
    const input = stateOf({ a: item(first) });
    expect(appendStateItems(input, ['a'], 'rejected', NOW).items.a).toEqual(item(first));
  });

  it('동일 decision 재기록 시 최초 recordedAt과 기존 값을 보존하고 새 메타만 병합한다', () => {
    const input = stateOf({ a: item(first), b: item(first, '2027-01-01') });
    const result = appendStateItems(input, ['a', 'b'], 'selected', NOW, {
      a: { deadline: '2027-02-02' },
      b: { deadline: '2027-02-02' },
    });

    expect(result.items.a).toEqual(item(first, '2027-02-02'));
    expect(result.items.b).toEqual(item(first, '2027-01-01'));
  });

  it.each(['selected', 'rejected'] as const)(
    '기존 undefined 키가 새 deadline을 덮어쓰지 않는다 (기존 %s)',
    (decision) => {
      const input = stateOf({ a: { recordedAt: first, decision, deadline: undefined } });
      const result = appendStateItems(input, ['a'], 'selected', NOW, {
        a: { deadline: '2027-02-02' },
      });
      expect(result.items.a?.deadline).toBe('2027-02-02');
    },
  );

  it('새 메타의 undefined는 기존 값을 지우지 않는다', () => {
    const input = stateOf({ a: { ...item(first, '2027-01-01'), decision: 'rejected' } });
    const result = appendStateItems(input, ['a'], 'selected', NOW, { a: { deadline: undefined } });
    expect(result.items.a?.deadline).toBe('2027-01-01');
  });

  it('신규 항목에 메타를 병합하고 공백 ID는 무시한다', () => {
    const result = appendStateItems(stateOf({}), ['', '  ', 'a'], 'selected', NOW, {
      a: { deadline: '2027-01-01' },
    });
    expect(result.items).toEqual({ a: item(NOW.toISOString(), '2027-01-01') });
  });
});

describe.each(['news', 'gmail'] as const)('pruneExpiredItems (%s)', (job) => {
  it('30일 초과 항목만 제거하고 파싱 불가 recordedAt은 유지한다', () => {
    const input = stateOf({
      fresh: item(ago(29 * DAY + 23 * HOUR)),
      edge: item(ago(30 * DAY)),
      old: item(ago(30 * DAY + 1)),
      broken: item('not-a-date'),
    });
    const snapshot = structuredClone(input);

    expect(Object.keys(pruneExpiredItems(job, input, NOW).items)).toEqual([
      'fresh',
      'edge',
      'broken',
    ]);
    expect(input).toEqual(snapshot);
  });
});

const keys = (items: Record<string, ContestStateItem>, now = NOW) =>
  Object.keys(pruneExpiredItems('contest', stateOf(items), now).items);

describe('pruneExpiredItems (contest)', () => {
  it('마감일이 미래면 오래된 항목도 유지한다', () => {
    expect(
      keys({
        date: item(ago(100 * DAY), '2027-01-31'),
        iso: item(ago(100 * DAY), '2027-01-31T00:00:00Z'),
      }),
    ).toEqual(['date', 'iso']);
  });

  it('YYYY-MM-DD 마감일은 KST 당일 끝까지 유지하고 직후 제거한다', () => {
    const items = { a: item(ago(DAY), '2026-12-28') };
    expect(keys(items, new Date('2026-12-28T23:59:59.999+09:00'))).toEqual(['a']);
    expect(keys(items, new Date('2026-12-29T00:00:00.000+09:00'))).toEqual([]);
  });

  it('ISO 마감 시각이 지나면 제거한다', () => {
    expect(keys({ a: item(ago(DAY), ago(1)) })).toEqual([]);
  });

  it.each(['2026-02-31', '2026-02-31T10:00:00', '2026-13-01'])(
    '무효 날짜 %s는 90일 보관 규칙을 따른다',
    (deadline) => {
      expect(keys({ a: item(ago(89 * DAY), deadline), b: item(ago(91 * DAY), deadline) })).toEqual([
        'a',
      ]);
    },
  );

  it('타임존 없는 ISO 마감 시각은 KST로 해석한다', () => {
    vi.stubEnv('TZ', 'UTC');
    const items = { a: item(ago(DAY), '2026-12-31T10:00:00') };
    expect(keys(items, new Date('2026-12-31T10:00:00+09:00'))).toEqual(['a']);
    expect(keys(items, new Date('2026-12-31T10:00:00.001+09:00'))).toEqual([]);
    vi.unstubAllEnvs();
  });

  it('마감일이 없거나 해석 불가면 90일 보관한다', () => {
    expect(
      keys({
        fresh: item(ago(89 * DAY)),
        edge: item(ago(90 * DAY)),
        old: item(ago(90 * DAY + 1)),
        unknown: item(ago(89 * DAY), '상시'),
        unknownOld: item(ago(91 * DAY), '상시'),
      }),
    ).toEqual(['fresh', 'edge', 'unknown']);
  });
});
