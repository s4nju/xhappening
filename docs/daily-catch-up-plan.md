# xhappening · Story Arcs alongside regular articles

Feature proposal · December 13, 2026 · [Try the interactive walkthrough](daily-catch-up.html)

**Keep publishing regular articles as we do today.** A Story Arc gives readers one place to catch up when a single storyline accumulates enough developments to become difficult to follow. The original articles stay published and discoverable. Following lives entirely on the site.

## 1. The editorial decision

Every new story begins as a normal article. A small development gets a timestamped update. A substantial development can warrant its own normal article, even before an arc exists. Both can contribute to the same eventual timeline.

**Proposed starting rule:** suggest an arc on the third distinct, substantive follow-up to the original report. Count the underlying developments across article updates and separate articles. The first article is the starting point and does not count as an update. Three is a pilot setting for review, not an automatic publishing decision.

| Situation | Action |
| --- | --- |
| One article, no further reporting | Leave it alone |
| One or two developments that still fit in the article | Append updates with evidence. Keep it standalone |
| A significant follow-up with enough material for its own headline | Publish a separate article. Link the earlier reporting |
| Three qualifying follow-ups across one or more articles | Suggest an arc and show the evidence for grouping them |
| An existing arc matches the development | Add the new article or short update to that timeline. Avoid creating a second arc |
| Several reports share only a person, category or broad topic | Keep them separate. Use the existing entity and category pages for discovery |

A development qualifies if it changes what a reader knows about the same incident or unresolved question. Examples include a direct response, a verified new fact, a reversal, a consequence or a decision. Ten posts repeating one response count once. Copy edits, routine reactions, unrelated activity and engagement milestones count zero. Correct errors promptly without using our own mistakes to qualify for an arc.

**The editor’s test:** Would a reader need to reconstruct several turning points to understand the latest report? If a short update still tells the whole story, keep it as an article. Allow manual creation for unusually complex cases. Dismissing a suggestion suppresses repeat prompts until a new qualifying development arrives.

### Worked example from the demo

| Development | What the reader sees |
| --- | --- |
| Monday, 8 pm · A replay omits a live duet | A regular article in the feed |
| Monday, 9 pm · Both guests confirm which song they performed | First update on that article |
| Monday, 10 pm · The producer explains why the recording was held | Second update on the same page |
| Tuesday · The label announces a release date | Third update. An editor can create **The missing Studio Relay duet** or keep the article standalone |
| Friday · The recording returns | Add the outcome to the article or publish a substantial new report. If an arc exists, surface the outcome there and in Following, then mark it resolved |

The adjacent sports story, news article and meme explainer continue through the usual publishing workflow. A viral meme can stay a single explainer forever. A week-long legal dispute can earn an arc. The format and topic do not determine eligibility.

## 2. Reader experience

**Homepage and article pages.** Keep the current edition, ordering, category filters, search, archive, article URLs, Save action and ongoing stories sidebar. Add a compact “Part of [arc title] · View timeline” link and **Follow arc** only on linked coverage. Never add a duplicate timeline card every time an article publishes. A brief “What changed” line can help daily visitors who missed earlier coverage.

**Arc page.** Reuse `/story/[slug]`. Lead with a two-sentence current summary, the latest meaningful change, status and Follow button. Show the original catalyst, dated developments, associated evidence and original article links. Readers can start at the beginning or jump to the latest changes. Preserve older reporting as it appeared with clearly marked corrections. Resolve an arc when the outcome is established. A quiet period alone is insufficient.

**Following.** Save an arc ID and read position on this browser. No account, email, push or newsletter enrollment. Make the browser-only limitation clear. Save still bookmarks an article. Following tracks future changes to an existing arc.

- Show one row per followed arc, unread first. Three new developments in one arc produce one badge and three concise changes.
- Begin at the current published revision, so linking historical coverage never creates a wave of unread entries. Opening the feed alone leaves items unread. Viewing the latest changes or choosing Mark read advances the cursor only through what was displayed.
- Keep quiet arcs in a caught-up section. Show the resolution as a final update, then move it to resolved after it is read. A verified reopening brings it back.
- Support unfollow, clear empty states and a session-only warning when storage is unavailable. Browser data can be cleared and does not sync across devices.

## 3. Explainers remain an optional article format

Keep straight reporting for ordinary news. Use a question when the conversation itself needs explanation. These formats work independently of arcs across the current categories.

