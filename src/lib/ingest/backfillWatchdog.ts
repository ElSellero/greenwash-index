const API = 'https://api.github.com/repos/ElSellero/greenwash-index/actions';
const WORKFLOW = `${API}/workflows/backfill.yml`;
const DAY = 86_400_000;
const ACTIVE = new Set(['queued', 'requested', 'waiting', 'pending', 'in_progress']);
const recoveryName = (date: string) => `News recovery ${date}`;
const utcDate = (time: number) => new Date(time).toISOString().slice(0, 10);
const berlinSlot = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Berlin', hourCycle: 'h23', hour: '2-digit', minute: '2-digit',
});

type Run = {
  id: number; status: string; event: string; conclusion: string | null;
  display_title: string; created_at: string;
};
type Step = { name: string; conclusion: string | null; started_at: string | null };
type List<T> = { total_count: number; workflow_runs?: T[]; jobs?: T[] };

export async function watchBackfill({
  token, now = Date.now(), request = fetch,
}: { token: string; now?: number; request?: typeof fetch }) {
  // Cron is UTC. The calendar date is the same in UTC and Berlin here; ignore
  // out-of-window calls so an early delivery cannot preempt the native cron.
  if (berlinSlot.format(now) < '11:45' || new Date(now).getUTCHours() >= 22) {
    return { status: 'outside_window' } as const;
  }
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  const call = (url: string, init?: RequestInit) => request(url, {
    ...init, headers: { ...headers, ...init?.headers }, cache: 'no-store',
    redirect: 'error', signal: AbortSignal.timeout(8_000),
  });
  const list = async <T>(url: string, property: 'workflow_runs' | 'jobs') => {
    const reply = await call(url);
    if (!reply.ok) throw new Error(`GitHub listing returned ${reply.status}`);
    const data = await reply.json() as List<T>;
    const items = data[property];
    if (!Array.isArray(items) || data.total_count !== items.length) {
      throw new Error('GitHub listing incomplete');
    }
    return items;
  };
  const dates = [utcDate(now - DAY), utcDate(now - 2 * DAY)];
  const query = new URLSearchParams({
    branch: 'main', per_page: '100', created: `>=${utcDate(now - 3 * DAY)}`,
  });
  const runs = await list<Run>(`${WORKFLOW}/runs?${query}`, 'workflow_runs');
  const nativeJobs = new Map<number, Promise<{ steps?: Step[] }[]>>();
  for (const date of dates) {
    if (runs.some((run) => run.display_title === recoveryName(date) &&
        run.event === 'workflow_dispatch' && run.conclusion === 'success')) continue;
    // The existing native supplement uses the UTC clock when it starts.
    // Verify that step's timestamp and its failure marker, not the run badge.
    const expectedDay = utcDate(Date.parse(date) + DAY);
    let nativeCovered = false;
    for (const run of runs.filter((run) => run.event === 'schedule' &&
      run.conclusion === 'success' && run.created_at.slice(0, 10) <= expectedDay &&
      run.created_at.slice(0, 10) >= date)) {
      if (!nativeJobs.has(run.id)) {
        nativeJobs.set(run.id, list<{ steps?: Step[] }>(
          `${API}/runs/${run.id}/jobs?per_page=100`, 'jobs',
        ));
      }
      const jobs = await nativeJobs.get(run.id);
      if (jobs?.some(({ steps }) => steps?.some((step) =>
        step.name === 'Supplement the previous UTC day with Media Cloud' &&
        step.conclusion === 'success' && step.started_at !== null &&
        Number.isFinite(Date.parse(step.started_at)) && utcDate(Date.parse(step.started_at)) === expectedDay,
      ) && steps.some((step) =>
        step.name === 'Report an unsuccessful Media Cloud supplement' && step.conclusion === 'skipped',
      ))) {
        nativeCovered = true;
        break;
      }
    }
    if (nativeCovered) continue;
    if (runs.some((run) => ACTIVE.has(run.status))) return { status: 'busy', date } as const;
    // One dispatch per tick; a second tick can pick up the older date or retry
    // once the queue clears. Same workflow concurrency and DB deduplication apply.
    const response = await call(`${WORKFLOW}/dispatches`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ref: 'main', inputs: { recovery_date: date } }),
    });
    if (!response.ok) throw new Error(`GitHub dispatch returned ${response.status}`);
    return { status: 'dispatched', date } as const;
  }
  return { status: 'already_attempted' } as const;
}
