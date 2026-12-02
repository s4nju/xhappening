import crypto from 'node:crypto';
import { eq } from 'drizzle-orm';
import { todayET } from '../lib/time.js';
import { generateEditionOgCard, generateEventOgCard } from '../services/og.js';
import { db, pool } from './index.js';
import {
  appSettings,
  dailyEditions,
  entities,
  eventEntities,
  events,
  eventUpdates,
  ingestionCandidates,
  receipts,
  storyArcs,
  submissions,
  subscribers,
} from './schema.js';

function hoursAgo(hours: number): Date {
  return new Date(Date.now() - hours * 60 * 60 * 1000);
}

async function seed() {
  const day0 = todayET(0); // Today (US-ET)
  const day1 = todayET(-1); // Yesterday
  const day2 = todayET(-2); // 2 days ago

  console.log(`[db:seed] Seeding 3 US-ET editions: ${day2}, ${day1}, ${day0}...`);

  // Idempotent reset of seeded sample editions/entities if re-run
  await db.delete(submissions);
  await db.delete(ingestionCandidates);
  await db.delete(receipts);
  await db.delete(eventUpdates);
  await db.delete(eventEntities);
  await db.delete(dailyEditions);
  await db.delete(events);
  await db.delete(storyArcs);
  await db.delete(entities);
  await db.delete(subscribers);

  // 1. Entities (person, brand, group, meme)
  const insertedEntities = await db
    .insert(entities)
    .values([
      {
        slug: 'vortex-ai',
        name: 'Vortex AI',
        xHandle: '@VortexAILabs',
        entityType: 'brand',
        shortBio:
          'San Francisco frontier model lab whose retroactive license change ignited an open-source developer revolt.',
      },
      {
        slug: 'marcus-chen',
        name: 'Marcus Chen',
        xHandle: '@marcusbuilds',
        entityType: 'person',
        shortBio:
          'Independent AI researcher who archived the original Apache-2.0 commit before it was force-pushed.',
      },
      {
        slug: 'solstice-fest',
        name: 'Solstice Music Festival',
        xHandle: '@SolsticeFest',
        entityType: 'brand',
        shortBio:
          'Major desert music festival facing backlash after its headliner cancelled mid-soundcheck via a four-word tweet.',
      },
      {
        slug: 'nova-vance',
        name: 'Nova Vance',
        xHandle: '@novavance',
        entityType: 'person',
        shortBio:
          'Chart-topping pop vocalist known for cryptic midnight deletions and chaotic quote-tweet threads.',
      },
      {
        slug: 'three-dollar-latte-guy',
        name: 'The $19 Airport Coffee Reply Guy',
        xHandle: '@grindset_dan',
        entityType: 'meme',
        shortBio:
          'Viral persona spawned from a since-deleted LinkedIn-style thread defending $19 terminal espresso as a "network filter."',
      },
      {
        slug: 'metro-transit-union',
        name: 'Northeast Rail Commuters',
        xHandle: '@NECommuterWatch',
        entityType: 'group',
        shortBio:
          'Viral rider coalition livestreaming signal delays and forcing an emergency transit board hearing.',
      },
      {
        slug: 'devon-brooks',
        name: 'Devon Brooks',
        xHandle: '@dbrooks_hoops',
        entityType: 'person',
        shortBio:
          'All-Star point guard whose burner account accidentally replied in first-person to a trade rumor.',
      },
      {
        slug: 'kestrel-exchange',
        name: 'Kestrel Exchange',
        xHandle: '@KestrelDEX',
        entityType: 'brand',
        shortBio:
          'Perpetuals trading venue whose April-Fools-style maintenance tweet briefly wiped $400M in open interest.',
      },
    ])
    .returning();

  const entBySlug = new Map(insertedEntities.map((e) => [e.slug, e]));
  const eVortex = entBySlug.get('vortex-ai')!;
  const eMarcus = entBySlug.get('marcus-chen')!;
  const eSolstice = entBySlug.get('solstice-fest')!;
  const eNova = entBySlug.get('nova-vance')!;
  const eLatte = entBySlug.get('three-dollar-latte-guy')!;
  const eRail = entBySlug.get('metro-transit-union')!;
  const eDevon = entBySlug.get('devon-brooks')!;
  const eKestrel = entBySlug.get('kestrel-exchange')!;

  // 2. Multi-Day Story Arcs (Sagas)
  const insertedArcs = await db
    .insert(storyArcs)
    .values([
      {
        slug: 'vortex-ai-license-revolt',
        title: 'The Vortex AI Retroactive License Revolt',
        currentSummary:
          'After Vortex AI quietly force-pushed a restrictive commercial clause over an Apache-2.0 release, developers mirrored the original weights across torrent networks. Vortex reversed course late today following legal pushback from enterprise users.',
        status: 'ongoing',
        firstSeenDate: day2,
        lastUpdatedAt: hoursAgo(1),
      },
      {
        slug: 'solstice-headliner-walkout',
        title: 'Solstice Festival Headliner Walkout',
        currentSummary:
          'Pop star Nova Vance pulled out of Solstice Festival hours before doors opened, sparking competing backstage receipts between festival promoters and tour crew over unpaid production invoices.',
        status: 'developing',
        firstSeenDate: day1,
        lastUpdatedAt: hoursAgo(2),
      },
    ])
    .returning();

  const arcVortex = insertedArcs.find((a) => a.slug === 'vortex-ai-license-revolt')!;
  const arcSolstice = insertedArcs.find((a) => a.slug === 'solstice-headliner-walkout')!;

  // 3. Daily Editions (3 US-ET days)
  await db.insert(dailyEditions).values([
    {
      editionDate: day2,
      headlineSummary:
        'Developers examine a license change in Vortex AI’s repository, and basketball fans discuss a deleted reply attributed to an alternate account.',
      isAutopilotEdition: false,
    },
    {
      editionDate: day1,
      headlineSummary:
        'Nova Vance cancels a scheduled Solstice Festival appearance, a deleted airport coffee post prompts parodies, and claims about Vortex AI repository takedowns circulate.',
      isAutopilotEdition: false,
    },
    {
      editionDate: day0,
      headlineSummary:
        'Vortex AI restores its original Apache-2.0 commit, Solstice Festival releases a statement on Nova Vance’s cancellation, and Community Notes add context to a 2023 transit video.',
      isAutopilotEdition: false,
    },
  ]);

  // 4. Events across the 3 editions
  const insertedEvents = await db
    .insert(events)
    .values([
      // === DAY -2 ===
      {
        slug: `${day2}-devon-brooks-burner-reply-slip`,
        editionDate: day2,
        headline: 'Deleted First-Person Reply Draws Speculation Linking Alternate Account to Devon Brooks',
        category: 'sports',
        verificationStatus: 'viral_discourse',
        heatTier: 'trending',
        pinOrder: 1,
        tldrBullets: [
          'A 14-follower account replied in first-person ("I passed out of three doubles") under a postgame film breakdown.',
          'Some users compared the account’s creation date and a cropped photo to an earlier Instagram Story posted by Brooks.',
          'Asked about the posts at shootaround, Brooks declined to comment directly on whether the account belonged to him.',
        ],
        originSummary:
          'Shortly after a home loss, an account with no profile photo replied to an analytics thread writing that "my teammates missed four wide-open corners when I drew the trap." Users screenshotted the post before it was deleted roughly twelve minutes later.',
        discourseSummary:
          'Basketball accounts on X compared the episode to earlier NBA alternate-account discussions. Other users noted the phrasing could also come from a parody account.',
        editorialState: 'published',
        publishedAt: hoursAgo(54),
      },
      {
        slug: `${day2}-vortex-ai-stealth-license-commit`,
        editionDate: day2,
        storyArcId: arcVortex.id,
        headline: 'Developers Report Vortex AI Replaced Apache-2.0 License File in Force-Pushed Commit',
        category: 'tech_ai',
        verificationStatus: 'viral_discourse',
        heatTier: 'trending',
        tldrBullets: [
          'Researcher @marcusbuilds shared a git diff showing Vortex AI updated commit history 36 hours after launch.',
          'The revised LICENSE file added a $2M ARR revenue cap on self-hosting the model.',
          'Engineers archived the original commit SHA and created mirrors on GitHub and Hugging Face.',
        ],
        originSummary:
          'Two days after announcing an open-weights release, Vortex AI’s repository history showed a force-push replacing the Apache-2.0 LICENSE file with a custom non-commercial clause.',
        discourseSummary:
          'Several open-source maintainers argued that retroactive license changes do not apply to copies cloned under the original commit, while enterprise developers questioned whether the change had undergone legal review.',
        editorialState: 'published',
        publishedAt: hoursAgo(50),
      },

      // === DAY -1 ===
      {
        slug: `${day1}-airport-coffee-19-dollar-thread-ratio`,
        editionDate: day1,
        headline: 'Deleted Post About $19 Airport Espresso Prompts Parody Threads on X',
        category: 'memes_viral',
        verificationStatus: 'viral_discourse',
        heatTier: 'trending',
        pinOrder: 1,
        tldrBullets: [
          'Account @grindset_dan posted a receipt for a $19 terminal double-espresso, describing the price as a "serendipity tax."',
          'The post received roughly 42,000 quote-posts and 600 likes before the thread and account were deleted.',
          'Users created parody templates substituting the coffee with other everyday purchases.',
        ],
        originSummary:
          'Posting from an airport concourse, @grindset_dan shared a photo of a paper cup and a seven-part thread arguing that high airport markups concentrate "high-agency builders" in the same area.',
        discourseSummary:
          'Airport hospitality workers replied with explanations of terminal lease costs and concession pricing, while other users posted satirical variations using the phrase "high-agency beverage."',
        editorialState: 'published',
        publishedAt: hoursAgo(29),
      },
      {
        slug: `${day1}-nova-vance-cancels-solstice-four-words`,
        editionDate: day1,
        storyArcId: arcSolstice.id,
        headline: 'Nova Vance Cancels Solstice Festival Appearance Hours Before Gates Open',
        category: 'pop_culture',
        verificationStatus: 'viral_discourse',
        heatTier: 'trending',
        tldrBullets: [
          'At 4:12 PM ET, @novavance posted "No wire, no show." and removed Solstice Festival from her profile bio.',
          'Attendees traveling to the venue asked organizers on X about refund options.',
          'Solstice Festival initially posted that the set was "delayed" before deleting that reply 40 minutes later.',
        ],
        originSummary:
          'Two hours before scheduled gates at 6 PM local time, headliner Nova Vance posted a four-word message that readers interpreted as referencing an unpaid performance fee.',
        discourseSummary:
          'Some fans supported Vance’s decision not to perform without payment settlement, while ticket-holders in traffic criticized both the artist’s team and festival organizers for the lack of an official schedule update.',
        editorialState: 'published',
        publishedAt: hoursAgo(26),
      },
      {
        slug: `${day1}-vortex-ai-community-mirrors-dmca-rumor`,
        editionDate: day1,
        storyArcId: arcVortex.id,
        headline: 'Posts Circulate Claiming DMCA Notices Targeted Vortex-70B Forks on GitHub',
        category: 'tech_ai',
        verificationStatus: 'viral_discourse',
        heatTier: 'trending',
        tldrBullets: [
          'Several anonymous accounts posted screenshots claiming GitHub removed three community forks of Vortex-70B.',
          'No corresponding filing appeared in GitHub’s public DMCA repository at the time of publication.',
          'Users shared torrent magnet links for the original weights across X and Hacker News.',
        ],
        originSummary:
          'Screenshots purporting to show a repository takedown notice circulated on X during the second day of discussion around Vortex AI’s license change.',
        discourseSummary:
          'Several security engineers pointed to inconsistent header typography in the screenshots and noted that no matching notice was listed in GitHub’s public transparency log.',
        editorialState: 'published',
        publishedAt: hoursAgo(24),
      },

      // === DAY 0 (TODAY) ===
      {
        slug: `${day0}-vortex-ai-reverses-license-apology`,
        editionDate: day0,
        storyArcId: arcVortex.id,
        headline: 'Vortex AI Reverses License Change, Restores Original Apache-2.0 Commit',
        category: 'tech_ai',
        verificationStatus: 'viral_discourse',
        heatTier: 'trending',
        pinOrder: 1,
        tldrBullets: [
          'Vortex AI’s CEO posted an apology stating the force-push came from an "unapproved legal draft merged to main."',
          'The repository now restores Apache-2.0 for v1 weights along with a signed statement against retroactive license edits.',
          'Developers expressed mixed views on what the reversal means for future model releases.',
        ],
        originSummary:
          'Two days after developers reported the repository license edit, @VortexAILabs published a signed statement restoring the original Apache-2.0 license commit.',
        discourseSummary:
          'Some open-weights developers welcomed the restoration of the original commit hash, while others noted the statement did not specify licensing terms for the upcoming v2 release.',
        editorialState: 'published',
        correctionNote:
          'Updated 1:40 PM ET to clarify that Vortex AI restored the original commit hash rather than issuing a dual-license waiver.',
        correctedAt: hoursAgo(1),
        publishedAt: hoursAgo(5),
      },
      {
        slug: `${day0}-solstice-promoters-leak-backstage-rider`,
        editionDate: day0,
        storyArcId: arcSolstice.id,
        headline: 'Solstice Promoters and Nova Vance’s Team Share Competing Payment Records',
        category: 'creators_drama',
        verificationStatus: 'viral_discourse',
        heatTier: 'trending',
        pinOrder: 2,
        tldrBullets: [
          'Solstice Festival posted a statement saying 85% of the guarantee was wired a week earlier and citing added stage requests.',
          'Vance’s tour manager replied with a redacted bank ledger screenshot showing a pending hold.',
          'Entertainment attorneys on X commented on standard festival escrow clauses.',
        ],
        originSummary:
          'Following the previous evening’s cancellation, @SolsticeFest posted a three-page statement asserting that the artist’s team requested last-minute pyrotechnic changes.',
        discourseSummary:
          'Users compared timestamps on the two sets of screenshots, while touring crew members discussed payment timelines in independent festival production.',
        editorialState: 'published',
        publishedAt: hoursAgo(4),
      },
      {
        slug: `${day0}-kestrel-dex-maintenance-joke-liquidation`,
        editionDate: day0,
        headline: 'Kestrel Exchange Deletes Maintenance Reply After Brief 8% Token Drop',
        category: 'business_crypto',
        verificationStatus: 'viral_discourse',
        heatTier: 'trending',
        tldrBullets: [
          'During routine RPC maintenance, Kestrel’s account replied to a user that "liquidity stepped out for lunch."',
          'Open interest dropped by roughly $400M over 11 minutes alongside an 8% move in the token price.',
          'Kestrel deleted the reply and published a proof-of-reserves attestation from its CTO.',
        ],
        originSummary:
          'During a scheduled 20-minute interface upgrade, @KestrelDEX posted a humorous reply to a user asking why account balances displayed as zero.',
        discourseSummary:
          'Traders criticized the use of informal humor on an official exchange account during maintenance, while market analysts pointed to the role of automated sentiment-driven trading bots in the brief selloff.',
        editorialState: 'published',
        publishedAt: hoursAgo(3),
      },
      {
        slug: `${day0}-northeast-rail-outage-video-debunked`,
        editionDate: day0,
        headline: 'Community Notes Identify Circulating Northeast Rail Tunnel Clip as 2023 Footage',
        category: 'news_politics',
        verificationStatus: 'viral_discourse',
        heatTier: 'trending',
        tldrBullets: [
          'A post with 3.4M views stated commuters were evacuating Penn Station tunnels this morning.',
          'Transit reporters and Community Notes matched platform signage in the video to a 2023 power fault.',
          'Rail operators reported 15-minute weather delays near Newark and normal tunnel operations.',
        ],
        originSummary:
          'A news aggregator account posted tunnel video footage claiming a system-wide Northeast Corridor signal failure during the morning commute.',
        discourseSummary:
          'Commuter group @NECommuterWatch thanked Community Notes contributors for adding context and called on X to review monetization policies for accounts that repost older footage as breaking news.',
        editorialState: 'published',
        publishedAt: hoursAgo(2),
      },
      {
        slug: `${day0}-cat-walking-across-live-earnings-call`,
        editionDate: day0,
        headline: 'CFO’s Cat Mutes Q4 Earnings Webcast Mid-Guidance',
        category: 'memes_viral',
        verificationStatus: 'viral_discourse',
        heatTier: 'trending',
        tldrBullets: [
          'During a remote Q4 earnings webcast, a cat stepped onto the executive’s keyboard before margin guidance.',
          'Finance accounts on X shared clips of the 12-second pause alongside live stock ticker charts.',
          'During Q&A, an analyst joked about whether the cat held an official board observer seat.',
        ],
        originSummary:
          'A software company CFO presenting from a home office briefly lost audio when an orange tabby walked across the laptop keyboard and triggered the mute key.',
        discourseSummary:
          'Users on finance-focused X accounts shared edited clips and screenshots placing the cat onto trading terminal layouts.',
        editorialState: 'published',
        publishedAt: hoursAgo(1),
      },
    ])
    .returning();

  const evBySlug = new Map(insertedEvents.map((e) => [e.slug, e]));
  const evDevon = evBySlug.get(`${day2}-devon-brooks-burner-reply-slip`)!;
  const evVortexDay2 = evBySlug.get(`${day2}-vortex-ai-stealth-license-commit`)!;
  const evLatte = evBySlug.get(`${day1}-airport-coffee-19-dollar-thread-ratio`)!;
  const evSolsticeDay1 = evBySlug.get(`${day1}-nova-vance-cancels-solstice-four-words`)!;
  const evVortexDay1 = evBySlug.get(`${day1}-vortex-ai-community-mirrors-dmca-rumor`)!;
  const evVortexToday = evBySlug.get(`${day0}-vortex-ai-reverses-license-apology`)!;
  const evSolsticeToday = evBySlug.get(`${day0}-solstice-promoters-leak-backstage-rider`)!;
  const evKestrelToday = evBySlug.get(`${day0}-kestrel-dex-maintenance-joke-liquidation`)!;
  const evRailToday = evBySlug.get(`${day0}-northeast-rail-outage-video-debunked`)!;

  // 5. Event <-> Entity Links
  await db.insert(eventEntities).values([
    { eventId: evDevon.id, entityId: eDevon.id, role: 'primary' },
    { eventId: evVortexDay2.id, entityId: eVortex.id, role: 'primary' },
    { eventId: evVortexDay2.id, entityId: eMarcus.id, role: 'mentioned' },
    { eventId: evLatte.id, entityId: eLatte.id, role: 'primary' },
    { eventId: evSolsticeDay1.id, entityId: eNova.id, role: 'primary' },
    { eventId: evSolsticeDay1.id, entityId: eSolstice.id, role: 'primary' },
    { eventId: evVortexDay1.id, entityId: eVortex.id, role: 'primary' },
    { eventId: evVortexDay1.id, entityId: eMarcus.id, role: 'mentioned' },
    { eventId: evVortexToday.id, entityId: eVortex.id, role: 'primary' },
    { eventId: evVortexToday.id, entityId: eMarcus.id, role: 'mentioned' },
    { eventId: evSolsticeToday.id, entityId: eSolstice.id, role: 'primary' },
    { eventId: evSolsticeToday.id, entityId: eNova.id, role: 'primary' },
    { eventId: evKestrelToday.id, entityId: eKestrel.id, role: 'primary' },
    { eventId: evRailToday.id, entityId: eRail.id, role: 'mentioned' },
  ]);

  // 6. Same-Day Event Updates (Chronological Escalations)
  const insertedUpdates = await db
    .insert(eventUpdates)
    .values([
      {
        eventId: evVortexToday.id,
        summary:
          'Vortex AI pushed commit 9f4e2a1 restoring the exact Apache-2.0 text and pinned a GPG-signed pledge covering all v1.x weights.',
        occurredAt: hoursAgo(3),
      },
      {
        eventId: evVortexToday.id,
        summary:
          'Open-source researcher @marcusbuilds verified the restored checksums matched his Day 1 local mirror, noting v2 licensing remains unspecified.',
        occurredAt: hoursAgo(1.5),
      },
      {
        eventId: evSolsticeToday.id,
        summary:
          'Solstice Festival opened an automated ticket credit portal after credit-card chargeback guides trended under #SolsticeRefund.',
        occurredAt: hoursAgo(2),
      },
      {
        eventId: evKestrelToday.id,
        summary:
          'Kestrel CTO published a live Merkle proof-of-reserves dashboard; the token recovered 6.2% of its sudden drop.',
        occurredAt: hoursAgo(1.2),
      },
    ])
    .returning();

  const updVortex1 = insertedUpdates[0]!;
  const updKestrel1 = insertedUpdates[3]!;

  // 7. Deletion-Proof Receipts (including DELETED — ARCHIVED examples!)
  await db.insert(receipts).values([
    {
      eventId: evVortexToday.id,
      platform: 'x',
      externalPostId: '1863241001001',
      authorHandle: '@VortexAILabs',
      authorName: 'Vortex AI',
      contentSnapshot:
        'We messed up. An unreviewed commercial draft was force-pushed to our v1 weights repo over the weekend. We have restored the original Apache-2.0 license commit and will never retroactively alter open-weights licenses.',
      sourceUrl: 'https://x.com/VortexAILabs/status/1863241001001',
      archiveUrl: 'https://web.archive.org/web/20261201140000/https://x.com/VortexAILabs/status/1863241001001',
      engagementSnapshot: { likes: 18400, reposts: 3920, replies: 4120, views: 2410000 },
      isDeleted: false,
      postedAt: hoursAgo(4.8),
      sortOrder: 0,
    },
    {
      eventId: evVortexToday.id,
      eventUpdateId: updVortex1.id,
      platform: 'x',
      externalPostId: '1863259001002',
      authorHandle: '@marcusbuilds',
      authorName: 'Marcus Chen',
      contentSnapshot:
        'Verified the SHA-256 against my Saturday clone — v1 weights are genuinely back on Apache-2.0. Credit for reversing quickly, though everyone noticed they carefully avoided promising Apache-2.0 for v2.',
      quotedHandle: '@VortexAILabs',
      quotedSnapshot:
        'We have restored the original Apache-2.0 license commit and will never retroactively alter open-weights licenses.',
      sourceUrl: 'https://x.com/marcusbuilds/status/1863259001002',
      archiveUrl: 'https://web.archive.org/web/20261201151000/https://x.com/marcusbuilds/status/1863259001002',
      engagementSnapshot: { likes: 11200, reposts: 1650, replies: 490, views: 890000 },
      isDeleted: false,
      postedAt: hoursAgo(2.6),
      sortOrder: 1,
    },
    // DELETED TWEET RECEIPT #1 — Kestrel Exchange sarcastic post
    {
      eventId: evKestrelToday.id,
      platform: 'x',
      externalPostId: '1863264002001',
      authorHandle: '@KestrelDEX',
      authorName: 'Kestrel Exchange',
      contentSnapshot:
        'Relax everyone, your funds are just taking a quick nap while the RPC nodes grab lunch 😎 back in 15.',
      quotedHandle: '@trader_kz',
      quotedSnapshot: 'Uh why is my Kestrel portfolio balance showing $0.00 right now???',
      sourceUrl: 'https://x.com/KestrelDEX/status/1863264002001',
      archiveUrl: 'https://web.archive.org/web/20261201153500/https://x.com/KestrelDEX/status/1863264002001',
      engagementSnapshot: { likes: 412, reposts: 3890, replies: 5410, views: 1920000 },
      isDeleted: true,
      postedAt: hoursAgo(3.2),
      sortOrder: 0,
    },
    {
      eventId: evKestrelToday.id,
      eventUpdateId: updKestrel1.id,
      platform: 'x',
      externalPostId: '1863279002002',
      authorHandle: '@KestrelDEX',
      authorName: 'Kestrel Exchange',
      contentSnapshot:
        'An earlier reply during scheduled UI indexing was unacceptable and has been removed. Zero user funds were affected. Live Merkle proof-of-reserves and full RPC status: status.kestreldex.example',
      sourceUrl: 'https://x.com/KestrelDEX/status/1863279002002',
      archiveUrl: 'https://web.archive.org/web/20261201161000/https://x.com/KestrelDEX/status/1863279002002',
      engagementSnapshot: { likes: 3210, reposts: 980, replies: 1740, views: 980000 },
      isDeleted: false,
      postedAt: hoursAgo(1.5),
      sortOrder: 1,
    },
    // DELETED TWEET RECEIPT #2 — $19 Airport Coffee
    {
      eventId: evLatte.id,
      platform: 'x',
      externalPostId: '1862911003001',
      authorHandle: '@grindset_dan',
      authorName: 'Dan — Scaling 7-Figure Ops',
      contentSnapshot:
        'Just paid $19 for a double espresso in Terminal B and smiled. People complain about airport pricing because they don’t understand it’s a serendipity filter keeping low-agency minds away from your gate. Thread (1/7) 🧵',
      sourceUrl: 'https://x.com/grindset_dan/status/1862911003001',
      archiveUrl: 'https://web.archive.org/web/20261130191500/https://x.com/grindset_dan/status/1862911003001',
      engagementSnapshot: { likes: 618, reposts: 42300, replies: 19800, views: 14800000 },
      isDeleted: true,
      postedAt: hoursAgo(30),
      sortOrder: 0,
    },
    // Solstice receipts
    {
      eventId: evSolsticeDay1.id,
      platform: 'x',
      externalPostId: '1862945004001',
      authorHandle: '@novavance',
      authorName: 'NOVA VANCE',
      contentSnapshot: 'No wire, no show.',
      sourceUrl: 'https://x.com/novavance/status/1862945004001',
      archiveUrl: 'https://web.archive.org/web/20261130211200/https://x.com/novavance/status/1862945004001',
      engagementSnapshot: { likes: 214000, reposts: 38900, replies: 14200, views: 19400000 },
      isDeleted: false,
      postedAt: hoursAgo(27),
      sortOrder: 0,
    },
    {
      eventId: evSolsticeToday.id,
      platform: 'x',
      externalPostId: '1863251004002',
      authorHandle: '@SolsticeFest',
      authorName: 'Solstice Music Festival',
      contentSnapshot:
        '85% of the headliner performance fee cleared escrow last Tuesday. Pulling out two hours before doors over unapproved last-minute pyrotechnic changes hurt 40,000 fans who traveled here.',
      sourceUrl: 'https://x.com/SolsticeFest/status/1863251004002',
      archiveUrl: 'https://web.archive.org/web/20261201143000/https://x.com/SolsticeFest/status/1863251004002',
      engagementSnapshot: { likes: 24500, reposts: 6120, replies: 8930, views: 6100000 },
      isDeleted: false,
      postedAt: hoursAgo(4.2),
      sortOrder: 0,
    },
    // Devon Brooks DELETED burner receipt
    {
      eventId: evDevon.id,
      platform: 'x',
      externalPostId: '1862511005001',
      authorHandle: '@hoopz_fan_9921',
      authorName: 'RealHoopsTalk',
      contentSnapshot:
        'Watch the tape casual. I passed out of three straight double teams in the fourth and my guys bricked four wide open corners. Stop blaming Devon.',
      sourceUrl: 'https://x.com/hoopz_fan_9921/status/1862511005001',
      archiveUrl: 'https://web.archive.org/web/20261129234000/https://x.com/hoopz_fan_9921/status/1862511005001',
      engagementSnapshot: { likes: 89, reposts: 12400, replies: 6700, views: 8300000 },
      isDeleted: true,
      postedAt: hoursAgo(55),
      sortOrder: 0,
    },
    // Northeast rail debunk receipt
    {
      eventId: evRailToday.id,
      platform: 'x',
      externalPostId: '1863288006001',
      authorHandle: '@NECommuterWatch',
      authorName: 'Northeast Rail Commuters',
      contentSnapshot:
        'PSA: That viral "tunnel evacuation" clip is from July 2023 (you can literally see the summer movie poster on Track 9). Trains are running 15 min slow for rain, NOT evacuated.',
      sourceUrl: 'https://x.com/NECommuterWatch/status/1863288006001',
      archiveUrl: 'https://web.archive.org/web/20261201164000/https://x.com/NECommuterWatch/status/1863288006001',
      engagementSnapshot: { likes: 9400, reposts: 4120, replies: 310, views: 1350000 },
      isDeleted: false,
      postedAt: hoursAgo(2.1),
      sortOrder: 0,
    },
  ]);

  // 8. Sample Pending Ingestion Candidates (for Admin Triage Queue)
  await db.insert(ingestionCandidates).values([
    {
      clusterHash: 'cand_streaming_bitrate_discourse_20261201',
      editionDate: day0,
      signalSources: [
        {
          provider: 'grok_x_search',
          url: 'https://x.com/search?q=4k+bitrate+cap',
          title: 'Viral thread comparing 4K streaming bitrate drops vs 2018 Blu-ray',
          score: 0.91,
        },
        {
          provider: 'reddit',
          url: 'https://reddit.com/r/technology/comments/example1',
          title: 'Users test major streaming apps and find 4K bitrates cut in half',
          score: 0.86,
        },
      ],
      sourceCount: 2,
      suggestedAction: 'new_event',
      llmDraft: {
        headline: 'Side-by-Side Frame Tests Prompt Discussion Over 4K Streaming Bitrates',
        slug_suggestion: 'streaming-4k-bitrate-discussion',
        category: 'tech_ai',
        verification_status: 'viral_discourse',
        heat_tier: 'trending',
        tldr_bullets: [
          'A home-theater engineer posted frame-by-frame bitrate captures showing 4K streams averaging 6.4 Mbps on top-tier plans.',
          'Film Twitter and physical-media advocates pushed the thread past 9M views overnight.',
          'Streaming platforms have not yet responded to requests for bitrate specifications.',
        ],
        origin_summary:
          'An independent video compression engineer uploaded side-by-side dark-scene captures comparing a 2026 premium streaming tier against a decade-old physical disc.',
        discourse_summary:
          'Subscribers argued paying $24/month for "4K HDR" while receiving heavily banded dark scenes amounts to shrinkflation, while codec engineers noted newer AV1 encodings require lower raw bitrates.',
        entities: [
          {
            name: 'Physical Media Revival',
            x_handle: null,
            entity_type: 'meme',
            role: 'mentioned',
          },
        ],
        candidate_tweet_urls: ['https://x.com/codec_nerds/status/1863291009999'],
      },
      hydratedReceipts: [
        {
          platform: 'x',
          external_post_id: '1863291009999',
          author_handle: '@codec_nerds',
          author_name: 'AV1 & Bitrate Lab',
          content_snapshot:
            'Measured 6.4 Mbps average on a "4K Ultra" subscription tier during last night’s finale. A 2016 Blu-ray at 32 Mbps crushes it in every shadow detail.',
          source_url: 'https://x.com/codec_nerds/status/1863291009999',
          engagement_snapshot: { likes: 31400, reposts: 5200, replies: 1120, views: 4100000 },
          is_deleted: false,
          posted_at: hoursAgo(3).toISOString(),
        },
      ],
      hasPersonalAllegation: false,
      confidenceScore: 0.89,
      triageStatus: 'pending',
    },
    {
      clusterHash: 'cand_solstice_vendor_update_20261201',
      editionDate: day0,
      signalSources: [
        {
          provider: 'grok_x_search',
          url: 'https://x.com/search?q=SolsticeFest+stagehands',
          title: 'Solstice lighting vendor confirms overnight settlement wire',
          score: 0.84,
        },
      ],
      sourceCount: 1,
      suggestedAction: 'append_update',
      matchedEventId: evSolsticeToday.id,
      matchedStoryArcId: arcSolstice.id,
      llmDraft: {
        headline: 'Solstice Stage Lighting Contractor Confirms Partial Settlement',
        slug_suggestion: 'solstice-lighting-contractor-update',
        category: 'creators_drama',
        verification_status: 'viral_discourse',
        heat_tier: 'blowing_up',
        tldr_bullets: [
          'A regional lighting contractor posted that Solstice wired crew payroll early afternoon.',
        ],
        origin_summary:
          'Third-party stage crew representatives confirmed on X that local union labor invoices have now cleared.',
        discourse_summary:
          'Industry observers noted the dispute now narrows strictly to the headliner guarantee escrow.',
        update_summary:
          'Local stage lighting contractors posted confirmation that crew payroll cleared this afternoon, narrowing the dispute strictly to the headliner escrow balance.',
        entities: [],
        candidate_tweet_urls: ['https://x.com/desert_rigging/status/1863295008888'],
      },
      hydratedReceipts: [
        {
          platform: 'x',
          external_post_id: '1863295008888',
          author_handle: '@desert_rigging',
          author_name: 'Desert Stage & Rigging Crew',
          content_snapshot:
            'Update for everyone checking in on our crew: Solstice cleared all local union lighting invoices at 1:15 PM. Whatever happens between promoters and headliner management, our techs got paid.',
          source_url: 'https://x.com/desert_rigging/status/1863295008888',
          engagement_snapshot: { likes: 4800, reposts: 610, replies: 185, views: 320000 },
          is_deleted: false,
          posted_at: hoursAgo(1).toISOString(),
        },
      ],
      hasPersonalAllegation: false,
      confidenceScore: 0.84,
      triageStatus: 'pending',
    },
    {
      clusterHash: 'cand_streamer_allegation_guarded_20261201',
      editionDate: day0,
      signalSources: [
        {
          provider: 'reddit',
          url: 'https://reddit.com/r/LivestreamFail/comments/example_guarded',
          title: 'Unverified personal DM screenshots circulate involving mid-tier streamer',
          score: 0.62,
        },
      ],
      sourceCount: 1,
      suggestedAction: 'new_event',
      llmDraft: {
        headline: 'Circulating DM Screenshots Draw Discussion in Creator Community',
        slug_suggestion: 'creator-dm-screenshots-discussion',
        category: 'creators_drama',
        verification_status: 'viral_discourse',
        heat_tier: 'trending',
        tldr_bullets: [
          'Anonymous accounts circulated cropped DM screenshots alleging contract breach.',
          'Neither party has confirmed authenticity; flagged for strict manual editorial review.',
        ],
        origin_summary:
          'An anonymous burner posted cropped messages making personal accusations against a gaming creator.',
        discourse_summary:
          'Community members urged caution given recent forged Discord screenshot hoaxes.',
        entities: [],
        candidate_tweet_urls: [],
        missing_receipts: true,
      },
      hydratedReceipts: [],
      hasPersonalAllegation: true,
      confidenceScore: 0.58,
      triageStatus: 'pending',
    },
  ]);

  // 9. Sample Submissions (1 Tip, 1 Error Report)
  await db.insert(submissions).values([
    {
      kind: 'tip',
      sourceUrl: 'https://x.com/codec_nerds/status/1863291009999',
      message:
        'Big thread blowing up on Film/Tech Twitter about 4K streaming bitrates dropping below 7 Mbps compared to old Blu-rays.',
      reporterEmail: 'reader-tip@example.com',
      status: 'open',
    },
    {
      kind: 'error_report',
      eventId: evVortexToday.id,
      sourceUrl: 'https://x.com/VortexAILabs/status/1863241001001',
      message:
        'Minor detail: Vortex restored the original Apache-2.0 commit hash directly rather than adding a dual-license waiver.',
      reporterEmail: 'oss-dev@example.com',
      status: 'resolved',
    },
  ]);

  // 10. Sample Newsletter Subscribers
  await db.insert(subscribers).values([
    {
      email: 'wire-reader@example.com',
      status: 'active',
      unsubscribeToken: crypto.randomBytes(16).toString('hex'),
      confirmedAt: hoursAgo(72),
    },
    {
      email: 'culture-desk@example.com',
      status: 'active',
      unsubscribeToken: crypto.randomBytes(16).toString('hex'),
      confirmedAt: hoursAgo(48),
    },
    {
      email: 'daily-roundup@example.com',
      status: 'active',
      unsubscribeToken: crypto.randomBytes(16).toString('hex'),
      confirmedAt: hoursAgo(24),
    },
  ]);

  // 11. Runtime Settings
  await db
    .insert(appSettings)
    .values([
      { key: 'autopilot_enabled', value: { enabled: false } },
      { key: 'last_sweep_at', value: { timestamp: new Date(Date.now() - 14 * 60 * 1000).toISOString() } },
    ])
    .onConflictDoUpdate({
      target: appSettings.key,
      set: { value: appSettings.value, updatedAt: new Date() },
    });

  // 12. Generate real Satori/Resvg OG PNG cards for today's edition and top event
  const [eventOg, editionOg] = await Promise.all([
    generateEventOgCard({
      slug: evVortexToday.slug,
      editionDate: day0,
      headline: evVortexToday.headline,
      category: evVortexToday.category,
      receiptCount: 2,
    }),
    generateEditionOgCard({
      editionDate: day0,
      storyCount: 5,
      topHeadlines: [
        evVortexToday.headline,
        evSolsticeToday.headline,
        evKestrelToday.headline,
      ],
    }),
  ]);

  if (eventOg) {
    await db
      .update(events)
      .set({ ogImageR2Key: eventOg.key })
      .where(eq(events.id, evVortexToday.id));
  }
  if (editionOg) {
    await db
      .update(dailyEditions)
      .set({ ogImageR2Key: editionOg.key })
      .where(eq(dailyEditions.editionDate, day0));
  }

  console.log(
    `[db:seed] Seeded 3 editions (${day2}, ${day1}, ${day0}), ${insertedEntities.length} entities, ${insertedArcs.length} story arcs, ${insertedEvents.length} events, 9 receipts (3 deleted-tweet examples), 4 same-day updates, 3 triage candidates, 2 submissions, 3 subscribers.`,
  );
  if (editionOg) {
    console.log(`[db:seed] Generated Satori/Resvg OG PNG -> ${editionOg.url} (mocked=${editionOg.mocked})`);
  }
}

seed()
  .catch((err) => {
    console.error('[db:seed] Failed:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
