import { isSafePublicHttpUrl } from './article.js';
import { NOOP_LOGGER } from './logger.js';
import { BRIEFING_SLOT_CONFIG, resolveBriefingSlot } from './types.js';
import type {
  BuildContestEmbedsOptions,
  BuildGmailEmbedsOptions,
  BuildNewsEmbedsOptions,
  DiscordEmbed,
  DiscordEmbedBatch,
  DiscordWebhookPayload,
  EmailAttachmentMeta,
  GmailImportance,
  SendDiscordOptions,
  SendDiscordResult,
  SummarizedContestItem,
  SummarizedEmailItem,
  SummarizedNewsItem,
  TrackedDiscordEmbed,
} from './types.js';

export const DISCORD_MAX_EMBEDS_PER_MESSAGE = 10;
export const DISCORD_MAX_TOTAL_EMBED_CHARS = 6_000;
export const DISCORD_MAX_EMBED_TITLE = 256;
export const DISCORD_MAX_EMBED_DESCRIPTION = 4_096;
export const DISCORD_MAX_FIELD_NAME = 256;
export const DISCORD_MAX_FIELD_VALUE = 1_024;
export const DISCORD_MAX_FOOTER_TEXT = 2_048;
export const DISCORD_MAX_FIELDS = 25;

export class DiscordWebhookError extends Error {
  readonly status?: number;
  readonly batchIndex: number;
  readonly sentItemIds: string[];
  readonly retryable: boolean;

  constructor(
    message: string,
    meta: { status?: number; batchIndex: number; sentItemIds: string[]; retryable: boolean },
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'DiscordWebhookError';
    this.status = meta.status;
    this.batchIndex = meta.batchIndex;
    this.sentItemIds = [...meta.sentItemIds];
    this.retryable = meta.retryable;
  }
}

export function truncateText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  if (maxLength <= 0) return '';
  // 서로게이트 쌍의 앞쪽 절반만 남지 않게 한다.
  return `${text.slice(0, maxLength - 1).replace(/[\uD800-\uDBFF]$/, '')}…`;
}

export function countEmbedChars(embed: DiscordEmbed): number {
  return (
    (embed.title?.length ?? 0) +
    (embed.description?.length ?? 0) +
    (embed.footer?.text.length ?? 0) +
    (embed.fields ?? []).reduce((sum, field) => sum + field.name.length + field.value.length, 0)
  );
}

function isHttpUrl(value: string): boolean {
  const protocol = URL.parse(value)?.protocol;
  return protocol === 'http:' || protocol === 'https:';
}

// 원본 문자열의 공백 등은 링크를 깨뜨리므로 정규화한 URL을 쓴다.
export function normalizeSafeMediaUrl(raw?: string): string | undefined {
  return raw && isSafePublicHttpUrl(raw) ? URL.parse(raw)?.href : undefined;
}

/** 괄호가 남아 있으면 Discord 마크다운 링크가 중간에서 끊긴다. */
function markdownLink(label: string, url: string): string {
  const href = normalizeSafeMediaUrl(url);
  return href ? ` · [${label}](${href.replaceAll('(', '%28').replaceAll(')', '%29')})` : '';
}

