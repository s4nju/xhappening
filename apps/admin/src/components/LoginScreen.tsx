import { useState, type FormEvent } from 'react';
import brandMark from '../../../web/public/favicon.svg';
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
    <main className="grid min-h-dvh place-items-center p-4">
      <Panel className="w-full max-w-sm space-y-6 p-6 sm:p-8">
        <div className="space-y-2">
          <img src={brandMark} alt="" width="36" height="36" />
          <h1 className="text-2xl font-bold">Editorial desk</h1>
          <p className="text-sm text-secondary">Sign in to What Happened on Twitter.</p>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <Label htmlFor="admin-password">Editor password</Label>
            <Input
              id="admin-password"
              type="password"
              autoComplete="current-password"
              autoFocus
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>

          {error && (
            <p role="alert" className="rounded-lg border border-danger/40 bg-danger/10 p-2.5 text-sm text-danger">
              {error}
            </p>
          )}

          <Button type="submit" disabled={loading} className="w-full" size="lg">
            {loading ? 'Signing in…' : 'Sign in'}
          </Button>
        </form>
      </Panel>
    </main>
  );
}
