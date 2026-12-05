import { afterEach, expect, it, vi } from 'vitest';

const { runNewsScan } = vi.hoisted(() => ({ runNewsScan: vi.fn() }));
vi.mock('../src/lib/ingest/classify', () => ({ runNewsScan }));
const initialExitCode = process.exitCode;

afterEach(() => {
  process.exitCode = initialExitCode;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
  vi.useRealTimers();
  runNewsScan.mockReset();
});

it('warns about degraded coverage without failing the workflow', async () => {
  vi.stubEnv('GITHUB_ACTIONS', 'true');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  runNewsScan.mockResolvedValue({ status: 'degraded', sourceErrors: 4, sourcesDeferred: 5, classificationErrors: 6 });
  const { runBackfill } = await import('./backfill-runner');
  await runBackfill([]);
  expect(warn).toHaveBeenCalledWith(
    '::warning title=News backfill degraded::Partial news coverage: 4 source errors, 5 source requests deferred, 6 classification errors.',
  );
  expect(process.exitCode).toBe(initialExitCode);
});

it('fails the workflow for a failed scan', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  runNewsScan.mockResolvedValue({ status: 'failed' });
  const { runBackfill } = await import('./backfill-runner');
  await runBackfill([]);
  expect(process.exitCode).toBe(1);
});

it('preserves the default 89-day scan with no arguments', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  runNewsScan.mockResolvedValue({ status: 'ok' });
  const { runBackfill } = await import('./backfill-runner');
  await runBackfill([]);
  expect(runNewsScan).toHaveBeenCalledWith({ lookbackDays: 89, budgetMs: 3_000_000, cap: 150 });
});

it('passes an inclusive end day, represented by midnight UTC the next day', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-04T20:00:00Z'));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  runNewsScan.mockResolvedValue({ status: 'ok' });
  const { runBackfill } = await import('./backfill-runner');
  await runBackfill(['--from', '2026-11-24', '--through', '2026-12-03']);
  expect(runNewsScan).toHaveBeenCalledWith({
    replayWindow: { startMs: Date.UTC(2026, 10, 24), endExclusiveMs: Date.UTC(2026, 11, 4) },
    budgetMs: 3_000_000, cap: 150,
  });
});

it.each([
  ['--from', '2026-11-24'],
  ['--from', '2026-11-31', '--through', '2026-12-03'],
  ['--from', '2026-12-03', '--through', '2026-11-24'],
  ['--from', '2026-12-04', '--through', '2026-12-04'],
  ['--from', '2026-08-03', '--through', '2026-12-03'],
].map(args => ({ args })))('rejects invalid replay bounds before the scanner runs ($args)', async ({ args }) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-04T20:00:00Z'));
  const { runBackfill } = await import('./backfill-runner');
  await expect(runBackfill(args)).rejects.toThrow();
  expect(runNewsScan).not.toHaveBeenCalled();
});

it('requires explicit dates and a secret before enabling the Media Cloud pilot', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-04T20:00:00Z'));
  vi.stubEnv('MEDIA_CLOUD_API_KEY', '');
  const { runBackfill } = await import('./backfill-runner');
  await expect(runBackfill(['--media-cloud', '--from', '2026-11-24', '--through', '2026-11-24']))
    .rejects.toThrow('MEDIA_CLOUD_API_KEY');
  expect(runNewsScan).not.toHaveBeenCalled();
  vi.stubEnv('MEDIA_CLOUD_API_KEY', 'example-test-key');
  await expect(runBackfill(['--media-cloud'])).rejects.toThrow('both replay dates');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  runNewsScan.mockResolvedValue({ status: 'ok' });
  await runBackfill(['--media-cloud', '--from', '2026-11-24', '--through', '2026-11-24']);
  expect(runNewsScan).toHaveBeenLastCalledWith({
    replayWindow: { startMs: Date.UTC(2026, 10, 24), endExclusiveMs: Date.UTC(2026, 10, 25) },
    mediaCloudApiKey: 'example-test-key', budgetMs: 3_000_000, cap: 150,
  });
  await runBackfill([]);
  expect(runNewsScan).toHaveBeenLastCalledWith({ lookbackDays: 89, budgetMs: 3_000_000, cap: 150 });
});

it('isolates the daily supplement to the previous complete UTC day with a smaller budget', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2027-01-01T10:17:00Z'));
  vi.stubEnv('MEDIA_CLOUD_API_KEY', 'example-test-key');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  runNewsScan.mockResolvedValue({ status: 'ok' });
  const { runBackfill } = await import('./backfill-runner');
  await runBackfill(['--daily-media-cloud']);
  expect(runNewsScan).toHaveBeenCalledWith({
    replayWindow: { startMs: Date.UTC(2026, 11, 31), endExclusiveMs: Date.UTC(2027, 0, 1) },
    mediaCloudApiKey: 'example-test-key', mediaCloudOnly: true, budgetMs: 2_400_000, cap: 60,
  });
});

it('fails closed without credentials or with conflicting replay options', async () => {
  vi.stubEnv('MEDIA_CLOUD_API_KEY', '');
  const { runBackfill } = await import('./backfill-runner');
  await expect(runBackfill(['--daily-media-cloud'])).rejects.toThrow('MEDIA_CLOUD_API_KEY');
  await expect(runBackfill(['--daily-media-cloud', '--from', '2026-11-24']))
    .rejects.toThrow('cannot be combined');
  expect(runNewsScan).not.toHaveBeenCalled();
});
