import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { dedupAndRankSignals } from '../drafter.js';
import { formatPriorRevisionsForPrompt } from '../editorial/chief-editor.js';
import {
  curateReceiptsFromDossier,
  passesEditorialAutopilotLocks,
  shouldUseCombinedVerifyAndEdit,
} from '../editorial/desk-runner.js';
import { buildCompactDossierSummaryForDb } from '../editorial/dossier-compiler.js';
import {
  editorialConfig,
  isEligibleAttachedReceipt,
  parseReasoningEffort,
  parseWebSearchProvider,
} from '../editorial/editorial-config.js';
import { runDeterministicAudit } from '../editorial/fact-checker.js';
import { computeClusterPotencyScore } from '../editorial/triage-clusterer.js';
import type { DeskRunResult, EditorialDraftOutput, EvidenceDossier } from '../editorial/types.js';
import { searchWebNewsWithFallback } from '../editorial/web-search.js';
import { isDuplicateCluster, passesAutopilotSafetyGates } from '../orchestrator.js';
import { parseApproxTraffic, parseFeedItems } from '../providers/trends-rss.js';
import { extractTweetUrls, parseTweetUrl, type RawSignal } from '../providers/types.js';
import { normalizeTimeEt } from '../state.js';
import { isAllowedTweetMediaUrl, mirrorReceiptMediaToR2 } from '../x-hydrator.js';
import { sortEventsForWire } from '../../services/queries.js';

describe('Tweet URL parsing & extraction', () => {
  it('parses standard, /i/status/, and /i/web/status/ URLs cleanly', () => {
    assert.deepEqual(parseTweetUrl('https://x.com/PopBase/status/1863241001001'), {
      handle: '@PopBase',
      id: '1863241001001',
    });
    assert.deepEqual(parseTweetUrl('https://twitter.com/i/status/1863241001002'), {
      handle: null,
      id: '1863241001002',
    });
    assert.deepEqual(parseTweetUrl('https://x.com/i/web/status/1863241001003'), {
      handle: null,
      id: '1863241001003',
    });
    assert.equal(parseTweetUrl('https://example.com/status/1234567890'), null);
  });

  it('extracts and deduplicates /i/web/status/ and standard URLs without dropping unknown handles', () => {
    const text =
      'Check https://x.com/i/web/status/1863241001003 and https://twitter.com/alice/status/1863241001004 and dup https://x.com/ALICE/status/1863241001004';
    const urls = extractTweetUrls(text);
    assert.deepEqual(urls, [
      'https://x.com/i/status/1863241001003',
      'https://x.com/alice/status/1863241001004',
    ]);
  });
});

describe('Platform-family Autopilot safety gate', () => {
  it('rejects two X-only providers as insufficient corroboration', () => {
    assert.equal(
      passesAutopilotSafetyGates({
        sourceCount: 2,
        signalProviders: ['twitterapi_io', 'grok_x_search'],
        hasPersonalAllegation: false,
        confidenceScore: 0.92,
        category: 'tech_ai',
      }),
      false,
    );
  });

  it('allows X + independent off-X platform family on safe categories', () => {
    assert.equal(
      passesAutopilotSafetyGates({
        sourceCount: 2,
        signalProviders: ['twitterapi_io', 'google_trends'],
        hasPersonalAllegation: false,
        confidenceScore: 0.9,
        category: 'tech_ai',
      }),
      true,
    );
  });

  it('blocks personal allegations regardless of corroboration', () => {
    assert.equal(
      passesAutopilotSafetyGates({
        sourceCount: 3,
        signalProviders: ['twitterapi_io', 'reddit', 'rss'],
        hasPersonalAllegation: true,
        confidenceScore: 0.95,
        category: 'tech_ai',
      }),
      false,
    );
  });
});

describe('Post-LLM deterministic deduplication', () => {
  it('suppresses clusters with >=50% tweetId overlap against today candidates', () => {
    const res = isDuplicateCluster({
      clusterHash: 'new-hash',
      suggestedAction: 'new_event',
      headline: 'Completely Different Wording About Engine',
      tweetIds: ['1111111111', '2222222222'],
      existingHashes: new Set(['old-hash']),
      existingTweetIds: new Set(['1111111111']),
      existingHeadlines: ['Unrelated headline'],
    });
    assert.equal(res.duplicate, true);
    assert.equal(res.reason, 'tweet_id_overlap');
  });

  it('suppresses clusters with >0.65 headline Jaccard similarity', () => {
    const res = isDuplicateCluster({
      clusterHash: 'new-hash-2',
      suggestedAction: 'new_event',
      headline: 'OpenAI Announces Major GPT Pricing Update For Developers',
      tweetIds: ['9999999999'],
      existingHashes: new Set(),
      existingTweetIds: new Set(),
      existingHeadlines: ['OpenAI Announces Major GPT Pricing Update'],
    });
    assert.equal(res.duplicate, true);
    assert.equal(res.reason, 'headline_similarity');
  });

  it('allows append_update even when referencing existing tweet IDs/headlines', () => {
    const res = isDuplicateCluster({
      clusterHash: 'update-hash',
      suggestedAction: 'append_update',
      headline: 'OpenAI Announces Major GPT Pricing Update',
      tweetIds: ['1111111111'],
      existingHashes: new Set(),
      existingTweetIds: new Set(['1111111111']),
      existingHeadlines: ['OpenAI Announces Major GPT Pricing Update'],
    });
    assert.equal(res.duplicate, false);
  });
});

describe('SSRF-safe tweet media mirroring', () => {
  it('allows only https pbs.twimg.com and ton.twimg.com hosts', async () => {
    assert.equal(isAllowedTweetMediaUrl('https://pbs.twimg.com/media/abc123.jpg'), true);
    assert.equal(isAllowedTweetMediaUrl('https://ton.twimg.com/i/media/abc.png'), true);
    assert.equal(isAllowedTweetMediaUrl('http://pbs.twimg.com/media/abc.jpg'), false);
    assert.equal(isAllowedTweetMediaUrl('https://169.254.169.254/latest/meta-data/'), false);
    assert.equal(isAllowedTweetMediaUrl('https://evil.com/pbs.twimg.com/pic.jpg'), false);

    const blocked = await mirrorReceiptMediaToR2('12345', 'https://127.0.0.1:8787/secret');
    assert.equal(blocked, null);
  });
});

