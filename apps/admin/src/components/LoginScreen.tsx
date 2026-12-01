import { useState, type FormEvent } from 'react';
import { Lock, Radio } from 'lucide-react';
import { api } from '@/lib/api';
import { Button, Input, Label, Panel } from '@/components/ui/primitives';

export function LoginScreen({ onSuccess }: { onSuccess: () => void }) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const { data, error: apiErr } = await api.POST('/admin/auth/login', {
        body: { password },
      });
      if (apiErr || !data?.authenticated) {
        const msg =
          apiErr && typeof apiErr === 'object' && 'error' in apiErr
            ? String((apiErr as { error?: string }).error)
            : 'Invalid password or disallowed Origin.';
        setError(msg);
      } else {
        onSuccess();
      }
    } catch {
      setError('Unable to connect to xhappening-api.');
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="min-h-screen bg-[#0A0A0B] flex items-center justify-center p-4">
      <Panel className="w-full max-w-md p-6 sm:p-8 space-y-6">
        <div className="space-y-2 border-b border-[#26262C] pb-4">
          <div className="flex items-center gap-2 wire-mono text-[11px] uppercase tracking-widest text-[#FF3B1D]">
            <Radio className="h-3.5 w-3.5" />
            <span>XHAPPENING.COM // EDITORIAL DESK</span>
          </div>
          <h1 className="font-display text-2xl font-bold text-[#F4F4F5]">
            Wire Triage &amp; CMS Login
          </h1>
          <p className="text-xs text-[#9CA3AF]">
            Protected by PBKDF2 hash verification, HMAC-signed HttpOnly cookies, and strict Origin checks.
          </p>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <Label htmlFor="admin-password">Editor Password</Label>
            <Input
              id="admin-password"
              type="password"
              autoFocus
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Enter editorial password"
            />
          </div>

          {error && (
            <div className="border border-[#EF4444]/60 bg-[#EF4444]/10 p-2.5 wire-mono text-xs text-[#EF4444] rounded-[2px]">
              {error}
            </div>
          )}

          <Button type="submit" disabled={loading} className="w-full" size="lg">
            <Lock className="h-3.5 w-3.5" />
            <span>{loading ? 'AUTHENTICATING...' : 'ENTER EDITORIAL DESK'}</span>
          </Button>
        </form>

        <div className="pt-2 border-t border-[#26262C] wire-mono text-[10px] text-[#71717A] leading-relaxed">
          LOCAL DEV NOTE: If <code className="text-[#D9FF00]">ADMIN_PASSWORD_HASH</code> is unset in{' '}
          <code className="text-[#E4E4E7]">xhappening-api/.env</code>, default dev password is{' '}
          <code className="text-[#D9FF00]">admin1234</code>.
        </div>
      </Panel>
    </div>
  );
}
