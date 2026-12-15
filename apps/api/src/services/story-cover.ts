import { and, eq, isNotNull } from 'drizzle-orm';
import sharp from 'sharp';
import { db } from '../db/index.js';
import { events } from '../db/schema.js';
import { resolveCdnUrl } from './r2.js';

// Only process our poster uploads. Never fetch an external URL from an article.
const posterKey = /^posters\/\d{4}-\d{2}-\d{2}\/[a-f0-9-]{36}\.(?:png|jpg|webp|gif|v1-\d{1,4}x\d{1,4}\.webp)$/;
const covers = new Map<string, { expires: number; result: Promise<Buffer | null> }>();

// Share in-flight renders and avoid a fresh database lookup per card on each page load.
export async function getStoryCover(eventId: string) {
  const cached = covers.get(eventId);
  if (cached && cached.expires > Date.now()) return cached.result;

  const result = renderCover(eventId);
  if (covers.size >= 48) covers.delete(covers.keys().next().value!);
  covers.set(eventId, { expires: Date.now() + 300_000, result });
  try {
    const cover = await result;
    if (!cover) covers.delete(eventId);
    return cover;
  } catch (error) {
    covers.delete(eventId);
    throw error;
  }
}

async function renderCover(eventId: string) {
  const row = await db.query.events.findFirst({
    columns: { posterR2Key: true },
    where: and(eq(events.id, eventId), eq(events.editorialState, 'published'), isNotNull(events.storyArcId)),
  });
  const key = row?.posterR2Key;
  if (!key || !posterKey.test(key)) return null;

  const response = await fetch(resolveCdnUrl(key)!, {
    redirect: 'error',
    signal: AbortSignal.timeout(12_000),
  });
  if (!response.ok) throw new Error(`Poster fetch failed (${response.status})`);
  const image = sharp(await response.arrayBuffer(), { limitInputPixels: 24_000_000 });
  return image.rotate().resize({ width: 544, height: 680, fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 78 }).toBuffer();
}
