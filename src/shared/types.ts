import type { AppLogger } from './logger.js';

export type JobName = 'news' | 'gmail' | 'contest';

export interface ProfileConfig {
  role: string;
  status: string;
  interests: string[];
  news: {
    excludeKeywords: string[];
  };
  gmail: {
    importantCategories: string[];
  };
  contest: {
    eligible: string[];
    exclude: string[];
  };
}

export type StateDecision = 'selected' | 'rejected';

export interface BaseStateItem {
  recordedAt: string;
  decision: StateDecision;
}

/** 마감일이 없는 대회는 최초 기록일 기준 90일 보관 정책을 적용하기 위해 recordedAt을 함께 유지한다. */
export interface ContestStateItem extends BaseStateItem {
  deadline?: string;
}

export interface StateFile<T extends BaseStateItem = BaseStateItem> {
  version: 1;
  items: Record<string, T>;
}

export type NewsCategory = 'dev' | 'society';

export type NewsSourceId = 'geeknews' | 'toss-tech' | 'google-news' | 'yna';

export type BriefingSlot = 'morning' | 'afternoon' | 'evening';

export interface BriefingSlotLimits {
  maxDev: number;
  maxSociety: number;
}

export interface BriefingSlotConfig extends BriefingSlotLimits {
  label: string;
}

export const BRIEFING_SLOT_CONFIG: Readonly<Record<BriefingSlot, BriefingSlotConfig>> = {
  morning: { label: '아침 브리핑', maxDev: 3, maxSociety: 3 },
  afternoon: { label: '오후 브리핑', maxDev: 1, maxSociety: 3 },
  evening: { label: '저녁 브리핑', maxDev: 2, maxSociety: 3 },
};

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

function parseSlotValue(raw: string | undefined): BriefingSlot | undefined {
  const normalized = raw?.trim().toLowerCase();
  if (!normalized || normalized === 'auto') return undefined;
  if (normalized === 'morning' || normalized === 'afternoon' || normalized === 'evening') {
    return normalized;
  }
  throw new RangeError(`알 수 없는 브리핑 슬롯입니다: ${raw}`);
}

export function resolveBriefingSlot(
  explicitSlot?: string,
  env: NodeJS.ProcessEnv = process.env,
  now: Date = new Date(),
): BriefingSlot {
  const resolved = parseSlotValue(explicitSlot) ?? parseSlotValue(env.NEWS_SLOT);
  if (resolved) return resolved;

  const kstHour = new Date(now.getTime() + KST_OFFSET_MS).getUTCHours();
  if (kstHour < 12) return 'morning';
  if (kstHour < 19) return 'afternoon';
  return 'evening';
}

export interface NewsFeedConfig {
  id: NewsSourceId;
  name: string;
  url: string;
  category: NewsCategory;
}

export interface RawNewsItem {
  id: string;
  source: NewsSourceId;
  sourceName: string;
  category: NewsCategory;
  title: string;
  link: string;
  snippet: string;
  /** RSS 피드에 포함된 추가 본문 정제 텍스트(최대 1,500자). 1차 선별에는 보내지 않고 2차 요약에만 사용한다. */
  richContent?: string;
  /** RSS 항목에 pubDate가 없는 피드는 생략한다. */
  publishedAt?: string;
  /** 피드 또는 원문 og:image에서 추출한 안전한 공개 HTTP(S) 썸네일 URL */
  thumbnailUrl?: string;
}

export type ArticleContentSource = 'rss_rich' | 'fetched' | 'snippet_fallback';

export interface EnrichedNewsItem extends RawNewsItem {
  articleText: string;
  contentSource: ArticleContentSource;
}

export interface SummarizedNewsItem {
  id: string;
  source: NewsSourceId;
  sourceName: string;
  category: NewsCategory;
  title: string;
  link: string;
  summaryLines: [string, string, string];
  careerPoint: string;
  publishedAt?: string;
  thumbnailUrl?: string;
}

export interface LlmSelectionResult {
  selectedIds: string[];
  rejectedIds: string[];
}

export interface BuildNewsEmbedsOptions {
  dateLabel?: string;
  slot?: BriefingSlot;
  now?: Date;
}

export interface DiscordEmbedField {
  name: string;
  value: string;
  inline?: boolean;
}

