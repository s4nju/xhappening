import { ExternalLink } from 'lucide-react';
import type { IngestionCandidate } from '@/lib/api';
import { Badge } from '@/components/ui/primitives';
import type { ParsedContinuityProposal, ParsedVerificationReport } from './candidateDraft';

export function CandidateEvidence({ candidate, continuity, verification }: {
  candidate: IngestionCandidate;
  continuity: ParsedContinuityProposal | null;
  verification: ParsedVerificationReport | null;
}) {
  const warnings = [...(verification?.deterministic_warnings ?? []), ...(verification?.editor_warnings ?? [])];
  return (
    <div className="divide-y divide-line border-b border-line px-4 sm:px-6">
      {continuity?.continuity_rationale && (
        <details className="py-2.5">
          <summary className="cursor-pointer text-sm font-semibold">Story continuity</summary>
          <p className="mt-2 text-sm text-secondary">{continuity.continuity_rationale}</p>
        </details>
      )}
      {verification && (
        <details className="space-y-2.5 py-2.5">
          <summary className="cursor-pointer text-sm font-semibold">Editorial audit</summary>
          {verification.rubric_breakdown && (
            <dl className="grid grid-cols-2 gap-x-6 gap-y-2 sm:grid-cols-3">
              {Object.entries(verification.rubric_breakdown).map(([criterion, score]) => (
                <div key={criterion} className="flex justify-between gap-2 text-xs">
                  <dt className="text-secondary">{criterion.replaceAll('_', ' ')}</dt>
                  <dd className="font-mono">{score}</dd>
                </div>
              ))}
            </dl>
          )}
          {warnings.length > 0 && (
            <ul className="list-disc space-y-1 pl-4 text-xs text-warning">
              {warnings.map((warning, index) => <li key={index}>{warning}</li>)}
            </ul>
          )}
          {verification.claims && verification.claims.length > 0 && (
            <ul className="max-h-64 divide-y divide-line overflow-y-auto text-xs">
              {verification.claims.map((claim, index) => (
                <li key={index} className="flex flex-wrap items-start justify-between gap-1 py-2">
                  <span className="min-w-40 flex-1">{claim.claim}</span>
                  <Badge variant={claim.verdict === 'SUPPORTED' ? 'success' : claim.verdict === 'PARTIALLY_SUPPORTED' ? 'warn' : 'danger'}>
                    {claim.verdict.replaceAll('_', ' ')}
                  </Badge>
                </li>
              ))}
            </ul>
          )}
        </details>
      )}
      <details className="py-2.5">
        <summary className="cursor-pointer text-sm font-semibold">Sources ({candidate.signal_sources.length})</summary>
        <ul className="mt-1 divide-y divide-line">
          {candidate.signal_sources.map((source, index) => (
            <li key={index}>
              <a href={source.url} target="_blank" rel="noreferrer"
                className="flex items-start justify-between gap-2 py-2 text-sm hover:text-accent">
                <span>{source.title} <span className="text-xs text-secondary">· {source.provider}</span></span>
                <ExternalLink aria-hidden="true" className="size-3.5 shrink-0 text-secondary" />
              </a>
            </li>
          ))}
        </ul>
      </details>
    </div>
  );
}