describe('RSS 2.0 + Atom parser, signal ranking & ET time validation', () => {
  it('parses both RSS 2.0 <item> and Atom <entry> XML feeds', () => {
    const atomXml = `<?xml version="1.0" encoding="utf-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <entry>
          <title>Atom Story Headline</title>
          <link rel="alternate" href="https://www.theverge.com/2026/12/3/atom-story"/>
          <summary><![CDATA[<p>Summary text &amp; details</p>]]></summary>
          <published>2026-12-03T12:00:00Z</published>
        </entry>
      </feed>`;
    const parsed = parseFeedItems(atomXml);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0]?.title, 'Atom Story Headline');
    assert.equal(parsed[0]?.link, 'https://www.theverge.com/2026/12/3/atom-story');
    assert.equal(parsed[0]?.description, 'Summary text & details');
  });

  it('ranks cross-platform corroborated signals above single-platform noise and deduplicates by tweetId', () => {
    const signals: RawSignal[] = [
      {
        provider: 'twitterapi_io',
        platformFamily: 'x',
        externalId: 'tio-1',
        title: '@user1: Random low engagement chat',
        summary: 'Random chat about coffee',
        url: 'https://x.com/user1/status/1000000001',
        candidateTweetUrls: ['https://x.com/user1/status/1000000001'],
        engagementMetric: 100,
        detectedAt: new Date().toISOString(),
      },
      {
        provider: 'twitterapi_io',
        platformFamily: 'x',
        externalId: 'tio-2',
        title: '@popbase: Starfield DLC Shadow Dropped Today',
        summary: 'Starfield DLC shadow dropped across consoles and PC',
        url: 'https://x.com/popbase/status/1000000002',
        candidateTweetUrls: ['https://x.com/popbase/status/1000000002'],
        engagementMetric: 12000,
        detectedAt: new Date().toISOString(),
      },
      {
        provider: 'socialdata',
        platformFamily: 'x',
        externalId: 'sd-2-dup',
        title: '@popbase: Starfield DLC Shadow Dropped Today (dup)',
        summary: 'Duplicate tweet ID should be removed',
        url: 'https://twitter.com/popbase/status/1000000002',
        candidateTweetUrls: ['https://twitter.com/popbase/status/1000000002'],
        engagementMetric: 12000,
        detectedAt: new Date().toISOString(),
      },
      {
        provider: 'google_trends',
        platformFamily: 'google_trends',
        externalId: 'gt-1',
        title: 'Google Trends US: Starfield DLC Shadow Dropped',
        summary: 'Starfield DLC shadow dropped',
        url: 'https://trends.google.com/trending?geo=US',
        candidateTweetUrls: [],
        detectedAt: new Date().toISOString(),
      },
    ];

    const ranked = dedupAndRankSignals(signals, 10);
    assert.equal(ranked.length, 3);
    assert.equal(ranked[0]?.externalId, 'tio-2');
  });

  it('validates HH:MM ET times cleanly', () => {
    assert.equal(normalizeTimeEt('18:30'), '18:30');
    assert.equal(normalizeTimeEt('07:05'), '07:05');
    assert.equal(normalizeTimeEt('25:99', '18:30'), '18:30');
    assert.equal(normalizeTimeEt(null, '19:00'), '19:00');
  });
});

