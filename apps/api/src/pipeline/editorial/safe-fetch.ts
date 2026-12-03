import dns from 'node:dns';
import { Readability } from '@mozilla/readability';
import ipaddr from 'ipaddr.js';
import { parseHTML } from 'linkedom';
import { Agent, fetch as undiciFetch } from 'undici';
import { editorialConfig } from './editorial-config.js';
import { normalizeDomain } from './source-authority.js';

const MAX_HTML_BYTES = 1 * 1024 * 1024; // 1 MB hard cap
const MAX_EXCERPT_CHARS = 3_500;
const MAX_REDIRECT_HOPS = 3;
const FETCH_TIMEOUT_MS = 8_000;

/**
 * Validates that an IP address is strictly global unicast (never loopback,
 * RFC1918, link-local, CGNAT, ULA, site-local, unspecified, NAT64, or
 * IPv4-mapped private IPv6).
 */
export function isGlobalUnicastIp(rawIp: string): boolean {
  try {
    const cleaned = rawIp.trim().replace(/^\[|\]$/g, '');
    if (!ipaddr.isValid(cleaned)) return false;

    const parsed = ipaddr.process(cleaned); // Unwraps ::ffff:x.x.x.x to IPv4 automatically
    if (parsed.range() !== 'unicast') return false;

    if (parsed.kind() === 'ipv6') {
      const v6 = parsed as ipaddr.IPv6;
      // Explicit belt-and-suspenders block for NAT64 well-known (64:ff9b::/96)
      // and RFC 8215 local-use NAT64 (64:ff9b:1::/48)
      if (v6.match(ipaddr.parseCIDR('64:ff9b::/96'))) return false;
      if (v6.match(ipaddr.parseCIDR('64:ff9b:1::/48'))) return false;
    }

    return true;
  } catch {
    return false;
  }
}

export function validateExternalArticleUrl(rawUrl: string): { ok: true; url: URL } | { ok: false; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: 'invalid_url' };
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, reason: 'disallowed_protocol' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'credentials_in_url' };
  }
  if (parsed.port && parsed.port !== '80' && parsed.port !== '443') {
    return { ok: false, reason: 'disallowed_port' };
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    return { ok: false, reason: 'local_hostname' };
  }

  // Reject literal private/non-global IP hostnames (new URL() normalizes integer/hex/octal IPv4)
  if (ipaddr.isValid(host) && !isGlobalUnicastIp(host)) {
    return { ok: false, reason: 'private_ip_literal' };
  }

  const domain = normalizeDomain(host);
  for (const skip of editorialConfig.guardrails.paywallSkipDomains) {
    if (domain === skip || domain.endsWith(`.${skip}`)) {
      return { ok: false, reason: `paywall_or_skipped_domain:${skip}` };
    }
  }

  return { ok: true, url: parsed };
}

/**
 * Node 22 Happy Eyeballs (autoSelectFamily) safe custom undici Agent:
 * Validates EVERY resolved IPv4/IPv6 address right inside connect.lookup
 * immediately before socket connect, closing DNS rebinding TOCTOU completely.
 */
const ssrfSafeAgent = new Agent({
  connect: {
    lookup(hostname, options, callback) {
      const opts =
        typeof options === 'object' && options !== null ? options : { family: options ?? 0 };
      const wantAll = Boolean((opts as { all?: boolean }).all);

      dns.lookup(hostname, { all: true, verbatim: true }, (err, addresses) => {
        if (err) {
          callback(err, '' as never, 4);
          return;
        }
        if (!Array.isArray(addresses) || addresses.length === 0) {
          callback(new Error(`SSRF block: DNS returned no addresses for ${hostname}`), '' as never, 4);
          return;
        }

        for (const addr of addresses) {
          if (!isGlobalUnicastIp(addr.address)) {
            callback(
              new Error(`SSRF block: resolved non-global IP ${addr.address} for ${hostname}`),
              '' as never,
              4,
            );
            return;
          }
        }

        if (wantAll) {
          (callback as unknown as (e: null, addrs: dns.LookupAddress[]) => void)(null, addresses);
        } else {
          const first = addresses[0]!;
          callback(null, first.address, first.family);
        }
      });
    },
  },
});

