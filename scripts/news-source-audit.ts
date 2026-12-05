import { appendFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import roster from '../data/persons.json';
import { classifyArticle, headlineSupportsClassification, passesGuardrails } from '../src/lib/ingest/classify';
import { interCallDelayMs } from '../src/lib/ingest/llm';
import { createMediaCloudPilot } from '../src/lib/ingest/mediaCloud';
import { fetchArticlesFor, type NewsObservation } from '../src/lib/ingest/news';
import { evaluateNewsSources } from '../src/lib/ingest/newsAudit';
import { parseReplayWindow } from '../src/lib/ingest/replayWindow';

const main = async () => {
  const { values } = parseArgs({ options: {
    from: { type: 'string' }, through: { type: 'string' },
  } });
  const window = parseReplayWindow(values.from, values.through);
  if (!window || window.endExclusiveMs - window.startMs > 7 * 86_400_000) {
    throw new Error('Provide a window of one to seven completed UTC days.');
  }
  const key = process.env.MEDIA_CLOUD_API_KEY?.trim();
  if (!key || !process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim()) {
    throw new Error('The audit requires MEDIA_CLOUD_API_KEY and GOOGLE_GENERATIVE_AI_API_KEY.');
  }

  const mediaCloud = createMediaCloudPilot(key);
  const subjects = [];
  for (const { slug, name } of roster) {
    const observations: NewsObservation[] = [];
    await fetchArticlesFor(slug, name, window, mediaCloud, o => observations.push(o));
    subjects.push({ name, observations });
  }

  const result = await evaluateNewsSources(subjects, async (name, article) => {
    const c = await classifyArticle(name, article, AbortSignal.timeout(25_000));
    const delay = interCallDelayMs();
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    return c ? passesGuardrails(c, article.url) && headlineSupportsClassification(c, article.title) : null;
  }, 60);

  console.log('[news-source-audit]', JSON.stringify({ from: values.from, through: values.through, ...result }));
  if (process.env.GITHUB_STEP_SUMMARY) {
    const lines = [
      `## News source audit: ${values.from} to ${values.through} (UTC)`,
      `${result.subjects} subjects; ${result.sampled} of ${result.candidates} matched candidate groups reviewed; ${result.classificationErrors} classification errors.`,
      '',
      '| Source | OK | Errors | Deferred | Empty | Capped | Candidates | Reviewed | Relevant |',
      '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
      ...Object.entries(result.sources).map(([source, s]) =>
        `| ${source} | ${s.ok} | ${s.errors} | ${s.deferred} | ${s.empty} | ${s.truncated} | ${s.candidates} | ${s.sampled} | ${s.relevant} |`),
      '',
      '| Media Cloud compared with | Comparable subjects | Unmatched candidates | Reviewed unmatched | Relevant unmatched |',
      '| --- | ---: | ---: | ---: | ---: |',
      ...Object.entries(result.comparisons).map(([pair, c]) =>
        `| ${pair === 'vsGoogle' ? 'Google News' : 'GDELT'} | ${c.comparableSubjects} | ${c.candidatesNotMatched} | ${c.sampledNotMatched} | ${c.relevantNotMatched} |`),
      '',
      'Unmatched counts are estimates, not verified new events. A comparison excludes subjects with known caps, errors or deferrals on either side.',
      'This run neither reads nor writes the production database, the replay cursor, or the seen-article cache.',
    ];
    await appendFile(process.env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n');
  }
  if (!result.sources['media-cloud'].ok || (result.sampled > 0 && result.sampled === result.classificationErrors)) {
    process.exitCode = 1;
  }
};

main().catch(error => {
  console.error(error instanceof Error ? error.message : 'News source audit aborted');
  process.exitCode = 1;
});
