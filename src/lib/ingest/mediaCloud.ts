const STORY_LIST = 'https://search.mediacloud.org/api/search/story-list';
const DAY_MS = 86_400_000;

export type MediaCloudArticle = { title: string; url: string; publishedAt: Date };
export type MediaCloudResult = {
  articles: MediaCloudArticle[];
  requests: number;
  truncated: boolean;
};

export class MediaCloudHttpError extends Error {
  constructor(public readonly status: number, public readonly retryAfter: string | null) {
    super(`Media Cloud HTTP ${status}`);
    this.name = 'MediaCloudHttpError';
  }
}

const dateOnly = (value: string): Date | null => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) return null;
  return date;
};

const asRecord = (value: unknown) =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;

const parseArticle = (value: unknown, from: string, through: string): MediaCloudArticle | null => {
  const item = asRecord(value);
  if (!item || typeof item.title !== 'string' || typeof item.url !== 'string' ||
      typeof item.publish_date !== 'string' || !item.title.trim()) return null;

  const day = item.publish_date.slice(0, 10);
  if (!dateOnly(day) || day < from || day > through) return null;
  const publishedAt = new Date(item.publish_date);
  if (!Number.isFinite(publishedAt.getTime())) return null;

  try {
    const url = new URL(item.url);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return null;
    url.hash = '';
    return { title: item.title.trim(), url: url.href, publishedAt };
  } catch {
    return null;
  }
};

export type MediaCloudOptions = {
  apiKey: string;
  query: string;
  collectionIds: readonly number[];
  /** Inclusive UTC dates (YYYY-MM-DD). The provider supports date, not time, bounds. */
  from: string;
  through: string;
  maxPages?: number;
  pageSize?: number;
  timeoutMs?: number;
  /** Caller-owned shared pacing, invoked before every page including the first. */
  beforeRequest: () => Promise<void>;
  fetcher?: typeof fetch;
};

export async function fetchMediaCloudStories(options: MediaCloudOptions): Promise<MediaCloudResult> {
  const { apiKey, query, collectionIds, from, through, beforeRequest, fetcher = fetch,
    maxPages = 1, pageSize = 25, timeoutMs = 10_000 } = options;
  const start = dateOnly(from);
  const end = dateOnly(through);
  if (!start || !end || end < start || end.getTime() - start.getTime() >= 90 * DAY_MS ||
      !apiKey.trim() || !query.trim() || !collectionIds.length ||
      collectionIds.some(id => !Number.isSafeInteger(id) || id < 1) ||
      !Number.isInteger(maxPages) || maxPages < 1 || maxPages > 5 ||
      !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 50 ||
      !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
    throw new Error('Invalid Media Cloud search options');
  }

  // Include one extra provider date, then filter locally. This preserves the requested
  // final day even if provider interpretations of its date-only end boundary differ.
  const after = new Date(end.getTime() + DAY_MS).toISOString().slice(0, 10);
  const url = new URL(STORY_LIST);
  url.search = new URLSearchParams({ q: query, start: from, end: after,
    cs: [...new Set(collectionIds)].join(','), platform: 'onlinenews-mediacloud',
    page_size: String(pageSize) }).toString();

  const articles = new Map<string, MediaCloudArticle>();
  const seenTokens = new Set<string>();
  for (let requests = 1; requests <= maxPages; requests++) {
    await beforeRequest();
    const response = await fetcher(url.href, { headers: {
      Authorization: `Token ${apiKey}`, Accept: 'application/json',
    }, signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
    if (!response.ok) throw new MediaCloudHttpError(response.status, response.headers.get('retry-after'));

    const page = asRecord(await response.json());
    const next = page?.pagination_token;
    if (!page || !Array.isArray(page.stories) || (next !== null && typeof next !== 'string')) {
      throw new Error('Invalid Media Cloud story-list response');
    }
    for (const story of page.stories.slice(0, pageSize)) {
      const article = parseArticle(story, from, through);
      if (article && !articles.has(article.url)) articles.set(article.url, article);
    }
    if (!next) return { articles: [...articles.values()], requests, truncated: page.stories.length > pageSize };
    if (seenTokens.has(next) || requests === maxPages) {
      return { articles: [...articles.values()], requests, truncated: true };
    }
    seenTokens.add(next);
    url.searchParams.set('pagination_token', next);
  }
  throw new Error('Unreachable Media Cloud search limit');
}

/** A small, opt-in backfill pilot. One page per person and at most two requests per minute. */
export function createMediaCloudPilot(apiKey: string) {
  let nextRequestAt = 0;
  let consecutiveErrors = 0;
  let paused = false;
  return async (query: string, from: string, through: string): Promise<MediaCloudResult | null> => {
    if (paused) return null;
    try {
      const result = await fetchMediaCloudStories({
        apiKey, query, from, through, collectionIds: [34412234],
        beforeRequest: async () => {
          const waitMs = nextRequestAt - Date.now();
          if (waitMs > 0) await new Promise(resolve => setTimeout(resolve, waitMs));
          nextRequestAt = Date.now() + 31_000;
        },
      });
      consecutiveErrors = 0;
      return result;
    } catch (error) {
      consecutiveErrors++;
      if ((error instanceof MediaCloudHttpError && [401, 403, 429].includes(error.status))
        || consecutiveErrors >= 3) paused = true;
      throw error;
    }
  };
}
