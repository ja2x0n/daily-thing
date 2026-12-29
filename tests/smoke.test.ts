import { access, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { loadState } from '../src/shared/state.js';

const ROOT_DIR = resolve(import.meta.dirname, '..');

describe('초기 설정 및 상태 파일', () => {
  it('config/profile.example.json은 유효한 JSON이고 필수 키를 포함한다', async () => {
    const raw = await readFile(resolve(ROOT_DIR, 'config/profile.example.json'), 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;

    expect(typeof parsed.role).toBe('string');
    expect(typeof parsed.status).toBe('string');
    expect(Array.isArray(parsed.interests)).toBe(true);
    expect(parsed.news).toBeTypeOf('object');
    expect(parsed.gmail).toBeTypeOf('object');
    expect(parsed.contest).toBeTypeOf('object');
  });

  it.each(['state-news.json', 'state-gmail.json', 'state-contest.json'])(
    'data/%s는 존재하며 유효한 version 1 상태 스키마를 만족한다',
    async (filename) => {
      const filePath = resolve(ROOT_DIR, 'data', filename);
      await access(filePath);
      const state = await loadState(filePath);

      expect(state.version).toBe(1);
      expect(state.items).toBeTypeOf('object');
      expect(Array.isArray(state.items)).toBe(false);
    },
  );
});