export function sanitizeEmbed(embed: DiscordEmbed): DiscordEmbed {
  const result: DiscordEmbed = { ...embed };
  // Discord는 잘못된 url에 400을 반환해 같은 항목이 계속 전송에 실패한다.
  if (result.url !== undefined && !isHttpUrl(result.url)) delete result.url;
  const thumbnailUrl = normalizeSafeMediaUrl(result.thumbnail?.url);
  if (thumbnailUrl) result.thumbnail = { url: thumbnailUrl };
  else delete result.thumbnail;
  const imageUrl = normalizeSafeMediaUrl(result.image?.url);
  if (imageUrl) result.image = { url: imageUrl };
  else delete result.image;
  if (result.title !== undefined) {
    result.title = truncateText(result.title, DISCORD_MAX_EMBED_TITLE);
  }
  if (result.description !== undefined) {
    result.description = truncateText(result.description, DISCORD_MAX_EMBED_DESCRIPTION);
  }
  if (result.footer) {
    result.footer = { text: truncateText(result.footer.text, DISCORD_MAX_FOOTER_TEXT) };
  }
  if (result.fields) {
    result.fields = result.fields.slice(0, DISCORD_MAX_FIELDS).map((field) => ({
      ...field,
      name: truncateText(field.name, DISCORD_MAX_FIELD_NAME),
      value: truncateText(field.value, DISCORD_MAX_FIELD_VALUE),
    }));
  }

  const excess = () => countEmbedChars(result) - DISCORD_MAX_TOTAL_EMBED_CHARS;
  if (excess() > 0 && result.description !== undefined) {
    result.description = truncateText(
      result.description,
      Math.max(0, result.description.length - excess()),
    );
  }
  const longestFirst = (result.fields ?? []).toSorted((a, b) => b.value.length - a.value.length);
  for (const field of longestFirst) {
    if (excess() <= 0) break;
    // Discord는 빈 field value를 거부한다.
    field.value = truncateText(field.value, Math.max(1, field.value.length - excess()));
  }
  // name만으로도 6,000자를 넘을 수 있어 마지막에는 뒤쪽 field를 버린다.
  while (excess() > 0 && result.fields?.length) result.fields.pop();
  return result;
}

const CATEGORY_STYLE = {
  dev: { label: '개발·테크', color: 0x2563eb },
  society: { label: '사회·경제', color: 0x0d9488 },
} as const;

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

function newsCardDescription(item: SummarizedNewsItem, index: number): string {
  const [core, background, impact] = item.summaryLines.map(oneLine);
  const style = CATEGORY_STYLE[item.category];
  const numberLabel = String(index).padStart(2, '0');
  const link = markdownLink('원문 보기', item.link);
  const block = [
    `-# ${numberLabel} · ${style.label} · ${oneLine(item.sourceName)}${link}`,
    `### ${oneLine(item.title)}`,
    '',
    `\`핵심\` **${core}**`,
    '',
    `\`배경\` ${background}`,
    '',
    `\`영향\` ${impact}`,
    '',
    `> **관점** · ${oneLine(item.careerPoint)}`,
  ].join('\n');
  return truncateText(block, DISCORD_MAX_EMBED_DESCRIPTION);
}

