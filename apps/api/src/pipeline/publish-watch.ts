import { and, desc, eq, sql } from 'drizzle-orm';
import { config } from '../config.js';
import { db } from '../db/index.js';
import { ingestionCandidates, type PublishSignals } from '../db/schema.js';
import { todayET } from '../lib/time.js';
import {
  CHECK_INTERVAL,
  MAX_CHECKS,
  engagementOf,
  publishAdvice,
  summarizeReplies,
} from './publish-advice.js';
import {
  fetchTwitterApiIoTweetsByIds,
  searchTwitterApiIoPosts,
  COST_PER_ITEM_USD,
} from './providers/twitterapi-io.js';
import { acquirePipelineLease, canSpendProviderBudget, releasePipelineLease } from './state.js';

// Reserve before I/O, including unsuccessful attempts. The provider separately records actual spend.
// Ten first checks (one page of replies each) and four refreshes of three posts = 320 items/day.
async function reserve(date: string, items: number, start: boolean) {
  const { remainingUsd } = await canSpendProviderBudget('twitterapi_io', { usageDate: date });
  if (remainingUsd < items * COST_PER_ITEM_USD) return false;
  const result = await db.execute(sql`
    INSERT INTO app_settings (key, value, updated_at)
    VALUES (${'publish_watch_' + date}, jsonb_build_object('items', ${items}::int, 'starts', ${Number(start)}::int), now())
    ON CONFLICT (key) DO UPDATE SET value = jsonb_build_object(
      'items', (app_settings.value->>'items')::int + ${items},
      'starts', (app_settings.value->>'starts')::int + ${Number(start)}
    ), updated_at = now()
    WHERE (app_settings.value->>'items')::int + ${items} <= 320
      AND (app_settings.value->>'starts')::int + ${Number(start)} <= 10
    RETURNING key
  `);
  return result.rows.length > 0;
}

const live = {
  reserve,
  lookup: fetchTwitterApiIoTweetsByIds,
  async replies(id: string, date: string) {
    const posts = await searchTwitterApiIoPosts(`conversation_id:${id} filter:replies`, date);
    return posts.filter((p) => p.inReplyToStatusId === id).map((p) => p.receipt.content_snapshot);
  },
};

export async function observe(
  state: PublishSignals,
  date: string,
  now: number,
  tools = live,
): Promise<PublishSignals> {
  if (
    state.stopped ||
    state.attempts >= MAX_CHECKS ||
    now < (state.lastAttempt ?? state.startedAt) + CHECK_INTERVAL ||
    now > state.startedAt + CHECK_INTERVAL * (MAX_CHECKS + 1)
  )
    return state;
  const ids = Object.keys(state.observations[0]!.engagement);
  const first = state.attempts === 0;
  if (!ids.length) return { ...state, stopped: 'unavailable' };
  if (!(await tools.reserve(date, ids.length + (first ? 20 : 0), first)))
    return { ...state, stopped: 'budget' };
  const next = { ...state, attempts: state.attempts + 1, lastAttempt: now };
  const metrics = await tools.lookup(ids, date);
  const engagement = engagementOf([...metrics.values()]);
  if (ids.every((id) => id in engagement)) {
    next.observations = [...state.observations, { at: now, engagement }];
  }
  if (first) next.replies = summarizeReplies(await tools.replies(ids[0]!, date));
  if (next.attempts === MAX_CHECKS)
    next.stopped = next.observations.length > 1 ? 'complete' : 'unavailable';
  return next;
}

export async function refreshPublishWatch() {
  if (!config.twitterApiIoKey || !config.enablePublishWatch) return;
  const key = 'publish-watch';
  const lock = await acquirePipelineLease(key, 180);
  if (!lock.acquired) return;
  try {
    const cutoff = Date.now() - CHECK_INTERVAL * (MAX_CHECKS + 1);
    const rows = await db
      .select()
      .from(ingestionCandidates)
      .where(
        and(
          eq(ingestionCandidates.triageStatus, 'pending'),
          sql`(${ingestionCandidates.publishSignals}->>'startedAt')::bigint >= ${cutoff}`,
        ),
      )
      .orderBy(desc(ingestionCandidates.createdAt));
    for (const row of rows) {
      const state = row.publishSignals;
      if (!state || publishAdvice(row)?.monitoring !== 'scheduled') continue;
      const next = await observe(state, todayET(), Date.now());
      if (next === state) continue;
      // Ignore a concurrent edit, redraft or decision. Never change the article or triage status.
      await db
        .update(ingestionCandidates)
        .set({ publishSignals: next })
        .where(
          and(
            eq(ingestionCandidates.id, row.id),
            eq(ingestionCandidates.triageStatus, 'pending'),
            eq(ingestionCandidates.publishSignals, state),
          ),
        );
    }
  } finally {
    await releasePipelineLease(key, lock.ownerId);
  }
}
