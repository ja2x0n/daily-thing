import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { loadProfile, ProfileValidationError, validateProfile } from '../src/shared/profile.js';

const examplePath = fileURLToPath(new URL('../config/profile.example.json', import.meta.url));

const valid = {
  role: 'dev',
  status: 'busy',
  interests: ['ts'],
  news: { excludeKeywords: ['x'] },
  gmail: { importantCategories: ['a'] },
  contest: { eligible: ['b'], exclude: ['c'] },
};

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'profile-test-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function writeProfile(content: string): Promise<string> {
  const path = join(dir, 'profile.json');
  await writeFile(path, content);
  return path;
}

function expectInvalid(raw: unknown, path: string): void {
  expect(() => validateProfile(raw)).toThrow(ProfileValidationError);
  expect(() => validateProfile(raw)).toThrow(`${path}:`);
}

describe('loadProfile', () => {
  it('profile.example.json을 정상 로드한다', async () => {
    const profile = await loadProfile(examplePath);
    expect(profile.role).toBe('Software Engineer');
    expect(profile.interests).toContain('TypeScript');
    expect(profile.news.excludeKeywords).toEqual(['가십', '연예']);
  });

  it('문자열 앞뒤 공백을 제거한다', async () => {
    const path = await writeProfile(
      JSON.stringify({
        ...valid,
        role: '  dev ',
        status: '\tbusy\n',
        interests: [' ts '],
        contest: { eligible: [' b '], exclude: [' c '] },
      }),
    );
    await expect(loadProfile(path)).resolves.toEqual({
      ...valid,
      contest: { eligible: ['b'], exclude: ['c'] },
    });
  });

  it('파일이 없으면 ProfileValidationError', async () => {
    await expect(loadProfile(join(dir, 'missing.json'))).rejects.toThrow(ProfileValidationError);
  });

  it('JSON 구문이 잘못되면 ProfileValidationError', async () => {
    const path = await writeProfile('{ "role": ');
    await expect(loadProfile(path)).rejects.toThrow(ProfileValidationError);
  });
});

describe('validateProfile', () => {
  it('빈 news.excludeKeywords를 허용한다', () => {
    expect(validateProfile({ ...valid, news: { excludeKeywords: [] } }).news).toEqual({
      excludeKeywords: [],
    });
  });

  it.each(['role', 'status'])('%s 누락 또는 공백이면 실패한다', (key) => {
    for (const value of [undefined, '', '   ', 1]) {
      expectInvalid({ ...valid, [key]: value }, key);
    }
  });

  it('interests가 비었거나 빈 원소를 포함하면 실패한다', () => {
    expectInvalid({ ...valid, interests: [] }, 'interests');
    expectInvalid({ ...valid, interests: ['ts', ''] }, 'interests[1]');
    expectInvalid({ ...valid, interests: ['  '] }, 'interests[0]');
  });

  it.each(['news', 'gmail', 'contest'])('%s 섹션이 없거나 객체가 아니면 실패한다', (key) => {
    for (const value of [undefined, null, [], 'x']) {
      expectInvalid({ ...valid, [key]: value }, key);
    }
  });

  it.each([
    ['news', 'excludeKeywords'],
    ['gmail', 'importantCategories'],
    ['contest', 'eligible'],
    ['contest', 'exclude'],
  ] as const)('%s.%s 타입이 잘못되면 실패한다', (section, key) => {
    const withValue = (value: unknown) => ({
      ...valid,
      [section]: { ...valid[section], [key]: value },
    });
    expectInvalid(withValue(undefined), `${section}.${key}`);
    expectInvalid(withValue('x'), `${section}.${key}`);
    expectInvalid(withValue([1]), `${section}.${key}[0]`);
  });
});
