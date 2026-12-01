import { config } from '../config.js';

export interface TurnstileVerificationResult {
  success: boolean;
  mocked: boolean;
  errorCodes?: string[];
}

export async function verifyTurnstileToken(
  token: string | undefined,
  remoteIp?: string,
): Promise<TurnstileVerificationResult> {
  if (!config.turnstileSecretKey) {
    if (config.isProd) {
      return { success: false, mocked: false, errorCodes: ['missing-secret-key'] };
    }
    console.warn('[turnstile:mock] TURNSTILE_SECRET_KEY unset in dev; bypassing anti-bot check.');
    return { success: true, mocked: true };
  }

  if (!token) {
    return { success: false, mocked: false, errorCodes: ['missing-input-response'] };
  }

  try {
    const form = new URLSearchParams();
    form.set('secret', config.turnstileSecretKey);
    form.set('response', token);
    if (remoteIp) form.set('remoteip', remoteIp);

    const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body: form,
    });

    const data = (await response.json()) as {
      success?: boolean;
      'error-codes'?: string[];
    };

    return {
      success: Boolean(data.success),
      mocked: false,
      errorCodes: data['error-codes'],
    };
  } catch (err) {
    console.error('[turnstile] Verification error:', err);
    return { success: false, mocked: false, errorCodes: ['network-error'] };
  }
}
