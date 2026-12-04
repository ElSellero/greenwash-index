import { parseArgs } from 'node:util';
import { runNewsScan } from '../src/lib/ingest/classify';
import { BACKFILL_LOOKBACK_DAYS, parseReplayWindow } from '../src/lib/ingest/replayWindow';

export const runBackfill = async (args: string[] = process.argv.slice(2)) => {
  const { values } = parseArgs({
    args, options: { from: { type: 'string' }, through: { type: 'string' }, 'media-cloud': { type: 'boolean' } },
  });
  const replayWindow = parseReplayWindow(values.from, values.through);
  const mediaCloudApiKey = values['media-cloud'] ? process.env.MEDIA_CLOUD_API_KEY?.trim() : undefined;
  if (values['media-cloud'] && (!replayWindow || !mediaCloudApiKey)) {
    throw new Error('The Media Cloud pilot requires both replay dates and the MEDIA_CLOUD_API_KEY secret.');
  }
  const result = await runNewsScan({
    ...(mediaCloudApiKey ? { mediaCloudApiKey } : {}),
    ...(replayWindow ? { replayWindow } : { lookbackDays: BACKFILL_LOOKBACK_DAYS }),
    budgetMs: 50 * 60_000, cap: 150,
  });
  console.log(JSON.stringify(replayWindow ? { from: values.from, through: values.through, ...result } : result, null, 2));
  if (result.status === 'failed' || (replayWindow && result.status === 'busy')) {
    if (result.status === 'busy') console.error('Targeted replay did not run: another news scan holds the lease.');
    process.exitCode = 1;
  } else if (result.status === 'degraded') {
    const warning = `Partial news coverage: ${result.sourceErrors} source errors, ${result.sourcesDeferred} source requests deferred, ${result.classificationErrors} classification errors.`;
    console.warn(process.env.GITHUB_ACTIONS === 'true' ? `::warning title=News backfill degraded::${warning}` : warning);
  }
};
