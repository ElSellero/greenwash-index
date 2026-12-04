import { describe, expect, it, vi } from 'vitest';
import { fetchMediaCloudStories, MediaCloudHttpError } from './mediaCloud';

const options = {
  apiKey: 'fixture-key',
  query: '"Example Name" AND (climate OR emissions)',
  collectionIds: [34412234],
  from: '2026-12-01',
  through: '2026-12-03',
};

const story = (title: string, url: string, publish_date: string | null) => ({ title, url, publish_date });
const first = story('First', 'https://example.com/first', '2026-12-01');
const last = story('Last', 'https://example.com/last', '2026-12-03T22:15:00Z');

describe('fetchMediaCloudStories', () => {
  it('uses the official search contract and preserves inclusive requested publish dates', async () => {
    const beforeRequest = vi.fn(async () => {});
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ stories: [
      first, last, story('Next day', 'https://example.com/next', '2026-12-04'),
      story('Old', 'https://example.com/old', '2026-11-30'),
      story('Bad day', 'https://example.com/invalid', '2026-12-32'),
      story('Undated', 'https://example.com/undated', null),
      story('Bad URL', 'javascript:void(0)', '2026-12-01'),
      story('No title', 'https://example.com/credentials', 'yesterday'),
      story(' ', 'https://example.com/empty', '2026-12-01'),
    ], pagination_token: null }));
    const result = await fetchMediaCloudStories({ ...options, beforeRequest, fetcher });
    const [arg, init] = fetcher.mock.calls[0]!;
    const url = new URL(arg as string);
    expect(url.origin + url.pathname).toBe('https://search.mediacloud.org/api/search/story-list');
    expect(Object.fromEntries(url.searchParams)).toEqual({ q: options.query, start: '2026-12-01',
      end: '2026-12-04', cs: '34412234', platform: 'onlinenews-mediacloud', page_size: '25' });
    expect(url.href).not.toContain(options.apiKey);
    expect(init).toMatchObject({ headers: { Authorization: 'Token fixture-key', Accept: 'application/json' },
      redirect: 'error' });
    expect(beforeRequest).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ articles: [
      { title: 'First', url: first.url, publishedAt: new Date('2026-12-01T00:00:00Z') },
      { title: 'Last', url: last.url, publishedAt: new Date('2026-12-03T22:15:00Z') },
    ], requests: 1, truncated: false });
  });

  it('uses shared pacing, follows opaque cursors, deduplicates and never surpasses the page budget', async () => {
    const calls: string[] = [];
    const beforeRequest = vi.fn(async () => { calls.push('pace'); });
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (arg) => {
      const url = new URL(arg as string);
      const token = url.searchParams.get('pagination_token');
      calls.push(token ?? 'first');
      return Response.json(token ? { stories: [first, last], pagination_token: 'third' } :
        { stories: [first], pagination_token: 'A+/=' });
    });
    const result = await fetchMediaCloudStories({ ...options, beforeRequest, fetcher, maxPages: 2 });
    expect(calls).toEqual(['pace', 'first', 'pace', 'A+/=']);
    expect(result.articles.map(a => a.title)).toEqual(['First', 'Last']);
    expect(result).toMatchObject({ requests: 2, truncated: true });
  });

  it('does not spin on repeated page tokens', async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () =>
      Response.json({ stories: [], pagination_token: 'repeated' }));
    expect(await fetchMediaCloudStories({ ...options, beforeRequest: async () => {}, fetcher, maxPages: 5 }))
      .toEqual({ articles: [], requests: 2, truncated: true });
  });

  it('distinguishes upstream rate limiting from no results without logging credentials or bodies', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response('secret-like output', {
      status: 429, headers: { 'Retry-After': '60' },
    }));
    const result = fetchMediaCloudStories({ ...options, beforeRequest: async () => {}, fetcher });
    await expect(result).rejects.toBeInstanceOf(MediaCloudHttpError);
    await expect(result).rejects.toMatchObject({ message: 'Media Cloud HTTP 429', status: 429, retryAfter: '60' });
  });

  it('rejects invalid bounds before making a request and distinguishes malformed pages', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ stories: 'wrong' }));
    const beforeRequest = vi.fn(async () => {});
    await expect(fetchMediaCloudStories({ ...options, from: '2026-02-31', beforeRequest, fetcher }))
      .rejects.toThrow('Invalid Media Cloud search options');
    expect(fetcher).not.toHaveBeenCalled();
    await expect(fetchMediaCloudStories({ ...options, beforeRequest, fetcher }))
      .rejects.toThrow('Invalid Media Cloud story-list response');
  });
});