export function extractReadableArticleFromHtml(
  html: string,
  pageUrl: string,
): { title: string; excerpt: string; publishedAt: string | null } | null {
  // Strip noisy/heavy tags before DOM parse for speed & memory safety
  const stripped = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ');

  const { document } = parseHTML(stripped);
  const metaDate =
    document.querySelector('meta[property="article:published_time"]')?.getAttribute('content') ??
    document.querySelector('meta[name="publish-date"]')?.getAttribute('content') ??
    document.querySelector('time[datetime]')?.getAttribute('datetime') ??
    null;

  let publishedAt: string | null = null;
  if (metaDate) {
    const parsedTs = Date.parse(metaDate);
    if (!Number.isNaN(parsedTs)) publishedAt = new Date(parsedTs).toISOString();
  }

  try {
    // Set base URL on document for Readability relative link handling
    const reader = new Readability(document as unknown as Document);
    const article = reader.parse();
    const textContent = (article?.textContent ?? document.body?.textContent ?? '')
      .replace(/\s+/g, ' ')
      .trim();

    if (textContent.length < 120) return null;

    const title = (article?.title || document.title || pageUrl).replace(/\s+/g, ' ').trim();
    return {
      title: title.slice(0, 220),
      excerpt: textContent.slice(0, MAX_EXCERPT_CHARS),
      publishedAt,
    };
  } catch {
    const fallback = (document.body?.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (fallback.length < 120) return null;
    return {
      title: (document.title || pageUrl).slice(0, 220),
      excerpt: fallback.slice(0, MAX_EXCERPT_CHARS),
      publishedAt,
    };
  }
}

export async function safeFetchArticle(
  rawUrl: string,
  cache?: Map<string, { title: string; excerpt: string; publishedAt: string | null } | null>,
): Promise<{ title: string; excerpt: string; publishedAt: string | null } | null> {
  const normalizedKey = rawUrl.trim();
  if (cache?.has(normalizedKey)) {
    return cache.get(normalizedKey) ?? null;
  }

  let currentUrl = normalizedKey;

  try {
    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
      const check = validateExternalArticleUrl(currentUrl);
      if (!check.ok) {
        cache?.set(normalizedKey, null);
        return null;
      }

      const res = await undiciFetch(check.url.toString(), {
        method: 'GET',
        dispatcher: ssrfSafeAgent,
        redirect: 'manual',
        headers: {
          'User-Agent': 'xhappening-wire-bot/2.0 (+https://xhappening.com)',
          Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9',
        },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });

      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        await res.body?.cancel();
        if (!loc || hop === MAX_REDIRECT_HOPS) {
          cache?.set(normalizedKey, null);
          return null;
        }
        currentUrl = new URL(loc, check.url).toString();
        continue;
      }

      if (!res.ok) {
        await res.body?.cancel();
        cache?.set(normalizedKey, null);
        return null;
      }

      const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
      if (!contentType.includes('text/html') && !contentType.includes('text/plain') && !contentType.includes('application/xhtml+xml')) {
        await res.body?.cancel();
        cache?.set(normalizedKey, null);
        return null;
      }

      if (!res.body) {
        cache?.set(normalizedKey, null);
        return null;
      }

      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        totalBytes += value.byteLength;
        if (totalBytes > MAX_HTML_BYTES) {
          await reader.cancel();
          break;
        }
        chunks.push(value);
      }

      const html = Buffer.concat(chunks, Math.min(totalBytes, MAX_HTML_BYTES)).toString('utf8');
      const extracted = extractReadableArticleFromHtml(html, currentUrl);
      cache?.set(normalizedKey, extracted);
      return extracted;
    }

    cache?.set(normalizedKey, null);
    return null;
  } catch {
    cache?.set(normalizedKey, null);
    return null;
  }
}
