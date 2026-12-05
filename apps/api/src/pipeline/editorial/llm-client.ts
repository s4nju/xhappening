import type { z } from 'zod';
import { config } from '../../config.js';
import { getOpenRouterProviderRouting } from '../openrouter-routing.js';
import {
  canSpendProviderBudget,
  PipelineBudgetCapError,
  PipelineConfigError,
  recordProviderFailure,
  recordProviderSuccess,
  recordProviderUsage,
} from '../state.js';
import {
  editorialConfig,
  estimateFallbackModelCostUsd,
  getModelFamily,
  type RoleModelSpec,
} from './editorial-config.js';

export interface LlmCallUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface LlmJsonResult<T> {
  data: T;
  usage: LlmCallUsage;
}

interface OpenRouterCompletionResponse {
  choices?: Array<{
    finish_reason?: string | null;
    native_finish_reason?: string | null;
    message?: { content?: string | Array<{ type?: string; text?: string }> };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    completion_tokens_details?: {
      reasoning_tokens?: number;
    };
    cost?: number;
    total_cost?: number;
  };
}

export function extractJsonFromLlmText(raw: string): string {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) return fenced[1].trim();
  const firstObj = raw.indexOf('{');
  const lastObj = raw.lastIndexOf('}');
  if (firstObj >= 0 && lastObj > firstObj) return raw.slice(firstObj, lastObj + 1);
  return raw.trim();
}

export function formatZodValidationErrors(error: z.ZodError): string {
  const counts = new Map<string, { normPath: string; examplePath: string; message: string; count: number }>();
  for (const issue of error.issues) {
    const exactPath = issue.path.length > 0 ? issue.path.join('.') : '<root>';
    const normPath =
      issue.path.length > 0
        ? issue.path.map((seg) => (typeof seg === 'number' ? '[*]' : String(seg))).join('.')
        : '<root>';
    const key = `${normPath}::${issue.message}`;
    const existing = counts.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      counts.set(key, { normPath, examplePath: exactPath, message: issue.message, count: 1 });
    }
  }
  const parts: string[] = [];
  for (const entry of counts.values()) {
    const label = entry.count > 1 ? `${entry.normPath} (x${entry.count})` : entry.examplePath;
    parts.push(`${label}: ${entry.message}`);
  }
  return parts.join('; ').slice(0, 800);
}

export function assertCrossModelConfiguration(): {
  ok: boolean;
  warnings: string[];
} {
  const warnings: string[] = [];
  const writerFamily = getModelFamily(editorialConfig.models.writer.model);
  const verifierFamily = getModelFamily(editorialConfig.models.verifier.model);
  const editorFamily = getModelFamily(editorialConfig.models.editor.model);

  if (writerFamily === verifierFamily) {
    warnings.push(
      `Cross-model verification violated: WRITER_LLM_MODEL (${editorialConfig.models.writer.model}) and VERIFIER_LLM_MODEL (${editorialConfig.models.verifier.model}) share family "${writerFamily}".`,
    );
  }
  if (writerFamily === editorFamily) {
    warnings.push(
      `Cross-model critique violated: WRITER_LLM_MODEL (${editorialConfig.models.writer.model}) and EDITOR_LLM_MODEL (${editorialConfig.models.editor.model}) share family "${writerFamily}".`,
    );
  }
  return { ok: warnings.length === 0, warnings };
}

/**
 * Optional non-fatal boot validation against OpenRouter /api/v1/models
 * so missing or deprecated model slugs surface immediately in startup logs.
 */