export function buildNewsEmbeds(
  items: readonly SummarizedNewsItem[],
  options?: BuildNewsEmbedsOptions,
): TrackedDiscordEmbed[] {
  if (items.length === 0) return [];
  const now = options?.now ?? new Date();
  const dateLabel =
    options?.dateLabel ?? new Date(now.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
  // env를 비워 넘겨 NEWS_SLOT을 암묵적으로 읽지 않는다.
  const slotLabel = BRIEFING_SLOT_CONFIG[resolveBriefingSlot(options?.slot, {}, now)].label;

  const ordered = (['dev', 'society'] as const).flatMap((category) =>
    items.filter((item) => item.category === category),
  );
  const total = ordered.length;

  return ordered.map((item, idx): TrackedDiscordEmbed => {
    const isLast = idx === total - 1;
    return {
      itemId: item.id,
      embed: sanitizeEmbed({
        description: newsCardDescription(item, idx + 1),
        color: CATEGORY_STYLE[item.category].color,
        ...(item.thumbnailUrl ? { thumbnail: { url: item.thumbnailUrl } } : {}),
        ...(isLast ? { footer: { text: `${slotLabel} · ${dateLabel} · 총 ${total}건` } } : {}),
      }),
    };
  });
}

const GMAIL_IMPORTANCE_STYLE: Record<GmailImportance, { label: string; color: number }> = {
  urgent: { label: '긴급', color: 0xdc2626 },
  high: { label: '중요', color: 0xd97706 },
  normal: { label: '참고', color: 0xfbbf24 },
};

/** ISO 시각을 KST `MM/DD HH:mm`으로 바꾼다. 파싱할 수 없으면 빈 문자열. */
function formatKstShortDateTime(iso: string): string {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return '';
  const kst = new Date(time + 9 * 60 * 60 * 1000).toISOString();
  return `${kst.slice(5, 7)}/${kst.slice(8, 10)} ${kst.slice(11, 16)}`;
}

function escapeDiscordMarkdown(text: string): string {
  // 외부 발신자 표시명 안의 링크·강조 문법이 Discord에서 해석되지 않게 이스케이프한다.
  return text.replace(/[\\*_`~|[\]]/g, '\\$&');
}

const MAX_SHOWN_ATTACHMENTS = 3;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${Math.round(bytes)}B`;
  const kb = Math.round(bytes / 1024);
  if (kb < 1024) return `${kb}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function formatAttachments(attachments: readonly EmailAttachmentMeta[]): string {
  const shown = attachments.slice(0, MAX_SHOWN_ATTACHMENTS).map(({ filename, sizeBytes }) => {
    const cleaned = oneLine(filename) || '첨부파일';
    const name = escapeDiscordMarkdown(truncateText(cleaned, 60));
    return sizeBytes !== undefined && Number.isFinite(sizeBytes) && sizeBytes >= 0
      ? `${name} (${formatBytes(sizeBytes)})`
      : name;
  });
  const rest = attachments.length - shown.length;
  return `${shown.join(', ')}${rest > 0 ? ` 외 ${rest}건` : ''}`;
}

function gmailCardDescription(item: SummarizedEmailItem, index: number): string {
  const [core, detail] = item.summaryLines.map(oneLine);
  const numberLabel = String(index).padStart(2, '0');
  const { label } = GMAIL_IMPORTANCE_STYLE[item.importance];
  const time = formatKstShortDateTime(item.receivedAt);
  const action = item.actionRequired?.trim();
  const link = item.webUrl ? markdownLink('메일 열기', item.webUrl) : '';
  const block = [
    `-# ${numberLabel} · ${label} · ${oneLine(item.category)}${time ? ` · ${time}` : ''}${link}`,
    `### ${oneLine(item.subject)}`,
    '',
    `\`발신\` ${escapeDiscordMarkdown(oneLine(item.senderDisplay))}`,
    '',
    `\`요약\` **${core}**`,
    '',
    `\`세부\` ${detail}`,
    ...(item.attachments?.length ? ['', `\`첨부\` ${formatAttachments(item.attachments)}`] : []),
    ...(action ? ['', `> **할 일** · ${oneLine(action)}`] : []),
  ].join('\n');
  return truncateText(block, DISCORD_MAX_EMBED_DESCRIPTION);
}

export function buildGmailEmbeds(
  items: readonly SummarizedEmailItem[],
  options?: BuildGmailEmbedsOptions,
): TrackedDiscordEmbed[] {
  if (items.length === 0) return [];
  const now = options?.now ?? new Date();
  const dateLabel =
    options?.dateLabel ?? new Date(now.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);

  return items.map((item, idx): TrackedDiscordEmbed => {
    const isLast = idx === items.length - 1;
    return {
      itemId: item.id,
      embed: sanitizeEmbed({
        description: gmailCardDescription(item, idx + 1),
        color: GMAIL_IMPORTANCE_STYLE[item.importance].color,
        ...(isLast
          ? { footer: { text: `지메일 요약 · ${dateLabel} · 중요 ${items.length}건` } }
          : {}),
      }),
    };
  });
}

function formatDeadline({ deadline, daysRemaining }: SummarizedContestItem): string {
  const dDay =
    daysRemaining === undefined
      ? ''
      : daysRemaining === 0
        ? 'D-Day'
        : daysRemaining > 0
          ? `D-${daysRemaining}`
          : `D+${Math.abs(daysRemaining)}`;
  if (!deadline) return dDay;
  return dDay ? `${dDay} (${deadline} 마감)` : `${deadline} 마감`;
}

function contestCardDescription(item: SummarizedContestItem, index: number): string {
  const numberLabel = String(index).padStart(2, '0');
  const deadline = formatDeadline(item);
  const link = markdownLink('공고 보기', item.link);
  const organizer = item.organizer?.trim();
  const prize = item.prize?.trim();
  const block = [
    `-# ${numberLabel} · ${escapeDiscordMarkdown(oneLine(item.sourceName))}${deadline ? ` · ${deadline}` : ''}${link}`,
    `### ${escapeDiscordMarkdown(oneLine(item.title))}`,
    '',
    `\`대상\` ${escapeDiscordMarkdown(oneLine(item.eligibility))}${organizer ? ` · 주최 ${escapeDiscordMarkdown(oneLine(organizer))}` : ''}`,
    '',
    `\`요약\` **${escapeDiscordMarkdown(oneLine(item.summary))}**`,
    ...(prize ? ['', `\`혜택\` ${escapeDiscordMarkdown(oneLine(prize))}`] : []),
    '',
    `> **추천 이유** · ${escapeDiscordMarkdown(oneLine(item.fitReason))}`,
  ].join('\n');
  return truncateText(block, DISCORD_MAX_EMBED_DESCRIPTION);
}

export function buildContestEmbeds(
  items: readonly SummarizedContestItem[],
  options?: BuildContestEmbedsOptions,
): TrackedDiscordEmbed[] {
  if (items.length === 0) return [];
  const now = options?.now ?? new Date();
  const dateLabel =
    options?.dateLabel ?? new Date(now.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);

  return items.map((item, idx): TrackedDiscordEmbed => {
    const isLast = idx === items.length - 1;
    const urgent =
      item.daysRemaining !== undefined && item.daysRemaining >= 0 && item.daysRemaining <= 14;
    return {
      itemId: item.id,
      embed: sanitizeEmbed({
        description: contestCardDescription(item, idx + 1),
        color: urgent ? 0x7c3aed : 0xa78bfa,
        ...(item.posterUrl ? { image: { url: item.posterUrl } } : {}),
        ...(isLast
          ? { footer: { text: `대회 알림 · ${dateLabel} · 신규 ${items.length}건` } }
          : {}),
      }),
    };
  });
}

export function chunkEmbeds(items: readonly TrackedDiscordEmbed[]): DiscordEmbedBatch[] {
  const batches: DiscordEmbedBatch[] = [];
  let current: DiscordEmbedBatch | undefined;
  for (const item of items) {
    const embed = sanitizeEmbed(item.embed);
    const chars = countEmbedChars(embed);
    if (
      !current ||
      current.embeds.length === DISCORD_MAX_EMBEDS_PER_MESSAGE ||
      current.totalChars + chars > DISCORD_MAX_TOTAL_EMBED_CHARS
    ) {
      current = { embeds: [], itemIds: [], totalChars: 0 };
      batches.push(current);
    }
    current.embeds.push(embed);
    current.totalChars += chars;
    const ids = [...(item.itemId !== undefined ? [item.itemId] : []), ...(item.itemIds ?? [])];
    for (const id of ids) {
      if (!current.itemIds.includes(id)) current.itemIds.push(id);
    }
  }
  return batches;
}

async function rateLimitDelayMs(response: Response): Promise<number | undefined> {
  const header = response.headers.get('retry-after')?.trim();
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  }
  const body = (await response.json().catch(() => undefined)) as
    { retry_after?: unknown } | null | undefined;
  const seconds = body?.retry_after;
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0
    ? seconds * 1000
    : undefined;
}

export async function sendDiscordWebhook(
  webhookUrl: string,
  items: readonly TrackedDiscordEmbed[],
  options?: SendDiscordOptions,
): Promise<SendDiscordResult> {
  if (items.length === 0) return { totalBatches: 0, sentBatches: 0, sentItemIds: [] };
  if (webhookUrl.trim() === '') {
    throw new DiscordWebhookError('Discord Webhook URL이 비어 있습니다.', {
      batchIndex: 0,
      sentItemIds: [],
      retryable: false,
    });
  }

  const logger = options?.logger ?? NOOP_LOGGER;
  const maxRetries = options?.maxRetries ?? 3;
  const timeoutMs = options?.timeoutMs ?? 15_000;
  const baseDelayMs = options?.baseRetryDelayMs ?? 1_000;
  const fetchFn = options?.fetch ?? globalThis.fetch;
  const sleep =
    options?.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));

  const batches = chunkEmbeds(items);
  const sentItemIds: string[] = [];
  logger.info('discord.prepare', {
    embedCount: items.length,
    batchCount: batches.length,
    totalChars: batches.reduce((sum, batch) => sum + batch.totalChars, 0),
  });

  for (const [batchIndex, batch] of batches.entries()) {
    const batchLabel = `${batchIndex + 1}/${batches.length}`;
    const payload: DiscordWebhookPayload = {
      embeds: batch.embeds,
      allowed_mentions: { parse: [] },
    };
    const body = JSON.stringify(payload);

    for (let attempt = 0; ; attempt += 1) {
      const attemptNumber = attempt + 1;
      const attemptStartedAt = Date.now();
      logger.info('discord.request', {
        batch: batchLabel,
        attempt: attemptNumber,
        embedCount: batch.embeds.length,
        chars: batch.totalChars,
        itemCount: batch.itemIds.length,
      });
      let response: Response | undefined;
      try {
        response = await fetchFn(webhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body,
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch {
        // fetch 오류에는 URL이 담길 수 있어 cause로도 연결하지 않는다.
        response = undefined;
      }

      const status = response?.status;
      const retryAfter = response?.headers.get('retry-after')?.trim() || undefined;
      const responseFields = {
        batch: batchLabel,
        attempt: attemptNumber,
        status,
        durationMs: Date.now() - attemptStartedAt,
        retryAfter,
      };
      if (status === 200 || status === 204) {
        logger.info('discord.response', responseFields);
        break;
      }
      logger.warn('discord.response', responseFields);

      const retryable =
        status === undefined || status === 408 || status === 429 || (status >= 500 && status < 600);
      if (!retryable || attempt >= maxRetries) {
        logger.error('discord.error', {
          batch: batchLabel,
          attempt: attemptNumber,
          status,
          retryable,
          sentCount: sentItemIds.length,
          durationMs: Date.now() - attemptStartedAt,
        });
        throw new DiscordWebhookError(
          `Discord 전송 실패 (batch ${batchLabel}, ${status === undefined ? '네트워크 오류' : `HTTP ${status}`})`,
          { status, batchIndex, sentItemIds, retryable },
        );
      }

      let delayMs = baseDelayMs * 2 ** attempt;
      if (response && status === 429) {
        const requested = (await rateLimitDelayMs(response)) ?? delayMs;
        delayMs = Math.min(60_000, Math.max(250, requested));
      }
      logger.warn('discord.retry', { batch: batchLabel, attempt: attemptNumber, status, delayMs });
      await sleep(delayMs);
    }

    // try 밖에서 호출한다. 저장 실패를 네트워크 오류로 보고 재전송하면 안 된다.
    if (batch.itemIds.length > 0) {
      await options?.onBatchSuccess?.(batch.itemIds);
      logger.info('discord.batch_saved', { batch: batchLabel, savedCount: batch.itemIds.length });
    }
    sentItemIds.push(...batch.itemIds);
  }

  return { totalBatches: batches.length, sentBatches: batches.length, sentItemIds };
}
