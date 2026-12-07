import React, { useEffect, useMemo, useState } from 'react';
import { ArrowRight, Siren } from 'lucide-react';
import { OperationsDashboard, type OpsFeedItem, type OpsMetric, type OpsNote } from '@/components/ui/operations-dashboard';
import type { SessionUser } from '../../api/client.js';
import { ErrorNote, useApi } from './LiveViews.js';
import { relativeTime } from './activity.js';

/**
 * The dashboard's analytics section: the Operations Dashboard fed with live data from
 * /api/v1/dashboard/analytics (site activity over the chosen period) and /api/v1/gate/events
 * (the live feed). Sections the role may not read are not shown.
 */

interface Analytics {
  days: number;
  timeZone: string;
  today: string;
  siteId: string | null;
  series: Partial<Record<'visits' | 'visitorEntries' | 'contractorEntries' | 'gateEvents' | 'refusals', number[]>>;
  funnel: { registered: number; approved: number; checkedIn: number; checkedOut: number } | null;
  showUp: { current: number | null; previous: number | null } | null;
  visitTypes: Array<{ label: string; count: number }> | null;
  hourly: number[][] | null;
  onSite: { visitors: number | null; contractors: number | null };
  sites: Array<{ siteId: string; name: string; visits: number[]; entries: number; onSite: number; avgMinutes: number | null }> | null;
}

interface GateEvent {
  id: string;
  timestamp: string;
  eventType: string;
  result: string;
  reason: string | null;
  domain: string;
  gateName: string;
  siteName: string;
  subjectName: string | null;
  subjectRef: string | null;
}

/** Point-in-time figures from /api/v1/dashboard/summary (null when the role may not read them). */
export interface RightNowFigure {
  label: string;
  value: number | null | undefined;
  route?: string;
}

const METRICS: Array<{ key: keyof Analytics['series']; label: string }> = [
  { key: 'visits', label: 'Visits' },
  { key: 'visitorEntries', label: 'Visitor check-ins' },
  { key: 'contractorEntries', label: 'Contractor entries' },
  { key: 'gateEvents', label: 'Gate events' },
];
const SITE_HUES = [214, 152, 28, 268, 330, 196, 48, 0];
const FEED_REFRESH_MS = 30_000;

const has = (user: SessionUser, permission: string) => user.permissions.includes(permission);

/** Whether the role can see any part of the analytics section. */
export const canSeeSiteActivity = (user: SessionUser) => ['VISITOR_READ', 'CONTRACTOR_READ', 'GATE_VIEW'].some(p => has(user, p));

function viewerTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

function describeGateEvent(e: GateEvent): Pick<OpsFeedItem, 'tone' | 'symbol'> & { verb: string } {
  if (e.domain === 'MATERIAL') {
    if (e.result === 'DENIED') return { tone: 'bad', symbol: '✕', verb: 'truck rejected at the gate' };
    if (e.result === 'HELD') return { tone: 'neutral', symbol: '⏸', verb: 'truck waitlisted outside' };
    return { tone: 'good', symbol: /EXIT/.test(e.eventType) ? '←' : '→', verb: /EXIT/.test(e.eventType) ? 'material let out' : 'material let in' };
  }
  if (e.result === 'DENIED') return { tone: 'bad', symbol: '✕', verb: 'refused entry' };
  if (/OUT|EXIT/.test(e.eventType)) return { tone: 'neutral', symbol: '←', verb: 'left' };
  return { tone: 'good', symbol: '→', verb: 'entered' };
}

