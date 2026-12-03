import { normalizeHandle } from '../../lib/slug.js';
import { editorialConfig } from './editorial-config.js';
import type { EnrichedTweetEvidence } from './types.js';
import type { HydratedReceiptDraft } from '../../db/schema.js';

export const X_HANDLE_REGEX = /^@?[A-Za-z0-9_]{1,15}$/;

export function sanitizeXHandleForLookup(raw: string): string | null {
  const trimmed = raw.trim();
  if (!X_HANDLE_REGEX.test(trimmed)) return null;
  return trimmed.replace(/^@+/, '');
}

export function sanitizeXSearchQuery(rawQuery: string): string | null {
  // eslint-disable-next-line no-control-regex
  const cleaned = rawQuery.replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim();
  if (cleaned.length < 2) return null;

  // Cap OR clauses to prevent unbounded operator injection
  let orCount = 0;
  const bounded = cleaned.replace(/\bOR\b/g, (match) => {
    orCount += 1;
    return orCount <= 4 ? match : '';
  });

  let finalQuery = bounded.replace(/\s+/g, ' ').trim().slice(0, 200);
  if (!/-is:retweet\b/i.test(finalQuery)) {
    finalQuery = `${finalQuery} -is:retweet`;
  }
  if (!/\blang:[a-z]{2}\b/i.test(finalQuery)) {
    finalQuery = `${finalQuery} lang:en`;
  }
  return finalQuery.slice(0, 220);
}

export function expandTcoLinksInText(
  text: string,
  urlEntities?: Array<{ url?: string; expanded_url?: string; unwound_url?: string }>,
): { text: string; expandedUrls: string[] } {
  let out = text;
  const expandedUrls: string[] = [];
  const seen = new Set<string>();

  for (const ent of urlEntities ?? []) {
    const expanded = (ent.unwound_url || ent.expanded_url || '').trim();
    if (!expanded || !/^https?:\/\//i.test(expanded)) continue;
    if (ent.url) {
      out = out.split(ent.url).join(expanded);
    }
    const lower = expanded.toLowerCase();
    if (
      !lower.includes('x.com/') &&
      !lower.includes('twitter.com/') &&
      !lower.includes('t.co/') &&
      !seen.has(expanded)
    ) {
      seen.add(expanded);
      expandedUrls.push(expanded);
    }
  }

  return { text: out, expandedUrls };
}

export function detectParodyOrSatire(
  handle: string | null | undefined,
  bio: string | null | undefined,
): { parodyOrSatire: boolean; reason: string | null } {
  const norm = normalizeHandle(handle)?.toLowerCase() ?? '';
  if (norm && editorialConfig.guardrails.knownSatireHandles.has(norm)) {
    return { parodyOrSatire: true, reason: `known_satire_handle:${norm}` };
  }
  if (bio && editorialConfig.guardrails.parodyBioRegex.test(bio)) {
    return { parodyOrSatire: true, reason: 'parody_bio_indicator' };
  }
  return { parodyOrSatire: false, reason: null };
}

export function wrapReceiptAsEnriched(receipt: HydratedReceiptDraft): EnrichedTweetEvidence {
  const parody = detectParodyOrSatire(receipt.author_handle, null);
  return {
    receipt,
    inReplyToStatusId: null,
    conversationId: receipt.conversation_id ?? null,
    expandedUrls: [],
    mediaTypes: receipt.media_url ? ['photo'] : [],
    photoUrls: receipt.media_url ? [receipt.media_url] : [],
    hasVideo: false,
    lang: 'en',
    authorBio: null,
    authorFollowers: null,
    authorVerifiedType: null,
    authorCreatedAt: null,
    parodyOrSatire: parody.parodyOrSatire,
    parodyReason: parody.reason,
  };
}
