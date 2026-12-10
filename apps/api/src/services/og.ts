import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { Resvg } from '@resvg/resvg-js';
import satori, { type Font } from 'satori';
import { CATEGORY_LABELS, HEAT_TIER_LABELS, type Category, type HeatTier } from '../lib/slug.js';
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

const CATEGORY_ACCENT: Record<Category, string> = {
  news_politics: '#F4212E',
  pop_culture: '#F91880',
  tech_ai: '#1D9BF0',
  creators_drama: '#FF7A00',
  sports: '#00BA7C',
  business_crypto: '#FFD400',
  memes_viral: '#A855F7',
};

export async function generateEventOgCard(params: {
  slug: string;
  editionDate: string;
  headline: string;
  category: Category;
  receiptCount: number;
  heatTier?: HeatTier;
  leadHandle?: string | null;
  summary?: string | null;
}): Promise<{ key: string; url: string; mocked: boolean } | null> {
  try {
    const accent = CATEGORY_ACCENT[params.category] ?? '#1D9BF0';
    const heatTier = params.heatTier ?? 'trending';
    const showHotBadge = heatTier === 'all_timer' || heatTier === 'blowing_up';
    const headlineText = params.headline.trim().slice(0, 110);
    const headlineFontSize =
      headlineText.length <= 54 ? 64 : headlineText.length <= 76 ? 56 : 48;
    const summaryText = params.summary?.trim() ? params.summary.trim().slice(0, 128) : null;

    const tree = el(
      'div',
      {
        width: 1200,
        height: 630,
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'space-between',
        backgroundColor: '#07080A',
        color: '#F4F4F5',
        padding: 54,
        borderTop: `8px solid ${accent}`,
        borderRight: '1px solid #23262B',
        borderBottom: '1px solid #23262B',
        borderLeft: '1px solid #23262B',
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
            borderBottom: '1px solid #23262B',
            paddingBottom: 20,
            fontFamily: 'JetBrains Mono',
            fontSize: 18,
            letterSpacing: '0.07em',
          },
          [
            el('div', { display: 'flex', alignItems: 'center', gap: 14 }, [
              el(
                'span',
                {
                  backgroundColor: accent,
                  color: '#07080A',
                  padding: '6px 14px',
                  fontSize: 15,
                  fontWeight: 700,
                },
                CATEGORY_LABELS[params.category].toUpperCase(),
              ),
              showHotBadge
                ? el(
                    'span',
                    {
                      border: `1px solid ${heatTier === 'all_timer' ? '#F4212E' : '#FF7A00'}`,
                      backgroundColor:
                        heatTier === 'all_timer'
                          ? 'rgba(244, 33, 46, 0.16)'
                          : 'rgba(255, 122, 0, 0.16)',
                      color: heatTier === 'all_timer' ? '#FF5C66' : '#FF9447',
                      padding: '6px 12px',
                      fontSize: 15,
                    },
                    HEAT_TIER_LABELS[heatTier],
                  )
                : null,
              params.leadHandle
                ? el('span', { color: '#9CA3AF', fontSize: 16 }, params.leadHandle)
                : null,
            ]),
            el('span', { color: '#D4D4D8' }, 'XHAPPENING.COM'),
          ],
        ),

        // Center front-loaded headline + optional sharp sub-hook
        el('div', { display: 'flex', flexDirection: 'column', gap: 20 }, [
          el(
            'div',
            {
              fontFamily: 'Space Grotesk',
              fontSize: headlineFontSize,
              lineHeight: 1.07,
              letterSpacing: '-0.03em',
              color: '#FFFFFF',
            },
            headlineText,
          ),
          summaryText
            ? el(
                'div',
                {
                  fontFamily: 'Inter',
                  fontSize: 23,
                  lineHeight: 1.35,
                  color: '#A1A1AA',
                },
                summaryText,
              )
            : null,
        ]),

        // Footer
        el(
          'div',
          {
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            borderTop: '1px solid #23262B',
            paddingTop: 20,
            fontFamily: 'JetBrains Mono',
            fontSize: 17,
            color: '#9CA3AF',
          },
          [
            el('span', { color: '#E4E4E7' }, `${formatDisplayDateET(params.editionDate)} (ET) · VIRAL BRIEF`),
            el(
              'span',
              { color: accent },
              params.receiptCount > 0
                ? `${params.receiptCount} KEY POST${params.receiptCount === 1 ? '' : 'S'} ->`
                : 'READ FULL STORY ->',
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