| Question | Reporting requirement |
| --- | --- |
| Why is everyone talking about this person? | Identify the trigger and show the person's actual words or actions. Attribute disputed claims |
| Where did this meme come from? | Explain the meaning and distinguish the earliest verifiable use from the person who popularized it |
| What happened on that livestream? | Check the surrounding footage and timestamp. Disclose missing evidence |
| Why is this phrase everywhere? | Explain the original setting, give a typical use and document its spread across communities |

Keep existing editorial safeguards. A joke can be the subject of a sourced explainer without presenting its premise as a true event. Creator and culture discovery improvements can ship independently. No change to homepage ranking or article volume is required to launch arcs.

## 4. Implementation plan

The existing [continuity agent](../apps/api/src/pipeline/editorial/continuity-agent.ts) can propose promotion from a single related prior event. The [orchestrator](../apps/api/src/pipeline/orchestrator.ts) can request automatic creation for a high-confidence match that passes autopilot. Confidence tells us whether reports belong together. A separate check should establish whether the timeline is worth creating.

### A. Recognize related developments without publishing an arc

- Keep existing relationships between articles and their updates. Record normalized development IDs, source references and the editor's decision. Distinguish direct continuations from related context. Deduplicate overlapping articles and updates before counting. No public arc record per article.
- Run the same eligibility check after an update, new article or manual link, including the same-day append path. Show the existing answer, qualifying changes, evidence and proposed summary in the [candidate editor](../apps/admin/src/components/articles/CandidateSectionEditor.tsx). Offer **Create Story Arc**, **Keep as article** and **Edit selection**.
- During the pilot, require approval before creating a new public arc. Remove the preselected creation default and guard the autopilot creation path. Continue ordinary article publication independently. For an approved existing arc, preserve verified continuity matching and normal review gates.
- Keep existing arcs and published links intact. Backtest thresholds of two, three and four developments against editorial judgments. Measure suggested arcs accepted, missed cases and mistaken groupings before automating anything.

### B. Publish one reliable timeline

- Extend the [publisher](../apps/api/src/services/candidate-publisher.ts) to support promotion from one article with several updates as well as from several articles. Lock the source rows, recheck membership and link the selected records in a single transaction. Reuse an existing matching arc or flag conflicting memberships for review. Make retries idempotent.
- The current append path updates the event timestamp and returns a null arc slug. Refresh the linked arc summary, material-change sequence, timestamps and caches on both automatic and manual update paths. Exclude drafts. Give each development a stable ID, evidence, occurrence time and a publication sequence for unread tracking.
- Extend the [story endpoint](../apps/api/src/routes/public.ts) and [timeline](../apps/web/src/pages/story/[slug].astro) to show update text and evidence alongside articles. Do not count a new article and its source update twice. Expose a one-article arc with substantive updates to readers. Keep the [existing two-article indexing rule](../apps/web/src/lib/sitemap.ts) for search until the new page adds enough independent value. Never redirect the original article.
- Let the editor detach an incorrect link, merge duplicate arcs and resolve or reopen a story. Retain canonical redirects and follow state on merges. Material corrections should reach existing followers even when they do not count toward creating a new arc.

### C. Deliver updates to readers

- Add a private browser list of arc IDs and read cursors alongside the existing saved-article functionality. Fetch current summaries and unread changes in a bounded batch. Keep personalized results out of shared caches and avoid logging reading lists.
- When a new verified response changes the summary, publish it once. A correction or resolution can create an unread item. A cosmetic edit or historical backlink cannot. Check for changes on visit, tab return and manual refresh.
- For active arcs only, optionally record an open question, likely source, next check and expiry. Fold these into existing sweeps within budget. A consequential answer can deserve a timeline update even when it lacks the reach to merit a new standalone article.

## 5. Rollout and acceptance

1. **Shadow the rule.** Compare suggestions with editor judgments while the normal feed runs. Do not create public arcs in the experiment. Check same-day bursts, slow follow-ups and unrelated reports about the same public figure.
2. **Ship editor-approved arcs.** Test both choices in the prototype. In the app, confirm promotion preserves article URLs, category visibility, receipts and existing bookmarks. Validate the single-article timeline as well as multi-article arcs.
3. **Ship Following.** Test a quiet day, multiple new updates, a concurrent update while marking read, resolution, unfollow and reactivation. Confirm no duplicate badge, lost change or email.
4. **Evaluate after enough real cases.** Track accepted suggestions, false merges, missed arcs, time spent reviewing, readers opening a timeline from an article and readers returning after an update. Measure return among followers who actually received an update. Watch ordinary article throughput and readership as guardrails. There is no target percentage of articles that must become arcs.
