import { createHash } from 'node:crypto';
import type { Article, NewsObservation, NewsSource } from './news';

export const NEWS_SOURCES = ['google', 'gdelt', 'media-cloud'] as const;
type Pair = 'vsGoogle' | 'vsGdelt';
type Count = { comparableSubjects: number; candidatesNotMatched: number; sampledNotMatched: number; relevantNotMatched: number };
const count = (): Count => ({ comparableSubjects: 0, candidatesNotMatched: 0, sampledNotMatched: 0, relevantNotMatched: 0 });
const sourceCount = () => ({
  ok: 0, errors: 0, deferred: 0, empty: 0, truncated: 0, candidates: 0, sampled: 0, relevant: 0,
});
type AuditStats = ReturnType<typeof sourceCount>;
type Subject = { name: string; observations: NewsObservation[] };
type Match = { article: Article; sources: Set<NewsSource> };

const keySet = ({ url, title, publishedAt }: Article) => {
  const keys: string[] = [];
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    for (const name of [...parsed.searchParams.keys()]) {
      if (/^(utm_.+|fbclid|gclid)$/i.test(name)) parsed.searchParams.delete(name);
    }
    parsed.searchParams.sort();
    keys.push('url:' + parsed.href);
  } catch { /* malformed URLs cannot match by URL */ }
  const normalized = title.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  if (normalized.length >= 20) keys.push('title:' + publishedAt.toISOString().slice(0, 10) + ':' + normalized);
  return keys;
};

/** Union within a subject only; one article may link both a URL match and a headline match. */
export const matchAuditArticles = (observations: NewsObservation[]): Match[] => {
  const items = observations.flatMap(o => o.status === 'ok' ? o.articles.map(article => ({ article, source: o.source })) : []);
  const parent = items.map((_, i) => i);
  const root = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]!]!;
      i = parent[i]!;
    }
    return i;
  };
  const keys = new Map<string, number>();
  items.forEach(({ article }, i) => {
    for (const key of keySet(article)) {
      const earlier = keys.get(key);
      if (earlier === undefined) keys.set(key, i);
      else {
        const a = root(earlier), b = root(i);
        parent[Math.max(a, b)] = Math.min(a, b);
      }
    }
  });
  const groups = new Map<number, Match>();
  items.forEach(({ article, source }, i) => {
    const id = root(i);
    const group = groups.get(id) ?? { article, sources: new Set<NewsSource>() };
    group.sources.add(source);
    groups.set(id, group);
  });
  return [...groups.values()];
};

export const evaluateNewsSources = async (
  subjects: Subject[],
  classify: (name: string, article: Article) => Promise<boolean | null>,
  cap: number,
) => {
  const sources = Object.fromEntries(NEWS_SOURCES.map(source => [source, sourceCount()])) as Record<NewsSource, AuditStats>;
  const comparisons: Record<Pair, Count> = { vsGoogle: count(), vsGdelt: count() };
  const pairSources = [['vsGoogle', 'google'], ['vsGdelt', 'gdelt']] as const;
  const buckets = new Map<string, Array<{ name: string; group: Match; notMatched: Pair[] }>>();
  let candidates = 0, sampled = 0, classificationErrors = 0;
  for (const { name, observations } of subjects) {
    for (const o of observations) {
      const row = sources[o.source];
      if (o.status === 'ok') {
        row.ok++;
        if (o.truncated) row.truncated++;
        if (!o.articles.length) row.empty++;
      } else if (o.status === 'error') row.errors++;
      else row.deferred++;
    }
    const comparable = pairSources.filter(([, other]) =>
      ['media-cloud', other].every(source =>
        observations.some(o => o.source === source && o.status === 'ok' && !o.truncated)));
    for (const [pair] of comparable) comparisons[pair].comparableSubjects++;
    for (const group of matchAuditArticles(observations)) {
      candidates++;
      for (const source of group.sources) sources[source].candidates++;
      const notMatched = group.sources.has('media-cloud')
        ? comparable.filter(([, other]) => !group.sources.has(other)).map(([pair]) => pair) : [];
      for (const pair of notMatched) comparisons[pair].candidatesNotMatched++;
      const key = NEWS_SOURCES.filter(source => group.sources.has(source)).join(',');
      const entries = buckets.get(key) ?? [];
      entries.push({ name, group, notMatched });
      buckets.set(key, entries);
    }
  }
  // Stable shuffle within each stratum avoids always sampling the first subjects.
  const ranked = [...buckets.values()].map(entries => entries
    .map(entry => ({ entry, rank: createHash('sha256')
      .update(JSON.stringify([entry.name, entry.group.article.url])).digest('hex') }))
    .sort((a, b) => a.rank.localeCompare(b.rank))
    .map(({ entry }) => entry));
  // Round-robin across source combinations. Avoid favouring the largest feed under a quota.
  for (let i = 0; sampled < cap; i++) {
    let found = false;
    for (const entries of ranked) {
      if (sampled >= cap) break;
      const entry = entries[i];
      if (!entry) continue;
      found = true;
      sampled++;
      const { name, group, notMatched } = entry;
      for (const source of group.sources) sources[source].sampled++;
      for (const pair of notMatched) comparisons[pair].sampledNotMatched++;
      const relevant = await classify(name, group.article);
      if (relevant === null) classificationErrors++;
      if (relevant) {
        for (const source of group.sources) sources[source].relevant++;
        for (const pair of notMatched) comparisons[pair].relevantNotMatched++;
      }
    }
    if (!found) break;
  }
  return { subjects: subjects.length, candidates, sampled, notSampled: candidates - sampled, classificationErrors, sources, comparisons };
};
