import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseGoogleNewsRss, parseGdelt, dedupeArticles, fetchArticlesFor } from '@/lib/ingest/news';

const rss = `<?xml version="1.0"?><rss><channel>
<item><title>Musk speaks on climate</title><link>https://example.com/a</link><pubDate>Tue, 09 Jun 2026 10:00:00 GMT</pubDate><source url="https://example.com">Example</source></item>
<item><title>Second item</title><link>https://example.com/b</link><pubDate>Mon, 08 Jun 2026 10:00:00 GMT</pubDate></item>
</channel></rss>`;

describe('parseGoogleNewsRss', () => {
  it('extracts title/url/date', () => {
    const items = parseGoogleNewsRss(rss);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ title: 'Musk speaks on climate', url: 'https://example.com/a' });
    expect(items[0]!.publishedAt.getUTCDate()).toBe(9);
  });
  it('reports malformed feeds instead of treating them as empty', () => {
    expect(() => parseGoogleNewsRss('not xml at all')).toThrow();
  });
});

describe('parseGdelt', () => {
  it('maps articles', () => {
    const json = { articles: [{ title: 'T', url: 'https://x.com/1', seendate: '20260609T100000Z' }] };
    expect(parseGdelt(json)[0]).toMatchObject({ title: 'T', url: 'https://x.com/1' });
  });
});

describe('dedupeArticles', () => {
  it('drops duplicate URLs', () => {
    const a = { title: 'a', url: 'https://x.com/1', publishedAt: new Date() };
    expect(dedupeArticles([a, { ...a, title: 'b' }])).toHaveLength(1);
  });
});


afterEach(() => vi.unstubAllGlobals());
it('rejects invalid/missing dates rather than inventing fresh publication dates', () => {
  expect(parseGoogleNewsRss('<rss><channel><item><title>T</title><link>https://example.com</link><pubDate>bad</pubDate></item></channel></rss>')).toEqual([]);
  expect(parseGdelt({ articles: [{ title: 'T', url: 'https://example.com' }] })).toEqual([]);
  expect(() => parseGdelt({ error: 'rate limited' })).toThrow();
});
it('keeps Google results when GDELT fails and exposes the failure', async () => {
  const today = new Date().toUTCString();
  const fetchMock = vi.fn().mockResolvedValueOnce(new Response(rss.replaceAll('Tue, 09 Jun 2026 10:00:00 GMT', today)))
    .mockResolvedValueOnce(new Response('rate limited', { status: 429 }));
  vi.stubGlobal('fetch', fetchMock);
  const result = await fetchArticlesFor('musk', 'Elon Musk');
  expect(result.articles).toHaveLength(1);
  expect(result.sourcesOk).toBe(1);
  expect(result.errors).toEqual(['gdelt: HTTP 429']);
  expect(decodeURIComponent(fetchMock.mock.calls[0]![0])).toContain('when:14d');
  expect(decodeURIComponent(fetchMock.mock.calls[1]![0])).toContain('private jet');
});

it('pauses only GDELT after three timeouts and probes again after cooldown', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const start = Date.UTC(2026, 5, 9, 12);
  vi.setSystemTime(start);
  vi.resetModules();
  const { fetchArticlesFor: fetchNews } = await import('./news');
  const simulatedGdelt = vi.fn()
    .mockRejectedValueOnce(new DOMException('Request timed out', 'TimeoutError'))
    .mockRejectedValueOnce(new DOMException('Request timed out', 'TimeoutError'))
    .mockRejectedValueOnce(new DOMException('Request timed out', 'TimeoutError'))
    .mockRejectedValueOnce(new DOMException('Probe timed out', 'TimeoutError'))
    .mockImplementation(() => new Response(JSON.stringify({ articles: [] })));
  const fetchMock = vi.fn((url: string) => url.startsWith('https://api.gdeltproject.org/')
    ? simulatedGdelt()
    : new Response(rss));
  vi.stubGlobal('fetch', fetchMock);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    for (let i = 0; i < 3; i++) {
      vi.setSystemTime(start + 6_000 * i);
      expect(await fetchNews('musk', 'Elon Musk')).toMatchObject({
        sourcesOk: 1, sourcesDeferred: 0, errors: ['gdelt: Request timed out'],
      });
    }
    vi.setSystemTime(start + 312_000 - 1);
    const deferred = await fetchNews('musk', 'Elon Musk');
    expect(deferred).toMatchObject({ sourcesOk: 1, sourcesDeferred: 1, errors: [] });
    expect(deferred.articles).toHaveLength(2);
    expect(simulatedGdelt).toHaveBeenCalledTimes(3);

    vi.setSystemTime(start + 312_000);
    expect(await fetchNews('musk', 'Elon Musk')).toMatchObject({ errors: ['gdelt: Probe timed out'] });
    expect(await fetchNews('musk', 'Elon Musk')).toMatchObject({ sourcesOk: 1, sourcesDeferred: 1, errors: [] });
    vi.setSystemTime(start + 612_000);
    expect(await fetchNews('musk', 'Elon Musk')).toMatchObject({ sourcesOk: 2, sourcesDeferred: 0, errors: [] });
    expect(simulatedGdelt).toHaveBeenCalledTimes(5);
    expect(fetchMock.mock.calls.filter(([url]) => url.startsWith('https://news.google.com/'))).toHaveLength(7);
  } finally {
    warn.mockRestore();
    vi.useRealTimers();
  }
});