export const SiteActivity: React.FC<{
  user: SessionUser;
  navigate: (route: string) => void;
  canOpen: (route: string) => boolean;
  rightNow: RightNowFigure[];
}> = ({ user, navigate, canOpen, rightNow }) => {
  const [range, setRange] = useState('30');
  const [focus, setFocus] = useState<string | null>(null);
  const [tz] = useState(viewerTimeZone);
  const query = `days=${range}&tz=${encodeURIComponent(tz)}${focus ? `&siteId=${focus}` : ''}`;
  const analytics = useApi<Analytics>(`/api/v1/dashboard/analytics?${query}`);
  const gate = useApi<{ items: GateEvent[] }>(has(user, 'GATE_VIEW') ? `/api/v1/gate/events?limit=6${focus ? `&siteId=${focus}` : ''}` : null);

  // The feed refreshes itself while the page is visible.
  const reloadGate = gate.reload;
  useEffect(() => {
    if (!has(user, 'GATE_VIEW')) return;
    const t = window.setInterval(() => {
      if (document.visibilityState === 'visible') void reloadGate();
    }, FEED_REFRESH_MS);
    return () => window.clearInterval(t);
  }, [user, reloadGate]);

  const a = analytics.data;
  const metrics: OpsMetric[] = useMemo(
    () => (a ? METRICS.filter(m => a.series[m.key]).map(m => ({ id: m.key, label: m.label, series: a.series[m.key]! })) : []),
    [a]
  );
  const notes: OpsNote[] = useMemo(() => {
    const refusals = a?.series.refusals;
    if (!refusals) return [];
    return refusals
      .map((n, i) => ({ n, daysAgo: refusals.length - 1 - i }))
      .filter(x => x.n > 0 && x.daysAgo < (a?.days ?? 0))
      .sort((x, y) => y.n - x.n)
      .slice(0, 5)
      .map(x => ({ daysAgo: x.daysAgo, hue: 0, text: `${x.n} ${x.n === 1 ? 'entry' : 'entries'} refused at the gate` }));
  }, [a]);

  if (!a) {
    return (
      <div className="tw rounded-[20px] border border-slate-200 bg-white p-6 text-[13px] text-slate-500" aria-busy={analytics.loading}>
        <ErrorNote error={analytics.error} />
        {!analytics.error && 'Loading site activity…'}
      </div>
    );
  }

  const sites = a.sites ?? [];
  const focusName = sites.find(s => s.siteId === a.siteId)?.name;
  const peopleOnSite = (a.onSite.visitors ?? 0) + (a.onSite.contractors ?? 0);
  const periodName = a.days === 364 ? 'the last 12 months' : `the last ${a.days} days`;

  const feedItems: OpsFeedItem[] = (gate.data?.items ?? []).map(e => {
    const d = describeGateEvent(e);
    const who = e.subjectName ?? (e.domain === 'CONTRACTOR' ? 'A contractor' : e.domain === 'VISITOR' ? 'A visitor' : 'Someone');
    return {
      id: e.id,
      title: `${who} ${d.verb}`,
      detail: [e.gateName, sites.length > 1 ? e.siteName : null, e.result === 'DENIED' || e.result === 'HELD' ? e.reason : null].filter(Boolean).join(' · '),
      when: relativeTime(e.timestamp),
      tone: d.tone,
      symbol: d.symbol,
    };
  });

  return (
    <>
      <ErrorNote error={analytics.error} />
      <OperationsDashboard
        title="Site activity"
        badge={focusName ? 'One site' : sites.length > 1 ? `${sites.length} sites` : undefined}
        subtitle={`${focusName ?? (sites.length > 1 ? 'All your sites' : sites[0]?.name ?? 'Your sites')} · ${periodName} compared with the ${a.days === 364 ? '12 months' : `${a.days} days`} before · times in ${a.timeZone.replace(/_/g, ' ')}`}
        range={String(a.days)}
        onRangeChange={setRange}
        loading={analytics.loading}
        metrics={metrics}
        rate={a.showUp && { label: 'Show-up rate', current: a.showUp.current, previous: a.showUp.previous, hint: 'Approved visits whose start has passed that checked in' }}
        notes={notes}
        funnel={
          a.funnel && {
            title: 'Visit funnel',
            sub: 'Visits scheduled in this period',
            steps: [
              { label: 'Registered', value: a.funnel.registered },
              { label: 'Approved', value: a.funnel.approved },
              { label: 'Checked in', value: a.funnel.checkedIn },
              { label: 'Checked out', value: a.funnel.checkedOut },
            ],
          }
        }
        breakdown={a.visitTypes && { title: 'Visit types', sub: 'What visits in this period were for', unit: 'visits', items: a.visitTypes.map(t => ({ label: t.label, value: t.count })) }}
        hourly={a.hourly && { title: 'Busiest hours', sub: 'Entries by weekday and hour', unit: 'entries', cells: a.hourly }}
        feed={
          has(user, 'GATE_VIEW')
            ? {
                title: 'Gate activity',
                sub: 'Latest entries, exits and refusals',
                live: true,
                items: feedItems,
                empty: gate.error ?? 'No gate activity recorded yet.',
                action: canOpen('/gate/activity') ? { label: 'Open the gate log', onClick: () => navigate('/gate/activity') } : undefined,
              }
            : null
        }
        table={
          sites.length > 0
            ? {
                title: 'Sites',
                sub: sites.length > 1 ? 'Select a site to show only its figures' : 'Figures for your site',
                rows: sites.map((s, i) => ({ id: s.siteId, name: s.name, hue: SITE_HUES[i % SITE_HUES.length], visits: s.visits, entries: s.entries, onSite: s.onSite, avgMinutes: s.avgMinutes })),
              }
            : null
        }
        focusId={a.siteId}
        onFocus={sites.length > 1 ? setFocus : undefined}
        aside={
          <RightNowPanel
            peopleOnSite={peopleOnSite}
            visitors={a.onSite.visitors}
            contractors={a.onSite.contractors}
            scope={focusName}
            figures={rightNow}
            navigate={navigate}
            canOpen={canOpen}
          />
        }
      />
    </>
  );
};

