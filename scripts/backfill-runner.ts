import { parseArgs } from 'node:util';
import { runNewsScan } from '../src/lib/ingest/classify';
import { BACKFILL_LOOKBACK_DAYS, parseReplayWindow } from '../src/lib/ingest/replayWindow';

export const runBackfill = async (args: string[] = process.argv.slice(2)) => {
  const { values } = parseArgs({
    args, options: {
      from: { type: 'string' }, through: { type: 'string' },
      'media-cloud': { type: 'boolean' }, 'daily-media-cloud': { type: 'boolean' },
    },
  });
  const dailyMediaCloud = values['daily-media-cloud'] ?? false;
  if (dailyMediaCloud && (values.from !== undefined || values.through !== undefined || values['media-cloud'])) {
    throw new Error('The daily Media Cloud pass cannot be combined with manual replay options.');
  }
  const yesterday = dailyMediaCloud ? new Date(Date.now() - 86_400_000).toISOString().slice(0, 10) : undefined;
  const from = yesterday ?? values.from;
  const through = yesterday ?? values.through;
  const replayWindow = parseReplayWindow(from, through);
  const mediaCloudApiKey = values['media-cloud'] || dailyMediaCloud ? process.env.MEDIA_CLOUD_API_KEY?.trim() : undefined;
  if (dailyMediaCloud && !mediaCloudApiKey) {
    throw new Error('The daily Media Cloud pass requires the MEDIA_CLOUD_API_KEY secret.');
  }
  if (values['media-cloud'] && (!replayWindow || !mediaCloudApiKey)) {
    throw new Error('The Media Cloud pilot requires both replay dates and the MEDIA_CLOUD_API_KEY secret.');
  }
  const result = await runNewsScan({
    ...(mediaCloudApiKey ? { mediaCloudApiKey } : {}),
    ...(replayWindow ? { replayWindow } : { lookbackDays: BACKFILL_LOOKBACK_DAYS }),
    ...(dailyMediaCloud ? { mediaCloudOnly: true } : {}),
    budgetMs: (dailyMediaCloud ? 40 : 50) * 60_000, cap: dailyMediaCloud ? 60 : 150,
  });
  console.log(JSON.stringify(replayWindow ? {
    from, through, ...(dailyMediaCloud ? { source: 'media-cloud' } : {}), ...result,
  } : result, null, 2));
  if (result.status === 'failed' || (replayWindow && result.status === 'busy')) {
    if (result.status === 'busy') console.error('Targeted replay did not run: another news scan holds the lease.');
    process.exitCode = 1;
  } else if (result.status === 'degraded') {
    const warning = `Partial news coverage: ${result.sourceErrors} source errors, ${result.sourcesDeferred} source requests deferred, ${result.classificationErrors} classification errors.`;
    console.warn(process.env.GITHUB_ACTIONS === 'true' ? `::warning title=News backfill degraded::${warning}` : warning);
  }
  if (dailyMediaCloud && 'stopped' in result && result.stopped !== 'complete') {
    const warning = `Daily Media Cloud coverage stopped early: ${result.stopped}.`;
    console.warn(process.env.GITHUB_ACTIONS === 'true' ? `::warning title=Media Cloud partial::${warning}` : warning);
  }
};
