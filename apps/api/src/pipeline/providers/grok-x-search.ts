import { z } from 'zod';
import { config } from '../../config.js';
import { CATEGORIES, type Category } from '../../lib/slug.js';
import { extractTweetUrls, type RawSignal, type SignalProvider } from './types.js';

const GrokSignalItemSchema = z.object({
  title: z.string().min(5),
  summary: z.string().min(10),
  category: z.enum(CATEGORIES).optional(),
  tweet_urls: z.array(z.string()).default([]),
  engagement_hint: z.number().optional(),
});

const GrokResponseArraySchema = z.object({
  stories: z.array(GrokSignalItemSchema).default([]),
});

const BEAT_BATCHES: Array<{ name: string; beats: Category[] }> = [
  {
    name: 'news-tech-business',
    beats: ['news_politics', 'tech_ai', 'business_crypto'],
  },
  {
    name: 'culture-creators-sports-memes',
    beats: ['pop_culture', 'creators_drama', 'sports', 'memes_viral'],
  },
];

function extractJsonBlock(raw: string): string {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) return fenced[1].trim();
  const firstBrace = raw.indexOf('{');
  const lastBrace = raw.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return raw.slice(firstBrace, lastBrace + 1);
  }
  return raw.trim();
}

export class GrokXSearchProvider implements SignalProvider {
  public readonly name = 'grok_x_search' as const;

  async fetchSignals(since: Date): Promise<RawSignal[]> {
    if (!config.xaiApiKey) {
      console.log(
        '[pipeline:grok_x_search] XAI_API_KEY unset; returning mock dev X-native signal for local testing.',
      );
      return [
        {
          provider: 'grok_x_search',
          externalId: `mock-grok-${since.toISOString().slice(0, 13)}`,
          categoryHint: 'tech_ai',
          title: 'Open-Source Browser Engine Benchmarks Spark Developer Debate on X',
          summary:
            'Developers on X shared side-by-side memory benchmarks showing a newly released Rust browser engine using 60% less RAM on tab-heavy workloads.',
          url: 'https://x.com/search?q=rust+browser+benchmarks',
          candidateTweetUrls: ['https://x.com/perf_wire/status/1863301001234'],
          engagementMetric: 14500,
          detectedAt: new Date().toISOString(),
        },
      ];
    }

    const signals: RawSignal[] = [];
    const sinceIso = since.toISOString();

    for (const batch of BEAT_BATCHES) {
      try {
        const prompt = `Search live English-language X/Twitter posts from the last 4 to 6 hours (since ${sinceIso}) across these beats: ${batch.beats.join(', ')}.
Identify up to 5 major viral stories, controversies, memes, ratio waves, or breaking moments actually trending on X right now.
Exclude spam, crypto shills, private individuals/doxxing, and minors.
Return STRICT JSON only matching:
{
  "stories": [
    {
      "title": "concise factual title",
      "summary": "2-sentence neutral explanation with attribution",
      "category": "${batch.beats[0]}",
      "tweet_urls": ["https://x.com/handle/status/1234567890123456789"],
      "engagement_hint": 25000
    }
  ]
}`;

        const response = await fetch('https://api.x.ai/v1/responses', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${config.xaiApiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: 'grok-3-mini',
            input: prompt,
            tools: [{ type: 'x_search' }],
            temperature: 0.2,
          }),
          signal: AbortSignal.timeout(30_000),
        });

        if (!response.ok) {
          console.error(
            `[pipeline:grok_x_search] Batch ${batch.name} failed (${response.status}): ${await response.text()}`,
          );
          continue;
        }

        const payload = (await response.json()) as {
          output_text?: string;
          output?: Array<{ content?: Array<{ text?: string }> }>;
        };
        const text =
          payload.output_text ??
          payload.output
            ?.flatMap((o) => o.content ?? [])
            .map((c) => c.text ?? '')
            .join('\n') ??
          '';

        const parsedJson = JSON.parse(extractJsonBlock(text)) as unknown;
        const parsed = GrokResponseArraySchema.safeParse(parsedJson);
        if (!parsed.success) {
          console.warn(`[pipeline:grok_x_search] Schema mismatch on batch ${batch.name}`);
          continue;
        }

        for (const [idx, item] of parsed.data.stories.entries()) {
          const urls = extractTweetUrls(
            [...item.tweet_urls, item.summary].join(' '),
          );
          signals.push({
            provider: 'grok_x_search',
            externalId: `grok-${batch.name}-${Date.now()}-${idx}`,
            categoryHint: item.category ?? batch.beats[0],
            title: item.title,
            summary: item.summary,
            url: urls[0] ?? 'https://x.com/explore',
            candidateTweetUrls: urls,
            engagementMetric: item.engagement_hint,
            detectedAt: new Date().toISOString(),
          });
        }
      } catch (err) {
        console.error(`[pipeline:grok_x_search] Error in batch ${batch.name}:`, err);
      }
    }

    return signals;
  }
}
