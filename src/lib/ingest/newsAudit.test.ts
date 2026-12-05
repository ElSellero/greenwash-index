import { describe, expect, it, vi } from 'vitest';
import type { Article, NewsObservation, NewsSource } from './news';
import { evaluateNewsSources, matchAuditArticles } from './newsAudit';

const article = (title: string, url: string, day = '2026-12-01'): Article => ({
  title, url: 'https://' + url, publishedAt: new Date(day),
});
const ok = (source: NewsSource, articles: Article[], truncated = false): NewsObservation =>
  ({ source, status: 'ok', articles, truncated });

const headline = 'Ada funds solar installation in Freiburg';

describe('news source audit', () => {
  it('unions matching headline and tracking-normalized URL without losing provenance', () => {
    const groups = matchAuditArticles([
      ok('google', [article(headline, 'rss.example/1')]),
      ok('gdelt', [article(headline + '!', 'publisher.example/1?utm_source=feed')]),
      ok('media-cloud', [article('Publisher title changed after publication', 'publisher.example/1#top')]),
    ]);
    expect(groups).toHaveLength(1);
    expect([...groups[0]!.sources]).toEqual(['google', 'gdelt', 'media-cloud']);
  });

  it('does not equate different-day headlines on different URLs', () => {
    expect(matchAuditArticles([
      ok('google', [article(headline, 'publisher.example/1')]),
      ok('media-cloud', [article(headline, 'publisher.example/2', '2026-12-02')]),
    ])).toHaveLength(2);
  });

  it('separates relevant unmatched items from overlap and incomparably fetched subjects', async () => {
    const shared = article(headline, 'publisher.example/shared');
    const unmatched = article('Ada gives a second climate grant', 'publisher.example/unmatched');
    const cmp = vi.fn(async () => true);
    const result = await evaluateNewsSources([
      { name: 'Ada', observations: [
        ok('google', [shared]), ok('media-cloud', [shared, unmatched]), { source: 'gdelt', status: 'deferred' },
      ] },
      { name: 'Other', observations: [
        ok('google', [], true), ok('media-cloud', [unmatched]), { source: 'gdelt', status: 'error' },
      ] },
      { name: 'Third', observations: [
        ok('gdelt', []), ok('media-cloud', [], true), { source: 'google', status: 'error' },
      ] },
    ], cmp, 60);
    expect(cmp).toHaveBeenCalledTimes(3);
    expect(result.sources['media-cloud']).toMatchObject({ ok: 3, empty: 1, truncated: 1, relevant: 3 });
    expect(result.sources.gdelt).toMatchObject({ ok: 1, errors: 1, deferred: 1 });
    expect(result.comparisons.vsGoogle).toEqual({ comparableSubjects: 1, candidatesNotMatched: 1, sampledNotMatched: 1, relevantNotMatched: 1 });
    expect(result.comparisons.vsGdelt).toEqual({ comparableSubjects: 0, candidatesNotMatched: 0, sampledNotMatched: 0, relevantNotMatched: 0 });
  });

  it('respects the cap and does not count classifier errors as relevant', async () => {
    const cmp = vi.fn(async () => null);
    const result = await evaluateNewsSources([{
      name: 'Ada', observations: [
        ok('google', [article(headline, 'publisher.example/1')]),
        ok('media-cloud', [article('Climate giving continues in Germany', 'publisher.example/2')]),
      ],
    }], cmp, 1);
    expect(cmp).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ sampled: 1, notSampled: 1, classificationErrors: 1 });
    expect(result.comparisons.vsGoogle.relevantNotMatched).toBe(0);
  });
});
