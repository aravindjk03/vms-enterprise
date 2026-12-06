import * as React from 'react';
import { cn } from '@/lib/utils';

/* ──────────────────────────────────────────────────────────────────────────
   Operations Dashboard: site activity analytics.

   Built on the Creator Dashboard design (components/ui/creator-dashboard.tsx):
   KPI cards with period-over-period deltas and sparklines, a main chart with
   a dashed previous-period overlay, annotations and a scrubbing crosshair, a
   funnel, a breakdown donut, a weekday × hour heatmap, a live feed, a
   sortable table whose rows focus the dashboard, and an aside panel.

   Unlike the creator demo it generates no data: every figure comes from props.
   Daily series hold the previous period followed by the current one (oldest
   first, today last), so `series.length === 2 * range.days`.
   ────────────────────────────────────────────────────────────────────────── */

export type OpsRange = { id: string; label: string; days: number; bucket: number };

export const OPS_RANGES: OpsRange[] = [
  { id: '7', label: '7D', days: 7, bucket: 1 },
  { id: '30', label: '30D', days: 30, bucket: 1 },
  { id: '90', label: '90D', days: 90, bucket: 3 },
  { id: '364', label: '12M', days: 364, bucket: 7 },
];

export type OpsMetric = { id: string; label: string; series: number[] };
export type OpsNote = { daysAgo: number; text: string; hue: number };
export type OpsFeedItem = { id: string; title: string; detail: string; when: string; tone: 'good' | 'bad' | 'neutral'; symbol: string };
export type OpsTableRow = { id: string; name: string; hue: number; visits: number[]; entries: number; onSite: number; avgMinutes: number | null };

export type OperationsDashboardProps = {
  title: string;
  subtitle?: string;
  badge?: string;
  range: string;
  onRangeChange: (id: string) => void;
  metrics: OpsMetric[];
  /** A percentage shown in the ring card, with the previous period's value for the delta. */
  rate?: { label: string; current: number | null; previous: number | null; hint: string } | null;
  notes?: OpsNote[];
  funnel?: { title: string; sub: string; steps: Array<{ label: string; value: number }> } | null;
  breakdown?: { title: string; sub: string; unit: string; items: Array<{ label: string; value: number }> } | null;
  /** Counts by weekday (Monday first) × hour of day. */
  hourly?: { title: string; sub: string; unit: string; cells: number[][] } | null;
  feed?: { title: string; sub: string; live: boolean; items: OpsFeedItem[]; empty: string; action?: { label: string; onClick: () => void } } | null;
  table?: { title: string; sub: string; rows: OpsTableRow[] } | null;
  focusId?: string | null;
  onFocus?: (id: string | null) => void;
  /** Right-hand panel beside the table (e.g. who is on site now). */
  aside?: React.ReactNode;
  loading?: boolean;
  className?: string;
};

/* ── helpers ────────────────────────────────────────────────────────────── */

