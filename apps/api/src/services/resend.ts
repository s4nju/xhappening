import crypto from 'node:crypto';
import { config } from '../config.js';

export interface SendEmailResult {
  sent: boolean;
  mocked: boolean;
  id: string;
  error?: string;
}

export async function sendResendEmail(params: {
  to: string | string[];
  subject: string;
  html: string;
  text?: string;
}): Promise<SendEmailResult> {
  const recipients = Array.isArray(params.to) ? params.to : [params.to];

  if (!config.resendApiKey) {
    const mockId = `mock_${crypto.randomUUID().slice(0, 12)}`;
    console.log(
      `[resend:mock] Email ${mockId} -> ${recipients.join(', ')} | Subject: "${params.subject}"`,
    );
    return { sent: true, mocked: true, id: mockId };
  }

  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.resendApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: config.resendFromEmail,
        to: recipients,
        subject: params.subject,
        html: params.html,
        text: params.text,
      }),
    });

    if (!res.ok) {
      const errorText = await res.text();
      return { sent: false, mocked: false, id: '', error: errorText };
    }

    const body = (await res.json()) as { id?: string };
    return { sent: true, mocked: false, id: body.id ?? 'sent' };
  } catch (err) {
    return {
      sent: false,
      mocked: false,
      id: '',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
