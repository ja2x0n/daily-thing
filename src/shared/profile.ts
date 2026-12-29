import { readFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';

import { NOOP_LOGGER } from './logger.js';
import type { AppLogger } from './logger.js';
import type { ProfileConfig } from './types.js';

export const DEFAULT_PROFILE_PATH = 'config/profile.json';

export class ProfileValidationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ProfileValidationError';
  }
}

function asObject(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ProfileValidationError(`${path}: 객체여야 합니다.`);
  }
  return value as Record<string, unknown>;
}

function asString(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ProfileValidationError(`${path}: 비어 있지 않은 문자열이어야 합니다.`);
  }
  return value.trim();
}

function asStringArray(value: unknown, path: string): string[] {
  if (!Array.isArray(value)) {
    throw new ProfileValidationError(`${path}: 문자열 배열이어야 합니다.`);
  }
  // Array.from은 희소 배열의 빈 칸도 검사한다.
  return Array.from(value, (entry, index) => asString(entry, `${path}[${index}]`));
}

export function validateProfile(raw: unknown): ProfileConfig {
  const root = asObject(raw, 'profile');
  const news = asObject(root.news, 'news');
  const gmail = asObject(root.gmail, 'gmail');
  const contest = asObject(root.contest, 'contest');

  const interests = asStringArray(root.interests, 'interests');
  if (interests.length === 0) {
    throw new ProfileValidationError('interests: 1개 이상이어야 합니다.');
  }

  return {
    role: asString(root.role, 'role'),
    status: asString(root.status, 'status'),
    interests,
    news: { excludeKeywords: asStringArray(news.excludeKeywords, 'news.excludeKeywords') },
    gmail: {
      importantCategories: asStringArray(gmail.importantCategories, 'gmail.importantCategories'),
    },
    contest: {
      eligible: asStringArray(contest.eligible, 'contest.eligible'),
      exclude: asStringArray(contest.exclude, 'contest.exclude'),
    },
  };
}

export async function loadProfile(
  filePath: string = resolve(process.cwd(), DEFAULT_PROFILE_PATH),
  options?: { logger?: AppLogger },
): Promise<ProfileConfig> {
  const logger = options?.logger ?? NOOP_LOGGER;
  const file = basename(filePath);
  const startedAt = Date.now();
  logger.info('profile.load.start', { file });
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(filePath, 'utf8'));
    const profile = validateProfile(raw);
    logger.info('profile.load.ok', {
      file,
      durationMs: Date.now() - startedAt,
      interestsCount: profile.interests.length,
      excludeKeywordsCount: profile.news.excludeKeywords.length,
    });
    return profile;
  } catch (error) {
    const wrapped =
      error instanceof ProfileValidationError
        ? error
        : new ProfileValidationError(`프로필을 읽을 수 없습니다: ${filePath}`, { cause: error });
    logger.error('profile.load.error', {
      file,
      durationMs: Date.now() - startedAt,
      errorName: wrapped.name,
      reason: wrapped.message,
    });
    throw wrapped;
  }
}
