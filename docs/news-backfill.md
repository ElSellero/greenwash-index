# News backfill operations

GitHub Actions requests the daily backfill at 11:17 Europe/Berlin, including across daylight saving time. Scheduling away from the top of the hour reduces delay risk, but GitHub does not guarantee delivery or a precise runner start. The existing retry sweep retries reported failures, not missing runs. The separate short Vercel scan is not a substitute for this backfill.

For recovery, use **Actions → backfill → Run workflow** on main and enter both UTC days in `from` and `through` (inclusive). Start with small windows around affected dates rather than replaying failed runs on their old commits. Scheduled runs and date-less manual runs keep the 89-day behavior. Targeted runs restrict provider-returned article dates (not the event date), share the existing exclusive lease and deduplication, and leave the daily scan cursor unchanged. Provider coverage, page limits and classification caps still apply; a green run or zero new entries does not prove complete coverage.

The manual **Media Cloud** option adds a third source alongside the existing two. It is off by default, requires both dates and a `MEDIA_CLOUD_API_KEY` repository secret, and uses the U.S. national collection as a starting point. The pilot takes only one page per person and paces requests to at most two per minute. Compare incremental publisher URLs and quality before considering daily use. This was designed as a bounded pilot, not a coverage or availability guarantee. See [Media Cloud's documentation](https://www.mediacloud.org/documentation/faqs) for quotas and coverage.

## Compare source quality without modifying the index

Use **Actions → news-source-audit → Run workflow** on the default branch. Enter
one to seven completed UTC days. The job uses the versioned subject roster and
the two provider/classifier credentials; it does not use a database connection
or consult previous classifications. The existing daily and replay paths are
unchanged. Keep manual audits well away from the daily backfill so they don't
compete for the same provider quota.

The run summary separates successful, empty, failed, deferred and known
page-capped responses. Candidate groups are matched per subject by URL (ignoring
common tracking parameters and fragments) or a sufficiently long normalized
headline on the same UTC date. Exact matching cannot resolve every redirect,
syndicated headline, or publication-date discrepancy. GDELT timestamps are
first-seen dates, not authoritative publication dates. “Unmatched” therefore
means unmatched in the observed results, not a verified new event or proof of
exhaustive coverage. A comparator must have returned successfully without a
known cap for the same subject before Media Cloud's unmatched results are counted.

One capped, deterministic sample prioritizes variety across source combinations.
The existing evidence checks are applied; “relevant” is still a headline-based
classification, not independent fact-checking. Compare the counts with their
sample sizes and compare several non-overlapping windows before changing daily
sources. Zero comparable subjects means no valid coverage comparison, not zero
additional stories. Do not equate aggregate source overlap with events added to
the index.

## Daily Media Cloud supplement

After the scheduled primary backfill succeeds, a separate step queries Media
Cloud for the previous completed UTC day, using the existing per-request
pacing and shared database lease. It uses the ordinary evidence and deduplication
rules, but it does not fetch the same Google News or GDELT results again, or
advance the primary cursor. The primary 89-day scan, time zone and trigger
remain unchanged. The supplement is bounded to 40 minutes and 60 classification
attempts; a failed supplement warns without retrying a successful primary run.
Its separate scan summary is the evidence of what actually ran and wrote, not
the overall workflow color. Set Actions variable `NEWS_MEDIA_CLOUD_DAILY` to
`off` to disable the supplement without changing the existing backfill.
