import { XMLParser } from 'fast-xml-parser';
import type { createMediaCloudPilot } from './mediaCloud';
import { personNameQuery } from './personSearch';
import type { ReplayWindow } from './replayWindow';

export type Article = { title: string; url: string; publishedAt: Date };
export type NewsSource = 'google' | 'gdelt' | 'media-cloud';
export type NewsObservation =
  | { source: NewsSource; status: 'ok'; articles: Article[]; truncated: boolean }
  | { source: NewsSource; status: 'error' | 'deferred' };
const validArticle = (a: Article) => Number.isFinite(a.publishedAt.getTime()) && /^https?:\/\//.test(a.url);

export const parseGoogleNewsRss = (xml: string): Article[] => {
  const doc = new XMLParser().parse(xml);
  if (!doc?.rss?.channel) throw new Error('Invalid Google News RSS response');
  const items = doc.rss.channel.item;
  const list = Array.isArray(items) ? items : items ? [items] : [];
  return list.filter((i: Record<string, unknown>) => typeof i.link === 'string' && typeof i.title === 'string')
    .map((i: { title: string; link: string; pubDate?: string }) => ({
      title: i.title, url: i.link, publishedAt: new Date(i.pubDate ?? ''),
    })).filter(validArticle);
};

export const parseGdelt = (json: unknown): Article[] => {
  if (!json || typeof json !== 'object' || !Array.isArray((json as { articles?: unknown }).articles)) {
    throw new Error('Invalid GDELT response');
  }
  return (json as { articles: Record<string, unknown>[] }).articles
    .filter(a => a && typeof a.title === 'string' && typeof a.url === 'string')
    .map(a => ({
      title: a.title as string, url: a.url as string,
      publishedAt: new Date(typeof a.seendate === 'string'
        ? a.seendate.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?$/, '$1-$2-$3T$4:$5:$6Z') : ''),
    })).filter(validArticle);
};

export const dedupeArticles = (articles: Article[]): Article[] => {
  const seen = new Set<string>();
  return articles.filter(a => seen.has(a.url) ? false : (seen.add(a.url), true));
};

const CLIMATE_TERMS = '(climate OR emissions OR sustainability OR "private jet" OR yacht OR donation)';
export type NewsFetchResult = { articles: Article[]; errors: string[]; sourcesOk: number; sourcesDeferred: number };
const GDELT_TIMEOUT_LIMIT = 3;
const GDELT_COOLDOWN_MS = 5 * 60_000;
let nextGdeltRequest = 0;
let gdeltBlockedUntil = 0;
let consecutiveGdeltTimeouts = 0;

const dayStamp = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const gdeltStamp = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace(/\D/g, '');