export interface DiscordEmbedFooter {
  text: string;
}

export interface DiscordEmbedMedia {
  url: string;
}

export interface DiscordEmbed {
  title?: string;
  description?: string;
  url?: string;
  color?: number;
  timestamp?: string;
  thumbnail?: DiscordEmbedMedia;
  image?: DiscordEmbedMedia;
  fields?: DiscordEmbedField[];
  footer?: DiscordEmbedFooter;
}

export interface DiscordAllowedMentions {
  parse: [];
}

export interface DiscordWebhookPayload {
  content?: string;
  embeds: DiscordEmbed[];
  allowed_mentions: DiscordAllowedMentions;
}

export interface TrackedDiscordEmbed {
  /** 헤더·구분용 Embed처럼 상태 기록 대상이 아닌 경우 undefined로 둔다. */
  itemId?: string;
  /** 카테고리 카드처럼 단일 Embed에 여러 기사를 묶을 때 사용한다. */
  itemIds?: readonly string[];
  embed: DiscordEmbed;
}

export interface DiscordEmbedBatch {
  embeds: DiscordEmbed[];
  itemIds: string[];
  totalChars: number;
}

export interface SendDiscordOptions {
  maxRetries?: number;
  timeoutMs?: number;
  baseRetryDelayMs?: number;
  /** 각 메시지 HTTP 200/204 성공 직후 호출되며, 예외 발생 시 이후 배치를 중단한다. */
  onBatchSuccess?: (batchItemIds: string[]) => Promise<void>;
  fetch?: typeof globalThis.fetch;
  sleep?: (ms: number) => Promise<void>;
  logger?: AppLogger;
}

export interface SendDiscordResult {
  totalBatches: number;
  sentBatches: number;
  sentItemIds: string[];
}

export type GmailImportance = 'urgent' | 'high' | 'normal';

export interface EmailAttachmentMeta {
  filename: string;
  sizeBytes?: number;
  contentType?: string;
}

export interface RawEmailItem {
  /** gmail:sha256:<24hex> — 원문 Message-ID나 발신자 도메인을 state 파일에 남기지 않는다. */
  id: string;
  senderDisplay: string;
  subject: string;
  snippet: string;
  bodyText: string;
  receivedAt: string;
  webUrl?: string;
  attachments?: EmailAttachmentMeta[];
}

export interface SummarizedEmailItem {
  id: string;
  importance: GmailImportance;
  category: string;
  senderDisplay: string;
  subject: string;
  summaryLines: [string, string];
  actionRequired?: string;
  receivedAt: string;
  webUrl?: string;
  attachments?: EmailAttachmentMeta[];
}

export interface LlmGmailBatchResult {
  selected: SummarizedEmailItem[];
  rejectedIds: string[];
}

export interface BuildGmailEmbedsOptions {
  dateLabel?: string;
  now?: Date;
}

export type ContestSourceId = 'wevity' | 'dacon';

export interface RawContestItem {
  /** 정규화된 공고 URL 기반 ID (`wevity:https://www.wevity.com/?c=find&gbn=view&ix=...` 등) */
  id: string;
  source: ContestSourceId;
  sourceName: string;
  title: string;
  link: string;
  categoryText?: string;
  organizer?: string;
  eligibility?: string;
  prize?: string;
  /** YYYY-MM-DD (KST 기준). 상세/API에서 추출하지 못하면 생략한다. */
  deadline?: string;
  /** 목록의 D-day 문구 또는 코드에서 계산한 마감 잔여 일수 */
  daysRemaining?: number;
  /** 상세 페이지 og:image·.thumb 또는 API logo_cpt에서 추출한 공개 포스터 URL */
  posterUrl?: string;
}

export interface SummarizedContestItem {
  id: string;
  source: ContestSourceId;
  sourceName: string;
  title: string;
  link: string;
  organizer?: string;
  eligibility: string;
  prize?: string;
  deadline?: string;
  daysRemaining?: number;
  summary: string;
  fitReason: string;
  posterUrl?: string;
}

export interface LlmContestBatchResult {
  selected: SummarizedContestItem[];
  rejectedIds: string[];
}

export interface BuildContestEmbedsOptions {
  dateLabel?: string;
  now?: Date;
}
