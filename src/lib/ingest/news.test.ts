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

it('requests a targeted UTC day and filters before deduplicating publisher results', async () => {
  vi.resetModules();
  const { fetchArticlesFor: fetchNews } = await import('./news');
  const { parseReplayWindow } = await import('./replayWindow');
  const window = parseReplayWindow('2026-12-03', '2026-12-03', Date.UTC(2026, 11, 4, 20))!;
  const rssItem = (link: string, date: string) =>
    `<item><title>Climate article</title><link>https://example.com/${link}</link><pubDate>${date}</pubDate></item>`;
  const feed = `<rss><channel>
    ${rssItem('shared', 'Fri, 04 Dec 2026 00:00:00 GMT')}
    ${rssItem('last-second', 'Thu, 03 Dec 2026 23:59:59 GMT')}
    ${rssItem('too-old', 'Wed, 02 Dec 2026 23:59:59 GMT')}
  </channel></rss>`;
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(new Response(feed))
    .mockResolvedValueOnce(Response.json({
      articles: [{ title: 'New GDELT result', url: 'https://example.com/shared', seendate: '20261203T000000Z' }],
    }));
  vi.stubGlobal('fetch', fetchMock);
  const observe = vi.fn();
  const pilot = vi.fn(async () => ({
    articles: [{ title: 'Media Cloud sees the same URL', url: 'https://example.com/shared',
      publishedAt: new Date('2026-12-03T00:00:00Z') }],
    requests: 1, truncated: true,
  }));
  const result = await fetchNews('musk', 'Elon Musk', window, pilot, observe);
  expect(observe.mock.calls.map(([o]) => [o.source, o.status, o.truncated, o.articles.map((a: { url: string }) => a.url)])).toEqual([
    ['google', 'ok', false, ['https://example.com/last-second']],
    ['gdelt', 'ok', false, ['https://example.com/shared']],
    ['media-cloud', 'ok', true, ['https://example.com/shared']],
  ]);
  expect(result.articles.map(a => a.url)).toEqual([
    'https://example.com/last-second', 'https://example.com/shared',
  ]);
  const [googleUrl, gdeltUrl] = fetchMock.mock.calls.map(([url]) => new URL(url));
  expect(googleUrl?.searchParams.get('q')).toContain('after:2026-12-02 before:2026-12-04');
  expect(gdeltUrl?.searchParams.get('startdatetime')).toBe('20261202235959');
  expect(gdeltUrl?.searchParams.get('enddatetime')).toBe('20261204000000');
  expect(gdeltUrl?.searchParams.has('timespan')).toBe(false);
});

it('does not contact Google or GDELT during the one-source supplement', async () => {
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  const window = { startMs: Date.UTC(2026, 10, 24), endExclusiveMs: Date.UTC(2026, 10, 25) };
  const mkArticle = (url: string, publishedAt: Date) => ({ title: 'Climate test', url, publishedAt });
  const pilot = vi.fn(async () => ({
    articles: [mkArticle('https://example.com/in', new Date(window.startMs)),
      mkArticle('https://example.com/out', new Date(window.endExclusiveMs))],
    requests: 1, truncated: false,
  }));
  const outcome = await fetchArticlesFor('musk', 'Elon Musk', window, pilot, undefined, { mediaCloudOnly: true });
  expect(fetchMock).not.toHaveBeenCalled();
  expect(pilot).toHaveBeenCalledWith(expect.stringContaining('AND'), '2026-11-24', '2026-11-24');
  expect(outcome).toMatchObject({ sourcesOk: 1, sourcesDeferred: 0, errors: [] });
  expect(outcome.articles.map(a => a.url)).toEqual(['https://example.com/in']);
  await expect(fetchArticlesFor('musk', 'Elon Musk', window, undefined, undefined, { mediaCloudOnly: true }))
    .rejects.toThrow('requires a client');
});
