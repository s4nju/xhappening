import { useCallback, useEffect, useState } from 'react';
import {
  Bot,
  ExternalLink,
  Inbox,
  Layers,
  LogOut,
  Mail,
  MessageSquareWarning,
  Newspaper,
  Radio,
  RefreshCw,
} from 'lucide-react';
import {
  api,
  PUBLIC_SITE_URL,
  type EntitySummary,
  type EventListItem,
  type StoryArcSummary,
} from '@/lib/api';
import { cn, formatShortTime } from '@/lib/utils';
import { DigestStudioTab } from '@/components/DigestStudioTab';
import { EventsEditionTab } from '@/components/EventsEditionTab';
import { LoginScreen } from '@/components/LoginScreen';
import { StoriesEntitiesTab } from '@/components/StoriesEntitiesTab';
import { SubmissionsTab } from '@/components/SubmissionsTab';
import { TriageQueueTab } from '@/components/TriageQueueTab';
import { Badge, Button, Switch } from '@/components/ui/primitives';

type AdminTab = 'triage' | 'events' | 'stories' | 'submissions' | 'digest';

export function App() {
  const [authChecked, setAuthChecked] = useState(false);
  const [authenticated, setAuthenticated] = useState(false);
  const [activeTab, setActiveTab] = useState<AdminTab>('triage');

  // Shared reference datasets
  const [stories, setStories] = useState<StoryArcSummary[]>([]);
  const [entities, setEntities] = useState<EntitySummary[]>([]);
  const [recentEvents, setRecentEvents] = useState<EventListItem[]>([]);
  const [autopilotEnabled, setAutopilotEnabled] = useState(false);
  const [lastSweepAt, setLastSweepAt] = useState<string | null>(null);
  const [sweeping, setSweeping] = useState(false);

  // Toast feedback
  const [toast, setToast] = useState<{ msg: string; tone: 'ok' | 'err' } | null>(null);

  const notify = useCallback((msg: string, tone: 'ok' | 'err' = 'ok') => {
    setToast({ msg, tone });
    window.setTimeout(() => {
      setToast((curr) => (curr?.msg === msg ? null : curr));
    }, 4000);
  }, []);

  const checkAuth = useCallback(async () => {
    try {
      const { data } = await api.GET('/admin/auth/me');
      setAuthenticated(Boolean(data?.authenticated));
    } catch {
      setAuthenticated(false);
    } finally {
      setAuthChecked(true);
    }
  }, []);

  const loadSharedData = useCallback(async () => {
    const [storiesRes, entitiesRes, eventsRes, settingsRes] = await Promise.all([
      api.GET('/admin/stories'),
      api.GET('/admin/entities'),
      api.GET('/admin/events', { params: { query: { limit: 40 } } }),
      api.GET('/admin/settings'),
    ]);
    if (storiesRes.data) {
      setStories(
        storiesRes.data.stories.filter((s): s is StoryArcSummary => Boolean(s)),
      );
    }
    if (entitiesRes.data) setEntities(entitiesRes.data.entities);
    if (eventsRes.data) setRecentEvents(eventsRes.data.events);
    if (settingsRes.data) {
      setAutopilotEnabled(settingsRes.data.autopilot_enabled);
      setLastSweepAt(settingsRes.data.last_sweep_at);
    }
  }, []);

  useEffect(() => {
    void checkAuth();
  }, [checkAuth]);

  useEffect(() => {
    if (authenticated) {
      void loadSharedData();
    }
  }, [authenticated, loadSharedData]);

  async function handleToggleAutopilot(next: boolean) {
    setAutopilotEnabled(next);
    const { error } = await api.PATCH('/admin/settings/autopilot', {
      body: { enabled: next },
    });
    if (error) {
      setAutopilotEnabled(!next);
      notify('Failed to toggle Autopilot Mode.', 'err');
    } else {
      notify(
        next
          ? 'Autopilot Mode ENABLED — strict multi-source & zero-allegation safety gates active.'
          : 'Autopilot Mode disabled — all stories require manual approval.',
      );
    }
  }

  async function handleManualSweep() {
    setSweeping(true);
    try {
      const { data, error } = await api.POST('/admin/pipeline/sweep');
      if (error || !data) {
        notify('Sweep failed.', 'err');
      } else {
        setLastSweepAt(data.swept_at);
        notify(
          `Sweep complete: ${data.signals_collected} signals, ${data.candidates_created} candidates (${data.note})`,
        );
      }
    } finally {
      setSweeping(false);
    }
  }

  async function handleLogout() {
    await api.POST('/admin/auth/logout');
    setAuthenticated(false);
  }

  if (!authChecked) {
    return (
      <div className="min-h-screen bg-[#0A0A0B] flex items-center justify-center wire-mono text-xs text-[#9CA3AF]">
        VERIFYING EDITORIAL SESSION...
      </div>
    );
  }

  if (!authenticated) {
    return <LoginScreen onSuccess={() => setAuthenticated(true)} />;
  }

  const navItems: Array<{ id: AdminTab; label: string; icon: typeof Inbox }> = [
    { id: 'triage', label: 'Triage Queue', icon: Inbox },
    { id: 'events', label: 'Events & Editions', icon: Newspaper },
    { id: 'stories', label: 'Sagas & Entities', icon: Layers },
    { id: 'submissions', label: 'Submissions', icon: MessageSquareWarning },
    { id: 'digest', label: '8:30 PM Digest', icon: Mail },
  ];

  return (
    <div className="min-h-screen bg-[#0A0A0B] text-[#F4F4F5] flex flex-col">
      {/* Top Editorial Command Bar */}
      <header className="border-b border-[#26262C] bg-[#111114] sticky top-0 z-30">
        <div className="max-w-[1440px] mx-auto px-4 py-2.5 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <Radio className="h-4 w-4 text-[#FF3B1D]" />
            <span className="font-display font-bold text-base tracking-tight uppercase">
              XHAPPENING // ADMIN DESK
            </span>
            <Badge variant="default">LAST SWEEP: {formatShortTime(lastSweepAt)}</Badge>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            {/* Autopilot Mode Control */}
            <div className="flex items-center gap-2 border border-[#26262C] bg-[#0A0A0B] px-2.5 py-1 rounded-[2px]">
              <Bot
                className={cn(
                  'h-3.5 w-3.5',
                  autopilotEnabled ? 'text-[#D9FF00]' : 'text-[#71717A]',
                )}
              />
              <span className="wire-mono text-[10px] uppercase tracking-wider text-[#D4D4D8]">
                AUTOPILOT
              </span>
              <Switch
                checked={autopilotEnabled}
                onCheckedChange={(v) => void handleToggleAutopilot(v)}
                label="Toggle Autopilot Mode"
              />
            </div>

            <Button
              size="sm"
              variant="outline"
              disabled={sweeping}
              onClick={() => void handleManualSweep()}
            >
              <RefreshCw className={cn('h-3.5 w-3.5', sweeping && 'animate-spin')} />
              <span>{sweeping ? 'SWEEPING...' : 'RUN SWEEP'}</span>
            </Button>

            <a
              href={PUBLIC_SITE_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="wire-mono text-[11px] uppercase text-[#9CA3AF] hover:text-[#D9FF00] inline-flex items-center gap-1"
            >
              <span>PUBLIC WIRE</span>
              <ExternalLink className="h-3 w-3" />
            </a>

            <Button size="sm" variant="ghost" onClick={() => void handleLogout()}>
              <LogOut className="h-3.5 w-3.5" />
              <span>LOGOUT</span>
            </Button>
          </div>
        </div>

        {/* Tab Bar */}
        <nav className="border-t border-[#26262C] bg-[#0A0A0B]">
          <div className="max-w-[1440px] mx-auto px-4 flex items-center gap-1 overflow-x-auto">
            {navItems.map((item) => {
              const Icon = item.icon;
              const active = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveTab(item.id)}
                  className={cn(
                    'inline-flex items-center gap-2 px-3.5 py-2.5 wire-mono text-[11px] uppercase tracking-wider border-b-2 transition-colors cursor-pointer whitespace-nowrap',
                    active
                      ? 'border-[#FF3B1D] text-[#F4F4F5] font-semibold'
                      : 'border-transparent text-[#9CA3AF] hover:text-[#F4F4F5]',
                  )}
                >
                  <Icon className="h-3.5 w-3.5" />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </div>
        </nav>
      </header>

      {/* Main Workspace */}
      <main className="flex-1 max-w-[1440px] w-full mx-auto px-4 py-5">
        {activeTab === 'triage' && (
          <TriageQueueTab
            stories={stories}
            events={recentEvents}
            onNotify={notify}
            onDataChanged={() => void loadSharedData()}
          />
        )}
        {activeTab === 'events' && (
          <EventsEditionTab
            stories={stories}
            entities={entities}
            onNotify={notify}
            onRefreshParent={() => void loadSharedData()}
          />
        )}
        {activeTab === 'stories' && (
          <StoriesEntitiesTab
            stories={stories}
            entities={entities}
            onNotify={notify}
            onRefresh={() => void loadSharedData()}
          />
        )}
        {activeTab === 'submissions' && <SubmissionsTab onNotify={notify} />}
        {activeTab === 'digest' && <DigestStudioTab onNotify={notify} />}
      </main>

      {/* Toast Notification Bar */}
      {toast && (
        <div
          role="status"
          className={cn(
            'fixed bottom-4 right-4 z-50 max-w-md border px-4 py-3 rounded-[2px] shadow-2xl wire-mono text-xs',
            toast.tone === 'err'
              ? 'border-[#EF4444] bg-[#1A0D0E] text-[#FCA5A5]'
              : 'border-[#D9FF00] bg-[#141418] text-[#D9FF00]',
          )}
        >
          {toast.msg}
        </div>
      )}
    </div>
  );
}

export default App;