export const fetchArticlesFor = async (
  slug: string, name: string, period: number | ReplayWindow = 14,
  mediaCloud?: ReturnType<typeof createMediaCloudPilot>,
  observe?: (observation: NewsObservation) => void,
  { mediaCloudOnly = false }: { mediaCloudOnly?: boolean } = {},
): Promise<NewsFetchResult> => {
  if (mediaCloudOnly && (!mediaCloud || typeof period === 'number')) {
    throw new Error('A Media Cloud-only scan requires a client and bounded dates.');
  }
  const query = `${personNameQuery(slug, name)} ${CLIMATE_TERMS}`;
  const googlePeriod = typeof period === 'number' ? `when:${period}d`
    // These are search hints; UTC membership below is authoritative for returned items.
    : `after:${dayStamp(period.startMs - 86_400_000)} before:${dayStamp(period.endExclusiveMs)}`;
  const gdeltPeriod = typeof period === 'number' ? `timespan=${period}d`
    // The provider defines start as exclusive, so include the first second of the day.
    : `startdatetime=${gdeltStamp(period.startMs - 1000)}&enddatetime=${gdeltStamp(period.endExclusiveMs)}`;
  const result: NewsFetchResult = { articles: [], errors: [], sourcesOk: 0, sourcesDeferred: 0 };
  const observations: NewsObservation[] | undefined = observe ? [] : undefined;
  const sources = [
    { name: 'google', url: `https://news.google.com/rss/search?q=${encodeURIComponent(`${query} ${googlePeriod}`)}&hl=en-US&gl=US&ceid=US:en` },
    { name: 'gdelt', url: `https://api.gdeltproject.org/api/v2/doc/doc?query=${encodeURIComponent(query)}&mode=artlist&maxrecords=250&sort=datedesc&format=json&${gdeltPeriod}` },
  ] as const;
  for (const source of mediaCloudOnly ? [] : sources) {
    const isGdelt = source.name === 'gdelt';
    if (isGdelt) {
      const waitMs = nextGdeltRequest - Date.now();
      if (Date.now() >= gdeltBlockedUntil && waitMs > 0) {
        await new Promise(r => setTimeout(r, waitMs));
      }
      if (Date.now() < gdeltBlockedUntil) {
        result.sourcesDeferred++;
        observations?.push({ source: source.name, status: 'deferred' });
        continue;
      }
      nextGdeltRequest = Date.now() + 6_000;
    }
    const signal = AbortSignal.timeout(10_000);
    try {
      const res = await fetch(source.url, { signal });
      if (isGdelt && res.status === 429) {
        const retryAfter = res.headers.get('retry-after');
        const seconds = Number(retryAfter);
        const retryAt = retryAfter && !Number.isFinite(seconds) ? Date.parse(retryAfter) : Date.now() + seconds * 1000;
        gdeltBlockedUntil = Math.max(Date.now() + GDELT_COOLDOWN_MS, Number.isFinite(retryAt) ? retryAt : 0);
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const articles = isGdelt ? parseGdelt(await res.json()) : parseGoogleNewsRss(await res.text());
      result.articles.push(...articles);
      observations?.push({ source: source.name, status: 'ok', articles, truncated: isGdelt && articles.length >= 250 });
      if (isGdelt) consecutiveGdeltTimeouts = 0;
      result.sourcesOk++;
    } catch (err) {
      if (isGdelt) {
        // Response-body reads may reject with AbortError even though the deadline expired.
        const timedOut = signal.reason?.name === 'TimeoutError' || (err instanceof Error && err.name === 'TimeoutError');
        if (timedOut) consecutiveGdeltTimeouts++;
        else consecutiveGdeltTimeouts = 0;
        if (consecutiveGdeltTimeouts >= GDELT_TIMEOUT_LIMIT) {
          gdeltBlockedUntil = Math.max(gdeltBlockedUntil, Date.now() + GDELT_COOLDOWN_MS);
          console.warn('[news] GDELT paused for five minutes after repeated timeouts');
        }
      }
      const error = `${source.name}: ${err instanceof Error ? err.message : 'request failed'}`;
      result.errors.push(error);
      observations?.push({ source: source.name, status: 'error' });
      console.warn(`[news:${slug}] ${error}`);
    }
  }
  if (mediaCloud && typeof period !== 'number') {
    try {
      const extra = await mediaCloud(`${personNameQuery(slug, name)} AND ${CLIMATE_TERMS}`,
        dayStamp(period.startMs), dayStamp(period.endExclusiveMs - 1));
      if (!extra) {
        result.sourcesDeferred++;
        observations?.push({ source: 'media-cloud', status: 'deferred' });
      }
      else {
        result.articles.push(...extra.articles);
        observations?.push({ source: 'media-cloud', status: 'ok', articles: extra.articles, truncated: extra.truncated });
        result.sourcesOk++;
        if (extra.truncated) console.warn(`[news:${slug}] Media Cloud page limit reached`);
      }
    } catch (error) {
      const message = `media-cloud: ${error instanceof Error ? error.message : 'request failed'}`;
      result.errors.push(message);
      observations?.push({ source: 'media-cloud', status: 'error' });
      console.warn(`[news:${slug}] ${message}`);
    }
  }
  const now = Date.now();
  result.articles = typeof period === 'number'
    ? dedupeArticles(result.articles)
      .filter(a => a.publishedAt.getTime() >= now - period * 86_400_000 && a.publishedAt.getTime() <= now)
    // Filter first so an out-of-window copy won't hide an in-window copy of the same URL.
    : dedupeArticles(result.articles.filter(a => {
      const ms = a.publishedAt.getTime();
      return ms >= period.startMs && ms < period.endExclusiveMs;
    }));
  result.articles = result.articles
    .sort((a, b) => b.publishedAt.getTime() - a.publishedAt.getTime());
  for (const observation of observations ?? []) {
    if (observation.status !== 'ok') observe?.(observation);
    else observe?.({
      ...observation, articles: observation.articles.filter(a => {
        const ms = a.publishedAt.getTime();
        return typeof period === 'number' ? ms >= now - period * 86_400_000 && ms <= now
          : ms >= period.startMs && ms < period.endExclusiveMs;
      }),
    });
  }
  return result;
};
