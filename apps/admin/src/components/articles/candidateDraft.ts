import type { Category, IngestionCandidate } from '@/lib/api';

export interface DraftFields {
  action: 'new_event' | 'append_update';
  matchedEventId: string;
  storyArcId: string;
  headline: string;
  category: Category;
  tldrText: string;
  backgroundContext: string;
  originSummary: string;
  discourseSummary: string;
  updateSummary: string;
  createNewStoryArc: boolean;
  newStoryArcTitle: string;
  newStoryArcSummary: string;
  updateArcSummary: boolean;
  posterR2Key: string | null;
  posterUrl: string | null;
}

export interface ParsedContinuityProposal {
  action?: string;
  continuity_rationale?: string;
  continuity_confidence?: number;
  proposed_arc_summary_update?: string | null;
  proposed_new_story_arc?: {
    title?: string;
    current_summary?: string;
  } | null;
  related_prior_event_ids?: string[];
  related_event_ids?: string[];
}

export interface ParsedVerificationReport {
  reviewed_evidence?: {
    sources: Array<{ id: string; title: string; url: string; tier: number }>;
    reaction_only: boolean;
  };
  passed?: boolean;
  critical_failures?: number;
  unsupported_claims?: number;
  contradicted_claims?: number;
  quote_mismatches?: number;
  defamation_backstop_triggered?: boolean;
  defamation_risk_level?: string;
  parody_or_satire_catalyst?: boolean;
  deterministic_warnings?: string[];
  editor_warnings?: string[];
  rubric_breakdown?: Record<string, number>;
  claims?: Array<{ claim: string; verdict: string; evidence_ids?: string[]; note?: string }>;
}

export function extractDraft(cand: IngestionCandidate): DraftFields {
  const d = (cand.llm_draft ?? {}) as Record<string, unknown>;
  const bullets = Array.isArray(d.tldr_bullets) ? d.tldr_bullets.map(String) : [];
  const cp = (cand.continuity_proposal ?? null) as ParsedContinuityProposal | null;
  const proposeNewArc = cp?.action === 'promote_prior_events_to_new_arc' && Boolean(cp.proposed_new_story_arc?.title);

  return {
    action: cand.suggested_action === 'append_update' ? 'append_update' : 'new_event',
    matchedEventId: cand.matched_event_id ?? '',
    storyArcId: cand.matched_story_arc_id ?? '',
    headline: typeof d.headline === 'string' ? d.headline : '',
    category: (typeof d.category === 'string' ? d.category : 'memes_viral') as Category,
    tldrText: bullets.join('\n'),
    backgroundContext: typeof d.background_context === 'string' ? d.background_context : '',
    originSummary: typeof d.origin_summary === 'string' ? d.origin_summary : '',
    discourseSummary: typeof d.discourse_summary === 'string' ? d.discourse_summary : '',
    updateSummary: typeof d.update_summary === 'string' && d.update_summary ? d.update_summary :
      typeof d.origin_summary === 'string' ? d.origin_summary : '',
    createNewStoryArc: proposeNewArc,
    newStoryArcTitle: cp?.proposed_new_story_arc?.title ?? '',
    newStoryArcSummary: cp?.proposed_new_story_arc?.current_summary ?? '',
    updateArcSummary: Boolean(cp?.proposed_arc_summary_update),
    posterR2Key: null,
    posterUrl: null,
  };
}

