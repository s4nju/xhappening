import createClient from 'openapi-fetch';
import type { components, paths } from '@xhappening/api-types';

export const API_URL = (import.meta.env.VITE_API_URL || 'http://localhost:8787').replace(/\/+$/, '');
// Copied announcements go public. Never bake a deployment hostname into them.
export const PUBLIC_SITE_URL = import.meta.env.PROD
  ? 'https://xhappening.com'
  : (import.meta.env.VITE_PUBLIC_SITE_URL || 'http://localhost:4321').replace(/\/+$/, '');

export const api = createClient<paths>({
  baseUrl: API_URL,
  credentials: 'include',
});

export type Category = components['schemas']['Category'];
export type HeatTier = NonNullable<components['schemas']['HeatTier']>;
export type VerificationStatus = NonNullable<components['schemas']['VerificationStatus']>;
export type EditorialState = components['schemas']['EditorialState'];
export type EntityType = components['schemas']['EntityType'];
export type StoryArcStatus = components['schemas']['StoryArcStatus'];
export type EventListItem = components['schemas']['EventListItem'];
export type EventDetail = components['schemas']['AdminEventDetail'];
export type Receipt = components['schemas']['Receipt'];
export type EventUpdate = components['schemas']['EventUpdate'];
export type EntitySummary = components['schemas']['EntitySummary'];
export type StoryArcSummary = NonNullable<components['schemas']['StoryArcSummary']>;
export type DailyEditionPayload = components['schemas']['DailyEditionPayload'];
export type IngestionCandidate = components['schemas']['IngestionCandidate'];
export type Submission = components['schemas']['Submission'];

async function uploadImageFile(endpoint: '/admin/uploads/receipt-image' | '/admin/uploads/poster-image', file: File): Promise<{
  r2_key: string;
  url: string;
  bytes: number;
  mocked: boolean;
}> {
  const formData = new FormData();
  formData.append('file', file);
  const res = await fetch(`${API_URL}${endpoint}`, {
    method: 'POST',
    credentials: 'include',
    body: formData,
  });
  const json = (await res.json()) as {
    r2_key?: string;
    url?: string;
    bytes?: number;
    mocked?: boolean;
    error?: string;
  };
  if (!res.ok || !json.r2_key || !json.url) {
    throw new Error(json.error || 'Image upload failed');
  }
  return {
    r2_key: json.r2_key,
    url: json.url,
    bytes: json.bytes ?? 0,
    mocked: Boolean(json.mocked),
  };
}

export function uploadReceiptImageFile(file: File) {
  return uploadImageFile('/admin/uploads/receipt-image', file);
}

export function uploadPosterImageFile(file: File) {
  return uploadImageFile('/admin/uploads/poster-image', file);
}
