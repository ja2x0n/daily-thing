import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

import { NOOP_LOGGER } from './logger.js';
import type { AppLogger } from './logger.js';
import type { BaseStateItem, JobName, StateDecision, StateFile } from './types.js';

export const STATE_RETENTION_MS = {
  news: 30 * 24 * 60 * 60 * 1000,
  gmail: 30 * 24 * 60 * 60 * 1000,
  contestFallback: 90 * 24 * 60 * 60 * 1000,
} as const;

export class StateValidationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'StateValidationError';
  }
}

export function getStateFilePath(job: JobName, baseDir?: string): string {
  return resolve(baseDir ?? process.cwd(), 'data', `state-${job}.json`);
}

export function createEmptyState<T extends BaseStateItem = BaseStateItem>(): StateFile<T> {
  return { version: 1, items: {} };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStateItem(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    typeof value.recordedAt === 'string' &&
    (value.decision === 'selected' || value.decision === 'rejected') &&
    (value.deadline === undefined || typeof value.deadline === 'string')
  );
}

export async function loadState<T extends BaseStateItem = BaseStateItem>(
  filePath: string,
  options?: { logger?: AppLogger },
): Promise<StateFile<T>> {
  const logger = options?.logger ?? NOOP_LOGGER;
  const file = basename(filePath);
  const startedAt = Date.now();
  let text: string;
  try {
    text = await readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      logger.info('state.load.ok', {
        file,
        itemCount: 0,
        createdEmpty: true,
        durationMs: Date.now() - startedAt,
      });
      return createEmptyState<T>();
    }
    logger.error('state.load.error', {
      file,
      durationMs: Date.now() - startedAt,
      errorName: error instanceof Error ? error.name : 'unknown',
      reason: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const wrapped = new StateValidationError(`상태 파일 JSON 파싱 실패: ${filePath}`, {
      cause: error,
    });
    logger.error('state.load.error', {
      file,
      durationMs: Date.now() - startedAt,
      errorName: wrapped.name,
      reason: wrapped.message,
    });
    throw wrapped;
  }

  if (!isPlainObject(parsed) || parsed.version !== 1 || !isPlainObject(parsed.items)) {
    const wrapped = new StateValidationError(`상태 파일 형식 오류: ${filePath}`);
    logger.error('state.load.error', {
      file,
      durationMs: Date.now() - startedAt,
      errorName: wrapped.name,
      reason: wrapped.message,
    });
    throw wrapped;
  }
  for (const [id, item] of Object.entries(parsed.items)) {
    if (!isStateItem(item)) {
      const wrapped = new StateValidationError(`상태 항목 형식 오류: ${filePath} (${id})`);
      logger.error('state.load.error', {
        file,
        durationMs: Date.now() - startedAt,
        errorName: wrapped.name,
        reason: wrapped.message,
      });
      throw wrapped;
    }
  }
  logger.info('state.load.ok', {
    file,
    itemCount: Object.keys(parsed.items).length,
    createdEmpty: false,
    durationMs: Date.now() - startedAt,
  });
  return parsed as unknown as StateFile<T>;
}

export async function saveState<T extends BaseStateItem = BaseStateItem>(
  filePath: string,
  state: StateFile<T>,
  options?: { logger?: AppLogger },
): Promise<void> {
  const logger = options?.logger ?? NOOP_LOGGER;
  const file = basename(filePath);
  const startedAt = Date.now();
  const entries = Object.entries(state.items);
  // 주의: 정수 형태의 키는 JS 규칙상 항상 앞에 온다. 현재 ID는 모두 접두사가 있다.
  const sorted = {
    version: state.version,
    items: Object.fromEntries(entries.toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
  };
  const directory = dirname(filePath);
  await mkdir(directory, { recursive: true });
  const tmpPath = join(directory, `.${basename(filePath)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(tmpPath, JSON.stringify(sorted, null, 2) + '\n', 'utf8');
    await rename(tmpPath, filePath);
    logger.info('state.save.ok', {
      file,
      itemCount: entries.length,
      durationMs: Date.now() - startedAt,
    });
  } catch (error) {
    // 정리 실패가 원래 오류를 가리지 않게 한다.
    await rm(tmpPath, { force: true }).catch(() => {});
    logger.error('state.save.error', {
      file,
      durationMs: Date.now() - startedAt,
      errorName: error instanceof Error ? error.name : 'unknown',
      reason: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

/** 해석할 수 있는 마감 시각(ms). 없거나 해석 불가면 NaN. */
function parseDeadline(deadline: string | undefined): number {
  // Date.parse는 'foo 1' 같은 값도 날짜로 읽으므로 ISO 형태만 허용한다.
  const match = /^(\d{4}-\d{2}-\d{2})(T.*)?$/.exec(deadline ?? '');
  if (!match) return NaN;
  const [, date, time = 'T23:59:59.999'] = match;
  // 2026-02-31처럼 다음 달로 넘어가는 날짜는 무효로 본다.
  const day = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(day.getTime()) || !day.toISOString().startsWith(`${date}T`)) return NaN;
  // 오프셋이 없으면 실행 환경의 타임존이 아니라 KST로 해석한다.
  const offset = /(Z|[+-]\d{2}:?\d{2})$/i.test(time) ? '' : '+09:00';
  return Date.parse(`${date}${time}${offset}`);
}

export function pruneExpiredItems<T extends BaseStateItem = BaseStateItem>(
  job: JobName,
  state: StateFile<T>,
  now: Date = new Date(),
  options?: { logger?: AppLogger },
): StateFile<T> {
  const logger = options?.logger ?? NOOP_LOGGER;
  const nowMs = now.getTime();
  const entries = Object.entries(state.items);
  const isExpired = (item: T): boolean => {
    if (job === 'contest') {
      const deadline = parseDeadline((item as { deadline?: string }).deadline);
      if (!Number.isNaN(deadline)) return nowMs > deadline;
    }
    const retention = STATE_RETENTION_MS[job === 'contest' ? 'contestFallback' : job];
    // recordedAt이 NaN이면 비교가 false가 되어 항목이 유지된다.
    return nowMs - Date.parse(item.recordedAt) > retention;
  };
  const kept = entries.filter(([, item]) => !isExpired(item));
  logger.info('state.prune.ok', {
    job,
    beforeCount: entries.length,
    afterCount: kept.length,
    prunedCount: entries.length - kept.length,
  });
  return {
    version: state.version,
    items: Object.fromEntries(kept),
  };
}

function definedProps(value: object | undefined): object {
  return Object.fromEntries(Object.entries(value ?? {}).filter(([, v]) => v !== undefined));
}

export function appendStateItems<T extends BaseStateItem = BaseStateItem>(
  state: StateFile<T>,
  itemIds: readonly string[],
  decision: StateDecision,
  now: Date = new Date(),
  metadataById?: Readonly<Record<string, Omit<T, keyof BaseStateItem>>>,
): StateFile<T> {
  const items: Record<string, T> = { ...state.items };
  for (const id of itemIds) {
    if (id.trim() === '') continue;
    const existing = Object.hasOwn(items, id) ? items[id] : undefined;
    const metadata = definedProps(metadataById?.[id]);
    if (existing?.decision === 'selected' && decision === 'rejected') continue;
    items[id] = (
      existing?.decision === decision
        ? { ...existing, ...metadata, ...definedProps(existing) }
        : { ...existing, recordedAt: now.toISOString(), decision, ...metadata }
    ) as T;
  }
  return { version: state.version, items };
}