describe('Editorial web news search (Octen AI primary + TinyFish fallback)', () => {
  it('resolves web search provider with Octen primary and TinyFish fallback', () => {
    assert.equal(parseWebSearchProvider('octen', {}), 'octen');
    assert.equal(parseWebSearchProvider('tinyfish', {}), 'tinyfish');
    assert.equal(parseWebSearchProvider('google_news_rss', {}), 'google_news_rss');
    assert.equal(parseWebSearchProvider(undefined, { OCTEN_API_KEY: 'oct-key' }), 'octen');
    assert.equal(parseWebSearchProvider(undefined, { TINYFISH_API_KEY: 'tf-key' }), 'tinyfish');
    assert.equal(parseWebSearchProvider(undefined, {}), 'google_news_rss');
    // Legacy provider names fall through to key-based detection
    assert.equal(parseWebSearchProvider('brave', { OCTEN_API_KEY: 'oct-key' }), 'octen');
    assert.equal(parseWebSearchProvider('tavily', { TINYFISH_API_KEY: 'tf-key' }), 'tinyfish');
  });

  it('uses Octen AI News Search as primary when configured and within budget', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const recordedUsage: Array<{ estimatedCostUsd: number; itemsBilled: number }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init });
      return new Response(
        JSON.stringify({
          code: 0,
          msg: 'success',
          data: {
            results: [
              {
                title: 'Reuters: Major AI Model Release',
                url: 'https://www.reuters.com/tech/major-ai-model-release',
                highlight: 'The company announced the release on Tuesday morning.',
                time_published: '2026-12-03T10:00:00Z',
              },
            ],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const results = await searchWebNewsWithFallback('major ai model release', '2026-12-03', {
      fetchImpl: mockFetch,
      webSearchConfig: {
        provider: 'octen',
        octenApiKey: 'octen-test-key',
        tinyfishApiKey: 'tinyfish-test-key',
        octenCostPerQueryUsd: 0.003,
        tinyfishCostPerQueryUsd: 0,
      },
      canSpendBudget: async () => ({ allowed: true }),
      recordUsage: async (u) => {
        recordedUsage.push({
          estimatedCostUsd: u.estimatedCostUsd,
          itemsBilled: u.itemsBilled,
        });
      },
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url, 'https://api.octen.ai/news-search');
    assert.equal(calls[0]?.init?.method, 'POST');
    assert.equal((calls[0]?.init?.headers as Record<string, string>)['x-api-key'], 'octen-test-key');
    const parsedBody = JSON.parse(String(calls[0]?.init?.body)) as Record<string, unknown>;
    assert.equal(parsedBody.query, 'major ai model release');
    assert.equal(parsedBody.count, 5);
    assert.equal(parsedBody.time_range, 'week');

    assert.deepEqual(recordedUsage, [{ estimatedCostUsd: 0.003, itemsBilled: 1 }]);
    assert.equal(results.length, 1);
    assert.equal(results[0]?.url, 'https://www.reuters.com/tech/major-ai-model-release');
    assert.equal(results[0]?.publishedAt, '2026-12-03T10:00:00Z');
    assert.equal(results[0]?.metadataOnly, false);
  });

  it('falls back to TinyFish Search when Octen AI fails or returns an error code', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const recordedUsage: Array<{ estimatedCostUsd: number; itemsBilled: number }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.startsWith('https://api.octen.ai/')) {
        return new Response(JSON.stringify({ code: 429, msg: 'Rate limited' }), { status: 429 });
      }
      if (url.startsWith('https://api.search.tinyfish.ai')) {
        return new Response(
          JSON.stringify({
            query: 'major ai model release',
            results: [
              {
                position: 1,
                site_name: 'apnews.com',
                title: 'AP: Major AI Model Release Confirmed',
                snippet: 'Officials confirmed details of the release.',
                url: 'https://apnews.com/article/major-ai-model-release',
                date: '2026-12-03',
                publisher: 'Associated Press',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const results = await searchWebNewsWithFallback('major ai model release', '2026-12-03', {
      fetchImpl: mockFetch,
      webSearchConfig: {
        provider: 'octen',
        octenApiKey: 'octen-test-key',
        tinyfishApiKey: 'tinyfish-test-key',
        octenCostPerQueryUsd: 0.003,
        tinyfishCostPerQueryUsd: 0,
      },
      canSpendBudget: async () => ({ allowed: true }),
      recordUsage: async (u) => {
        recordedUsage.push({
          estimatedCostUsd: u.estimatedCostUsd,
          itemsBilled: u.itemsBilled,
        });
      },
    });

    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.url, 'https://api.octen.ai/news-search');
    assert.ok(calls[1]?.url.startsWith('https://api.search.tinyfish.ai?'));
    const tfUrl = new URL(calls[1]!.url);
    assert.equal(tfUrl.searchParams.get('query'), 'major ai model release');
    assert.equal(tfUrl.searchParams.get('domain_type'), 'news');
    assert.equal(tfUrl.searchParams.get('recency_minutes'), '10080');
    assert.equal(
      (calls[1]?.init?.headers as Record<string, string>)['X-API-Key'],
      'tinyfish-test-key',
    );

    assert.deepEqual(recordedUsage, [{ estimatedCostUsd: 0, itemsBilled: 0 }]);
    assert.equal(results.length, 1);
    assert.equal(results[0]?.url, 'https://apnews.com/article/major-ai-model-release');
    assert.equal(results[0]?.publishedAt, '2026-12-03');
    assert.equal(results[0]?.metadataOnly, false);
  });

  it('falls back to free TinyFish Search when Octen daily budget cap is reached', async () => {
    const calledUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      calledUrls.push(url);
      return new Response(
        JSON.stringify({
          results: [
            {
              title: 'TechCrunch: Startup Funding Update',
              snippet: 'The startup closed a Series B round.',
              url: 'https://techcrunch.com/2026/12/03/startup-funding',
              date: '2026-12-03',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const results = await searchWebNewsWithFallback('startup funding update', '2026-12-03', {
      fetchImpl: mockFetch,
      webSearchConfig: {
        provider: 'octen',
        octenApiKey: 'octen-test-key',
        tinyfishApiKey: 'tinyfish-test-key',
        octenCostPerQueryUsd: 0.003,
        tinyfishCostPerQueryUsd: 0,
      },
      canSpendBudget: async () => ({ allowed: false }),
      recordUsage: async () => {},
    });

    assert.equal(calledUrls.length, 1);
    assert.ok(calledUrls[0]?.startsWith('https://api.search.tinyfish.ai?'));
    assert.equal(results.length, 1);
    assert.equal(results[0]?.url, 'https://techcrunch.com/2026/12/03/startup-funding');
  });

  it('degrades to Google News RSS metadataOnly fallback if both Octen and TinyFish fail', async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.startsWith('https://api.octen.ai/') || url.startsWith('https://api.search.tinyfish.ai')) {
        return new Response('Service Unavailable', { status: 503 });
      }
      return new Response(
        `<?xml version="1.0" encoding="UTF-8"?>
        <rss version="2.0"><channel>
          <item>
            <title>Fallback RSS Headline</title>
            <link>https://news.google.com/rss/articles/abc</link>
            <description>Brief RSS snippet</description>
            <pubDate>Thu, 03 Dec 2026 10:00:00 GMT</pubDate>
          </item>
        </channel></rss>`,
        { status: 200, headers: { 'Content-Type': 'application/xml' } },
      );
    };

    const results = await searchWebNewsWithFallback('fallback rss test', '2026-12-03', {
      fetchImpl: mockFetch,
      webSearchConfig: {
        provider: 'octen',
        octenApiKey: 'octen-test-key',
        tinyfishApiKey: 'tinyfish-test-key',
        octenCostPerQueryUsd: 0.003,
        tinyfishCostPerQueryUsd: 0,
      },
      canSpendBudget: async () => ({ allowed: true }),
      recordUsage: async () => {},
    });

    assert.equal(results.length, 1);
    assert.equal(results[0]?.title, 'Fallback RSS Headline');
    assert.equal(results[0]?.metadataOnly, true);
  });
});

describe('Viral discovery, potency gating, front-loaded headlines & heat ranking', () => {
  it('parses Google Trends <ht:approx_traffic> and embedded news items cleanly', () => {
    assert.equal(parseApproxTraffic('500K+'), 500_000);
    assert.equal(parseApproxTraffic('2M+'), 2_000_000);
    assert.equal(parseApproxTraffic('50,000+'), 50_000);
    assert.equal(parseApproxTraffic('invalid'), undefined);

    const trendsXml = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:ht="https://trends.google.com/trending/rss">
        <channel>
          <item>
            <title>OpenAI Voice Lawsuit</title>
            <ht:approx_traffic>500K+</ht:approx_traffic>
            <link>https://trends.google.com/trending?geo=US</link>
            <ht:news_item>
              <ht:news_item_title>OpenAI faces new voice licensing lawsuit</ht:news_item_title>
              <ht:news_item_url>https://example.com/openai-lawsuit</ht:news_item_url>
            </ht:news_item>
          </item>
        </channel>
      </rss>`;
    const items = parseFeedItems(trendsXml);
    assert.equal(items.length, 1);
    assert.equal(items[0]?.approxTraffic, 500_000);
    assert.equal(items[0]?.newsItemUrl, 'https://example.com/openai-lawsuit');
    assert.equal(items[0]?.newsItemTitle, 'OpenAI faces new voice licensing lawsuit');
  });

  it('ranks controversial high-velocity X & high-traffic Trends above corroboration-only RSS', () => {
    const signals: RawSignal[] = [
      {
        provider: 'rss',
        platformFamily: 'rss',
        externalId: 'rss-routine-1',
        title: 'Routine Municipal Budget Meeting Concludes Without Changes',
        summary: '[World Wire] Officials held a scheduled quarterly budget review.',
        url: 'https://example.com/routine-budget',
        candidateTweetUrls: [],
        isCorroborationOnly: true,
        detectedAt: new Date().toISOString(),
      },
      {
        provider: 'twitterapi_io',
        platformFamily: 'x',
        externalId: 'tio-viral-ratio',
        title: '@techceo: We are adding ads to paid pro accounts starting Monday',
        summary: 'Huge ratio on X over surprise paid tier ads',
        url: 'https://x.com/techceo/status/2000000001',
        candidateTweetUrls: ['https://x.com/techceo/status/2000000001'],
        engagementMetric: 85_000,
        replyToLikeRatio: 0.65,
        engagementVelocity: 35_000,
        detectedAt: new Date().toISOString(),
      },
      {
        provider: 'google_trends',
        platformFamily: 'google_trends',
        externalId: 'gt-surge-1',
        title: 'Google Trends US (500K+): TechCEO Subscription Backlash',
        summary: '[Search spike 500K+] Massive search surge over subscription backlash',
        url: 'https://trends.google.com/trending?geo=US',
        candidateTweetUrls: [],
        engagementMetric: 500_000,
        searchTrafficVolume: 500_000,
        detectedAt: new Date().toISOString(),
      },
    ];

    const ranked = dedupAndRankSignals(signals, 10);
    assert.equal(ranked[2]?.externalId, 'rss-routine-1');
    assert.ok(ranked[0]?.externalId === 'tio-viral-ratio' || ranked[0]?.externalId === 'gt-surge-1');
  });

  it('computes composite cluster potency score separating viral surges from routine updates', () => {
    const hotScore = computeClusterPotencyScore({
      newsworthinessScore: 0.85,
      viralityScore: 0.9,
      controversyScore: 0.85,
      searchDemandScore: 0.88,
      sourceCount: 2,
      hasGoogleTrendsMatch: true,
    });
    const lukewarmScore = computeClusterPotencyScore({
      newsworthinessScore: 0.55,
      viralityScore: 0.3,
      controversyScore: 0.2,
      searchDemandScore: 0.25,
      sourceCount: 1,
      hasGoogleTrendsMatch: false,
    });
    assert.ok(hotScore >= 0.85);
    assert.ok(lukewarmScore < 0.5);
  });

  it('flags weak headline openers & overly long titles in deterministic audit while passing front-loaded factual titles', () => {
    const dossier: EvidenceDossier = {
      nonce: 'abc123',
      editionDate: '2026-12-10',
      tweets: [
        {
          id: 'E1',
          receipt: {
            platform: 'x',
            external_post_id: '3000000001',
            conversation_id: '3000000001',
            author_handle: '@acmecorp',
            author_name: 'Acme Corp',
            content_snapshot: 'Starting Monday we are cancelling free API access for all third-party apps.',
            quoted_handle: null,
            quoted_snapshot: null,
            media_url: null,
            source_url: 'https://x.com/acmecorp/status/3000000001',
            engagement_snapshot: { likes: 12000, reposts: 4500, replies: 9800 },
            is_deleted: false,
            posted_at: '2026-12-10T14:00:00.000Z',
          },
          inReplyToStatusId: null,
          conversationId: '3000000001',
          expandedUrls: [],
          mediaTypes: [],
          photoUrls: [],
          hasVideo: false,
          lang: 'en',
          authorBio: 'Official Acme Corp account',
          authorFollowers: 500000,
          authorVerifiedType: 'gold',
          authorCreatedAt: '2015-01-01T00:00:00.000Z',
          parodyOrSatire: false,
          parodyReason: null,
        },
      ],
      webArticles: [],
      historical: [],
      discoveryLeads: [],
      observedFetchableUrls: new Set(),
    };

    const continuity = {
      action: 'net_new_standalone' as const,
      matched_event_id: null,
      matched_story_arc_id: null,
      related_prior_event_ids: [],
      related_event_ids: [],
      proposed_arc_title: null,
      proposed_arc_summary: null,
      prior_event_ids_to_backlink: [],
      continuity_confidence: 1,
      continuity_rationale: 'Standalone',
    };

    const weakDraft: EditorialDraftOutput = {
      headline:
        'Users on X react to a new announcement from a major software company about changing its API pricing tiers starting next week',
      headline_candidates: [],
      slug_suggestion: 'users-react-api',
      category: 'tech_ai',
      verification_status: 'confirmed_news',
      heat_tier: 'blowing_up',
      tldr_bullets: [
        'Acme Corp cancelled free API access for third-party apps.',
        'Developers flooded replies criticizing the short notice.',
      ],
      background_context: null,
      origin_summary:
        'On Dec. 10, @acmecorp announced it is cancelling free API access for third-party apps starting Monday.',
      discourse_summary: 'Developers criticized the move while @acmecorp did not issue a follow-up.',
      update_summary: null,
      selected_receipt_ids: ['E1'],
      entities: [
        {
          name: 'Acme Corp',
          x_handle: '@acmecorp',
          entity_type: 'brand',
          role: 'primary',
          short_bio_suggestion: null,
        },
      ],
      claim_ledger: [],
      safety_assessment: {
        has_personal_allegation: false,
        involves_minor: false,
        involves_private_individual: false,
        defamation_risk_level: 'none',
        rationale: 'Corporate policy announcement.',
      },
    };

    const weakAudit = runDeterministicAudit({ draft: weakDraft, dossier, continuity });
    assert.ok(weakAudit.warnings.some((w) => w.includes('exceeds 78 chars')));
    assert.ok(weakAudit.warnings.some((w) => w.includes('weak/filler phrase')));
    assert.ok(weakAudit.warnings.some((w) => w.includes('buries the primary entity')));

    const strongDraft: EditorialDraftOutput = {
      ...weakDraft,
      headline: 'Acme Corp cancels free API access for third-party apps',
    };
    const strongAudit = runDeterministicAudit({ draft: strongDraft, dossier, continuity });
    assert.equal(
      strongAudit.warnings.some(
        (w) => w.includes('exceeds 78 chars') || w.includes('weak/filler') || w.includes('buries'),
      ),
      false,
    );
  });

  it('sorts wire events by pinOrder first, then heat-weighted recency', () => {
    const base = Date.parse('2026-12-10T15:00:00.000Z');
    const sorted = sortEventsForWire([
      {
        id: 'simmering-newest',
        pinOrder: null,
        heatTier: 'simmering',
        publishedAt: new Date(base + 30 * 60 * 1000),
        createdAt: new Date(base + 30 * 60 * 1000),
      },
      {
        id: 'all-timer-earlier',
        pinOrder: null,
        heatTier: 'all_timer',
        publishedAt: new Date(base),
        createdAt: new Date(base),
      },
      {
        id: 'pinned-first',
        pinOrder: 1,
        heatTier: 'trending',
        publishedAt: new Date(base - 60 * 60 * 1000),
        createdAt: new Date(base - 60 * 60 * 1000),
      },
    ]);

    assert.deepEqual(
      sorted.map((item) => item.id),
      ['pinned-first', 'all-timer-earlier', 'simmering-newest'],
    );
  });
});

describe('Attached tweet eligibility threshold (>=100k views or >=10k views with >=5% likes:views)', () => {
  const makeTweet = (
    id: string,
    views?: number,
    likes?: number,
    platform: 'x' | 'article' = 'x',
  ) => ({
    id,
    receipt: {
      platform,
      external_post_id: id,
      author_handle: '@tester',
      author_name: 'Tester',
      content_snapshot: `Post ${id}`,
      source_url: `https://x.com/tester/status/${id}`,
      engagement_snapshot: {
        ...(views === undefined ? {} : { views }),
        ...(likes === undefined ? {} : { likes }),
      },
    },
    inReplyToStatusId: null,
    conversationId: null,
    lang: 'en',
    mediaTypes: [],
    photoUrls: [],
    hasVideo: false,
    expandedUrls: [],
    authorFollowers: 1000,
    authorBio: null,
    authorVerifiedType: null,
    authorCreatedAt: null,
    parodyOrSatire: false,
    parodyReason: null,
    imageOcrNote: null,
  });

  const baseDraft: EditorialDraftOutput = {
    headline: 'Acme Corp updates API pricing',
    headline_candidates: [],
    slug_suggestion: 'acme-corp-updates-api-pricing',
    category: 'tech_ai',
    verification_status: 'confirmed_news',
    heat_tier: 'trending',
    tldr_bullets: ['Acme Corp updated API pricing.', 'Developers reacted on X.'],
    background_context: null,
    origin_summary: 'Acme Corp announced new API pricing tiers on X.',
    discourse_summary: 'Developers debated the changes across X.',
    update_summary: null,
    selected_receipt_ids: [],
    entities: [],
    claim_ledger: [],
    safety_assessment: {
      has_personal_allegation: false,
      involves_minor: false,
      involves_private_individual: false,
      defamation_risk_level: 'none',
      rationale: 'Routine product news.',
    },
  };

  it('allows X tweets with >=100k views OR (>=10k views and >=5% likes:views), and allows non-X receipts', () => {
    // Missing or under 10k views (even with high like ratio)
    assert.equal(isEligibleAttachedReceipt({ platform: 'x', engagement_snapshot: {} }), false);
    assert.equal(isEligibleAttachedReceipt({ platform: 'x', engagement_snapshot: { views: 0, likes: 0 } }), false);
    assert.equal(
      isEligibleAttachedReceipt({ platform: 'x', engagement_snapshot: { views: 9_999, likes: 5_000 } }),
      false,
    );

    // 10k..99,999 views with missing or <5% likes:views ratio
    assert.equal(isEligibleAttachedReceipt({ platform: 'x', engagement_snapshot: { views: 10_000 } }), false);
    assert.equal(
      isEligibleAttachedReceipt({ platform: 'x', engagement_snapshot: { views: 10_000, likes: 499 } }),
      false,
    );
    assert.equal(
      isEligibleAttachedReceipt({ platform: 'x', engagement_snapshot: { views: 50_000, likes: 2_499 } }),
      false,
    );
    assert.equal(
      isEligibleAttachedReceipt({ platform: 'x', engagement_snapshot: { views: 99_999, likes: 4_999 } }),
      false,
    );

    // 10k..99,999 views with >=5% likes:views ratio
    assert.equal(
      isEligibleAttachedReceipt({ platform: 'x', engagement_snapshot: { views: 10_000, likes: 500 } }),
      true,
    );
    assert.equal(
      isEligibleAttachedReceipt({ platform: 'x', engagement_snapshot: { views: 25_000, likes: 1_500 } }),
      true,
    );
    assert.equal(
      isEligibleAttachedReceipt({ platform: 'x', engagement_snapshot: { views: 99_999, likes: 5_000 } }),
      true,
    );

    // >=100k views (unconditional regardless of likes)
    assert.equal(isEligibleAttachedReceipt({ platform: 'x', engagement_snapshot: { views: 100_000 } }), true);
    assert.equal(
      isEligibleAttachedReceipt({ platform: 'x', engagement_snapshot: { views: 100_000, likes: 0 } }),
      true,
    );
    assert.equal(
      isEligibleAttachedReceipt({ platform: 'x', engagement_snapshot: { views: 250_000, likes: 100 } }),
      true,
    );

    // Non-X receipts are unaffected
    assert.equal(isEligibleAttachedReceipt({ platform: 'article', engagement_snapshot: { views: 0 } }), true);
    assert.equal(isEligibleAttachedReceipt({ platform: 'reddit', engagement_snapshot: {} }), true);
  });

  it('curateReceiptsFromDossier keeps >=100k views and >=10k + >=5% ratio tweets, stripping ineligible ones', () => {
    const dossier: EvidenceDossier = {
      nonce: 'abc123',
      editionDate: '2026-12-11',
      tweets: [
        makeTweet('E1', 25_000, 1_250), // eligible: >=10k and exactly 5% likes:views
        makeTweet('E2', 99_999, 1_000), // ineligible: <100k and ~1% ratio
        makeTweet('E3', 100_000, 200), // eligible: >=100k views
        makeTweet('E4', undefined, 5_000), // ineligible: missing views
        makeTweet('E5', 9_000, 900), // ineligible: <10k views despite 10% ratio
        makeTweet('E6', 500_000), // eligible: >=100k views without likes
      ],
      webArticles: [],
      historical: [],
      discoveryLeads: [],
      observedFetchableUrls: new Set(),
    };

    const selectedMixed = curateReceiptsFromDossier(
      { ...baseDraft, selected_receipt_ids: ['E1', 'E2', 'E3', 'E5', 'E6'] },
      dossier,
    );
    assert.deepEqual(
      selectedMixed.map((r) => r.external_post_id),
      ['E1', 'E3', 'E6'],
    );

    const selectedAllLow = curateReceiptsFromDossier(
      { ...baseDraft, selected_receipt_ids: ['E2', 'E4', 'E5'] },
      dossier,
    );
    assert.deepEqual(
      selectedAllLow.map((r) => r.external_post_id),
      ['E1', 'E3', 'E6'],
    );

    const noEligibleDossier: EvidenceDossier = {
      ...dossier,
      tweets: [makeTweet('E1', 50_000, 1_000), makeTweet('E2', 8_000, 800)],
    };
    assert.deepEqual(
      curateReceiptsFromDossier({ ...baseDraft, selected_receipt_ids: ['E1', 'E2'] }, noEligibleDossier),
      [],
    );
  });
});

describe('Editorial Autopilot score thresholds (90+ articles, 80+ updates)', () => {
  const makeDeskResult = (overrides: Partial<DeskRunResult> = {}): DeskRunResult => ({
    editorialRunId: '00000000-0000-0000-0000-000000000001',
    clusterHash: 'cluster-hash-1',
    status: 'passed',
    qualityTier: 'chief_editor',
    editorScore: 90,
    revisionCount: 0,
    suggestedAction: 'new_event',
    matchedEventId: null,
    matchedStoryArcId: null,
    hasPersonalAllegation: false,
    continuityProposal: {
      action: 'net_new_standalone',
      matched_event_id: null,
      matched_story_arc_id: null,
      related_prior_event_ids: [],
      related_event_ids: [],
      continuity_confidence: 1,
      continuity_rationale: 'Standalone story.',
    },
    verificationReport: {
      passed: true,
      critical_failures: 0,
      unsupported_claims: 0,
      contradicted_claims: 0,
      quote_mismatches: 0,
      defamation_backstop_triggered: false,
      defamation_risk_level: 'none',
      parody_or_satire_catalyst: false,
      tier1_news_corroborated: true,
      tier2_news_corroborated: false,
      deterministic_warnings: [],
      editor_warnings: [],
      rubric_breakdown: {
        factual_precision: 23,
        whole_story_completeness: 18,
        narrative_clarity: 13,
        neutrality_attribution: 9,
        historical_continuity: 9,
        headline_packaging: 14,
        receipt_curation: 4,
      },
      claims: [],
    },
    draft: {
      headline: 'Acme Corp cuts API prices by 50%',
      slug_suggestion: 'acme-corp-cuts-api-prices',
      category: 'tech_ai',
      verification_status: 'confirmed_news',
      heat_tier: 'blowing_up',
      tldr_bullets: ['Acme Corp cut API prices by 50%.'],
      background_context: null,
      origin_summary: 'Acme Corp announced new API pricing.',
      discourse_summary: 'Developers celebrated the change.',
      update_summary: null,
      entities: [],
      candidate_tweet_urls: ['https://x.com/acmecorp/status/1'],
      missing_receipts: false,
    },
    hydratedReceipts: [
      {
        platform: 'x',
        external_post_id: '1',
        author_handle: '@acmecorp',
        author_name: 'Acme Corp',
        content_snapshot: 'API prices are now 50% lower.',
        source_url: 'https://x.com/acmecorp/status/1',
        engagement_snapshot: { views: 250_000 },
      },
    ],
    signalSources: [
      { provider: 'twitterapi_io', url: 'https://x.com/acmecorp/status/1', title: 'Acme' },
      { provider: 'rss', url: 'https://example.com/acme', title: 'Acme cuts prices' },
    ],
    sourceCount: 2,
    totalInputTokens: 100,
    totalOutputTokens: 100,
    estimatedCostUsd: 0.01,
    durationMs: 500,
    ...overrides,
  });

  it('auto-publishes new articles at editor score >= 90 and blocks below 90', () => {
    const pass90 = passesEditorialAutopilotLocks({
      autopilotEnabled: true,
      autoPublishedThisSweep: 0,
      todayAutoPublishedCount: 0,
      deskResult: makeDeskResult({ editorScore: 90, status: 'passed' }),
    });
    assert.deepEqual(pass90, { allowed: true, blockedReason: null });

    const block89 = passesEditorialAutopilotLocks({
      autopilotEnabled: true,
      autoPublishedThisSweep: 0,
      todayAutoPublishedCount: 0,
      deskResult: makeDeskResult({ editorScore: 89, status: 'passed' }),
    });
    assert.equal(block89.allowed, false);
    assert.equal(block89.blockedReason, 'editor_score_below_90');
  });

  it('auto-publishes same-day updates at editor score >= 80 and blocks below 80 or unsafe updates', () => {
    const passUpdate80 = passesEditorialAutopilotLocks({
      autopilotEnabled: true,
      autoPublishedThisSweep: 0,
      todayAutoPublishedCount: 0,
      deskResult: makeDeskResult({
        suggestedAction: 'append_update',
        matchedEventId: '00000000-0000-0000-0000-000000000099',
        status: 'needs_review',
        editorScore: 80,
        hydratedReceipts: [],
      }),
    });
    assert.deepEqual(passUpdate80, { allowed: true, blockedReason: null });

    const blockUpdate79 = passesEditorialAutopilotLocks({
      autopilotEnabled: true,
      autoPublishedThisSweep: 0,
      todayAutoPublishedCount: 0,
      deskResult: makeDeskResult({
        suggestedAction: 'append_update',
        matchedEventId: '00000000-0000-0000-0000-000000000099',
        status: 'needs_review',
        editorScore: 79,
      }),
    });
    assert.equal(blockUpdate79.allowed, false);
    assert.equal(blockUpdate79.blockedReason, 'editor_score_below_80');

    const blockUnsafeUpdate = passesEditorialAutopilotLocks({
      autopilotEnabled: true,
      autoPublishedThisSweep: 0,
      todayAutoPublishedCount: 0,
      deskResult: makeDeskResult({
        suggestedAction: 'append_update',
        matchedEventId: '00000000-0000-0000-0000-000000000099',
        status: 'needs_review',
        editorScore: 85,
        hasPersonalAllegation: true,
      }),
    });
    assert.equal(blockUnsafeUpdate.allowed, false);
    assert.equal(blockUnsafeUpdate.blockedReason, 'personal_allegation_flagged');
  });
});

describe('Editorial quality fixes: deterministic audit, stateful review, config & full run logs', () => {
  const baseContinuity = {
    action: 'net_new_standalone' as const,
    matched_event_id: null,
    matched_story_arc_id: null,
    related_prior_event_ids: [],
    related_event_ids: [],
    continuity_confidence: 1,
    continuity_rationale: 'Standalone.',
  };

  it('matches comma-formatted & decimal figures and ignores digits inside @handles', () => {
    const dossier: EvidenceDossier = {
      nonce: 'abc123',
      editionDate: '2026-12-11',
      tweets: [
        {
          id: 'E1',
          receipt: {
            platform: 'x',
            external_post_id: '100',
            author_handle: '@Awk20000',
            author_name: 'Awk20000',
            content_snapshot: 'Clip from stream drew 1.6 million viewers overnight.',
            source_url: 'https://x.com/Awk20000/status/100',
            engagement_snapshot: { views: 200_000 },
          },
          inReplyToStatusId: null,
          conversationId: '100',
          expandedUrls: [],
          mediaTypes: [],
          photoUrls: [],
          hasVideo: false,
          lang: 'en',
          authorBio: null,
          authorFollowers: 50_000,
          authorVerifiedType: null,
          authorCreatedAt: null,
          parodyOrSatire: false,
          parodyReason: null,
        },
      ],
      webArticles: [
        {
          id: 'W1',
          url: 'https://www.siliconera.com/example',
          domain: 'siliconera.com',
          title: 'Console Edition Announced',
          publishedAt: '2026-12-11',
          authorityTier: 3,
          excerpt: 'That will cost 62,980 yen (~$389.60) in Japan.',
          metadataOnly: false,
        },
      ],
      historical: [],
      discoveryLeads: [],
      observedFetchableUrls: new Set(),
    };

    const draft: EditorialDraftOutput = {
      headline: 'Nintendo Switch 2 Edition Listed at 62,980 Yen',
      headline_candidates: ['Nintendo Switch 2 Edition Listed at 62,980 Yen'],
      slug_suggestion: 'nintendo-switch-2-edition-62980-yen',
      category: 'tech_ai',
      verification_status: 'confirmed_news',
      heat_tier: 'trending',
      tldr_bullets: [
        'Siliconera listed the console at 62,980 yen (~$389.60).',
        'A stream clip reached 1.6 million viewers overnight, per @Awk20000.',
      ],
      background_context: null,
      origin_summary:
        'Siliconera reported a 62,980 yen price while @Awk20000 noted 1.6 million viewers watched the stream.',
      discourse_summary: 'Nintendo has not publicly commented on U.S. pricing.',
      update_summary: null,
      selected_receipt_ids: ['E1'],
      entities: [
        { name: 'Nintendo Switch 2', x_handle: '@NintendoAmerica', entity_type: 'brand', role: 'primary' },
      ],
      claim_ledger: [],
      safety_assessment: {
        has_personal_allegation: false,
        involves_minor: false,
        involves_private_individual: false,
        defamation_risk_level: 'none',
        rationale: 'Clean.',
      },
    };

    const audit = runDeterministicAudit({ draft, dossier, continuity: baseContinuity });
    assert.equal(audit.passed, true);
    assert.equal(
      audit.warnings.some((w) => w.includes('Numeric figure')),
      false,
      `Unexpected numeric warnings: ${JSON.stringify(audit.warnings)}`,
    );
  });

  it('strips leading articles and allows brand/franchise front-loading in headlines', () => {
    const emptyDossier: EvidenceDossier = {
      nonce: 'abc123',
      editionDate: '2026-12-11',
      tweets: [],
      webArticles: [],
      historical: [],
      discoveryLeads: [],
      observedFetchableUrls: new Set(),
    };

    const simpsonsDraft: EditorialDraftOutput = {
      headline: "Simpsons Hit & Run Remake Is Real — Coming to Switch 2",
      headline_candidates: ["Simpsons Hit & Run Remake Is Real — Coming to Switch 2"],
      slug_suggestion: 'simpsons-hit-run-remake-switch-2',
      category: 'pop_culture',
      verification_status: 'confirmed_news',
      heat_tier: 'blowing_up',
      tldr_bullets: [
        'The Simpsons: Hit & Run remake was announced for Summer 2027.',
        'Nintendo confirmed a Switch 2 version.',
      ],
      background_context: null,
      origin_summary: 'Nintendo and the game account unveiled the remake on Dec. 10.',
      discourse_summary: 'Fans reacted to the Switch 2 announcement.',
      update_summary: null,
      selected_receipt_ids: [],
      entities: [
        {
          name: 'The Simpsons: Hit & Run',
          x_handle: '@SimpsonsHitNRun',
          entity_type: 'brand',
          role: 'primary',
        },
      ],
      claim_ledger: [],
      safety_assessment: {
        has_personal_allegation: false,
        involves_minor: false,
        involves_private_individual: false,
        defamation_risk_level: 'none',
        rationale: 'Clean.',
      },
    };

    const audit1 = runDeterministicAudit({
      draft: simpsonsDraft,
      dossier: emptyDossier,
      continuity: baseContinuity,
    });
    assert.equal(
      audit1.warnings.some((w) => w.includes('buries the primary entity')),
      false,
      `Unexpected entity warning: ${JSON.stringify(audit1.warnings)}`,
    );

    const brandLeadDraft: EditorialDraftOutput = {
      ...simpsonsDraft,
      headline: 'Goose Game Creator Told Gamers Live: Cancel Game Pass',
      entities: [
        { name: 'Jake Strasser', x_handle: null, entity_type: 'person', role: 'primary' },
        { name: 'Untitled Goose Game', x_handle: null, entity_type: 'brand', role: 'mentioned' },
      ],
    };
    const audit2 = runDeterministicAudit({
      draft: brandLeadDraft,
      dossier: emptyDossier,
      continuity: baseContinuity,
    });
    assert.equal(
      audit2.warnings.some((w) => w.includes('buries the primary entity')),
      false,
      `Unexpected brand-lead warning: ${JSON.stringify(audit2.warnings)}`,
    );
  });

  it('does not raise critical speaker_conflation when an outlet tweet quotes a named person', () => {
    const dossier: EvidenceDossier = {
      nonce: 'abc123',
      editionDate: '2026-12-11',
      tweets: [
        {
          id: 'E1',
          receipt: {
            platform: 'x',
            external_post_id: '200',
            author_handle: '@Dexerto',
            author_name: 'Dexerto',
            content_snapshot: 'Ethan Klein said on stream: "I got fired from my own show."',
            source_url: 'https://x.com/Dexerto/status/200',
            engagement_snapshot: { views: 300_000 },
          },
          inReplyToStatusId: null,
          conversationId: '200',
          expandedUrls: [],
          mediaTypes: [],
          photoUrls: [],
          hasVideo: false,
          lang: 'en',
          authorBio: null,
          authorFollowers: 1_000_000,
          authorVerifiedType: null,
          authorCreatedAt: null,
          parodyOrSatire: false,
          parodyReason: null,
        },
      ],
      webArticles: [],
      historical: [],
      discoveryLeads: [],
      observedFetchableUrls: new Set(),
    };

    const draft: EditorialDraftOutput = {
      headline: 'Ethan Klein Says He Got Fired From His Own Show',
      headline_candidates: ['Ethan Klein Says He Got Fired From His Own Show'],
      slug_suggestion: 'ethan-klein-fired-from-own-show',
      category: 'creators_drama',
      verification_status: 'viral_discourse',
      heat_tier: 'blowing_up',
      tldr_bullets: [
        'Ethan Klein said on stream that he got fired from his own show.',
        'Dexerto shared the clip from the livestream.',
      ],
      background_context: null,
      origin_summary: 'Ethan Klein said on stream: "I got fired from my own show."',
      discourse_summary: 'Viewers reacted across X after the clip circulated.',
      update_summary: null,
      selected_receipt_ids: ['E1'],
      entities: [
        { name: 'Ethan Klein', x_handle: '@h3h3productions', entity_type: 'person', role: 'primary' },
      ],
      claim_ledger: [
        {
          claim: 'Ethan Klein said "I got fired from my own show."',
          evidence_ids: ['E1'],
          claim_type: 'direct_quote',
          speaker_handle: '@h3h3productions',
          translated_from: null,
        },
      ],
      safety_assessment: {
        has_personal_allegation: false,
        involves_minor: false,
        involves_private_individual: false,
        defamation_risk_level: 'none',
        rationale: 'Public statement.',
      },
    };

    const audit = runDeterministicAudit({ draft, dossier, continuity: baseContinuity });
    assert.equal(audit.passed, true);
    assert.equal(audit.criticalErrors.length, 0);
  });

  it('normalizes max reasoning effort, auto-combines same-family review, and keeps full dossier logs', () => {
    assert.equal(parseReasoningEffort('max', 'medium'), 'high');
    assert.equal(parseReasoningEffort('HIGH', 'low'), 'high');
    assert.equal(parseReasoningEffort(undefined, 'medium'), 'medium');

    assert.equal(
      shouldUseCombinedVerifyAndEdit({
        downgraded: false,
        verifierModel: 'meta/muse-ember-1.1:free',
        editorModel: 'meta/muse-ember-1.1:free',
        explicitEnv: undefined,
      }),
      true,
    );
    assert.equal(
      shouldUseCombinedVerifyAndEdit({
        downgraded: false,
        verifierModel: 'anthropic/claude-sonnet-4.5',
        editorModel: 'google/gemini-3-pro',
        explicitEnv: 'false',
      }),
      false,
    );

    const priorPrompt = formatPriorRevisionsForPrompt([
      {
        pass: 1,
        score: 84,
        verdict: 'revise',
        rubricBreakdown: {
          factual_precision: 23,
          whole_story_completeness: 17,
          narrative_clarity: 12,
          neutrality_attribution: 9,
          historical_continuity: 8,
          headline_packaging: 11,
          receipt_curation: 4,
        },
        directives: ['Tighten headline to <= 68 chars.'],
      },
    ]);
    assert.ok(priorPrompt.includes('PRIOR_REVISION_HISTORY'));
    assert.ok(priorPrompt.includes('Tighten headline'));

    // Dossier pruning is disabled by default so all future run logs are retained
    assert.equal(editorialConfig.limits.pruneOldDossiers, false);

    const dbDossier = buildCompactDossierSummaryForDb({
      nonce: 'n1',
      editionDate: '2026-12-11',
      tweets: [
        {
          id: 'E1',
          receipt: {
            platform: 'x',
            external_post_id: '999',
            author_handle: '@example',
            author_name: 'Example',
            content_snapshot: 'Full tweet text preserved in run log.',
            source_url: 'https://x.com/example/status/999',
            engagement_snapshot: { views: 250_000, likes: 5_000 },
          },
          inReplyToStatusId: null,
          conversationId: '999',
          expandedUrls: [],
          mediaTypes: [],
          photoUrls: [],
          hasVideo: false,
          lang: 'en',
          authorBio: null,
          authorFollowers: 100_000,
          authorVerifiedType: null,
          authorCreatedAt: null,
          parodyOrSatire: false,
          parodyReason: null,
        },
      ],
      webArticles: [
        {
          id: 'W1',
          url: 'https://reuters.com/test',
          domain: 'reuters.com',
          title: 'Reuters Report',
          publishedAt: '2026-12-11',
          authorityTier: 1,
          excerpt: 'Detailed excerpt preserved for auditing.',
          metadataOnly: false,
        },
      ],
      historical: [],
      discoveryLeads: [{ provider: 'rss', title: 'Lead', url: 'https://reuters.com/test' }],
      observedFetchableUrls: new Set(),
    });
    const tweetsOut = dbDossier.tweets as Array<Record<string, unknown>>;
    const webOut = dbDossier.web_articles as Array<Record<string, unknown>>;
    assert.equal(tweetsOut[0]?.text, 'Full tweet text preserved in run log.');
    assert.equal(tweetsOut[0]?.views, 250_000);
    assert.equal(tweetsOut[0]?.attachable_receipt, true);
    assert.equal(webOut[0]?.excerpt, 'Detailed excerpt preserved for auditing.');
  });
});
