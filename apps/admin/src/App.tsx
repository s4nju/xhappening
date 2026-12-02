import { useCallback, useEffect, useState } from 'react';
import { ExternalLink, LogOut } from 'lucide-react';
import brandMark from '../../web/public/favicon.svg';
import {
  api,
  PUBLIC_SITE_URL,
  type EntitySummary,
  type EventListItem,
  type StoryArcSummary,
} from '@/lib/api';
import { cn } from '@/lib/utils';
import { DigestStudioTab } from '@/components/DigestStudioTab';
import { EventsEditionTab } from '@/components/EventsEditionTab';
import { LoginScreen } from '@/components/LoginScreen';
import {
  PipelineControlMenu,
  type PipelineTelemetry,
} from '@/components/PipelineControlMenu';
import { StoriesEntitiesTab } from '@/components/StoriesEntitiesTab';
import { SubmissionsTab } from '@/components/SubmissionsTab';
import { TriageQueueTab } from '@/components/TriageQueueTab';
import { Button } from '@/components/ui/primitives';

const sections = {
  triage: 'Triage queue',
  events: 'Events & editions',
  stories: 'Sagas & entities',
  submissions: 'Submissions',
  digest: '8:30 PM digest',
} as const;

type AdminTab = keyof typeof sections;
const sectionIds = Object.keys(sections) as AdminTab[];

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
  const [pipelineTelemetry, setPipelineTelemetry] = useState<PipelineTelemetry | null>(null);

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
      setPipelineTelemetry(settingsRes.data.pipeline);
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

  async function handleLogout() {
    await api.POST('/admin/auth/logout');
    setAuthenticated(false);
  }

  if (!authChecked) {
    return (
      <div role="status" className="flex min-h-dvh items-center justify-center text-sm text-secondary">
        Checking your session…
      </div>
    );
  }

  if (!authenticated) {
    return <LoginScreen onSuccess={() => setAuthenticated(true)} />;
  }

  return (
    <div className="min-h-dvh">
      <header className="sticky top-0 z-30 border-b border-line bg-bg/85 backdrop-blur-md">
        <div className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-2 px-4 sm:px-6">
          <div className="flex min-w-0 items-center gap-2.5">
            <img src={brandMark} alt="" width="32" height="32" className="shrink-0" />
            <div className="min-w-0">
              <p className="truncate font-display text-base leading-tight font-bold">Editorial desk</p>
              <p className="hidden truncate text-xs text-secondary sm:block">What Happened on Twitter</p>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1 sm:gap-3">
            <a
              href={PUBLIC_SITE_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex h-9 items-center gap-1.5 rounded-full px-2 text-xs font-semibold text-accent hover:bg-accent/10 sm:text-sm"
            >
              Public site
              <ExternalLink aria-hidden="true" className="size-3.5" />
            </a>
            <Button size="sm" variant="ghost" onClick={() => void handleLogout()}>
              <LogOut aria-hidden="true" className="size-3.5" />
              Log out
            </Button>
          </div>
        </div>
        <nav aria-label="Editorial sections" className="mx-auto max-w-6xl overflow-x-auto px-4 sm:px-6">
          <div className="flex w-max gap-1 sm:gap-3">
            {sectionIds.map((id) => (
              <button
                key={id}
                type="button"
                aria-current={activeTab === id ? 'page' : undefined}
                onClick={() => setActiveTab(id)}
                className={cn(
                  'relative h-11 cursor-pointer px-3 text-sm whitespace-nowrap hover:bg-surface focus-visible:-outline-offset-2',
                  activeTab === id
                    ? 'font-semibold text-ink after:absolute after:inset-x-3 after:bottom-0 after:h-[3px] after:rounded-t-full after:bg-accent'
                    : 'text-secondary hover:text-ink',
                )}
              >
                {sections[id]}
              </button>
            ))}
          </div>
        </nav>
      </header>

      <main className="mx-auto w-full max-w-6xl px-4 pt-6 pb-12 sm:px-6 sm:pt-8">
        <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-2xl font-bold sm:text-3xl">{sections[activeTab]}</h1>
          <PipelineControlMenu
            autopilotEnabled={autopilotEnabled}
            lastSweepAt={lastSweepAt}
            telemetry={pipelineTelemetry}
            onToggleAutopilot={handleToggleAutopilot}
            onNotify={notify}
            onRefresh={loadSharedData}
          />
        </div>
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

      {toast && (
        <div
          role="status"
          className={cn(
            'fixed right-4 bottom-4 z-50 max-w-[min(28rem,calc(100vw-2rem))] rounded-2xl border bg-surface px-4 py-3 text-sm shadow-xl',
            toast.tone === 'err' ? 'border-danger/40 text-danger' : 'border-line text-ink',
          )}
        >
          {toast.msg}
        </div>
      )}
    </div>
  );
}

export default App;
