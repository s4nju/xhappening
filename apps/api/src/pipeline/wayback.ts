import { eq } from 'drizzle-orm';
import { config } from '../config.js';
import { db } from '../db/index.js';
import { receipts } from '../db/schema.js';

interface WaybackJob {
  receiptId: string;
  sourceUrl: string;
}

const WAYBACK_SPACING_MS = 5_000; // Respect ~15 req/min Wayback Machine rate limit
const MAX_ARCHIVES_PER_EVENT = 3;

const queue: WaybackJob[] = [];
let draining = false;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function processWaybackJob(job: WaybackJob): Promise<void> {
  try {
    const saveEndpoint = `https://web.archive.org/save/${encodeURIComponent(job.sourceUrl)}`;
    const res = await fetch(saveEndpoint, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        'User-Agent': 'xhappening-archive-bot/2.0 (+https://xhappening.com)',
      },
      signal: AbortSignal.timeout(20_000),
    });

    const contentLocation = res.headers.get('content-location') || res.headers.get('location');
    if (!contentLocation) return;

    const archiveUrl = contentLocation.startsWith('http')
      ? contentLocation
      : `https://web.archive.org${contentLocation.startsWith('/') ? '' : '/'}${contentLocation}`;

    await db
      .update(receipts)
      .set({ archiveUrl })
      .where(eq(receipts.id, job.receiptId));

    console.log(`[wayback] Archived receipt ${job.receiptId} -> ${archiveUrl}`);
  } catch (err) {
    console.warn(
      `[wayback] Non-fatal archival error for receipt ${job.receiptId}:`,
      err instanceof Error ? err.message : String(err),
    );
  }
}

async function drainWaybackQueue(): Promise<void> {
  if (draining) return;
  draining = true;
  try {
    while (queue.length > 0) {
      const job = queue.shift()!;
      await processWaybackJob(job);
      if (queue.length > 0) {
        await sleep(WAYBACK_SPACING_MS);
      }
    }
  } finally {
    draining = false;
  }
}

/**
 * Throttled sequential Wayback Machine archival for published receipts.
 */
export function enqueueWaybackArchive(receiptId: string, sourceUrl: string): void {
  if (!/^https?:\/\//i.test(sourceUrl)) return;

  if (!config.isProd && process.env.ENABLE_WAYBACK_IN_DEV !== 'true') {
    console.log(`[wayback:dev-skip] Would archive receipt ${receiptId} -> ${sourceUrl}`);
    return;
  }

  if (queue.some((j) => j.receiptId === receiptId)) return;
  queue.push({ receiptId, sourceUrl });
  void drainWaybackQueue();
}

export async function archiveEventReceipts(eventId: string): Promise<void> {
  const rows = await db
    .select({ id: receipts.id, sourceUrl: receipts.sourceUrl, archiveUrl: receipts.archiveUrl })
    .from(receipts)
    .where(eq(receipts.eventId, eventId));

  // Prioritize non-x.com article/Reddit URLs first (x.com frequently hits login walls), cap at 3/event
  const unarchived = rows
    .filter((r) => !r.archiveUrl)
    .sort((a, b) => {
      const aIsX = /https?:\/\/(?:www\.)?(?:x\.com|twitter\.com)\//i.test(a.sourceUrl) ? 1 : 0;
      const bIsX = /https?:\/\/(?:www\.)?(?:x\.com|twitter\.com)\//i.test(b.sourceUrl) ? 1 : 0;
      return aIsX - bIsX;
    })
    .slice(0, MAX_ARCHIVES_PER_EVENT);

  for (const row of unarchived) {
    enqueueWaybackArchive(row.id, row.sourceUrl);
  }
}
