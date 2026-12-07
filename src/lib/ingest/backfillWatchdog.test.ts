import { describe, expect, it, vi } from 'vitest';
import { watchBackfill } from './backfillWatchdog';

const now = Date.parse('2026-12-07T11:00:00Z');
const reply = (data: unknown) => Response.json(data);
const runs = (items: unknown[]) => reply({ total_count: items.length, workflow_runs: items });
const jobs = (items: unknown[]) => reply({ total_count: items.length, jobs: items });
const run = (extra: object) => ({
  id: 179, created_at: '2026-12-06T18:44:00Z', event: 'schedule',
  status: 'completed', conclusion: 'success', display_title: 'backfill', ...extra,
});
const supplement = (started_at: string, warning: string = 'skipped') => ({ steps: [
  { name: 'Supplement the previous UTC day with Media Cloud', conclusion: 'success', started_at },
  { name: 'Report an unsuccessful Media Cloud supplement', conclusion: warning },
] });
const dispatch = () => new Response(null, { status: 204 });
const check = (request: typeof fetch, time = now) => watchBackfill({ token: 'test', request, now: time });

describe('backfill watchdog', () => {
  it('pins the missing completed UTC day instead of letting the runner infer it', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(runs([]))
      .mockResolvedValueOnce(dispatch());
    await expect(check(fetch)).resolves.toEqual({ status: 'dispatched', date: '2026-12-06' });
    expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toEqual({
      ref: 'main', inputs: { recovery_date: '2026-12-06' },
    });
  });
  it('does not queue over an active workflow', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(runs([
      run({ status: 'pending', conclusion: null }),
    ]));
    await expect(check(fetch)).resolves.toEqual({ status: 'busy', date: '2026-12-06' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('verifies the date of the supplement and does not repeat either day', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(runs([
      run({ id: 180, event: 'workflow_dispatch', display_title: 'News recovery 2026-12-06' }), run({}),
    ])).mockResolvedValueOnce(jobs([supplement('2026-12-06T19:14:00Z')]));
    await expect(check(fetch)).resolves.toEqual({ status: 'already_attempted' });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('recovers the older date if the latest was processed but the older supplement had advanced a day', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(runs([run({})]))
      .mockResolvedValueOnce(jobs([supplement('2026-12-07T00:01:00Z')]))
      .mockResolvedValueOnce(dispatch());
    await expect(check(fetch)).resolves.toEqual({ status: 'dispatched', date: '2026-12-05' });
    expect(fetch).toHaveBeenCalledTimes(3);
  });
  it('does not count a muted native supplement failure as success', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(runs([run({})]))
      .mockResolvedValueOnce(jobs([supplement('2026-12-07T00:01:00Z', 'success')]))
      .mockResolvedValueOnce(dispatch());
    await expect(check(fetch)).resolves.toEqual({ status: 'dispatched', date: '2026-12-06' });
  });
  it('fails closed on an incomplete list or before the local slot', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(reply({ total_count: 101, workflow_runs: [] }));
    await expect(check(fetch, now - 60 * 60 * 1_000)).resolves.toEqual({ status: 'outside_window' });
    await expect(check(fetch)).rejects.toThrow('GitHub listing incomplete');
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
