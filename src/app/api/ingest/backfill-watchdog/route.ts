import { timingSafeEqual } from 'node:crypto';
import { watchBackfill } from '@/lib/ingest/backfillWatchdog';

export const maxDuration = 60;

export async function GET(req: Request) {
  const cron = process.env.CRON_SECRET;
  const header = Buffer.from(req.headers.get('authorization') ?? '');
  const expected = Buffer.from(`Bearer ${cron ?? ''}`);
  if (!cron || header.length !== expected.length || !timingSafeEqual(header, expected)) {
    return Response.json({ error: 'unauthorized' }, { status: 401 });
  }
  const token = process.env.GREENWASH_BACKFILL_DISPATCH_TOKEN?.trim();
  if (!token) return Response.json({ status: 'not_configured' });
  try {
    return Response.json(await watchBackfill({ token }));
  } catch {
    // Do not log request headers, tokens, or GitHub response bodies.
    return Response.json({ status: 'github_request_failed' }, { status: 502 });
  }
}