export async function validateEditorialModelsOnBoot(): Promise<void> {
  const cross = assertCrossModelConfiguration();
  for (const w of cross.warnings) {
    console.warn(`[editorial:config:WARN] ${w}`);
  }

  if (!editorialConfig.validateModelsOnBoot || !config.openrouterApiKey) return;

  try {
    const res = await fetch('https://openrouter.ai/api/v1/models', {
      headers: { Authorization: `Bearer ${config.openrouterApiKey}` },
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return;

    const payload = (await res.json()) as { data?: Array<{ id?: string }> };
    const available = new Set((payload.data ?? []).map((m) => m.id).filter(Boolean));
    if (available.size === 0) return;

    const configured = Object.entries(editorialConfig.models).map(([role, spec]) => ({
      role,
      slug: spec.model,
    }));
    const missing = configured.filter((c) => !available.has(c.slug));
    if (missing.length > 0) {
      console.warn(
        `[editorial:config:WARN] Configured OpenRouter model slug(s) not listed by /api/v1/models: ${missing
          .map((m) => `${m.role}=${m.slug}`)
          .join(', ')}. Override in editorial-config.ts or .env if needed.`,
      );
    }
  } catch {
    // Non-fatal boot check
  }
}

export async function isBudgetDowngraded(editionDate: string): Promise<boolean> {
  const budget = await canSpendProviderBudget('openrouter', { usageDate: editionDate });
  if (budget.capUsd <= 0) return false;
  return budget.spentUsd >= budget.capUsd * editorialConfig.budgets.budgetDowngradeRatio;
}

export async function selectRoleModelSpec(
  role: 'cluster' | 'investigator' | 'vision' | 'writer' | 'verifier' | 'editor',
  editionDate: string,
): Promise<{ spec: RoleModelSpec; downgraded: boolean }> {
  const downgraded = await isBudgetDowngraded(editionDate);
  if (downgraded && role === 'writer') {
    return { spec: editorialConfig.models.fallbackWriter, downgraded: true };
  }
  if (downgraded && (role === 'verifier' || role === 'editor')) {
    return { spec: editorialConfig.models.fallbackEditor, downgraded: true };
  }
  return { spec: editorialConfig.models[role], downgraded };
}

async function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function normalizeMessageText(
  content: string | Array<{ type?: string; text?: string }> | undefined,
): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => part.text ?? '').join('\n');
  }
  return '';
}