const sum = (a: number[], from: number, to: number) => {
  let s = 0;
  for (let i = Math.max(0, from); i < Math.min(a.length, to); i++) s += a[i];
  return s;
};
const fmt = (n: number) => (n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e4 ? (n / 1e3).toFixed(1) + 'k' : Math.round(n).toLocaleString());
/** Percent change, or null when there is nothing to compare with. */
const pct = (a: number, b: number): number | null => (b === 0 ? null : ((a - b) / b) * 100);
const dayLabel = (daysAgo: number, long = false) =>
  new Date(Date.now() - daysAgo * 864e5).toLocaleDateString(undefined, long ? { weekday: 'short', month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric' });
const duration = (min: number) => (min >= 90 ? `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')}` : `${min} min`);
/** Pads (with zeros, at the old end) or trims a daily series to exactly `length` days. */
const fit = (series: number[], length: number) =>
  series.length === length ? series : [...new Array<number>(Math.max(0, length - series.length)).fill(0), ...series].slice(-length);
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const WEEKDAYS_LONG = ['Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays', 'Sundays'];
const PALETTE = [214, 152, 28, 268, 330, 196, 48, 0];
const hourLabel = (h: number) => new Date(2000, 0, 1, h).toLocaleTimeString(undefined, { hour: 'numeric' });

function useTween(target: number, ms = 650) {
  const [v, setV] = React.useState(target);
  const from = React.useRef(target);
  React.useEffect(() => {
    const start = performance.now();
    const a = from.current;
    let raf = 0;
    const f = (t: number) => {
      const p = Math.min(1, (t - start) / ms);
      const cur = a + (target - a) * (1 - Math.pow(1 - p, 3));
      setV(cur);
      from.current = cur;
      if (p < 1) raf = requestAnimationFrame(f);
    };
    raf = requestAnimationFrame(f);
    return () => cancelAnimationFrame(raf);
  }, [target, ms]);
  return v;
}

/* ══════════════════════════════════════════════════════════════════════════ */

export function OperationsDashboard({
  title,
  subtitle,
  badge,
  range,
  onRangeChange,
  metrics,
  rate,
  notes = [],
  funnel,
  breakdown,
  hourly,
  feed,
  table,
  focusId = null,
  onFocus,
  aside,
  loading,
  className,
}: OperationsDashboardProps) {
  const sc = 'od' + React.useId().replace(/[^a-zA-Z0-9]/g, '');
  const R = OPS_RANGES.find(r => r.id === range) ?? OPS_RANGES[1];
  const [metricId, setMetricId] = React.useState(metrics[0]?.id ?? '');
  const [compare, setCompare] = React.useState(true);
  const [sort, setSort] = React.useState<{ key: 'visits' | 'entries' | 'onSite' | 'avgMinutes'; dir: number }>({ key: 'visits', dir: -1 });
  const metric = metrics.find(m => m.id === metricId) ?? metrics[0];

  const D = R.days * 2;

  const buckets = React.useMemo(() => {
    if (!metric) return { cur: [], prev: [], labels: [] as number[] };
    const s = fit(metric.series, D);
    const n = Math.ceil(R.days / R.bucket);
    const cur: number[] = [], prev: number[] = [], labels: number[] = [];
    for (let b = 0; b < n; b++) {
      const end = D - (n - 1 - b) * R.bucket;
      const start = end - R.bucket;
      cur.push(sum(s, start, end));
      prev.push(sum(s, start - R.days, end - R.days));
      labels.push(D - end);
    }
    return { cur, prev, labels };
  }, [metric, R, D]);

  const css = `
.${sc}{--bg:#f8fafc;--card:#ffffff;--card2:#f8fafc;--bd:rgba(15,23,42,.08);--bd2:rgba(15,23,42,.14);--tx:#0f172a;--tx2:rgba(15,23,42,.66);--tx3:rgba(15,23,42,.46);--hv:rgba(15,23,42,.045);--grid:rgba(15,23,42,.07);--acc:#2563eb;--acc2:rgba(37,99,235,.12);--good:#15803d;--bad:#dc2626;--shadow:0 1px 2px rgba(15,23,42,.04),0 6px 20px -8px rgba(15,23,42,.08);color:var(--tx)}
@keyframes ${sc}-in{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
@keyframes ${sc}-ping{0%{transform:scale(1);opacity:.7}100%{transform:scale(2.6);opacity:0}}
@keyframes ${sc}-draw{from{stroke-dashoffset:1}to{stroke-dashoffset:0}}
@keyframes ${sc}-grow{from{transform:scaleX(0)}to{transform:scaleX(1)}}
.${sc} .od-in{animation:${sc}-in .4s cubic-bezier(.2,.8,.2,1) both}
.${sc} .od-ping{animation:${sc}-ping 1.6s cubic-bezier(0,0,.2,1) infinite}
.${sc} .od-grow{transform-origin:0 50%;animation:${sc}-grow .7s cubic-bezier(.2,.8,.2,1) both}
.${sc} .od-scroll::-webkit-scrollbar{width:8px;height:8px}.${sc} .od-scroll::-webkit-scrollbar-thumb{background:var(--bd2);border-radius:8px}
@media (prefers-reduced-motion: reduce){.${sc} *{animation-duration:1ms!important;transition-duration:1ms!important}}
`;

  const focusRow = table?.rows.find(r => r.id === focusId);
  const rows = (table?.rows ?? []).map(r => {
    const visits = fit(r.visits, D);
    const v = sum(visits, D - R.days, D);
    const pv = sum(visits, D - 2 * R.days, D - R.days);
    const sb = Math.max(1, Math.round(R.days / 16));
    const spark: number[] = [];
    for (let i = D - R.days; i < D; i += sb) spark.push(sum(visits, i, i + sb));
    return { r, visits: v, delta: pct(v, pv), spark, entries: r.entries, onSite: r.onSite, avgMinutes: r.avgMinutes ?? -1 };
  });
  const sorted = rows.slice().sort((a, b) => (a[sort.key] - b[sort.key]) * sort.dir);
  const rank = rows.slice().sort((a, b) => b.visits - a.visits).map(x => x.r.id);

  return (
    <div className={cn(sc, 'tw relative w-full overflow-hidden rounded-[20px] border', className)} style={{ background: 'var(--bg)', borderColor: 'var(--bd)' }} aria-busy={loading || undefined}>
      <style>{css}</style>

      {/* top bar */}
      <div className="flex flex-wrap items-center gap-3 border-b px-4 py-3.5 sm:px-6" style={{ borderColor: 'var(--bd)', background: 'var(--card)' }}>
        <div className="mr-auto min-w-0 leading-tight">
          <div className="flex items-center gap-2">
            <h2 className="truncate text-[15px] font-semibold tracking-[-0.01em]">{title}</h2>
            {badge && (
              <span className="rounded-full px-1.5 py-[1px] text-[10px] font-semibold" style={{ background: 'var(--acc2)', color: 'var(--acc)' }}>
                {badge}
              </span>
            )}
          </div>
          {subtitle && <div className="truncate text-[12px]" style={{ color: 'var(--tx3)' }}>{subtitle}</div>}
        </div>
        {focusRow && onFocus && (
          <button type="button" onClick={() => onFocus(null)} className="od-in flex h-8 items-center gap-2 rounded-full border pr-2.5 pl-1.5 text-[12px] font-medium outline-none hover:bg-[var(--hv)] focus-visible:ring-2" style={{ borderColor: 'var(--bd2)', background: 'var(--card)' }} aria-label={`Show all sites (now showing ${focusRow.name})`}>
            <Thumb name={focusRow.name} hue={focusRow.hue} size={20} />
            {focusRow.name}
            <span style={{ color: 'var(--tx3)' }} aria-hidden="true">✕</span>
          </button>
        )}
        <Segmented label="Period" value={R.id} onChange={onRangeChange} options={OPS_RANGES.map(r => ({ v: r.id, l: r.label, title: `Last ${r.days === 364 ? '12 months' : `${r.days} days`}` }))} />
      </div>

      <div className="grid gap-4 p-4 sm:p-6">
        {/* KPIs */}
        <div className={cn('grid grid-cols-2 gap-3', metrics.length + (rate ? 1 : 0) >= 5 ? 'lg:grid-cols-5' : metrics.length + (rate ? 1 : 0) === 4 ? 'lg:grid-cols-4' : 'lg:grid-cols-3')}>
          {metrics.map((m, i) => {
            const s = fit(m.series, D);
            const cur = sum(s, D - R.days, D);
            const prev = sum(s, D - 2 * R.days, D - R.days);
            const n = Math.min(20, R.days);
            const step = R.days / n;
            const spark: number[] = [];
            for (let k = 0; k < n; k++) spark.push(sum(s, Math.round(D - R.days + k * step), Math.round(D - R.days + (k + 1) * step)));
            return <KpiCard key={m.id} label={m.label} value={cur} delta={pct(cur, prev)} spark={spark} active={metric?.id === m.id} onClick={() => setMetricId(m.id)} delay={i * 40} />;
          })}
          {rate && (
            <div className="col-span-2 flex flex-col justify-between rounded-[14px] border p-4 lg:col-span-1" style={{ background: 'var(--card)', borderColor: 'var(--bd)', boxShadow: 'var(--shadow)' }}>
              <div className="text-[12px] font-medium" style={{ color: 'var(--tx2)' }} title={rate.hint}>
                {rate.label}
              </div>
              <div className="mt-1 flex items-end justify-between gap-2">
                {rate.current === null ? (
                  <span className="text-[26px] font-semibold tracking-[-0.03em]" style={{ color: 'var(--tx3)' }}>—</span>
                ) : (
                  <TweenNum value={rate.current} format={n => n.toFixed(1) + '%'} className="text-[26px] font-semibold tracking-[-0.03em]" />
                )}
                <Ring value={Math.min(1, (rate.current ?? 0) / 100)} />
              </div>
              {rate.current !== null && rate.previous !== null ? <Delta v={rate.current - rate.previous} suffix=" pts" /> : <Hint text={rate.current === null ? 'No approved visits due yet' : 'Nothing to compare with'} />}
            </div>
          )}
        </div>

        {/* main chart + live */}
        <div className={cn('grid gap-4', feed && 'xl:grid-cols-[1fr_340px]')}>
          {metric && (
            <Panel>
              <div className="flex flex-wrap items-center gap-3 px-5 pt-4">
                <div className="mr-auto">
                  <div className="text-[13px] font-semibold">{metric.label} over time</div>
                  <div className="text-[11.5px]" style={{ color: 'var(--tx3)' }}>
                    {focusRow ? focusRow.name : table && table.rows.length > 1 ? 'All sites' : 'Your sites'} · {R.bucket > 1 ? `${R.bucket}-day totals` : 'daily'}
                  </div>
                </div>
                <label className="flex cursor-pointer items-center gap-2 text-[12px]" style={{ color: 'var(--tx2)' }}>
                  <Switch on={compare} onClick={() => setCompare(c => !c)} label="Compare with the previous period" />
                  Previous period
                </label>
              </div>
              <MainChart cur={buckets.cur} prev={compare ? buckets.prev : null} labels={buckets.labels} bucket={R.bucket} notes={notes} keyId={R.id + metric.id + (focusId ?? '')} sc={sc} label={metric.label} />
            </Panel>
          )}
          {feed && <LiveFeed {...feed} sc={sc} />}
        </div>

        {/* funnel / breakdown / heatmap */}
        {(funnel || breakdown || hourly) && (
          <div className="grid gap-4 lg:grid-cols-3">
            {funnel && (
              <Panel title={funnel.title} sub={funnel.sub}>
                <div className="flex flex-col gap-3 px-5 pt-1 pb-5">
                  {funnel.steps.map((f, i) => {
                    const w = funnel.steps[0].value ? f.value / funnel.steps[0].value : 0;
                    const drop = i && funnel.steps[i - 1].value ? (1 - f.value / funnel.steps[i - 1].value) * 100 : 0;
                    return (
                      <div key={f.label}>
                        <div className="mb-1.5 flex items-baseline justify-between text-[12px]">
                          <span style={{ color: 'var(--tx2)' }}>{f.label}</span>
                          <span className="font-mono font-semibold tabular-nums">
                            {fmt(f.value)}
                            {i > 0 && drop > 0 && (
                              <span className="ml-2 text-[10.5px] font-medium" style={{ color: 'var(--tx3)' }}>
                                −{drop.toFixed(0)}%
                              </span>
                            )}
                          </span>
                        </div>
                        <div className="h-[22px] overflow-hidden rounded-[6px]" style={{ background: 'var(--hv)' }}>
                          <div key={R.id + (focusId ?? '')} className="od-grow h-full rounded-[6px]" style={{ width: `${Math.max(f.value ? 2 : 0, w * 100)}%`, animationDelay: `${i * 70}ms`, background: `linear-gradient(90deg, var(--acc), color-mix(in srgb, var(--acc) ${100 - i * 18}%, #22d3ee))`, opacity: 1 - i * 0.12 }} />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </Panel>
            )}
            {breakdown && (
              <Panel title={breakdown.title} sub={breakdown.sub}>
                <Donut items={breakdown.items} unit={breakdown.unit} keyId={R.id + (focusId ?? '')} />
              </Panel>
            )}
            {hourly && (
              <Panel title={hourly.title} sub={hourly.sub}>
                <HourHeatmap cells={hourly.cells} unit={hourly.unit} />
              </Panel>
            )}
          </div>
        )}

        {/* table + aside */}
        {(table || aside) && (
          <div className={cn('grid gap-4', table && aside && 'xl:grid-cols-[1fr_340px]')}>
            {table && (
              <Panel title={table.title} sub={table.sub}>
                <div className="od-scroll overflow-x-auto">
                  <table className="w-full min-w-[640px] border-collapse text-[12.5px]">
                    <thead>
                      <tr className="text-left text-[11px] font-medium tracking-[0.06em] uppercase" style={{ color: 'var(--tx3)' }}>
                        <th className="py-2 pr-2 pl-5 font-medium">#</th>
                        <th className="px-2 py-2 font-medium">Site</th>
                        {(
                          [
                            ['visits', 'Visits'],
                            ['entries', 'Entries'],
                            ['onSite', 'On site'],
                            ['avgMinutes', 'Avg. visit'],
                          ] as const
                        ).map(([k, l]) => (
                          <th key={k} className="px-2 py-2 text-right font-medium" aria-sort={sort.key === k ? (sort.dir < 0 ? 'descending' : 'ascending') : undefined}>
                            <button type="button" onClick={() => setSort(s => ({ key: k, dir: s.key === k ? -s.dir : -1 }))} className="inline-flex items-center gap-1 uppercase outline-none hover:text-[var(--tx)]" style={{ color: sort.key === k ? 'var(--tx)' : undefined }}>
                              {l}
                              <span className="text-[9px]" aria-hidden="true">{sort.key === k ? (sort.dir < 0 ? '▼' : '▲') : ''}</span>
                            </button>
                          </th>
                        ))}
                        <th className="py-2 pr-5 pl-2 text-right font-medium">Trend</th>
                      </tr>
                    </thead>
                    <tbody>
                      {sorted.map(x => {
                        const on = focusId === x.r.id;
                        const position = rank.indexOf(x.r.id) + 1;
                        return (
                          <tr
                            key={x.r.id}
                            onClick={onFocus ? () => onFocus(on ? null : x.r.id) : undefined}
                            onKeyDown={onFocus ? e => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), onFocus(on ? null : x.r.id)) : undefined}
                            tabIndex={onFocus ? 0 : undefined}
                            aria-selected={on}
                            className={cn('border-t transition-colors outline-none hover:bg-[var(--hv)] focus-visible:bg-[var(--hv)]', onFocus && 'cursor-pointer')}
                            style={{ borderColor: 'var(--bd)', background: on ? 'var(--acc2)' : undefined }}
                          >
                            <td className="py-2.5 pr-2 pl-5 font-mono text-[11.5px] tabular-nums" style={{ color: position <= 3 ? 'var(--tx)' : 'var(--tx3)' }}>
                              {position}
                            </td>
                            <td className="px-2 py-2.5">
                              <div className="flex items-center gap-2.5">
                                <Thumb name={x.r.name} hue={x.r.hue} size={30} />
                                <div className="min-w-0 leading-tight">
                                  <div className="font-medium">{x.r.name}</div>
                                  <div className="text-[11px]" style={{ color: 'var(--tx3)' }}>
                                    {on ? 'Showing this site only' : 'Click to show this site only'}
                                  </div>
                                </div>
                              </div>
                            </td>
                            <td className="px-2 py-2.5 text-right">
                              <div className="font-mono font-semibold tabular-nums">{fmt(x.visits)}</div>
                              {x.delta !== null && (
                                <div className="font-mono text-[10.5px] tabular-nums" style={{ color: x.delta >= 0 ? 'var(--good)' : 'var(--bad)' }}>
                                  {x.delta >= 0 ? '+' : ''}
                                  {x.delta.toFixed(0)}%
                                </div>
                              )}
                            </td>
                            <td className="px-2 py-2.5 text-right font-mono tabular-nums">{fmt(x.entries)}</td>
                            <td className="px-2 py-2.5 text-right font-mono tabular-nums">{fmt(x.onSite)}</td>
                            <td className="px-2 py-2.5 text-right font-mono tabular-nums">{x.r.avgMinutes === null ? <span style={{ color: 'var(--tx3)' }}>—</span> : duration(x.r.avgMinutes)}</td>
                            <td className="py-2.5 pr-5 pl-2">
                              <div className="flex justify-end">
                                <Spark data={x.spark} w={84} h={24} hue={x.r.hue} />
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </Panel>
            )}
            {aside}
          </div>
        )}
      </div>
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════════════════
   Pieces
   ══════════════════════════════════════════════════════════════════════════ */

export function Panel({ title, sub, action, children, className }: { title?: string; sub?: string; action?: React.ReactNode; children: React.ReactNode; className?: string }) {
  return (
    <section className={cn('min-w-0 overflow-hidden rounded-[16px] border', className)} style={{ background: 'var(--card, #fff)', borderColor: 'var(--bd, rgba(15,23,42,.08))', boxShadow: 'var(--shadow)' }} aria-label={title}>
      {title && (
        <div className="flex items-start justify-between gap-2 px-5 pt-4 pb-2">
          <div>
            <h3 className="text-[13px] font-semibold">{title}</h3>
            {sub && <div className="text-[11.5px]" style={{ color: 'var(--tx3)' }}>{sub}</div>}
          </div>
          {action}
        </div>
      )}
      {children}
    </section>
  );
}

function TweenNum({ value, format, className }: { value: number; format: (n: number) => string; className?: string }) {
  const v = useTween(value);
  return <span className={cn('tabular-nums', className)}>{format(v)}</span>;
}

function Hint({ text }: { text: string }) {
  return <div className="mt-1 text-[11.5px]" style={{ color: 'var(--tx3)' }}>{text}</div>;
}

function Delta({ v, suffix = '%' }: { v: number | null; suffix?: string }) {
  if (v === null) return <Hint text="No activity in the previous period" />;
  const up = v >= 0;
  return (
    <div className="mt-1 flex items-center gap-1 text-[11.5px] font-medium" style={{ color: up ? 'var(--good)' : 'var(--bad)' }}>
      <svg width="9" height="9" viewBox="0 0 10 10" style={{ transform: up ? undefined : 'rotate(180deg)' }} aria-hidden="true">
        <path d="M5 1l4 6H1z" fill="currentColor" />
      </svg>
      {`${Math.abs(v).toFixed(1)}${suffix}`}
      <span className="font-normal" style={{ color: 'var(--tx3)' }}>
        vs previous
      </span>
    </div>
  );
}

function KpiCard({ label, value, delta, spark, active, onClick, delay }: { label: string; value: number; delta: number | null; spark: number[]; active: boolean; onClick: () => void; delay: number }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      title={`Show ${label.toLowerCase()} in the chart`}
      className="od-in group relative overflow-hidden rounded-[14px] border p-4 text-left outline-none transition-all hover:-translate-y-px focus-visible:ring-2"
      style={{ animationDelay: `${delay}ms`, background: 'var(--card)', borderColor: active ? 'color-mix(in srgb, var(--acc) 55%, transparent)' : 'var(--bd)', boxShadow: active ? '0 0 0 3px var(--acc2), var(--shadow)' : 'var(--shadow)' }}
    >
      <div className="flex items-center justify-between">
        <span className="text-[12px] font-medium" style={{ color: 'var(--tx2)' }}>{label}</span>
        {active && <span className="h-1.5 w-1.5 rounded-full" style={{ background: 'var(--acc)' }} />}
      </div>
      <TweenNum value={value} format={fmt} className="mt-1 block text-[26px] font-semibold tracking-[-0.03em]" />
      <Delta v={delta} />
      <div className="pointer-events-none absolute right-0 bottom-0 hidden opacity-70 transition-opacity group-hover:opacity-100 sm:block">
        <Spark data={spark} w={96} h={34} hue={-1} fill />
      </div>
    </button>
  );
}

function Spark({ data, w, h, hue, fill }: { data: number[]; w: number; h: number; hue: number; fill?: boolean }) {
  const id = React.useId().replace(/[^a-zA-Z0-9]/g, '');
  if (data.length < 2) return <svg width={w} height={h} aria-hidden="true" />;
  const mx = Math.max(...data) || 1;
  const pts = data.map((v, i) => [(i / (data.length - 1)) * w, h - 3 - (v / mx) * (h - 6)]);
  const d = pts.map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join(' ');
  const col = hue < 0 ? 'var(--acc)' : `hsl(${hue} 75% 50%)`;
  return (
    <svg width={w} height={h} className="overflow-visible" aria-hidden="true">
      {fill && (
        <>
          <defs>
            <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" style={{ stopColor: col, stopOpacity: 0.28 }} />
              <stop offset="1" style={{ stopColor: col, stopOpacity: 0 }} />
            </linearGradient>
          </defs>
          <path d={`${d} L${w} ${h} L0 ${h}Z`} fill={`url(#${id})`} />
        </>
      )}
      <path d={d} fill="none" strokeWidth="1.6" strokeLinejoin="round" strokeLinecap="round" style={{ stroke: col }} />
    </svg>
  );
}

function Ring({ value }: { value: number }) {
  const r = 16,
    c = 2 * Math.PI * r;
  const v = useTween(value);
  return (
    <svg width="42" height="42" viewBox="0 0 42 42" className="-rotate-90" aria-hidden="true">
      <circle cx="21" cy="21" r={r} fill="none" strokeWidth="5" style={{ stroke: 'var(--hv)' }} />
      <circle cx="21" cy="21" r={r} fill="none" strokeWidth="5" strokeLinecap="round" strokeDasharray={c} strokeDashoffset={c * (1 - v)} style={{ stroke: 'var(--acc)' }} />
    </svg>
  );
}

function MainChart({ cur, prev, labels, bucket, notes, keyId, sc, label }: { cur: number[]; prev: number[] | null; labels: number[]; bucket: number; notes: OpsNote[]; keyId: string; sc: string; label: string }) {
  const wrap = React.useRef<HTMLDivElement | null>(null);
  const [W, setW] = React.useState(700);
  const [hi, setHi] = React.useState(-1);
  React.useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(el.getBoundingClientRect().width));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const n = cur.length;
  if (n === 0) return null;
  const H = 260,
    pl = 40,
    pr = 16,
    pt = 18,
    pb = 28;
  const iw = Math.max(10, W - pl - pr),
    ih = H - pt - pb;
  const rawMax = Math.max(4, ...cur, ...(prev ?? []));
  const mag = Math.pow(10, Math.floor(Math.log10(rawMax)));
  const max = Math.ceil(rawMax / (mag / 2)) * (mag / 2);
  const X = (i: number) => pl + (n === 1 ? iw / 2 : (i / (n - 1)) * iw);
  const Y = (v: number) => pt + ih - (v / max) * ih;
  const smooth = (vals: number[]) => {
    const p = vals.map((v, i) => [X(i), Y(v)]);
    let d = `M${p[0][0]},${p[0][1]}`;
    for (let i = 1; i < p.length; i++) {
      const [x0, y0] = p[i - 1],
        [x1, y1] = p[i];
      const cx = (x0 + x1) / 2;
      // Clamp control points so a smoothed curve never dips below zero between two flat days.
      d += ` C${cx},${Math.min(y0, pt + ih)} ${cx},${Math.min(y1, pt + ih)} ${x1},${y1}`;
    }
    return d;
  };
  const curD = smooth(cur);
  const prevD = prev ? smooth(prev) : '';
  const ticks = [0, 0.25, 0.5, 0.75, 1].map(t => t * max);
  const xTicks = Math.min(W < 520 ? 3 : 6, n);
  const gid = sc + '-mc';
  const bucketToIdx = (daysAgo: number) => {
    for (let i = 0; i < n; i++) if (labels[i] <= daysAgo && daysAgo < labels[i] + bucket) return i;
    return -1;
  };
  const onMove = (e: React.PointerEvent) => {
    const r = (e.currentTarget as SVGElement).getBoundingClientRect();
    const i = Math.round(((e.clientX - r.left - pl) / iw) * (n - 1));
    setHi(Math.max(0, Math.min(n - 1, i)));
  };
  const total = cur.reduce((a, b) => a + b, 0);

  return (
    <div ref={wrap} className="relative px-1 pb-2">
      <svg width={W} height={H} className="block touch-none select-none" onPointerMove={onMove} onPointerLeave={() => setHi(-1)} role="img" aria-label={`${label}: ${total} in this period${prev ? `, ${prev.reduce((a, b) => a + b, 0)} in the previous period` : ''}`}>
        <defs>
          <linearGradient id={gid} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" style={{ stopColor: 'var(--acc)', stopOpacity: 0.26 }} />
            <stop offset="1" style={{ stopColor: 'var(--acc)', stopOpacity: 0 }} />
          </linearGradient>
        </defs>
        {ticks.map((t, i) => (
          <g key={i}>
            <line x1={pl} x2={W - pr} y1={Y(t)} y2={Y(t)} style={{ stroke: 'var(--grid)' }} strokeDasharray={i ? '2 4' : undefined} />
            <text x={pl - 8} y={Y(t) + 3.5} textAnchor="end" fontSize="10.5" style={{ fill: 'var(--tx3)' }} className="tabular-nums">
              {t >= 1000 ? (t / 1000).toFixed(t >= 1e4 ? 0 : 1) + 'k' : t % 1 ? t.toFixed(1) : t.toFixed(0)}
            </text>
          </g>
        ))}
        {Array.from({ length: xTicks }, (_, k) => {
          const i = Math.round((k / Math.max(1, xTicks - 1)) * (n - 1));
          return (
            <text key={k} x={X(i)} y={H - 8} textAnchor={k === 0 ? 'start' : k === xTicks - 1 ? 'end' : 'middle'} fontSize="10.5" style={{ fill: 'var(--tx3)' }}>
              {labels[i] === 0 ? 'Today' : dayLabel(labels[i])}
            </text>
          );
        })}
        {notes.map((nt, k) => {
          const i = bucketToIdx(nt.daysAgo);
          if (i < 0) return null;
          return (
            <g key={k}>
              <line x1={X(i)} x2={X(i)} y1={pt} y2={pt + ih} strokeDasharray="2 3" style={{ stroke: `hsl(${nt.hue} 70% 50% / .55)` }} />
              <circle cx={X(i)} cy={pt + 2} r="3.5" style={{ fill: `hsl(${nt.hue} 75% 50%)` }} />
            </g>
          );
        })}
        <g key={keyId}>
          {prev && <path d={prevD} fill="none" strokeWidth="1.5" strokeDasharray="4 4" style={{ stroke: 'var(--tx3)' }} />}
          <path d={`${curD} L${X(n - 1)},${pt + ih} L${X(0)},${pt + ih}Z`} fill={`url(#${gid})`} className="od-in" />
          <path d={curD} fill="none" strokeWidth="2.2" strokeLinecap="round" pathLength={1} strokeDasharray="1" style={{ stroke: 'var(--acc)', animation: `${sc}-draw .9s cubic-bezier(.3,.7,.2,1) both` }} />
          <circle cx={X(n - 1)} cy={Y(cur[n - 1])} r="4" style={{ fill: 'var(--acc)' }} />
          <circle cx={X(n - 1)} cy={Y(cur[n - 1])} r="4" className="od-ping" style={{ fill: 'var(--acc)', transformOrigin: `${X(n - 1)}px ${Y(cur[n - 1])}px` }} />
        </g>
        {hi >= 0 && (
          <g>
            <line x1={X(hi)} x2={X(hi)} y1={pt} y2={pt + ih} style={{ stroke: 'var(--bd2)' }} />
            {prev && <circle cx={X(hi)} cy={Y(prev[hi])} r="3.5" strokeWidth="2" style={{ fill: 'var(--card)', stroke: 'var(--tx3)' }} />}
            <circle cx={X(hi)} cy={Y(cur[hi])} r="5" strokeWidth="2.5" style={{ fill: 'var(--card)', stroke: 'var(--acc)' }} />
          </g>
        )}
      </svg>
      {hi >= 0 &&
        (() => {
          const flip = X(hi) > W - 210;
          const left = flip ? X(hi) - 196 : Math.min(Math.max(X(hi) + 12, 8), W - 196);
          const d = prev ? pct(cur[hi], prev[hi]) : null;
          const nt = notes.filter(x => bucketToIdx(x.daysAgo) === hi);
          return (
            <div className="pointer-events-none absolute top-3 w-[184px] rounded-[10px] border p-2.5 text-[12px]" style={{ left, background: 'var(--card)', borderColor: 'var(--bd2)', boxShadow: '0 12px 30px -10px rgba(15,23,42,.35)' }}>
              <div className="text-[11px]" style={{ color: 'var(--tx3)' }}>
                {bucket > 1 ? `${dayLabel(labels[hi] + bucket - 1)} – ${dayLabel(labels[hi])}` : dayLabel(labels[hi], true)}
              </div>
              <div className="mt-1 flex items-baseline justify-between">
                <span className="flex items-center gap-1.5">
                  <span className="h-2 w-2 rounded-full" style={{ background: 'var(--acc)' }} />
                  This period
                </span>
                <span className="font-mono font-semibold tabular-nums">{fmt(cur[hi])}</span>
              </div>
              {prev && (
                <div className="mt-0.5 flex items-baseline justify-between" style={{ color: 'var(--tx2)' }}>
                  <span className="flex items-center gap-1.5">
                    <span className="h-[2px] w-2" style={{ background: 'var(--tx3)' }} />
                    Previous
                  </span>
                  <span className="font-mono tabular-nums">{fmt(prev[hi])}</span>
                </div>
              )}
              {d !== null && (
                <div className="mt-1 text-[11px] font-medium" style={{ color: d >= 0 ? 'var(--good)' : 'var(--bad)' }}>
                  {d >= 0 ? '▲' : '▼'} {Math.abs(d).toFixed(0)}%
                </div>
              )}
              {nt.map((x, k) => (
                <div key={k} className="mt-1.5 flex items-center gap-1.5 border-t pt-1.5 text-[11px]" style={{ borderColor: 'var(--bd)' }}>
                  <span className="h-1.5 w-1.5 rounded-full" style={{ background: `hsl(${x.hue} 75% 50%)` }} />
                  {x.text}
                </div>
              ))}
            </div>
          );
        })()}
    </div>
  );
}

function LiveFeed({ title, sub, live, items, empty, action, sc }: NonNullable<OperationsDashboardProps['feed']> & { sc: string }) {
  const col = { good: 'var(--good)', bad: 'var(--bad)', neutral: 'var(--tx3)' } as const;
  return (
    <Panel>
      <div className="flex items-center justify-between gap-2 px-5 pt-4 pb-2">
        <div>
          <h3 className="text-[13px] font-semibold">{title}</h3>
          <div className="text-[11.5px]" style={{ color: 'var(--tx3)' }}>{sub}</div>
        </div>
        {live && (
          <div className="flex items-center gap-2 rounded-full border px-2.5 py-1 text-[12px]" style={{ borderColor: 'var(--bd)' }} title="Refreshes every 30 seconds">
            <span className="relative grid h-2 w-2 place-items-center" aria-hidden="true">
              <span className="od-ping absolute h-2 w-2 rounded-full" style={{ background: 'var(--good)' }} />
              <span className="h-2 w-2 rounded-full" style={{ background: 'var(--good)' }} />
            </span>
            Live
          </div>
        )}
      </div>
      <ol className="flex flex-col px-3 pb-2">
        {items.length === 0 && (
          <li className="px-2 py-6 text-center text-[12.5px]" style={{ color: 'var(--tx3)' }}>
            {empty}
          </li>
        )}
        {items.map((e, i) => (
          <li key={e.id} className="flex items-center gap-3 rounded-[10px] px-2 py-2" style={{ animation: i === 0 ? `${sc}-in .35s cubic-bezier(.2,.8,.2,1) both` : undefined }}>
            <span className="grid h-7 w-7 shrink-0 place-items-center rounded-full text-[12px] font-bold" style={{ color: col[e.tone], background: 'var(--hv)' }} aria-hidden="true">
              {e.symbol}
            </span>
            <div className="min-w-0 flex-1 leading-tight">
              <div className="truncate text-[12.5px] font-medium">{e.title}</div>
              <div className="truncate text-[11.5px]" style={{ color: 'var(--tx3)' }}>{e.detail}</div>
            </div>
            <span className="shrink-0 text-[11px] tabular-nums" style={{ color: 'var(--tx3)' }}>{e.when}</span>
          </li>
        ))}
      </ol>
      {action && (
        <div className="border-t px-5 py-2.5" style={{ borderColor: 'var(--bd)' }}>
          <button type="button" onClick={action.onClick} className="text-[12px] font-semibold outline-none hover:underline focus-visible:underline" style={{ color: 'var(--acc)' }}>
            {action.label} →
          </button>
        </div>
      )}
    </Panel>
  );
}

function Donut({ items, unit, keyId }: { items: Array<{ label: string; value: number }>; unit: string; keyId: string }) {
  const r = 46,
    c = 2 * Math.PI * r;
  const total = items.reduce((t, x) => t + x.value, 0);
  const [hi, setHi] = React.useState(-1);
  if (total === 0) return <div className="px-5 pb-5 text-[12.5px]" style={{ color: 'var(--tx3)' }}>Nothing recorded in this period.</div>;
  const shown = items.slice(0, 6);
  let acc = 0;
  return (
    <div className="flex items-center gap-4 px-5 pt-1 pb-5">
      <div className="relative shrink-0">
        <svg key={keyId} width="120" height="120" viewBox="0 0 120 120" className="-rotate-90" aria-hidden="true">
          <circle cx="60" cy="60" r={r} fill="none" strokeWidth="14" style={{ stroke: 'var(--hv)' }} />
          {shown.map((s, i) => {
            const share = s.value / total;
            const el = (
              <circle
                key={s.label}
                cx="60"
                cy="60"
                r={r}
                fill="none"
                strokeWidth={hi === i ? 17 : 14}
                strokeDasharray={`${Math.max(0, share * c - (shown.length > 1 ? 2 : 0))} ${c}`}
                strokeDashoffset={-acc * c}
                style={{ stroke: `hsl(${PALETTE[i % PALETTE.length]} 72% 52%)`, transition: 'stroke-width .15s', opacity: hi >= 0 && hi !== i ? 0.35 : 1 }}
                onPointerEnter={() => setHi(i)}
                onPointerLeave={() => setHi(-1)}
              />
            );
            acc += share;
            return el;
          })}
        </svg>
        <div className="pointer-events-none absolute inset-0 grid place-items-center text-center leading-tight">
          <div>
            <div className="font-mono text-[15px] font-semibold tabular-nums">{hi >= 0 ? ((shown[hi].value / total) * 100).toFixed(0) + '%' : fmt(total)}</div>
            <div className="max-w-[78px] truncate text-[10px]" style={{ color: 'var(--tx3)' }}>{hi >= 0 ? shown[hi].label : unit}</div>
          </div>
        </div>
      </div>
      <ul className="flex min-w-0 flex-1 flex-col gap-1.5">
        {shown.map((s, i) => (
          <li key={s.label} className="flex items-center gap-2 rounded-[6px] px-1 text-[12px]" onPointerEnter={() => setHi(i)} onPointerLeave={() => setHi(-1)} style={{ background: hi === i ? 'var(--hv)' : undefined }}>
            <span className="h-2 w-2 shrink-0 rounded-[3px]" style={{ background: `hsl(${PALETTE[i % PALETTE.length]} 72% 52%)` }} aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate" style={{ color: 'var(--tx2)' }}>{s.label}</span>
            <span className="font-mono tabular-nums">{fmt(s.value)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function HourHeatmap({ cells, unit }: { cells: number[][]; unit: string }) {
  const [hi, setHi] = React.useState<{ d: number; h: number } | null>(null);
  const max = Math.max(1, ...cells.flat());
  const total = cells.flat().reduce((a, b) => a + b, 0);
  const byHour = Array.from({ length: 24 }, (_, h) => cells.reduce((t, row) => t + row[h], 0));
  const byDay = cells.map(row => row.reduce((a, b) => a + b, 0));
  const peakHour = byHour.indexOf(Math.max(...byHour));
  const peakDay = byDay.indexOf(Math.max(...byDay));
  return (
    <div className="px-5 pt-1 pb-5">
      <div className="grid grid-cols-[28px_1fr] gap-x-1.5 gap-y-[3px]" role="img" aria-label={`${unit} by weekday and hour: ${total} in this period`}>
        {cells.map((row, d) => (
          <React.Fragment key={d}>
            <span className="self-center text-[10px]" style={{ color: 'var(--tx3)' }}>{WEEKDAYS[d]}</span>
            <div className="grid grid-cols-[repeat(24,minmax(0,1fr))] gap-[2px]">
              {row.map((v, h) => {
                const k = v === 0 ? 0 : Math.pow(v / max, 0.6);
                return (
                  <div
                    key={h}
                    className="aspect-square w-full rounded-[2px] transition-transform hover:scale-125"
                    onPointerEnter={() => setHi({ d, h })}
                    onPointerLeave={() => setHi(null)}
                    style={{ background: k === 0 ? 'var(--hv)' : `color-mix(in srgb, var(--acc) ${Math.round(18 + k * 82)}%, transparent)` }}
                  />
                );
              })}
            </div>
          </React.Fragment>
        ))}
        <span />
        <div className="flex justify-between text-[9.5px]" style={{ color: 'var(--tx3)' }}>
          {[0, 6, 12, 18, 23].map(h => (
            <span key={h}>{hourLabel(h)}</span>
          ))}
        </div>
      </div>
      <div className="mt-3 text-[11.5px]" style={{ color: 'var(--tx3)' }}>
        {hi ? (
          <>
            <span className="font-mono font-semibold" style={{ color: 'var(--tx)' }}>{cells[hi.d][hi.h]}</span> {unit} · {WEEKDAYS_LONG[hi.d]} {hourLabel(hi.h)}
          </>
        ) : (
          <>
            <span className="font-mono font-semibold" style={{ color: 'var(--tx)' }}>{fmt(total)}</span> {unit} in this period
          </>
        )}
      </div>
      <div className="mt-3 grid grid-cols-3 gap-2">
        {[
          ['Peak hour', total ? hourLabel(peakHour) : '—', 'most entries'],
          ['Busiest day', total ? WEEKDAYS[peakDay] : '—', 'of the week'],
          ['Per day', total ? (total / 7).toFixed(1) : '—', 'average'],
        ].map(([l, v, s]) => (
          <div key={l} className="rounded-[10px] border p-2.5" style={{ borderColor: 'var(--bd)', background: 'var(--card2)' }}>
            <div className="text-[10px] tracking-[0.06em] uppercase" style={{ color: 'var(--tx3)' }}>{l}</div>
            <div className="mt-0.5 truncate font-mono text-[14px] font-semibold tabular-nums">{v}</div>
            <div className="truncate text-[10.5px]" style={{ color: 'var(--tx3)' }}>{s}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

function Segmented({ label, value, onChange, options }: { label: string; value: string; onChange: (v: string) => void; options: Array<{ v: string; l: string; title: string }> }) {
  return (
    <div className="flex rounded-[10px] border p-0.5" role="radiogroup" aria-label={label} style={{ borderColor: 'var(--bd)', background: 'var(--card2)' }}>
      {options.map(o => (
        <button
          key={o.v}
          type="button"
          role="radio"
          aria-checked={value === o.v}
          title={o.title}
          onClick={() => onChange(o.v)}
          className="h-7 rounded-[8px] px-3 font-mono text-[11.5px] font-medium outline-none transition-colors focus-visible:ring-2"
          style={value === o.v ? { background: 'var(--card)', color: 'var(--tx)', boxShadow: '0 1px 2px rgba(15,23,42,.12), 0 0 0 1px var(--bd)' } : { color: 'var(--tx3)' }}
        >
          {o.l}
        </button>
      ))}
    </div>
  );
}

function Switch({ on, onClick, label }: { on: boolean; onClick: () => void; label: string }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} onClick={onClick} className="relative h-[18px] w-[30px] rounded-full outline-none transition-colors focus-visible:ring-2" style={{ background: on ? 'var(--acc)' : 'var(--bd2)' }}>
      <span className="absolute top-[2px] h-[14px] w-[14px] rounded-full bg-white shadow transition-all" style={{ left: on ? 14 : 2 }} />
    </button>
  );
}

/** Initials tile for a site, tinted by its hue. */
function Thumb({ name, hue, size }: { name: string; hue: number; size: number }) {
  const initials = name
    .split(/\s+/)
    .filter(w => /^[A-Za-z0-9]/.test(w))
    .slice(0, 2)
    .map(w => w[0].toUpperCase())
    .join('');
  return (
    <span
      className="grid shrink-0 place-items-center font-semibold text-white"
      aria-hidden="true"
      style={{ width: size, height: size, borderRadius: size * 0.28, fontSize: size * 0.38, background: `linear-gradient(140deg, hsl(${hue} 70% 46%), hsl(${(hue + 30) % 360} 65% 34%))` }}
    >
      {initials}
    </span>
  );
}

export default OperationsDashboard;
