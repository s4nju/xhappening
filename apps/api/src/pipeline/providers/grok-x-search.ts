import { z } from 'zod';
import { config } from '../../config.js';
import { CATEGORIES } from '../../lib/slug.js';
import {
  canSpendProviderBudget,
  isProviderCircuitOpen,
  PipelineBudgetCapError,
  PipelineConfigError,
  recordProviderFailure,
  recordProviderSuccess,
  recordProviderUsage,
} from '../state.js';
import {
  extractTweetUrls,
  type RawSignal,
  type SignalProvider,
  type SweepProviderContext,
} from './types.js';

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

interface XaiResponsesPayload {
  output_text?: string;
  output?: Array<{
    type?: string;
    content?: Array<{ text?: string }>;
  }>;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    prompt_tokens?: number;
    completion_tokens?: number;
    num_sources_used?: number;
    server_side_tool_usage?: {
      x_search_posts?: number;
      x_search_profiles?: number;
      x_search?: number;
    };
  };
}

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

function estimateXaiCallCost(payload: XaiResponsesPayload): {
  inputTokens: number;
  outputTokens: number;
  itemsBilled: number;
  estimatedCostUsd: number;
} {
  const u = payload.usage ?? {};
  const inputTokens = u.input_tokens ?? u.prompt_tokens ?? 15_000;
  const outputTokens = u.output_tokens ?? u.completion_tokens ?? 1_200;

  const toolUsage = u.server_side_tool_usage;
  const posts =
    toolUsage?.x_search_posts ??
    toolUsage?.x_search ??
    u.num_sources_used ??
    45; // Conservative fallback when xAI omits itemized post count
  const profiles = toolUsage?.x_search_profiles ?? 3;

  const tokenCost = (inputTokens / 1_000_000) * 1.25 + (outputTokens / 1_000_000) * 2.5;
  const toolCost = (posts / 1_000) * 5.0 + (profiles / 1_000) * 10.0;

  return {
    inputTokens,
    outputTokens,
    itemsBilled: posts + profiles,
    estimatedCostUsd: tokenCost + toolCost,
  };
}

export class GrokXSearchProvider implements SignalProvider {
  public readonly name = 'grok_x_search' as const;