async function executeOpenRouterChat(params: {
  spec: RoleModelSpec;
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: unknown }>;
  jsonMode: boolean;
  editionDate: string;
  signal?: AbortSignal;
  titleTag: string;
}): Promise<{
  text: string;
  finishReason: string | null;
  reasoningTokens: number | null;
  usage: LlmCallUsage;
}> {
  if (!config.openrouterApiKey) {
    throw new PipelineConfigError('OPENROUTER_API_KEY is required for live editorial LLM calls.');
  }

  const budget = await canSpendProviderBudget('openrouter', { usageDate: params.editionDate });
  if (!budget.allowed) {
    throw new PipelineBudgetCapError('openrouter', budget.spentUsd, budget.capUsd);
  }

  const requestBody: Record<string, unknown> = {
    model: params.spec.model,
    provider: getOpenRouterProviderRouting(params.spec.model),
    temperature: params.spec.temperature,
    max_tokens: params.spec.maxOutputTokens,
    usage: { include: true },
    messages: params.messages,
  };
  if (params.jsonMode) {
    requestBody.response_format = { type: 'json_object' };
  }
  if (params.spec.reasoningEffort === 'none') {
    requestBody.reasoning = { enabled: false };
  } else {
    requestBody.reasoning = { effort: params.spec.reasoningEffort };
  }

  let lastErr: Error | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await sleep(1200 * attempt);
    try {
      const combinedSignal = params.signal
        ? AbortSignal.any([params.signal, AbortSignal.timeout(editorialConfig.limits.llmCallTimeoutMs)])
        : AbortSignal.timeout(editorialConfig.limits.llmCallTimeoutMs);

      const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.openrouterApiKey}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': 'https://xhappening.com',
          'X-Title': `xhappening ${params.titleTag}`,
        },
        body: JSON.stringify(requestBody),
        signal: combinedSignal,
      });

      if (res.status === 429 || res.status >= 500) {
        const errText = (await res.text()).slice(0, 260);
        lastErr = new Error(`OpenRouter HTTP ${res.status}: ${errText}`);
        continue;
      }

      if (!res.ok) {
        const errText = (await res.text()).slice(0, 300);
        await recordProviderFailure('openrouter', `HTTP ${res.status}: ${errText}`);
        throw new Error(`OpenRouter HTTP ${res.status}: ${errText}`);
      }

      const body = (await res.json()) as OpenRouterCompletionResponse;
      const inputTokens = body.usage?.prompt_tokens ?? 2_000;
      const outputTokens = body.usage?.completion_tokens ?? 600;
      const reportedCost = body.usage?.cost ?? body.usage?.total_cost;
      const costUsd =
        typeof reportedCost === 'number' && Number.isFinite(reportedCost) && reportedCost >= 0
          ? reportedCost
          : estimateFallbackModelCostUsd(params.spec.model, inputTokens, outputTokens);

      await recordProviderUsage({
        provider: 'openrouter',
        usageDate: params.editionDate,
        requests: 1,
        inputTokens,
        outputTokens,
        estimatedCostUsd: costUsd,
      });
      await recordProviderSuccess('openrouter');

      const choice = body.choices?.[0];
      const text = normalizeMessageText(choice?.message?.content);
      const finishReason = choice?.finish_reason ?? choice?.native_finish_reason ?? null;
      const reasoningTokens =
        typeof body.usage?.completion_tokens_details?.reasoning_tokens === 'number'
          ? body.usage.completion_tokens_details.reasoning_tokens
          : null;
      return {
        text,
        finishReason,
        reasoningTokens,
        usage: {
          model: params.spec.model,
          inputTokens,
          outputTokens,
          costUsd,
        },
      };
    } catch (err) {
      if (err instanceof PipelineBudgetCapError || err instanceof PipelineConfigError) throw err;
      lastErr = err instanceof Error ? err : new Error(String(err));
      if (params.signal?.aborted) break;
    }
  }

  await recordProviderFailure('openrouter', lastErr?.message ?? 'OpenRouter call failed');
  throw lastErr ?? new Error('OpenRouter request failed');
}

/**
 * Typed JSON completion with strict Zod validation and automatic 1-shot JSON-repair retry.
 */