/** Who is on site now, plus today's operational figures; replaces the creator design's payout card. */
const RightNowPanel: React.FC<{
  peopleOnSite: number;
  visitors: number | null;
  contractors: number | null;
  scope?: string;
  figures: RightNowFigure[];
  navigate: (route: string) => void;
  canOpen: (route: string) => boolean;
}> = ({ peopleOnSite, visitors, contractors, scope, figures, navigate, canOpen }) => {
  const shown = figures.filter(f => f.value !== null && f.value !== undefined);
  const share = peopleOnSite ? (visitors ?? 0) / peopleOnSite : 0;
  const muster = canOpen('/emergency');
  return (
    <section
      aria-label="Right now"
      className="relative overflow-hidden rounded-[16px] border p-5"
      style={{ borderColor: 'var(--bd)', background: 'linear-gradient(160deg, color-mix(in srgb, var(--acc) 16%, var(--card)), var(--card) 60%)', boxShadow: 'var(--shadow)' }}
    >
      <div aria-hidden="true" className="pointer-events-none absolute -top-10 -right-10 h-40 w-40 rounded-full" style={{ background: 'radial-gradient(closest-side, color-mix(in srgb, var(--acc) 28%, transparent), transparent)' }} />
      <div className="relative">
        <div className="flex items-center justify-between">
          <h3 className="text-[13px] font-semibold">Right now</h3>
          <span className="rounded-full px-2 py-0.5 text-[10.5px] font-semibold" style={{ background: 'var(--hv)', color: 'var(--tx2)' }}>
            {scope ?? 'All your sites'}
          </span>
        </div>
        <div className="mt-3 text-[11.5px]" style={{ color: 'var(--tx3)' }}>
          People on site
        </div>
        <div className="text-[34px] font-semibold tracking-[-0.03em] tabular-nums">{peopleOnSite}</div>
        {visitors !== null && contractors !== null && (
          <>
            <div className="mt-2 flex h-2 overflow-hidden rounded-full" style={{ background: 'var(--hv)' }} aria-hidden="true">
              <div className="h-full transition-[width] duration-700" style={{ width: `${share * 100}%`, background: 'var(--acc)' }} />
              <div className="h-full transition-[width] duration-700" style={{ width: `${(1 - share) * 100}%`, background: '#f59e0b', opacity: peopleOnSite ? 1 : 0 }} />
            </div>
            <div className="mt-1.5 flex justify-between text-[11.5px]" style={{ color: 'var(--tx2)' }}>
              <span className="flex items-center gap-1.5">
                <span className="h-2 w-2 rounded-full" style={{ background: 'var(--acc)' }} aria-hidden="true" />
                {visitors} {visitors === 1 ? 'visitor' : 'visitors'}
              </span>
              <span className="flex items-center gap-1.5">
                <span className="h-2 w-2 rounded-full" style={{ background: '#f59e0b' }} aria-hidden="true" />
                {contractors} {contractors === 1 ? 'contractor' : 'contractors'}
              </span>
            </div>
          </>
        )}
        {muster && (
          <button
            type="button"
            onClick={() => navigate('/emergency')}
            className="mt-4 flex h-10 w-full items-center justify-center gap-2 rounded-[10px] text-[13px] font-semibold text-white outline-none transition-transform focus-visible:ring-2 active:scale-[.98]"
            style={{ background: 'var(--acc)' }}
          >
            <Siren className="size-4" aria-hidden="true" /> Open muster list
          </button>
        )}
        {shown.length > 0 && (
          <>
            <div className="mt-5 text-[10.5px] tracking-[0.06em] uppercase" style={{ color: 'var(--tx3)' }}>
              Today across your sites
            </div>
            <ul className="mt-1.5 flex flex-col">
              {shown.map((f, i) => {
                const open = !!f.route && canOpen(f.route);
                const body = (
                  <>
                    <span className="flex-1 text-left" style={{ color: 'var(--tx2)' }}>{f.label}</span>
                    <span className="font-mono font-semibold tabular-nums">{f.value}</span>
                    {open && <ArrowRight className="size-3.5" style={{ color: 'var(--tx3)' }} aria-hidden="true" />}
                  </>
                );
                return (
                  <li key={f.label} className="border-t" style={{ borderColor: i ? 'var(--bd)' : 'transparent' }}>
                    {open ? (
                      <button type="button" onClick={() => navigate(f.route!)} className="flex w-full items-center gap-3 rounded-[6px] py-2 text-[12.5px] outline-none hover:bg-[var(--hv)] focus-visible:bg-[var(--hv)]">
                        {body}
                      </button>
                    ) : (
                      <div className="flex items-center gap-3 py-2 text-[12.5px]">{body}</div>
                    )}
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </div>
    </section>
  );
};