  async fetchSignals(
    ctx: SweepProviderContext,
    options?: { emergencyFailover?: boolean; throwOnBudgetCap?: boolean },
  ): Promise<RawSignal[]> {
    if (!config.xaiApiKey) {
      if (ctx.mode === 'grok_audit') {
        throw new PipelineConfigError(
          'XAI_API_KEY is not configured — Grok Blind-Spot Audit is disabled.',
        );
      }
      return [];
    }

    if (await isProviderCircuitOpen('grok_x_search')) {
      console.warn('[pipeline:grok_x_search] Circuit breaker OPEN; skipping call.');
      return [];
    }

    const budget = await canSpendProviderBudget('grok_x_search', {
      usageDate: ctx.editionDate,
      emergency: options?.emergencyFailover,
    });
    if (!budget.allowed) {
      if (options?.throwOnBudgetCap) {
        throw new PipelineBudgetCapError('grok_x_search', budget.spentUsd, budget.capUsd);
      }
      console.warn(
        `[pipeline:grok_x_search] Daily cap reached ($${budget.spentUsd.toFixed(4)} / $${budget.capUsd.toFixed(2)}); skipping.`,
      );
      return [];
    }

    const existingList =
      ctx.todayHeadlines.length > 0
        ? ctx.todayHeadlines
            .slice(0, 35)
            .map((h, i) => `${i + 1}. ${h}`)
            .join('\n')
        : '(none yet today)';

    const prompt = options?.emergencyFailover
      ? `Search live English-language X/Twitter posts from today (${ctx.editionDate}, since ${ctx.since.toISOString()}) across news_politics, pop_culture, tech_ai, creators_drama, sports, business_crypto, and memes_viral.
Identify ONLY up to 5 HIGH-POTENCY viral stories, major controversies, heated public clashes, massive quote-tweet ratios, or surging search-volume moments on X NOT already covered in this list:
${existingList}

SKIP sarcasm, deadpan jokes, parody/satire accounts, ironic shitposts, fake-screenshot gags, and prank posts posing as news (even if viral), as well as routine world-wire updates, standard sports box scores, mundane press releases, minor product updates, spam, crypto shills, private individuals/doxxing, and minors.
Write click-worthy, scroll-stopping, strictly factual headlines (curiosity gap, sharp contrast, or high stakes) that lead with the highest-impact entity or hook in the first 1–3 words (zero fabricated claims). Attribute all claims to their source.
Return STRICT JSON only:
{
  "stories": [
    {
      "title": "Front-loaded, punchy, strictly factual headline (<= 70 chars)",
      "summary": "2-sentence factual, source-attributed summary explaining what happened and why it is sparking debate",
      "category": "news_politics | pop_culture | tech_ai | creators_drama | sports | business_crypto | memes_viral",
      "tweet_urls": ["https://x.com/handle/status/1234567890123456789"],
      "engagement_hint": 25000
    }
  ]
}`
      : `You are running a daily viral blind-spot audit for an English-language X/Twitter chronicle (${ctx.editionDate}).
ALREADY COVERED TODAY (DO NOT REPEAT THESE):
${existingList}

Search live English-language X/Twitter posts from the last 10–12 hours on ${ctx.editionDate} for up to 4 MAJOR breakout controversies, high-search-volume viral moments, quote-tweet ratios, or creator/culture/tech/business clashes that are MISSING from the list above.
SKIP sarcasm, deadpan jokes, parody/satire accounts, ironic shitposts, fake-screenshot gags, and prank posts posing as news (even if viral), as well as routine world news, generic press releases, spam, crypto shills, private individuals/doxxing, and minors.
Write click-worthy, scroll-stopping, strictly factual headlines (curiosity gap, sharp contrast, or high stakes) that lead with the highest-impact entity or hook in the first 1–3 words (zero fabricated claims). Attribute all claims to their source.
Return STRICT JSON only:
{
  "stories": [
    {
      "title": "Front-loaded, punchy, strictly factual headline (<= 70 chars)",
      "summary": "2-sentence factual, source-attributed summary explaining what happened and why it is sparking debate",
      "category": "news_politics | pop_culture | tech_ai | creators_drama | sports | business_crypto | memes_viral",
      "tweet_urls": ["https://x.com/handle/status/1234567890123456789"],
      "engagement_hint": 25000
    }
  ]
}`;

    try {
      const response = await fetch('https://api.x.ai/v1/responses', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.xaiApiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'grok-4.3',
          input: prompt,
          tools: [{ type: 'x_search', from_date: ctx.editionDate }],
          max_turns: 3,
          max_output_tokens: 1500,
          temperature: 0.2,
        }),
        signal: AbortSignal.timeout(75_000),
      });

      if (!response.ok) {
        const errText = (await response.text()).slice(0, 300);
        const msg = `xAI HTTP ${response.status}: ${errText}`;
        await recordProviderFailure('grok_x_search', msg);
        console.error(`[pipeline:grok_x_search] ${msg}`);
        return [];
      }

      const payload = (await response.json()) as XaiResponsesPayload;
      const metrics = estimateXaiCallCost(payload);
      await recordProviderUsage({
        provider: 'grok_x_search',
        usageDate: ctx.editionDate,
        requests: 1,
        itemsBilled: metrics.itemsBilled,
        inputTokens: metrics.inputTokens,
        outputTokens: metrics.outputTokens,
        estimatedCostUsd: metrics.estimatedCostUsd,
      });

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
        await recordProviderFailure('grok_x_search', 'Schema mismatch in Grok response');
        console.warn('[pipeline:grok_x_search] Schema mismatch on blind-spot audit');
        return [];
      }

      await recordProviderSuccess('grok_x_search');

      const signals: RawSignal[] = [];
      for (const [idx, item] of parsed.data.stories.entries()) {
        const urls = extractTweetUrls([...item.tweet_urls, item.summary].join(' '));
        signals.push({
          provider: 'grok_x_search',
          platformFamily: 'x',
          externalId: `grok-audit-${Date.now()}-${idx}`,
          categoryHint: item.category ?? 'memes_viral',
          title: item.title,
          summary: item.summary,
          url: urls[0] ?? 'https://x.com/explore',
          candidateTweetUrls: urls,
          engagementMetric: item.engagement_hint,
          detectedAt: new Date().toISOString(),
        });
      }

      return signals;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await recordProviderFailure('grok_x_search', msg);
      console.error('[pipeline:grok_x_search] Request error:', err);
      return [];
    }
  }
}
