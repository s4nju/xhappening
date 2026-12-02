import { config } from '../config.js';
import { CATEGORY_LABELS, type Category } from '../lib/slug.js';
import { formatDisplayDateET } from '../lib/time.js';

export interface DigestEventItem {
  slug: string;
  headline: string;
  category: Category;
  tldrBullets: string[];
  receiptCount: number;
}

export interface DigestBuildInput {
  editionDate: string;
  headlineSummary: string | null;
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
  const storyCountLabel = `${input.events.length} ${input.events.length === 1 ? 'Story' : 'Stories'}`;

  const subject = `What Happened on Twitter Today — ${displayDate} (${storyCountLabel})`;

  const rowsHtml = input.events
    .map((ev, idx) => {
      const num = String(idx + 1).padStart(2, '0');
      const bullet = ev.tldrBullets[0] ?? '';
      return `
        <tr>
          <td style="padding:18px 0;border-bottom:1px solid #26262c;">
            <div style="font-family:monospace;font-size:11px;letter-spacing:0.08em;color:#9ca3af;margin-bottom:6px;">
              <span style="color:#f4f4f5;font-weight:700;">${num}</span>
              &nbsp;·&nbsp;${escapeHtml(CATEGORY_LABELS[ev.category].toUpperCase())}
              &nbsp;·&nbsp;${ev.receiptCount} POST${ev.receiptCount === 1 ? '' : 'S'}
            </div>
            <a href="${siteBase}/event/${encodeURIComponent(ev.slug)}" style="color:#f4f4f5;text-decoration:none;font-size:18px;font-weight:700;line-height:1.3;display:block;margin-bottom:6px;">
              ${escapeHtml(ev.headline)}
            </a>
            ${bullet ? `<div style="color:#a1a1aa;font-size:14px;line-height:1.5;">${escapeHtml(bullet)}</div>` : ''}
          </td>
        </tr>`;
    })
    .join('\n');

  const html = `<!doctype html>
<html>
<body style="margin:0;padding:0;background:#0a0a0b;color:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#0a0a0b;padding:24px 12px;">
    <tr>
      <td align="center">
        <table width="620" cellpadding="0" cellspacing="0" style="max-width:620px;width:100%;border:1px solid #26262c;background:#0a0a0b;padding:28px;">
          <tr>
            <td style="border-bottom:1px solid #26262c;padding-bottom:16px;">
              <div style="font-family:monospace;font-size:12px;color:#9ca3af;letter-spacing:0.08em;">
                DAILY EDITION · ${escapeHtml(displayDate)} (ET)
              </div>
              <h1 style="margin:10px 0 6px;font-size:26px;letter-spacing:-0.02em;color:#f4f4f5;">
                What Happened on Twitter Today?
              </h1>
              ${input.headlineSummary ? `<p style="margin:0;color:#a1a1aa;font-size:14px;line-height:1.5;">${escapeHtml(input.headlineSummary)}</p>` : ''}
            </td>
          </tr>
          ${rowsHtml}
          <tr>
            <td style="padding-top:24px;font-family:monospace;font-size:11px;color:#71717a;line-height:1.6;">
              Read the full edition with archived posts at
              <a href="${siteBase}/day/${input.editionDate}" style="color:#e4e4e7;">${siteBase}/day/${input.editionDate}</a>.<br/>
              Independent daily summary. Not affiliated with, endorsed by, or sponsored by X Corp.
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
    '\nSTORIES:',
    ...input.events.map(
      (ev, i) =>
        `${String(i + 1).padStart(2, '0')}. [${CATEGORY_LABELS[ev.category]}] ${ev.headline}\n    ${ev.tldrBullets[0] ?? ''}\n    ${siteBase}/event/${ev.slug}`,
    ),
    `\nFull edition: ${siteBase}/day/${input.editionDate}`,
    'Independent daily summary. Not affiliated with X Corp.',
  ];

  // Build copy-ready X / Bluesky / Threads recap thread (each post <= 280 chars)
  const socialThread: string[] = [];
  const opener = `What Happened on Twitter Today (${displayDate}) — ${input.events.length} ${input.events.length === 1 ? 'story' : 'stories'} with archived posts.`;
  socialThread.push(opener.slice(0, 280));

  for (const [idx, ev] of input.events.slice(0, 6).entries()) {
    const num = String(idx + 1).padStart(2, '0');
    const url = `${siteBase}/event/${ev.slug}`;
    const body = `${num}/ ${ev.headline}\n\n${ev.tldrBullets[0] ?? ''}`;
    const maxBody = 276 - url.length;
    socialThread.push(`${body.slice(0, Math.max(80, maxBody))}\n${url}`);
  }

  socialThread.push(
    `Full ${displayDate} edition with archived posts and timelines:\n${siteBase}/day/${input.editionDate}`,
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
