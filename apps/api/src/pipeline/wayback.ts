import { eq } from 'drizzle-orm';
import { config } from '../config.js';
import { db } from '../db/index.js';
import { receipts } from '../db/schema.js';

/**
 * Fire-and-forget Wayback Machine archival for published receipts.
 * Saves https://web.archive.org/save/<source_url> and persists archive_url when returned.
 */
export function enqueueWaybackArchive(receiptId: string, sourceUrl: string): void {
  if (!/^https?:\/\//i.test(sourceUrl)) return;

  // In non-production dev mode, avoid spamming archive.org unless explicitly enabled
  if (!config.isProd && process.env.ENABLE_WAYBACK_IN_DEV !== 'true') {
    console.log(`[wayback:dev-skip] Would archive receipt ${receiptId} -> ${sourceUrl}`);
    return;
  }

  void (async () => {
    try {
      const saveEndpoint = `https://web.archive.org/save/${encodeURIComponent(sourceUrl)}`;
      const res = await fetch(saveEndpoint, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          'User-Agent': 'xhappening-archive-bot/1.0 (+https://xhappening.com)',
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
        .where(eq(receipts.id, receiptId));

      console.log(`[wayback] Archived receipt ${receiptId} -> ${archiveUrl}`);
    } catch (err) {
      console.warn(
        `[wayback] Non-fatal archival error for receipt ${receiptId}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  })();
}

export async function archiveEventReceipts(eventId: string): Promise<void> {
  const rows = await db
    .select({ id: receipts.id, sourceUrl: receipts.sourceUrl, archiveUrl: receipts.archiveUrl })
    .from(receipts)
    .where(eq(receipts.eventId, eventId));

  for (const row of rows) {
    if (!row.archiveUrl) {
      enqueueWaybackArchive(row.id, row.sourceUrl);
    }
  }
}
