import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { Resvg } from '@resvg/resvg-js';
import satori, { type Font } from 'satori';
import { CATEGORY_LABELS, type Category } from '../lib/slug.js';
import { formatDisplayDateET } from '../lib/time.js';
import { uploadBufferToR2 } from './r2.js';

const require = createRequire(import.meta.url);

let cachedFonts: Font[] | null = null;

async function loadFonts(): Promise<Font[]> {
  if (cachedFonts) return cachedFonts;

  const spaceGroteskPath = require.resolve(
    '@fontsource/space-grotesk/files/space-grotesk-latin-700-normal.woff',
  );
  const interPath = require.resolve(
    '@fontsource/inter/files/inter-latin-400-normal.woff',
  );
  const monoPath = require.resolve(
    '@fontsource/jetbrains-mono/files/jetbrains-mono-latin-600-normal.woff',
  );

  const [spaceGrotesk, inter, mono] = await Promise.all([
    fs.readFile(spaceGroteskPath),
    fs.readFile(interPath),
    fs.readFile(monoPath),
  ]);

  cachedFonts = [
    { name: 'Space Grotesk', data: spaceGrotesk, weight: 700, style: 'normal' },
    { name: 'Inter', data: inter, weight: 400, style: 'normal' },
    { name: 'JetBrains Mono', data: mono, weight: 600, style: 'normal' },
  ];
  return cachedFonts;
}

// Satori accepts plain React-like element objects { type, props }
interface SatoriNode {
  type: string;
  props: Record<string, unknown>;
}

function el(
  type: string,
  style: Record<string, string | number>,
  children?: string | SatoriNode | Array<SatoriNode | string | null | undefined>,
): SatoriNode {
  const normalized = Array.isArray(children)
    ? children.filter((c): c is SatoriNode | string => c !== null && c !== undefined)
    : children;
  return {
    type,
    props: {
      style,
      ...(normalized !== undefined ? { children: normalized } : {}),
    },
  };
}

async function renderCardToPng(tree: SatoriNode): Promise<Buffer> {
  const fonts = await loadFonts();
  const svg = await satori(tree as unknown as Parameters<typeof satori>[0], {
    width: 1200,
    height: 630,
    fonts,
  });
  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: 1200 },
  });
  return resvg.render().asPng();
}

export async function generateEventOgCard(params: {
  slug: string;
  editionDate: string;
  headline: string;
  category: Category;
  receiptCount: number;
}): Promise<{ key: string; url: string; mocked: boolean } | null> {
  try {
    const tree = el(
      'div',
      {
        width: 1200,
        height: 630,
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'space-between',
        backgroundColor: '#0A0A0B',
        color: '#F4F4F5',
        padding: 56,
        border: '1px solid #26262C',
        fontFamily: 'Inter',
      },
      [
        // Top header bar
        el(
          'div',
          {
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            borderBottom: '1px solid #26262C',
            paddingBottom: 22,
            fontFamily: 'JetBrains Mono',
            fontSize: 18,
            letterSpacing: '0.08em',
          },
          [
            el('span', { color: '#F4F4F5' }, `EDITION ${formatDisplayDateET(params.editionDate)} (ET)`),
            el('span', { color: '#9CA3AF' }, 'XHAPPENING.COM'),
          ],
        ),

        // Center headline + category
        el('div', { display: 'flex', flexDirection: 'column', gap: 24 }, [
          el('div', { display: 'flex', gap: 12, fontFamily: 'JetBrains Mono', fontSize: 16 }, [
            el(
              'span',
              {
                border: '1px solid #26262C',
                backgroundColor: '#111114',
                color: '#F4F4F5',
                padding: '6px 12px',
              },
              CATEGORY_LABELS[params.category].toUpperCase(),
            ),
          ]),
          el(
            'div',
            {
              fontFamily: 'Space Grotesk',
              fontSize: 58,
              lineHeight: 1.08,
              letterSpacing: '-0.03em',
              color: '#F4F4F5',
            },
            params.headline.slice(0, 120),
          ),
        ]),

        // Footer
        el(
          'div',
          {
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            borderTop: '1px solid #26262C',
            paddingTop: 22,
            fontFamily: 'JetBrains Mono',
            fontSize: 18,
            color: '#9CA3AF',
          },
          [
            el('span', {}, 'WHAT HAPPENED ON TWITTER TODAY?'),
            el(
              'span',
              { color: '#E4E4E7' },
              `${params.receiptCount} ARCHIVED POST${params.receiptCount === 1 ? '' : 'S'} ->`,
            ),
          ],
        ),
      ],
    );

    const png = await renderCardToPng(tree);
    const uploaded = await uploadBufferToR2({
      key: `og/events/${params.slug}.png`,
      body: png,
      contentType: 'image/png',
      cacheControl: 'public, max-age=3600',
    });
    return { key: uploaded.key, url: uploaded.url, mocked: uploaded.mocked };
  } catch (err) {
    console.error('[og] Failed to generate event OG card:', err);
    return null;
  }
}

