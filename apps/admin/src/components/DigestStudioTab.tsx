import { useCallback, useEffect, useState } from 'react';
import { Check, Copy, Download, Mail, Send } from 'lucide-react';
import { api } from '@/lib/api';
import { formatShortTime, todayET } from '@/lib/utils';
import { Badge, Button, Input, Label, Panel } from '@/components/ui/primitives';

interface DigestPreview {
  edition_date: string;
  subject: string;
  html: string;
  text: string;
  social_thread: string[];
  og_image_url: string | null;
  active_daily_subscribers: number;
  digest_sent_at: string | null;
}

export function DigestStudioTab({
  onNotify,
}: {
  onNotify: (msg: string, tone?: 'ok' | 'err') => void;
}) {
  const [date, setDate] = useState(todayET());
  const [preview, setPreview] = useState<DigestPreview | null>(null);
  const [testEmail, setTestEmail] = useState('');
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const loadPreview = useCallback(async () => {
    setLoading(true);
    try {
      const { data } = await api.GET('/admin/digest/{date}/preview', {
        params: { path: { date } },
      });
      setPreview(data ?? null);
    } finally {
      setLoading(false);
    }
  }, [date]);

  useEffect(() => {
    void loadPreview();
  }, [loadPreview]);

  async function copyText(key: string, text: string) {
    await navigator.clipboard.writeText(text);
    setCopiedKey(key);
    onNotify('Copied to clipboard.');
    setTimeout(() => setCopiedKey(null), 1500);
  }

  async function handleSend(isTest: boolean) {
    if (isTest && !testEmail.trim()) {
      onNotify('Enter a test email address first.', 'err');
      return;
    }
    setSending(true);
    try {
      const { data, error } = await api.POST('/admin/digest/{date}/send', {
        params: { path: { date } },
        body: isTest ? { test_email: testEmail.trim() } : {},
      });
      if (error || !data) {
        onNotify('Digest send failed.', 'err');
      } else {
        onNotify(
          `${isTest ? 'Test digest' : '8:30 PM ET broadcast'} sent to ${data.recipients_count} recipient(s)${data.mocked ? ' (dev mock)' : ''}.`,
        );
        await loadPreview();
      }
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="space-y-5">
      {/* Digest Studio Controls */}
      <Panel className="p-4 sm:p-5 flex flex-wrap items-end justify-between gap-4">
        <div className="flex flex-wrap items-end gap-4">
          <div>
            <Label>Edition Date (US-ET)</Label>
            <Input
              type="date"
              value={date}
              onChange={(e) => setDate(e.target.value)}
              className="w-40 wire-mono text-xs"
            />
          </div>

          {preview && (
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <Badge variant="lime">{preview.active_daily_subscribers} DAILY SUBSCRIBERS</Badge>
                {preview.digest_sent_at ? (
                  <Badge variant="emerald">SENT {formatShortTime(preview.digest_sent_at)}</Badge>
                ) : (
                  <Badge variant="warn">NOT BROADCAST YET</Badge>
                )}
              </div>
              <div className="wire-mono text-xs text-[#9CA3AF]">SUBJECT: {preview.subject}</div>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-end gap-2">
          <div>
            <Label>Send Test Email</Label>
            <div className="flex gap-1.5">
              <Input
                type="email"
                placeholder="editor@xhappening.com"
                value={testEmail}
                onChange={(e) => setTestEmail(e.target.value)}
                className="w-52"
              />
              <Button
                variant="outline"
                size="md"
                disabled={sending}
                onClick={() => void handleSend(true)}
              >
                <Mail className="h-3.5 w-3.5" />
                <span>TEST</span>
              </Button>
            </div>
          </div>

          <Button
            variant="default"
            size="md"
            disabled={sending || !preview}
            onClick={() => void handleSend(false)}
          >
            <Send className="h-3.5 w-3.5" />
            <span>BROADCAST 8:30 PM DIGEST</span>
          </Button>
        </div>
      </Panel>

      {loading || !preview ? (
        <Panel className="p-8 wire-mono text-xs text-[#71717A]">
          COMPILING 8:30 PM ET DIGEST PREVIEW...
        </Panel>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          {/* Left: Live Resend HTML Email Preview */}
          <Panel className="lg:col-span-7 overflow-hidden">
            <div className="px-4 py-2.5 bg-[#0A0A0B] border-b border-[#26262C] flex items-center justify-between wire-mono text-[11px] text-[#9CA3AF]">
              <span>RESEND EMAIL PREVIEW (HTML)</span>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => void copyText('html', preview.html)}
              >
                {copiedKey === 'html' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                <span>COPY HTML</span>
              </Button>
            </div>
            <iframe
              title="Daily Digest Email Preview"
              sandbox=""
              srcDoc={preview.html}
              className="w-full h-[640px] bg-[#0A0A0B]"
            />
          </Panel>

          {/* Right: Social Thread Exporter + Magazine OG PNG Card */}
          <div className="lg:col-span-5 space-y-5">
            {preview.og_image_url && (
              <Panel className="overflow-hidden">
                <div className="px-4 py-2.5 bg-[#0A0A0B] border-b border-[#26262C] flex items-center justify-between wire-mono text-[11px] text-[#9CA3AF]">
                  <span>MAGAZINE SHARE CARD (1200×630 PNG)</span>
                  <a
                    href={preview.og_image_url}
                    download={`xhappening-${preview.edition_date}.png`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-[#D9FF00] hover:underline"
                  >
                    <Download className="h-3.5 w-3.5" />
                    <span>DOWNLOAD PNG</span>
                  </a>
                </div>
                <img
                  src={preview.og_image_url}
                  alt={`OG card for ${preview.edition_date}`}
                  className="w-full block border-t border-[#26262C]"
                />
              </Panel>
            )}

            <Panel className="p-4 space-y-3">
              <div className="flex items-center justify-between border-b border-[#26262C] pb-2.5">
                <span className="wire-mono text-[11px] uppercase tracking-wider text-[#D9FF00] font-semibold">
                  X / BLUESKY / THREADS RECAP ({preview.social_thread.length} POSTS)
                </span>
                <Button
                  size="sm"
                  variant="lime"
                  onClick={() =>
                    void copyText('full-thread', preview.social_thread.join('\n\n---\n\n'))
                  }
                >
                  {copiedKey === 'full-thread' ? (
                    <Check className="h-3.5 w-3.5" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                  <span>COPY FULL THREAD</span>
                </Button>
              </div>

              <div className="space-y-2.5">
                {preview.social_thread.map((post, idx) => (
                  <div
                    key={idx}
                    className="border border-[#26262C] bg-[#0A0A0B] p-3 rounded-[2px] space-y-2"
                  >
                    <div className="flex items-center justify-between wire-mono text-[10px] text-[#9CA3AF]">
                      <span>
                        POST {idx + 1}/{preview.social_thread.length} ·{' '}
                        <strong className={post.length > 280 ? 'text-[#EF4444]' : 'text-[#10B981]'}>
                          {post.length}/280
                        </strong>
                      </span>
                      <button
                        type="button"
                        onClick={() => void copyText(`post-${idx}`, post)}
                        className="text-[#D9FF00] hover:underline cursor-pointer uppercase"
                      >
                        {copiedKey === `post-${idx}` ? 'COPIED ✓' : 'COPY'}
                      </button>
                    </div>
                    <p className="text-xs text-[#E4E4E7] whitespace-pre-line leading-relaxed">
                      {post}
                    </p>
                  </div>
                ))}
              </div>
            </Panel>
          </div>
        </div>
      )}
    </div>
  );
}
