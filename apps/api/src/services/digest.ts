import { config } from '../config.js';
import {
  CATEGORY_LABELS,
  HEAT_TIER_LABELS,
  type Category,
  type HeatTier,
} from '../lib/slug.js';
import { formatDisplayDateET } from '../lib/time.js';

export interface DigestEventItem {
  slug: string;
  headline: string;
  category: Category;
  heatTier: HeatTier;
  tldrBullets: string[];
  receiptCount: number;
}

export interface DigestBuildInput {
  editionDate: string;
  headlineSummary: string | null;
  mainCharacterName: string | null;
  mainCharacterHandle: string | null;
  mainCharacterBlurb: string | null;
  ogImageUrl: string | null;
  events: DigestEventItem[];
}

export interface DigestOutput {
  edition_date: string;
  subject: string;
  html: string;
  text: string;
  social_thread: string[];
  og_image_url: string | null;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function buildDailyDigest(input: DigestBuildInput): DigestOutput {
  const siteBase =
    config.webOrigin.split(',')[0]?.trim().replace(/\/+$/, '') || 'https://xhappening.com';
  const displayDate = formatDisplayDateET(input.editionDate);
  const mcLabel = input.mainCharacterHandle
    ? `${input.mainCharacterName} (${input.mainCharacterHandle})`
    : input.mainCharacterName;

  const subject = mcLabel
    ? `What Happened on Twitter (${displayDate}): Main Character ${input.mainCharacterHandle ?? input.mainCharacterName}`
    : `What Happened on Twitter Today — ${displayDate} Edition (${input.events.length} Stories)`;

  const rowsHtml = input.events
    .map((ev, idx) => {
      const num = String(idx + 1).padStart(2, '0');
      const bullet = ev.tldrBullets[0] ?? '';
      return `
        <tr>
          <td style="padding:18px 0;border-bottom:1px solid #26262c;">
            <div style="font-family:monospace;font-size:11px;letter-spacing:0.08em;color:#9ca3af;margin-bottom:6px;">
              <span style="color:#ff3b1d;font-weight:700;">${num}</span>
              &nbsp;·&nbsp;<span style="color:#d9ff00;">${escapeHtml(HEAT_TIER_LABELS[ev.heatTier])}</span>
              &nbsp;·&nbsp;${escapeHtml(CATEGORY_LABELS[ev.category].toUpperCase())}
              &nbsp;·&nbsp;${ev.receiptCount} RECEIPT${ev.receiptCount === 1 ? '' : 'S'}
            </div>
            <a href="${siteBase}/event/${encodeURIComponent(ev.slug)}" style="color:#f4f4f5;text-decoration:none;font-size:18px;font-weight:700;line-height:1.3;display:block;margin-bottom:6px;">
              ${escapeHtml(ev.headline)}
            </a>
            ${bullet ? `<div style="color:#a1a1aa;font-size:14px;line-height:1.5;">${escapeHtml(bullet)}</div>` : ''}
          </td>
        </tr>`;
    })
    .join('\n');

  const mcHtml = mcLabel
    ? `
      <div style="background:#111114;border:1px solid #ff3b1d;padding:18px;margin:20px 0;">
        <div style="font-family:monospace;font-size:11px;letter-spacing:0.1em;color:#ff3b1d;margin-bottom:6px;">
          MAIN CHARACTER OF THE DAY
        </div>
        <div style="font-size:20px;font-weight:700;color:#f4f4f5;margin-bottom:6px;">
          ${escapeHtml(mcLabel)}
        </div>
        ${input.mainCharacterBlurb ? `<div style="color:#d4d4d8;font-size:14px;line-height:1.5;">${escapeHtml(input.mainCharacterBlurb)}</div>` : ''}
      </div>`
    : '';

  const html = `<!doctype html>
<html>
<body style="margin:0;padding:0;background:#0a0a0b;color:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#0a0a0b;padding:24px 12px;">
    <tr>
      <td align="center">
        <table width="620" cellpadding="0" cellspacing="0" style="max-width:620px;width:100%;border:1px solid #26262c;background:#0a0a0b;padding:28px;">
          <tr>
            <td style="border-bottom:1px solid #26262c;padding-bottom:16px;">
              <div style="font-family:monospace;font-size:12px;color:#ff3b1d;letter-spacing:0.08em;">
                ● LIVE WIRE · ${escapeHtml(displayDate)} (ET) · 8:30 PM DIGEST
              </div>
              <h1 style="margin:10px 0 6px;font-size:26px;letter-spacing:-0.02em;color:#f4f4f5;">
                What Happened on Twitter Today?
              </h1>
              ${input.headlineSummary ? `<p style="margin:0;color:#a1a1aa;font-size:14px;line-height:1.5;">${escapeHtml(input.headlineSummary)}</p>` : ''}
            </td>
          </tr>
          <tr><td>${mcHtml}</td></tr>
          ${rowsHtml}
          <tr>
            <td style="padding-top:24px;font-family:monospace;font-size:11px;color:#71717a;line-height:1.6;">
              Read the full archive with deletion-proof receipts at
              <a href="${siteBase}/day/${input.editionDate}" style="color:#d9ff00;">${siteBase}/day/${input.editionDate}</a>.<br/>
              Independent internet-culture archive. Not affiliated with, endorsed by, or sponsored by X Corp.
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  const textLines = [
    `WHAT HAPPENED ON TWITTER TODAY? — ${displayDate} (ET)`,
    input.headlineSummary ? `\n${input.headlineSummary}` : '',
    mcLabel ? `\nMAIN CHARACTER: ${mcLabel}\n${input.mainCharacterBlurb ?? ''}` : '',
    '\nTOP STORIES:',
    ...input.events.map(
      (ev, i) =>
        `${String(i + 1).padStart(2, '0')}. [${HEAT_TIER_LABELS[ev.heatTier]}] ${ev.headline}\n    ${ev.tldrBullets[0] ?? ''}\n    ${siteBase}/event/${ev.slug}`,
    ),
    `\nFull edition: ${siteBase}/day/${input.editionDate}`,
    'Independent internet-culture archive. Not affiliated with X Corp.',
  ];

  // Build copy-ready X / Bluesky / Threads recap thread (each post <= 280 chars)
  const socialThread: string[] = [];
  const opener = mcLabel
    ? `What Happened on Twitter Today (${displayDate}):\n\nMain Character: ${input.mainCharacterHandle ?? input.mainCharacterName}\n${(input.mainCharacterBlurb ?? '').slice(0, 140)}\n\nFull wire (${input.events.length} stories) 🧵👇`
    : `What Happened on Twitter Today (${displayDate}) — ${input.events.length} stories, neutral context, and deletion-proof receipts 🧵👇`;
  socialThread.push(opener.slice(0, 280));

  for (const [idx, ev] of input.events.slice(0, 6).entries()) {
    const num = String(idx + 1).padStart(2, '0');
    const url = `${siteBase}/event/${ev.slug}`;
    const body = `${num}/ [${HEAT_TIER_LABELS[ev.heatTier]}] ${ev.headline}\n\n${ev.tldrBullets[0] ?? ''}`;
    const maxBody = 276 - url.length;
    socialThread.push(`${body.slice(0, Math.max(80, maxBody))}\n${url}`);
  }

  socialThread.push(
    `Full ${displayDate} edition with archived receipts (including deleted posts) + multi-day timelines:\n${siteBase}/day/${input.editionDate}`,
  );

  return {
    edition_date: input.editionDate,
    subject,
    html,
    text: textLines.filter(Boolean).join('\n'),
    social_thread: socialThread,
    og_image_url: input.ogImageUrl,
  };
}