export async function generateEditionOgCard(params: {
  editionDate: string;
  storyCount: number;
  topHeadlines: string[];
}): Promise<{ key: string; url: string; mocked: boolean } | null> {
  try {
    const headlines = params.topHeadlines.slice(0, 3);
    const tree = el(
      'div',
      {
        width: 1200,
        height: 630,
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'space-between',
        backgroundColor: '#0A0A0B',
        color: '#F4F4F5',
        padding: 52,
        border: '1px solid #26262C',
        fontFamily: 'Inter',
      },
      [
        el(
          'div',
          {
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            borderBottom: '1px solid #26262C',
            paddingBottom: 18,
            fontFamily: 'JetBrains Mono',
            fontSize: 18,
          },
          [
            el('span', { color: '#F4F4F5' }, `DAILY EDITION · ${formatDisplayDateET(params.editionDate)} (ET)`),
            el('span', { color: '#9CA3AF' }, `${params.storyCount} ${params.storyCount === 1 ? 'STORY' : 'STORIES'}`),
          ],
        ),
        el('div', { display: 'flex', flexDirection: 'column', gap: 22 }, [
          el(
            'div',
            {
              fontFamily: 'Space Grotesk',
              fontSize: 48,
              letterSpacing: '-0.03em',
            },
            'What Happened on Twitter Today?',
          ),
          el(
            'div',
            { display: 'flex', flexDirection: 'column', gap: 12, marginTop: 8 },
            headlines.map((headline, idx) =>
              el(
                'div',
                {
                  display: 'flex',
                  gap: 14,
                  fontSize: 22,
                  color: '#E4E4E7',
                  borderBottom: '1px solid #1F1F24',
                  paddingBottom: 12,
                },
                [
                  el(
                    'span',
                    { fontFamily: 'JetBrains Mono', color: '#71717A' },
                    String(idx + 1).padStart(2, '0'),
                  ),
                  el('span', {}, headline.slice(0, 78)),
                ],
              ),
            ),
          ),
        ]),
        el(
          'div',
          {
            display: 'flex',
            justifyContent: 'space-between',
            fontFamily: 'JetBrains Mono',
            fontSize: 16,
            color: '#9CA3AF',
          },
          [
            el('span', {}, 'ARCHIVED POSTS · DAILY SUMMARY'),
            el('span', { color: '#F4F4F5' }, `XHAPPENING.COM/DAY/${params.editionDate}`),
          ],
        ),
      ],
    );

    const png = await renderCardToPng(tree);
    const uploaded = await uploadBufferToR2({
      key: `og/editions/${params.editionDate}.png`,
      body: png,
      contentType: 'image/png',
      cacheControl: 'public, max-age=1800',
    });
    return { key: uploaded.key, url: uploaded.url, mocked: uploaded.mocked };
  } catch (err) {
    console.error('[og] Failed to generate edition OG card:', err);
    return null;
  }
}
