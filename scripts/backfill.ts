import { runBackfill } from './backfill-runner';

runBackfill().catch(err => { console.error('News catch-up aborted:', err); process.exitCode = 1; });
