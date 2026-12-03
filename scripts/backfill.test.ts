import { afterEach, expect, it, vi } from 'vitest';

const { runNewsScan } = vi.hoisted(() => ({ runNewsScan: vi.fn() }));
vi.mock('../src/lib/ingest/classify', () => ({ runNewsScan }));
const initialExitCode = process.exitCode;

afterEach(() => {
  process.exitCode = initialExitCode;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
});

it('warns about degraded coverage without failing the workflow', async () => {
  vi.stubEnv('GITHUB_ACTIONS', 'true');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  runNewsScan.mockResolvedValue({ status: 'degraded', sourceErrors: 4, sourcesDeferred: 5, classificationErrors: 6 });
  await import('./backfill');
  expect(warn).toHaveBeenCalledWith(
    '::warning title=News backfill degraded::Partial news coverage: 4 source errors, 5 source requests deferred, 6 classification errors.',
  );
  expect(process.exitCode).toBe(initialExitCode);
});

it('fails the workflow for a failed scan', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  runNewsScan.mockResolvedValue({ status: 'failed' });
  await import('./backfill');
  expect(process.exitCode).toBe(1);
});