export async function callEditorialLlmJson<TSchema extends z.ZodTypeAny>(params: {
  role: 'cluster' | 'investigator' | 'writer' | 'verifier' | 'editor';
  systemPrompt: string;
  userPayload: string;
  schema: TSchema;
  editionDate: string;
  signal?: AbortSignal;
  titleTag: string;
}): Promise<LlmJsonResult<z.infer<TSchema>>> {
  const { spec } = await selectRoleModelSpec(params.role, params.editionDate);
  const first = await executeOpenRouterChat({
    spec,
    messages: [
      { role: 'system', content: params.systemPrompt },
      { role: 'user', content: params.userPayload },
    ],
    jsonMode: true,
    editionDate: params.editionDate,
    signal: params.signal,
    titleTag: params.titleTag,
  });

  const tryParse = (
    raw: string,
  ):
    | { success: true; data: z.infer<TSchema> }
    | { success: false; kind: 'json_parse' | 'zod_validation'; summary: string } => {
    let json: unknown;
    try {
      json = JSON.parse(extractJsonFromLlmText(raw)) as unknown;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, kind: 'json_parse', summary: msg.slice(0, 400) };
    }
    const validated = params.schema.safeParse(json);
    if (validated.success) {
      return { success: true, data: validated.data };
    }
    return {
      success: false,
      kind: 'zod_validation',
      summary: formatZodValidationErrors(validated.error),
    };
  };

  const parsed1 = tryParse(first.text);
  if (parsed1.success) {
    return { data: parsed1.data, usage: first.usage };
  }

  const isTruncated =
    first.finishReason === 'length' || first.usage.outputTokens >= spec.maxOutputTokens;
  console.warn(
    `[editorial:${params.titleTag}] Attempt 1 failed (${parsed1.kind}, model=${spec.model}, finish_reason=${first.finishReason ?? 'unknown'}, outputTokens=${first.usage.outputTokens}/${spec.maxOutputTokens}${first.reasoningTokens !== null ? `, reasoningTokens=${first.reasoningTokens}` : ''}): ${parsed1.summary}`,
  );

  // 1-shot repair turn: if truncated at max_tokens, bump budget and disable reasoning
  const repairSpec: RoleModelSpec = isTruncated
    ? {
        ...spec,
        reasoningEffort: 'none',
        maxOutputTokens: Math.min(Math.max(spec.maxOutputTokens * 2, 6000), 12000),
      }
    : spec;

  const repairMessages: Array<{ role: 'system' | 'user' | 'assistant'; content: unknown }> =
    isTruncated
      ? [
          { role: 'system', content: params.systemPrompt },
          { role: 'user', content: params.userPayload },
          {
            role: 'user',
            content:
              'Your previous response was truncated at the token limit before completing valid JSON. Return ONLY concise, complete, valid JSON strictly matching the required schema with no markdown fences or commentary.',
          },
        ]
      : [
          { role: 'system', content: params.systemPrompt },
          { role: 'user', content: params.userPayload },
          { role: 'assistant', content: first.text.slice(0, 4_000) },
          {
            role: 'user',
            content: `Your previous JSON failed schema validation (${parsed1.summary}). Return ONLY valid JSON strictly matching the required schema with no markdown fences or commentary.`,
          },
        ];

  const repair = await executeOpenRouterChat({
    spec: repairSpec,
    messages: repairMessages,
    jsonMode: true,
    editionDate: params.editionDate,
    signal: params.signal,
    titleTag: `${params.titleTag}-repair`,
  });

  const parsed2 = tryParse(repair.text);
  const combinedUsage: LlmCallUsage = {
    model: spec.model,
    inputTokens: first.usage.inputTokens + repair.usage.inputTokens,
    outputTokens: first.usage.outputTokens + repair.usage.outputTokens,
    costUsd: first.usage.costUsd + repair.usage.costUsd,
  };

  if (parsed2.success) {
    return { data: parsed2.data, usage: combinedUsage };
  }

  console.warn(
    `[editorial:${params.titleTag}] Repair failed (${parsed2.kind}, model=${repairSpec.model}, finish_reason=${repair.finishReason ?? 'unknown'}, outputTokens=${repair.usage.outputTokens}/${repairSpec.maxOutputTokens}): ${parsed2.summary} | tail=${JSON.stringify(repair.text.slice(-200))}`,
  );

  const label = parsed2.kind === 'json_parse' ? 'JSON parse' : 'Zod validation';
  throw new Error(
    `[editorial:${params.titleTag}] ${label} failed after JSON repair (finish_reason=${repair.finishReason ?? 'unknown'}, outputTokens=${repair.usage.outputTokens}/${repairSpec.maxOutputTokens}): ${parsed2.summary}`,
  );
}

/**
 * Conditional Vision OCR / Image Description call for screenshot-heavy tweets.
 */
export async function callEditorialVisionOcr(params: {
  imageDataUrl: string;
  editionDate: string;
  signal?: AbortSignal;
}): Promise<{ text: string; usage: LlmCallUsage }> {
  const { spec } = await selectRoleModelSpec('vision', params.editionDate);
  const res = await executeOpenRouterChat({
    spec,
    messages: [
      {
        role: 'system',
        content:
          'You are a factual forensic transcriber. Transcribe all visible text in the attached image verbatim and concisely describe factual visual elements (charts, document headers, screenshots). Do NOT speculate, editorialize, or assume unshown context. Max 900 chars.',
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Transcribe visible text verbatim and summarize objective visual content:' },
          { type: 'image_url', image_url: { url: params.imageDataUrl } },
        ],
      },
    ],
    jsonMode: false,
    editionDate: params.editionDate,
    signal: params.signal,
    titleTag: 'vision-ocr',
  });
  return { text: res.text, usage: res.usage };
}
