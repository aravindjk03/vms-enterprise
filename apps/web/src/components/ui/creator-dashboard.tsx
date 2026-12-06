"use client";

import * as React from "react";
import { cn } from "@/lib/utils";

/* ──────────────────────────────────────────────────────────────────────────
   Creator Dashboard — analytics for people who publish UI components.

   Views, installs, copies and earnings with period-over-period deltas, a
   main chart with a dashed previous-period overlay, launch/feature
   annotations and a scrubbing crosshair, a view→install funnel, traffic
   sources, an activity heatmap, a live event feed, payout progress and a
   sortable component table. Click any component to filter the whole
   dashboard to it. Bring your own data or use the seeded demo.
   ────────────────────────────────────────────────────────────────────────── */

export type CreatorComponent = {
  id: string;
  name: string;
  hue: number;
  /** Days since it was published (within the last 365). */
  age: number;
  /** Typical daily views at launch. */
  base: number;
  /** Long-run growth multiplier over its lifetime. */
  growth?: number;
  /** Fraction of views that install via CLI. */
  installRate?: number;
  /** Fraction of views that copy code. */
  copyRate?: number;
  /** Day offsets (days ago) when it was featured — causes a spike. */
  featured?: number[];
};

export type CreatorDashboardProps = {
  name?: string;
  handle?: string;
  components?: CreatorComponent[];
  currency?: string;
  /** Earnings per install, used for the demo revenue model. */
  perInstall?: number;
  payoutThreshold?: number;
  className?: string;
  style?: React.CSSProperties;
};

export const DEMO_COMPONENTS: CreatorComponent[] = [
  { id: "uptime-pet", name: "Uptime Pet", hue: 152, age: 128, base: 14, growth: 2.6, installRate: 0.072, copyRate: 0.14, featured: [96, 41, 12] },
  { id: "desktop-os", name: "Desktop OS", hue: 214, age: 102, base: 12, growth: 2.3, installRate: 0.05, copyRate: 0.1, featured: [64, 9] },
  { id: "ai-code-editor", name: "AI Code Editor", hue: 268, age: 99, base: 11, growth: 2.2, installRate: 0.061, copyRate: 0.12, featured: [30] },
  { id: "warehouse-floor", name: "Warehouse Floor", hue: 28, age: 34, base: 16, growth: 1.7, installRate: 0.048, copyRate: 0.09, featured: [5] },
  { id: "container-loader", name: "Container Loader", hue: 196, age: 33, base: 12, growth: 1.6, installRate: 0.044, copyRate: 0.1 },
  { id: "tumbler-password", name: "Tumbler Password", hue: 330, age: 171, base: 7, growth: 1.8, installRate: 0.081, copyRate: 0.17, featured: [150] },
  { id: "globe-traffic", name: "Globe Traffic", hue: 48, age: 88, base: 8, growth: 1.7, installRate: 0.039, copyRate: 0.08 },
  { id: "model-arena", name: "Model Arena", hue: 0, age: 87, base: 7, growth: 1.5, installRate: 0.035, copyRate: 0.07 },
];

const RANGES = [
  { id: "7d", label: "7D", days: 7, bucket: 1 },
  { id: "30d", label: "30D", days: 30, bucket: 1 },
  { id: "90d", label: "90D", days: 90, bucket: 3 },
  { id: "1y", label: "12M", days: 364, bucket: 7 },
];
const METRICS = [
  { id: "views", label: "Views" },
  { id: "installs", label: "Installs" },
  { id: "copies", label: "Copies" },
  { id: "earnings", label: "Earnings" },
] as const;
type MetricId = "views" | "installs" | "copies" | "earnings";

const SOURCES = [
  { id: "search", label: "Search", hue: 214 },
  { id: "featured", label: "Homepage feature", hue: 152 },
  { id: "x", label: "X / Twitter", hue: 0 },
  { id: "direct", label: "Direct", hue: 268 },
  { id: "ai", label: "AI assistants", hue: 28 },
  { id: "ref", label: "Referrals", hue: 330 },
];

const CITIES = ["Berlin", "San Francisco", "Bengaluru", "London", "Tokyo", "São Paulo", "Toronto", "Paris", "Singapore", "Austin", "Amsterdam", "Seoul", "Lagos", "Sydney", "Warsaw", "Dubai"];

/* ── data ───────────────────────────────────────────────────────────────── */

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function hashStr(s: string) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

type Series = { views: number[]; installs: number[]; copies: number[]; earnings: number[] };
const DAYS = 730;

function buildSeries(c: CreatorComponent, perInstall: number): Series {
  const R = rng(hashStr(c.id));
  const views: number[] = [], installs: number[] = [], copies: number[] = [], earnings: number[] = [];
  const g = c.growth ?? 1.6;
  for (let i = 0; i < DAYS; i++) {
    const daysAgo = DAYS - 1 - i;
    if (daysAgo > c.age) {
      views.push(0);
      installs.push(0);
      copies.push(0);
      earnings.push(0);
      continue;
    }
    const life = (c.age - daysAgo) / Math.max(1, c.age);
    const launch = daysAgo > c.age - 3 ? 2.6 - (c.age - daysAgo) * 0.4 : 1;
    const wd = new Date(Date.now() - daysAgo * 864e5).getDay();
    const week = wd === 0 || wd === 6 ? 0.72 : 1.05;
    let spike = 1;
    for (const f of c.featured ?? []) {
      const dd = f - daysAgo;
      if (dd >= 0 && dd < 6) spike += 2.4 * Math.exp(-dd * 0.6);
    }
    const v = Math.max(0, Math.round(c.base * (1 + (g - 1) * Math.pow(life, 1.3)) * launch * week * spike * (0.78 + R() * 0.44)));
    const ins = Math.round(v * (c.installRate ?? 0.05) * (0.7 + R() * 0.6));
    const cp = Math.round(v * (c.copyRate ?? 0.1) * (0.7 + R() * 0.6));
    views.push(v);
    installs.push(ins);
    copies.push(cp);
    earnings.push(Math.round(ins * perInstall * 100) / 100);
  }
  return { views, installs, copies, earnings };
}

const sum = (a: number[], from: number, to: number) => {
  let s = 0;
  for (let i = Math.max(0, from); i < Math.min(a.length, to); i++) s += a[i];
  return s;
};

/* ── formatting ─────────────────────────────────────────────────────────── */

const fmt = (n: number) => (n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e4 ? (n / 1e3).toFixed(1) + "k" : Math.round(n).toLocaleString());
const fmtMoney = (n: number, cur: string) => cur + (n >= 1e4 ? (n / 1e3).toFixed(1) + "k" : n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const pct = (a: number, b: number) => (b === 0 ? (a > 0 ? 1e4 : 0) : ((a - b) / b) * 100);
const dayLabel = (daysAgo: number, long = false) => new Date(Date.now() - daysAgo * 864e5).toLocaleDateString(undefined, long ? { weekday: "short", month: "short", day: "numeric" } : { month: "short", day: "numeric" });

function useTween(target: number, ms = 650) {
  const [v, setV] = React.useState(target);
  const from = React.useRef(target);
  React.useEffect(() => {
    const start = performance.now();
    const a = from.current;
    let raf = 0;
    const f = (t: number) => {
      const p = Math.min(1, (t - start) / ms);
      const e = 1 - Math.pow(1 - p, 3);
      const cur = a + (target - a) * e;
      setV(cur);
      from.current = cur;
      if (p < 1) raf = requestAnimationFrame(f);
    };
    raf = requestAnimationFrame(f);
    return () => cancelAnimationFrame(raf);
  }, [target, ms]);
  return v;
}

function useScope() {
  return "cd" + React.useId().replace(/[^a-zA-Z0-9]/g, "");
}

/* ══════════════════════════════════════════════════════════════════════════ */

export function CreatorDashboard({
  name = "Mouse",
  handle = "aashirzayd",
  components = DEMO_COMPONENTS,
  currency = "$",
  perInstall = 0.42,
  payoutThreshold = 100,
  className,
  style,
}: CreatorDashboardProps) {
  const sc = useScope();
  const [range, setRange] = React.useState("30d");
  const [metric, setMetric] = React.useState("views" as MetricId);
  const [compare, setCompare] = React.useState(true);
  const [focus, setFocus] = React.useState("");
  const [sort, setSort] = React.useState({ key: "views", dir: -1 });
  const [toast, setToast] = React.useState(null as null | { title: string; body: string });

  const series = React.useMemo(() => {
    const o: { [id: string]: Series } = {};
    components.forEach((c) => (o[c.id] = buildSeries(c, perInstall)));
    return o;
  }, [components, perInstall]);

  const R = RANGES.find((r) => r.id === range)!;
  const active = focus ? components.filter((c) => c.id === focus) : components;

  const agg = React.useMemo(() => {
    const out: Series = { views: new Array(DAYS).fill(0), installs: new Array(DAYS).fill(0), copies: new Array(DAYS).fill(0), earnings: new Array(DAYS).fill(0) };
    for (const c of active) {
      const s = series[c.id];
      for (let i = 0; i < DAYS; i++) {
        out.views[i] += s.views[i];
        out.installs[i] += s.installs[i];
        out.copies[i] += s.copies[i];
        out.earnings[i] += s.earnings[i];
      }
    }
    return out;
  }, [active, series]);

  const cur = (k: MetricId) => sum(agg[k], DAYS - R.days, DAYS);
  const prev = (k: MetricId) => sum(agg[k], DAYS - 2 * R.days, DAYS - R.days);

  const totals = {
    views: cur("views"),
    installs: cur("installs"),
    copies: cur("copies"),
    earnings: cur("earnings"),
  };
  const prevTotals = { views: prev("views"), installs: prev("installs"), copies: prev("copies"), earnings: prev("earnings") };
  const conv = totals.views ? ((totals.installs + totals.copies) / totals.views) * 100 : 0;
  const prevConv = prevTotals.views ? ((prevTotals.installs + prevTotals.copies) / prevTotals.views) * 100 : 0;

  /* bucketed chart data */
  const buckets = React.useMemo(() => {
    const n = Math.ceil(R.days / R.bucket);
    const curB: number[] = [], prevB: number[] = [], labels: number[] = [];
    for (let b = 0; b < n; b++) {
      const end = DAYS - (n - 1 - b) * R.bucket;
      const start = end - R.bucket;
      curB.push(sum(agg[metric], start, end));
      prevB.push(sum(agg[metric], start - R.days, end - R.days));
      labels.push(DAYS - end);
    }
    return { cur: curB, prev: prevB, labels };
  }, [agg, metric, R]);

  /* featured annotations within range */
  const notes = React.useMemo(() => {
    const out: { daysAgo: number; text: string; hue: number }[] = [];
    for (const c of active) {
      if (c.age < R.days && (focus || R.days <= 90)) out.push({ daysAgo: c.age, text: `Launched ${c.name}`, hue: c.hue });
      for (const f of c.featured ?? []) if (f < R.days) out.push({ daysAgo: f, text: `${c.name} featured`, hue: c.hue });
    }
    return out.sort((a, b) => b.daysAgo - a.daysAgo).slice(0, focus ? 6 : 5);
  }, [active, R, focus]);

  /* table */
  const rows = components
    .map((c) => {
      const s = series[c.id];
      const v = sum(s.views, DAYS - R.days, DAYS);
      const pv = sum(s.views, DAYS - 2 * R.days, DAYS - R.days);
      const ins = sum(s.installs, DAYS - R.days, DAYS);
      const cp = sum(s.copies, DAYS - R.days, DAYS);
      const earn = sum(s.earnings, DAYS - R.days, DAYS);
      const spark: number[] = [];
      const sb = Math.max(1, Math.round(R.days / 16));
      for (let i = DAYS - R.days; i < DAYS; i += sb) spark.push(sum(s.views, i, i + sb));
      return { c, views: v, installs: ins, copies: cp, earnings: earn, rate: v ? (ins / v) * 100 : 0, delta: pct(v, pv), spark, lifetime: sum(s.views, 0, DAYS) };
    })
    .filter((r) => r.views > 0 || r.c.age >= 0);
  const sorted = rows.slice().sort((a, b) => ((a as any)[sort.key] - (b as any)[sort.key]) * sort.dir);
  const allViewsRank = rows.slice().sort((a, b) => b.views - a.views).map((r) => r.c.id);

  /* funnel */
  const funnel = [
    { l: "Views", v: totals.views },
    { l: "Played with preview", v: Math.round(totals.views * 0.58) },
    { l: "Opened code", v: Math.round(totals.views * 0.24) },
    { l: "Installed or copied", v: totals.installs + totals.copies },
  ];

  /* sources */
  const srcShares = React.useMemo(() => {
    const r = rng(hashStr(focus + range));
    const base = [0.31, 0.22, 0.17, 0.13, 0.11, 0.06].map((x) => x * (0.75 + r() * 0.5));
    const t = base.reduce((a, b) => a + b, 0);
    return base.map((x) => x / t);
  }, [focus, range]);

  /* heatmap: last 26 weeks of installs */
  const heat = React.useMemo(() => {
    const weeks = 26;
    const today = new Date().getDay();
    const cells: { v: number; daysAgo: number }[][] = [];
    for (let w = 0; w < weeks; w++) {
      const col: { v: number; daysAgo: number }[] = [];
      for (let d = 0; d < 7; d++) {
        const daysAgo = (weeks - 1 - w) * 7 + (today - d);
        col.push({ v: daysAgo >= 0 ? agg.installs[DAYS - 1 - daysAgo] ?? 0 : -1, daysAgo });
      }
      cells.push(col);
    }
    const max = Math.max(1, ...cells.flat().map((c) => c.v));
    return { cells, max };
  }, [agg]);

  /* payout */
  const unpaid = sum(agg.earnings, DAYS - new Date().getDate(), DAYS);
  const history = React.useMemo(() => {
    const out: { label: string; amount: number }[] = [];
    const now = new Date();
    let carry = 0;
    const months: { label: string; amount: number }[] = [];
    for (let m = 5; m >= 1; m--) {
      const start = new Date(now.getFullYear(), now.getMonth() - m, 1);
      const end = new Date(now.getFullYear(), now.getMonth() - m + 1, 1);
      const a = Math.round((now.getTime() - start.getTime()) / 864e5);
      const b = Math.round((now.getTime() - end.getTime()) / 864e5);
      months.push({ label: start.toLocaleDateString(undefined, { month: "short" }), amount: sum(agg.earnings, DAYS - a, DAYS - b) });
    }
    for (const mo of months) {
      const amt = mo.amount + carry;
      if (amt > 0) out.push({ label: mo.label, amount: amt });
      carry = amt >= payoutThreshold ? 0 : amt;
    }
    return out.reverse().slice(0, 4);
  }, [agg, payoutThreshold]);
  const lifetimeAll = components.reduce((t, c) => t + sum(series[c.id].views, 0, DAYS), 0);

  /* milestone toast */
  React.useEffect(() => {
    const top = components.map((c) => ({ c, v: sum(series[c.id].views, 0, DAYS) })).sort((a, b) => b.v - a.v)[0];
    if (!top) return;
    const mark = top.v >= 3000 ? Math.floor(top.v / 1000) * 1000 : Math.floor(top.v / 100) * 100;
    const t = setTimeout(() => setToast({ title: `${top.c.name} passed ${mark.toLocaleString()} views`, body: "Your best-performing component. Keep shipping." }), 1100);
    const t2 = setTimeout(() => setToast(null), 7200);
    return () => {
      clearTimeout(t);
      clearTimeout(t2);
    };
  }, [components, series]);

  const css = `
.${sc}{--bg:#fafafa;--card:#ffffff;--card2:#f6f6f7;--bd:rgba(0,0,0,.08);--bd2:rgba(0,0,0,.13);--tx:#111214;--tx2:rgba(17,18,20,.62);--tx3:rgba(17,18,20,.42);--hv:rgba(0,0,0,.04);--grid:rgba(0,0,0,.06);--acc:#6d5dfc;--acc2:rgba(109,93,252,.14);--good:#15a34a;--bad:#e11d48;--shadow:0 1px 2px rgba(0,0,0,.04),0 6px 20px -8px rgba(0,0,0,.08);color:var(--tx)}
.dark .${sc},.${sc}.dark{--bg:#09090b;--card:#111113;--card2:#16161a;--bd:rgba(255,255,255,.07);--bd2:rgba(255,255,255,.12);--tx:#f2f2f4;--tx2:rgba(242,242,244,.62);--tx3:rgba(242,242,244,.38);--hv:rgba(255,255,255,.04);--grid:rgba(255,255,255,.06);--acc:#8b7dff;--acc2:rgba(139,125,255,.16);--good:#34d399;--bad:#fb7185;--shadow:0 1px 0 rgba(255,255,255,.03) inset,0 10px 30px -12px rgba(0,0,0,.6)}
@keyframes ${sc}-in{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
@keyframes ${sc}-ping{0%{transform:scale(1);opacity:.7}100%{transform:scale(2.6);opacity:0}}
@keyframes ${sc}-toast{from{opacity:0;transform:translateY(16px) scale(.96)}to{opacity:1;transform:none}}
@keyframes ${sc}-conf{0%{transform:translate(0,0) rotate(0);opacity:1}100%{transform:translate(var(--dx),var(--dy)) rotate(var(--r));opacity:0}}
@keyframes ${sc}-draw{from{stroke-dashoffset:var(--len)}to{stroke-dashoffset:0}}
@keyframes ${sc}-grow{from{transform:scaleX(0)}to{transform:scaleX(1)}}
.${sc} .cd-in{animation:${sc}-in .4s cubic-bezier(.2,.8,.2,1) both}
.${sc} .cd-ping{animation:${sc}-ping 1.6s cubic-bezier(0,0,.2,1) infinite}
.${sc} .cd-grow{transform-origin:0 50%;animation:${sc}-grow .7s cubic-bezier(.2,.8,.2,1) both}
.${sc} .cd-scroll::-webkit-scrollbar{width:8px;height:8px}.${sc} .cd-scroll::-webkit-scrollbar-thumb{background:var(--bd2);border-radius:8px}
@media (prefers-reduced-motion: reduce){.${sc} *{animation-duration:1ms!important;transition-duration:1ms!important}}
`;

  const focusC = components.find((c) => c.id === focus);
  const deltaOf = (k: MetricId) => pct(totals[k], prevTotals[k]);

  return (
    <div className={cn(sc, "relative w-full overflow-hidden rounded-[20px] border", className)} style={{ background: "var(--bg)", borderColor: "var(--bd)", fontFamily: 'Geist, Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif', ...style }}>
      <style>{css}</style>

      {/* top bar */}
      <div className="flex flex-wrap items-center gap-3 border-b px-4 py-3.5 sm:px-6" style={{ borderColor: "var(--bd)" }}>
        <div className="mr-auto flex min-w-0 items-center gap-3">
          <Avatar name={name} />
          <div className="min-w-0 leading-tight">
            <div className="flex items-center gap-2">
              <span className="truncate text-[15px] font-semibold tracking-[-0.01em]">{name}</span>
              <span className="rounded-full px-1.5 py-[1px] text-[10px] font-semibold" style={{ background: "var(--acc2)", color: "var(--acc)" }}>Creator</span>
            </div>
            <div className="truncate text-[12px]" style={{ color: "var(--tx3)" }}>
              @{handle} · {components.length} components · {fmt(lifetimeAll)} lifetime views
            </div>
          </div>
        </div>
        {focusC && (
          <button type="button" onClick={() => setFocus("")} className="cd-in flex h-8 items-center gap-2 rounded-full border pl-1.5 pr-2.5 text-[12px] font-medium outline-none hover:bg-[var(--hv)] focus-visible:ring-2" style={{ borderColor: "var(--bd2)", background: "var(--card)" }}>
            <Thumb c={focusC} size={20} />
            {focusC.name}
            <span style={{ color: "var(--tx3)" }}>✕</span>
          </button>
        )}
        <Segmented value={range} onChange={setRange} options={RANGES.map((r) => ({ v: r.id, l: r.label }))} />
      </div>

      <div className="grid gap-4 p-4 sm:p-6">
        {/* KPIs */}
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
          {METRICS.map((m, i) => (
            <KpiCard
              key={m.id}
              label={m.label}
              value={totals[m.id]}
              money={m.id === "earnings" ? currency : ""}
              delta={deltaOf(m.id)}
              spark={(() => {
                const n = Math.min(20, R.days);
                const step = R.days / n;
                const out: number[] = [];
                for (let k = 0; k < n; k++) out.push(sum(agg[m.id], Math.round(DAYS - R.days + k * step), Math.round(DAYS - R.days + (k + 1) * step)));
                return out;
              })()}
              active={metric === m.id}
              onClick={() => setMetric(m.id)}
              delay={i * 40}
            />
          ))}
          <div className="col-span-2 flex flex-col justify-between rounded-[14px] border p-4 lg:col-span-1" style={{ background: "var(--card)", borderColor: "var(--bd)", boxShadow: "var(--shadow)" }}>
            <div className="text-[12px] font-medium" style={{ color: "var(--tx2)" }}>Conversion</div>
            <div className="mt-1 flex items-end justify-between gap-2">
              <TweenNum value={conv} format={(n) => n.toFixed(1) + "%"} className="text-[26px] font-semibold tracking-[-0.03em]" />
              <Ring value={Math.min(1, conv / 25)} />
            </div>
            <Delta v={conv - prevConv} suffix=" pts" />
          </div>
        </div>

        {/* main chart + live */}
        <div className="grid gap-4 xl:grid-cols-[1fr_320px]">
          <Panel>
            <div className="flex flex-wrap items-center gap-3 px-5 pt-4">
              <div className="mr-auto">
                <div className="text-[13px] font-semibold">{METRICS.find((m) => m.id === metric)!.label} over time</div>
                <div className="text-[11.5px]" style={{ color: "var(--tx3)" }}>
                  {focusC ? focusC.name : "All components"} · {R.bucket > 1 ? `${R.bucket}-day buckets` : "daily"}
                </div>
              </div>
              <label className="flex cursor-pointer items-center gap-2 text-[12px]" style={{ color: "var(--tx2)" }}>
                <Switch on={compare} onClick={() => setCompare((c) => !c)} />
                Previous period
              </label>
            </div>
            <MainChart cur={buckets.cur} prev={compare ? buckets.prev : null} labels={buckets.labels} bucket={R.bucket} money={metric === "earnings" ? currency : ""} notes={notes} keyId={range + metric + focus} sc={sc} />
          </Panel>
          <LiveFeed components={active.length ? active : components} sc={sc} />
        </div>

        {/* funnel / sources / heatmap */}
        <div className="grid gap-4 lg:grid-cols-3">
          <Panel title="Funnel" sub="How visitors become users">
            <div className="flex flex-col gap-3 px-5 pb-5 pt-1">
              {funnel.map((f, i) => {
                const w = funnel[0].v ? f.v / funnel[0].v : 0;
                const drop = i ? (1 - f.v / Math.max(1, funnel[i - 1].v)) * 100 : 0;
                return (
                  <div key={f.l}>
                    <div className="mb-1.5 flex items-baseline justify-between text-[12px]">
                      <span style={{ color: "var(--tx2)" }}>{f.l}</span>
                      <span className="font-mono font-semibold tabular-nums">
                        {fmt(f.v)}
                        {i > 0 && <span className="ml-2 text-[10.5px] font-medium" style={{ color: "var(--tx3)" }}>−{drop.toFixed(0)}%</span>}
                      </span>
                    </div>
                    <div className="h-[22px] overflow-hidden rounded-[6px]" style={{ background: "var(--hv)" }}>
                      <div key={range + focus} className="cd-grow h-full rounded-[6px]" style={{ width: `${Math.max(2, w * 100)}%`, animationDelay: `${i * 70}ms`, background: `linear-gradient(90deg, var(--acc), color-mix(in srgb, var(--acc) ${100 - i * 18}%, #22d3ee))`, opacity: 1 - i * 0.12 }} />
                    </div>
                  </div>
                );
              })}
            </div>
          </Panel>
          <Panel title="Traffic sources" sub="Where views come from">
            <Sources shares={srcShares} total={totals.views} keyId={range + focus} />
          </Panel>
          <Panel title="Install activity" sub="Last 26 weeks">
            <Heatmap heat={heat} />
          </Panel>
        </div>

        {/* table + payout */}
        <div className="grid gap-4 xl:grid-cols-[1fr_320px]">
          <Panel title="Components" sub="Click a row to focus the dashboard">
            <div className="cd-scroll overflow-x-auto">
              <table className="w-full min-w-[640px] border-collapse text-[12.5px]">
                <thead>
                  <tr className="text-left text-[11px] font-medium uppercase tracking-[0.06em]" style={{ color: "var(--tx3)" }}>
                    <th className="py-2 pl-5 pr-2 font-medium">#</th>
                    <th className="px-2 py-2 font-medium">Component</th>
                    {[
                      ["views", "Views"],
                      ["installs", "Installs"],
                      ["rate", "Install rate"],
                      ["earnings", "Earned"],
                    ].map(([k, l]) => (
                      <th key={k} className="px-2 py-2 text-right font-medium">
                        <button type="button" onClick={() => setSort((s) => ({ key: k, dir: s.key === k ? -s.dir : -1 }))} className="inline-flex items-center gap-1 uppercase outline-none hover:text-[var(--tx)]" style={{ color: sort.key === k ? "var(--tx)" : undefined }}>
                          {l}
                          <span className="text-[9px]">{sort.key === k ? (sort.dir < 0 ? "▼" : "▲") : ""}</span>
                        </button>
                      </th>
                    ))}
                    <th className="py-2 pl-2 pr-5 text-right font-medium">Trend</th>
                  </tr>
                </thead>
                <tbody>
                  {sorted.map((r) => {
                    const rank = allViewsRank.indexOf(r.c.id) + 1;
                    const on = focus === r.c.id;
                    const isNew = r.c.age < R.days && r.c.age < 14;
                    return (
                      <tr
                        key={r.c.id}
                        onClick={() => setFocus(on ? "" : r.c.id)}
                        className="cursor-pointer border-t transition-colors hover:bg-[var(--hv)]"
                        style={{ borderColor: "var(--bd)", background: on ? "var(--acc2)" : undefined }}
                      >
                        <td className="py-2.5 pl-5 pr-2 font-mono text-[11.5px] tabular-nums" style={{ color: rank <= 3 ? "var(--tx)" : "var(--tx3)" }}>
                          {rank}
                        </td>
                        <td className="px-2 py-2.5">
                          <div className="flex items-center gap-2.5">
                            <Thumb c={r.c} size={30} />
                            <div className="min-w-0 leading-tight">
                              <div className="flex items-center gap-1.5 font-medium">
                                {r.c.name}
                                {isNew && <span className="rounded-full px-1.5 text-[9.5px] font-semibold" style={{ background: "rgba(34,197,94,.14)", color: "var(--good)" }}>NEW</span>}
                                {rank === 1 && <span className="text-[11px]" title="Top component">★</span>}
                              </div>
                              <div className="text-[11px]" style={{ color: "var(--tx3)" }}>{fmt(r.lifetime)} lifetime · {r.c.age}d old</div>
                            </div>
                          </div>
                        </td>
                        <td className="px-2 py-2.5 text-right">
                          <div className="font-mono font-semibold tabular-nums">{fmt(r.views)}</div>
                          <div className="font-mono text-[10.5px] tabular-nums" style={{ color: r.delta >= 0 ? "var(--good)" : "var(--bad)" }}>{r.delta >= 0 ? "+" : ""}{Math.abs(r.delta) > 999 ? "new" : r.delta.toFixed(0) + "%"}</div>
                        </td>
                        <td className="px-2 py-2.5 text-right font-mono tabular-nums">{fmt(r.installs)}</td>
                        <td className="px-2 py-2.5 text-right">
                          <div className="ml-auto flex w-[88px] items-center justify-end gap-2">
                            <div className="h-[4px] flex-1 overflow-hidden rounded-full" style={{ background: "var(--hv)" }}>
                              <div className="h-full rounded-full" style={{ width: `${Math.min(100, r.rate * 10)}%`, background: `hsl(${r.c.hue} 75% 55%)` }} />
                            </div>
                            <span className="w-9 font-mono text-[11.5px] tabular-nums">{r.rate.toFixed(1)}%</span>
                          </div>
                        </td>
                        <td className="px-2 py-2.5 text-right font-mono tabular-nums">{fmtMoney(r.earnings, currency)}</td>
                        <td className="py-2.5 pl-2 pr-5">
                          <div className="flex justify-end">
                            <Spark data={r.spark} w={84} h={24} hue={r.c.hue} />
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </Panel>
          <Payout unpaid={unpaid} threshold={payoutThreshold} currency={currency} earnings={totals.earnings} history={history} />
        </div>
      </div>

      {toast && <Toast title={toast.title} body={toast.body} onClose={() => setToast(null)} sc={sc} />}
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════════════════
   Pieces
   ══════════════════════════════════════════════════════════════════════════ */

function Panel({ title, sub, children }: { title?: string; sub?: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0 overflow-hidden rounded-[16px] border" style={{ background: "var(--card)", borderColor: "var(--bd)", boxShadow: "var(--shadow)" }}>
      {title && (
        <div className="px-5 pb-2 pt-4">
          <div className="text-[13px] font-semibold">{title}</div>
          {sub && <div className="text-[11.5px]" style={{ color: "var(--tx3)" }}>{sub}</div>}
        </div>
      )}
      {children}
    </div>
  );
}

function TweenNum({ value, format, className }: { value: number; format: (n: number) => string; className?: string }) {
  const v = useTween(value);
  return <span className={cn("tabular-nums", className)}>{format(v)}</span>;
}

function Delta({ v, suffix = "%" }: { v: number; suffix?: string }) {
  const up = v >= 0;
  return (
    <div className="mt-1 flex items-center gap-1 text-[11.5px] font-medium" style={{ color: up ? "var(--good)" : "var(--bad)" }}>
      <svg width="9" height="9" viewBox="0 0 10 10" style={{ transform: up ? undefined : "rotate(180deg)" }}>
        <path d="M5 1l4 6H1z" fill="currentColor" />
      </svg>
      {Math.abs(v) > 999 ? "new" : `${Math.abs(v).toFixed(1)}${suffix}`}
      <span className="font-normal" style={{ color: "var(--tx3)" }}>vs prev.</span>
    </div>
  );
}

function KpiCard({ label, value, money, delta, spark, active, onClick, delay }: { label: string; value: number; money: string; delta: number; spark: number[]; active: boolean; onClick: () => void; delay: number }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className="cd-in group relative overflow-hidden rounded-[14px] border p-4 text-left outline-none transition-all hover:-translate-y-px focus-visible:ring-2"
      style={{ animationDelay: `${delay}ms`, background: "var(--card)", borderColor: active ? "color-mix(in srgb, var(--acc) 55%, transparent)" : "var(--bd)", boxShadow: active ? "0 0 0 3px var(--acc2), var(--shadow)" : "var(--shadow)" }}
    >
      <div className="flex items-center justify-between">
        <span className="text-[12px] font-medium" style={{ color: "var(--tx2)" }}>{label}</span>
        {active && <span className="h-1.5 w-1.5 rounded-full" style={{ background: "var(--acc)" }} />}
      </div>
      <TweenNum value={value} format={(n) => (money ? fmtMoney(n, money) : fmt(n))} className="mt-1 block text-[26px] font-semibold tracking-[-0.03em]" />
      <Delta v={delta} />
      <div className="pointer-events-none absolute bottom-0 right-0 hidden opacity-70 sm:block transition-opacity group-hover:opacity-100">
        <Spark data={spark} w={96} h={34} hue={-1} fill />
      </div>
    </button>
  );
}

function Spark({ data, w, h, hue, fill }: { data: number[]; w: number; h: number; hue: number; fill?: boolean }) {
  const id = React.useId().replace(/[^a-zA-Z0-9]/g, "");
  if (data.length < 2) return <svg width={w} height={h} />;
  const mx = Math.max(...data) || 1;
  const pts = data.map((v, i) => [(i / (data.length - 1)) * w, h - 3 - (v / mx) * (h - 6)]);
  const d = pts.map((p, i) => (i ? "L" : "M") + p[0].toFixed(1) + " " + p[1].toFixed(1)).join(" ");
  const col = hue < 0 ? "var(--acc)" : `hsl(${hue} 75% 55%)`;
  return (
    <svg width={w} height={h} className="overflow-visible">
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
  const r = 16, c = 2 * Math.PI * r;
  const v = useTween(value);
  return (
    <svg width="42" height="42" viewBox="0 0 42 42" className="-rotate-90">
      <circle cx="21" cy="21" r={r} fill="none" strokeWidth="5" style={{ stroke: "var(--hv)" }} />
      <circle cx="21" cy="21" r={r} fill="none" strokeWidth="5" strokeLinecap="round" strokeDasharray={c} strokeDashoffset={c * (1 - v)} style={{ stroke: "var(--acc)" }} />
    </svg>
  );
}

function MainChart({
  cur, prev, labels, bucket, money, notes, keyId, sc,
}: {
  cur: number[]; prev: number[] | null; labels: number[]; bucket: number; money: string;
  notes: { daysAgo: number; text: string; hue: number }[]; keyId: string; sc: string;
}) {
  const wrap = React.useRef(null as HTMLDivElement | null);
  const [W, setW] = React.useState(700);
  const [hi, setHi] = React.useState(-1);
  React.useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(el.getBoundingClientRect().width));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const H = 260, pl = 46, pr = 16, pt = 18, pb = 28;
  const iw = Math.max(10, W - pl - pr), ih = H - pt - pb;
  const all = cur.concat(prev ?? []);
  const rawMax = Math.max(1, ...all);
  const mag = Math.pow(10, Math.floor(Math.log10(rawMax)));
  const max = Math.ceil(rawMax / (mag / 2)) * (mag / 2);
  const n = cur.length;
  const X = (i: number) => pl + (n === 1 ? iw / 2 : (i / (n - 1)) * iw);
  const Y = (v: number) => pt + ih - (v / max) * ih;
  const smooth = (vals: number[]) => {
    const p = vals.map((v, i) => [X(i), Y(v)]);
    let d = `M${p[0][0]},${p[0][1]}`;
    for (let i = 1; i < p.length; i++) {
      const [x0, y0] = p[i - 1], [x1, y1] = p[i];
      const cx = (x0 + x1) / 2;
      d += ` C${cx},${y0} ${cx},${y1} ${x1},${y1}`;
    }
    return d;
  };
  const curD = smooth(cur);
  const prevD = prev ? smooth(prev) : "";
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((t) => t * max);
  const xTicks = Math.min(W < 520 ? 3 : 6, n);
  const gid = sc + "-mc";
  const val = (v: number) => (money ? fmtMoney(v, money) : fmt(v));

  const onMove = (e: React.PointerEvent) => {
    const r = (e.currentTarget as SVGElement).getBoundingClientRect();
    const x = e.clientX - r.left;
    const i = Math.round(((x - pl) / iw) * (n - 1));
    setHi(Math.max(0, Math.min(n - 1, i)));
  };
  const bucketToIdx = (daysAgo: number) => {
    for (let i = 0; i < n; i++) if (labels[i] <= daysAgo && daysAgo < labels[i] + bucket) return i;
    return -1;
  };

  return (
    <div ref={wrap} className="relative px-1 pb-2">
      <svg width={W} height={H} className="block touch-none select-none" onPointerMove={onMove} onPointerLeave={() => setHi(-1)}>
        <defs>
          <linearGradient id={gid} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" style={{ stopColor: "var(--acc)", stopOpacity: 0.3 }} />
            <stop offset="1" style={{ stopColor: "var(--acc)", stopOpacity: 0 }} />
          </linearGradient>
        </defs>
        {ticks.map((t, i) => (
          <g key={i}>
            <line x1={pl} x2={W - pr} y1={Y(t)} y2={Y(t)} style={{ stroke: "var(--grid)" }} strokeDasharray={i ? "2 4" : undefined} />
            <text x={pl - 8} y={Y(t) + 3.5} textAnchor="end" fontSize="10.5" style={{ fill: "var(--tx3)" }} className="tabular-nums">
              {money ? money + (t >= 1000 ? (t / 1000).toFixed(1) + "k" : t.toFixed(0)) : t >= 1000 ? (t / 1000).toFixed(t >= 1e4 ? 0 : 1) + "k" : t.toFixed(0)}
            </text>
          </g>
        ))}
        {Array.from({ length: xTicks }, (_, k) => {
          const i = Math.round((k / Math.max(1, xTicks - 1)) * (n - 1));
          return (
            <text key={k} x={X(i)} y={H - 8} textAnchor={k === 0 ? "start" : k === xTicks - 1 ? "end" : "middle"} fontSize="10.5" style={{ fill: "var(--tx3)" }}>
              {labels[i] === 0 ? "Today" : dayLabel(labels[i])}
            </text>
          );
        })}
        {/* annotations */}
        {notes.map((nt, k) => {
          const i = bucketToIdx(nt.daysAgo);
          if (i < 0) return null;
          return (
            <g key={k}>
              <line x1={X(i)} x2={X(i)} y1={pt} y2={pt + ih} strokeDasharray="2 3" style={{ stroke: `hsl(${nt.hue} 70% 55% / .55)` }} />
              <circle cx={X(i)} cy={pt + 2} r="3.5" style={{ fill: `hsl(${nt.hue} 75% 55%)` }} />
            </g>
          );
        })}
        <g key={keyId}>
          {prev && <path d={prevD} fill="none" strokeWidth="1.5" strokeDasharray="4 4" style={{ stroke: "var(--tx3)" }} />}
          <path d={`${curD} L${X(n - 1)},${pt + ih} L${X(0)},${pt + ih}Z`} fill={`url(#${gid})`} className="cd-in" />
          <path d={curD} fill="none" strokeWidth="2.2" strokeLinecap="round" pathLength={1} strokeDasharray="1" style={{ stroke: "var(--acc)", ["--len" as any]: 1, animation: `${sc}-draw .9s cubic-bezier(.3,.7,.2,1) both` } as React.CSSProperties} />
          <circle cx={X(n - 1)} cy={Y(cur[n - 1])} r="4" style={{ fill: "var(--acc)" }} />
          <circle cx={X(n - 1)} cy={Y(cur[n - 1])} r="4" className="cd-ping" style={{ fill: "var(--acc)", transformOrigin: `${X(n - 1)}px ${Y(cur[n - 1])}px` }} />
        </g>
        {hi >= 0 && (
          <g>
            <line x1={X(hi)} x2={X(hi)} y1={pt} y2={pt + ih} style={{ stroke: "var(--bd2)" }} />
            {prev && <circle cx={X(hi)} cy={Y(prev[hi])} r="3.5" strokeWidth="2" style={{ fill: "var(--card)", stroke: "var(--tx3)" }} />}
            <circle cx={X(hi)} cy={Y(cur[hi])} r="5" strokeWidth="2.5" style={{ fill: "var(--card)", stroke: "var(--acc)" }} />
          </g>
        )}
      </svg>
      {hi >= 0 && (() => {
        const left = Math.min(Math.max(X(hi) + 12, 8), W - 196);
        const flip = X(hi) > W - 210;
        const d = prev ? pct(cur[hi], prev[hi]) : 0;
        const nt = notes.filter((x) => bucketToIdx(x.daysAgo) === hi);
        return (
          <div className="pointer-events-none absolute top-3 w-[184px] rounded-[10px] border p-2.5 text-[12px]" style={{ left: flip ? X(hi) - 196 : left, background: "var(--card)", borderColor: "var(--bd2)", boxShadow: "0 12px 30px -10px rgba(0,0,0,.35)" }}>
            <div className="text-[11px]" style={{ color: "var(--tx3)" }}>
              {bucket > 1 ? `${dayLabel(labels[hi] + bucket - 1)} – ${dayLabel(labels[hi])}` : dayLabel(labels[hi], true)}
            </div>
            <div className="mt-1 flex items-baseline justify-between">
              <span className="flex items-center gap-1.5"><span className="h-2 w-2 rounded-full" style={{ background: "var(--acc)" }} />This period</span>
              <span className="font-mono font-semibold tabular-nums">{val(cur[hi])}</span>
            </div>
            {prev && (
              <div className="mt-0.5 flex items-baseline justify-between" style={{ color: "var(--tx2)" }}>
                <span className="flex items-center gap-1.5"><span className="h-[2px] w-2" style={{ background: "var(--tx3)" }} />Previous</span>
                <span className="font-mono tabular-nums">{val(prev[hi])}</span>
              </div>
            )}
            {prev && <div className="mt-1 text-[11px] font-medium" style={{ color: d >= 0 ? "var(--good)" : "var(--bad)" }}>{d >= 0 ? "▲" : "▼"} {Math.abs(d) > 999 ? "new" : Math.abs(d).toFixed(0) + "%"}</div>}
            {nt.map((x, k) => (
              <div key={k} className="mt-1.5 flex items-center gap-1.5 border-t pt-1.5 text-[11px]" style={{ borderColor: "var(--bd)" }}>
                <span className="h-1.5 w-1.5 rounded-full" style={{ background: `hsl(${x.hue} 75% 55%)` }} />
                {x.text}
              </div>
            ))}
          </div>
        );
      })()}
    </div>
  );
}

function LiveFeed({ components, sc }: { components: CreatorComponent[]; sc: string }) {
  type Ev = { id: number; c: CreatorComponent; kind: "install" | "copy" | "view" | "star"; city: string; t: number };
  const [evs, setEvs] = React.useState([] as Ev[]);
  const [online, setOnline] = React.useState(23);
  const idRef = React.useRef(1);
  const compsRef = React.useRef(components);
  compsRef.current = components;
  React.useEffect(() => {
    let alive = true;
    const push = () => {
      if (!alive) return;
      const cs = compsRef.current;
      const c = cs[Math.floor(Math.random() * cs.length)];
      const r = Math.random();
      const kind = r < 0.38 ? "install" : r < 0.66 ? "copy" : r < 0.92 ? "view" : "star";
      setEvs((e) => [{ id: idRef.current++, c, kind, city: CITIES[Math.floor(Math.random() * CITIES.length)], t: Date.now() } as Ev, ...e].slice(0, 6));
      setOnline((o) => Math.max(8, Math.min(60, o + Math.round((Math.random() - 0.48) * 4))));
      setTimeout(push, 1400 + Math.random() * 2200);
    };
    for (let i = 0; i < 4; i++) setTimeout(push, i * 120);
    return () => {
      alive = false;
    };
  }, []);
  const [, tick] = React.useState(0);
  React.useEffect(() => {
    const t = setInterval(() => tick((x) => x + 1), 5000);
    return () => clearInterval(t);
  }, []);
  const verb = { install: "installed", copy: "copied", view: "is viewing", star: "starred" } as { [k: string]: string };
  const icon = { install: "↓", copy: "⧉", view: "◉", star: "★" } as { [k: string]: string };
  const col = { install: "var(--good)", copy: "var(--acc)", view: "var(--tx3)", star: "#f59e0b" } as { [k: string]: string };
  return (
    <Panel>
      <div className="flex items-center justify-between px-5 pb-2 pt-4">
        <div>
          <div className="text-[13px] font-semibold">Live</div>
          <div className="text-[11.5px]" style={{ color: "var(--tx3)" }}>Happening right now</div>
        </div>
        <div className="flex items-center gap-2 rounded-full border px-2.5 py-1 text-[12px]" style={{ borderColor: "var(--bd)" }}>
          <span className="relative grid h-2 w-2 place-items-center">
            <span className="cd-ping absolute h-2 w-2 rounded-full" style={{ background: "var(--good)" }} />
            <span className="h-2 w-2 rounded-full" style={{ background: "var(--good)" }} />
          </span>
          <span className="font-mono font-semibold tabular-nums">{online}</span>
          <span style={{ color: "var(--tx3)" }}>online</span>
        </div>
      </div>
      <div className="flex flex-col px-3 pb-3">
        {evs.map((e, i) => (
          <div key={e.id} className="flex items-center gap-3 rounded-[10px] px-2 py-2" style={{ animation: i === 0 ? `${sc}-in .35s cubic-bezier(.2,.8,.2,1) both` : undefined, opacity: 1 - i * 0.09 }}>
            <Thumb c={e.c} size={28} />
            <div className="min-w-0 flex-1 leading-tight">
              <div className="truncate text-[12.5px]">
                <span style={{ color: "var(--tx2)" }}>Someone in </span>
                <span className="font-medium">{e.city}</span>
                <span style={{ color: "var(--tx2)" }}> {verb[e.kind]}</span>
              </div>
              <div className="truncate text-[11.5px] font-medium" style={{ color: "var(--tx3)" }}>{e.c.name}</div>
            </div>
            <span className="grid h-6 w-6 shrink-0 place-items-center rounded-full text-[11px] font-bold" style={{ color: col[e.kind], background: "var(--hv)" }}>{icon[e.kind]}</span>
          </div>
        ))}
      </div>
    </Panel>
  );
}

function Sources({ shares, total, keyId }: { shares: number[]; total: number; keyId: string }) {
  const r = 46, c = 2 * Math.PI * r;
  let acc = 0;
  const [hi, setHi] = React.useState(-1);
  return (
    <div className="flex items-center gap-4 px-5 pb-5 pt-1">
      <div className="relative shrink-0">
        <svg key={keyId} width="120" height="120" viewBox="0 0 120 120" className="-rotate-90">
          <circle cx="60" cy="60" r={r} fill="none" strokeWidth="14" style={{ stroke: "var(--hv)" }} />
          {shares.map((s, i) => {
            const el = (
              <circle
                key={i}
                cx="60"
                cy="60"
                r={r}
                fill="none"
                strokeWidth={hi === i ? 17 : 14}
                strokeDasharray={`${Math.max(0, s * c - 2)} ${c}`}
                strokeDashoffset={-acc * c}
                style={{ stroke: `hsl(${SOURCES[i].hue} 72% 56%)`, transition: "stroke-width .15s", opacity: hi >= 0 && hi !== i ? 0.35 : 1 }}
                onPointerEnter={() => setHi(i)}
                onPointerLeave={() => setHi(-1)}
              />
            );
            acc += s;
            return el;
          })}
        </svg>
        <div className="pointer-events-none absolute inset-0 grid place-items-center text-center leading-tight">
          <div>
            <div className="font-mono text-[15px] font-semibold tabular-nums">{hi >= 0 ? (shares[hi] * 100).toFixed(0) + "%" : fmt(total)}</div>
            <div className="text-[10px]" style={{ color: "var(--tx3)" }}>{hi >= 0 ? SOURCES[hi].label : "views"}</div>
          </div>
        </div>
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        {SOURCES.map((s, i) => (
          <div key={s.id} className="flex items-center gap-2 rounded-[6px] px-1 text-[12px]" onPointerEnter={() => setHi(i)} onPointerLeave={() => setHi(-1)} style={{ background: hi === i ? "var(--hv)" : undefined }}>
            <span className="h-2 w-2 shrink-0 rounded-[3px]" style={{ background: `hsl(${s.hue} 72% 56%)` }} />
            <span className="min-w-0 flex-1 truncate" style={{ color: "var(--tx2)" }}>{s.label}</span>
            <span className="font-mono tabular-nums">{(shares[i] * 100).toFixed(0)}%</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function Heatmap({ heat }: { heat: { cells: { v: number; daysAgo: number }[][]; max: number } }) {
  const [hi, setHi] = React.useState(null as null | { v: number; daysAgo: number });
  const flat = heat.cells.flat().filter((c) => c.v >= 0).sort((a, b) => a.daysAgo - b.daysAgo);
  const total = flat.reduce((t, c) => t + c.v, 0);
  let streak = 0;
  for (const c of flat) {
    if (c.v > 0) streak++;
    else break;
  }
  const best = flat.reduce((m, c) => (c.v > m.v ? c : m), { v: 0, daysAgo: 0 });
  const wd = [0, 0, 0, 0, 0, 0, 0];
  flat.forEach((c) => (wd[new Date(Date.now() - c.daysAgo * 864e5).getDay()] += c.v));
  const bestWd = ["Sundays", "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays"][wd.indexOf(Math.max(...wd))];
  return (
    <div className="px-5 pb-5 pt-1">
      <div className="flex gap-[3px]">
        {heat.cells.map((col, w) => (
          <div key={w} className="flex flex-1 flex-col gap-[3px]">
            {col.map((c, d) => {
              const k = c.v < 0 ? -1 : Math.pow(c.v / heat.max, 0.6);
              return (
                <div
                  key={d}
                  className="aspect-square w-full rounded-[3px] transition-transform hover:scale-125"
                  onPointerEnter={() => c.v >= 0 && setHi(c)}
                  onPointerLeave={() => setHi(null)}
                  style={{ background: k < 0 ? "transparent" : k < 0.04 ? "var(--hv)" : `color-mix(in srgb, var(--acc) ${Math.round(18 + k * 82)}%, transparent)` }}
                />
              );
            })}
          </div>
        ))}
      </div>
      <div className="mt-3 flex items-center justify-between text-[11.5px]" style={{ color: "var(--tx3)" }}>
        <span>{hi ? <><span className="font-mono font-semibold" style={{ color: "var(--tx)" }}>{hi.v}</span> installs · {dayLabel(hi.daysAgo, true)}</> : <><span className="font-mono font-semibold" style={{ color: "var(--tx)" }}>{fmt(total)}</span> installs in 6 months</>}</span>
        <span className="flex items-center gap-1">
          Less
          {[0.05, 0.3, 0.55, 0.8, 1].map((k) => (
            <span key={k} className="h-2.5 w-2.5 rounded-[2px]" style={{ background: `color-mix(in srgb, var(--acc) ${Math.round(18 + k * 82)}%, transparent)` }} />
          ))}
          More
        </span>
      </div>
      <div className="mt-4 grid grid-cols-3 gap-2">
        {[
          ["Streak", streak + "d", "days with an install"],
          ["Best day", String(best.v), dayLabel(best.daysAgo)],
          ["Peak", bestWd, "busiest weekday"],
        ].map(([l, v, sub]) => (
          <div key={l} className="rounded-[10px] border p-2.5" style={{ borderColor: "var(--bd)", background: "var(--card2)" }}>
            <div className="text-[10px] uppercase tracking-[0.06em]" style={{ color: "var(--tx3)" }}>{l}</div>
            <div className="mt-0.5 truncate font-mono text-[14px] font-semibold tabular-nums">{v}</div>
            <div className="truncate text-[10.5px]" style={{ color: "var(--tx3)" }}>{sub}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

function Payout({ unpaid, threshold, currency, earnings, history }: { unpaid: number; threshold: number; currency: string; earnings: number; history: { label: string; amount: number }[] }) {
  const p = Math.min(1, unpaid / threshold);
  const next = new Date();
  next.setMonth(next.getMonth() + 1, 1);
  const v = useTween(unpaid);
  const [sent, setSent] = React.useState(false);
  return (
    <div className="relative overflow-hidden rounded-[16px] border p-5" style={{ borderColor: "var(--bd)", background: "linear-gradient(160deg, color-mix(in srgb, var(--acc) 22%, var(--card)), var(--card) 60%)", boxShadow: "var(--shadow)" }}>
      <div aria-hidden className="pointer-events-none absolute -right-10 -top-10 h-40 w-40 rounded-full" style={{ background: "radial-gradient(closest-side, color-mix(in srgb, var(--acc) 35%, transparent), transparent)" }} />
      <div className="relative">
        <div className="flex items-center justify-between">
          <span className="text-[13px] font-semibold">Payout</span>
          <span className="rounded-full px-2 py-0.5 text-[10.5px] font-semibold" style={{ background: p >= 1 ? "rgba(34,197,94,.15)" : "var(--hv)", color: p >= 1 ? "var(--good)" : "var(--tx2)" }}>{p >= 1 ? "Eligible" : "Accruing"}</span>
        </div>
        <div className="mt-3 text-[11.5px]" style={{ color: "var(--tx3)" }}>Balance this month</div>
        <div className="text-[34px] font-semibold tracking-[-0.03em] tabular-nums">{fmtMoney(v, currency)}</div>
        <div className="mt-3 h-2 overflow-hidden rounded-full" style={{ background: "var(--hv)" }}>
          <div className="h-full rounded-full transition-[width] duration-700" style={{ width: `${p * 100}%`, background: "linear-gradient(90deg, var(--acc), #22d3ee)" }} />
        </div>
        <div className="mt-1.5 flex justify-between text-[11px]" style={{ color: "var(--tx3)" }}>
          <span>{p >= 1 ? "Threshold reached" : `${fmtMoney(Math.max(0, threshold - unpaid), currency)} to go`}</span>
          <span>Min {fmtMoney(threshold, currency)}</span>
        </div>
        <div className="mt-4 grid grid-cols-2 gap-2 text-[12px]">
          <div className="rounded-[10px] border p-2.5" style={{ borderColor: "var(--bd)", background: "var(--card)" }}>
            <div className="text-[10.5px] uppercase tracking-[0.06em]" style={{ color: "var(--tx3)" }}>Next payout</div>
            <div className="mt-0.5 font-medium">{next.toLocaleDateString(undefined, { month: "short", day: "numeric" })}</div>
          </div>
          <div className="rounded-[10px] border p-2.5" style={{ borderColor: "var(--bd)", background: "var(--card)" }}>
            <div className="text-[10.5px] uppercase tracking-[0.06em]" style={{ color: "var(--tx3)" }}>In range</div>
            <div className="mt-0.5 font-mono font-medium tabular-nums">{fmtMoney(earnings, currency)}</div>
          </div>
        </div>
        <button type="button" disabled={p < 1 || sent} className="mt-4 h-10 w-full rounded-[10px] text-[13px] font-semibold text-white outline-none transition-transform active:scale-[.98] disabled:cursor-not-allowed disabled:opacity-45 focus-visible:ring-2" style={{ background: sent ? "var(--good)" : "var(--acc)" }} onClick={() => setSent(true)}>
          {sent ? `✓ ${fmtMoney(unpaid, currency)} on its way` : p >= 1 ? "Withdraw now" : "Withdraw"}
        </button>
        <div className="mt-5 text-[10.5px] uppercase tracking-[0.06em]" style={{ color: "var(--tx3)" }}>History</div>
        <div className="mt-1.5 flex flex-col">
          {history.map((h, i) => {
            const mx = Math.max(1, ...history.map((x) => x.amount));
            const paid = h.amount >= threshold;
            return (
              <div key={h.label} className="flex items-center gap-3 border-t py-2 text-[12px]" style={{ borderColor: i ? "var(--bd)" : "transparent" }}>
                <span className="w-14 shrink-0" style={{ color: "var(--tx2)" }}>{h.label}</span>
                <div className="h-[6px] flex-1 overflow-hidden rounded-full" style={{ background: "var(--hv)" }}>
                  <div className="cd-grow h-full rounded-full" style={{ width: `${(h.amount / mx) * 100}%`, animationDelay: `${i * 60}ms`, background: paid ? "var(--acc)" : "var(--bd2)" }} />
                </div>
                <span className="w-16 text-right font-mono tabular-nums">{fmtMoney(h.amount, currency)}</span>
                <span className="w-12 text-right text-[10.5px] font-medium" style={{ color: paid ? "var(--good)" : "var(--tx3)" }}>{paid ? "Paid" : "Rolled"}</span>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function Toast({ title, body, onClose, sc }: { title: string; body: string; onClose: () => void; sc: string }) {
  const bits = React.useMemo(() => Array.from({ length: 22 }, (_, i) => ({ dx: (Math.random() - 0.5) * 220, dy: -60 - Math.random() * 120, r: Math.random() * 720 - 360, hue: [152, 214, 268, 28, 330][i % 5], d: Math.random() * 0.2 })), []);
  return (
    <div role="status" className="absolute bottom-5 right-5 z-20 w-[min(340px,calc(100%-40px))]" style={{ animation: `${sc}-toast .45s cubic-bezier(.2,.8,.2,1) both` }}>
      <div className="pointer-events-none absolute left-8 top-4">
        {bits.map((b, i) => (
          <span key={i} className="absolute h-2 w-1.5 rounded-[1px]" style={{ background: `hsl(${b.hue} 85% 60%)`, ["--dx" as any]: b.dx + "px", ["--dy" as any]: b.dy + "px", ["--r" as any]: b.r + "deg", animation: `${sc}-conf 1.4s ${b.d}s cubic-bezier(.2,.7,.3,1) both` } as React.CSSProperties} />
        ))}
      </div>
      <div className="flex items-start gap-3 rounded-[14px] border p-3.5" style={{ background: "var(--card)", borderColor: "var(--bd2)", boxShadow: "0 24px 60px -16px rgba(0,0,0,.5)" }}>
        <span className="grid h-9 w-9 shrink-0 place-items-center rounded-[10px] text-[18px]" style={{ background: "var(--acc2)" }}>🏆</span>
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-semibold">{title}</div>
          <div className="mt-0.5 text-[12px]" style={{ color: "var(--tx2)" }}>{body}</div>
        </div>
        <button type="button" onClick={onClose} aria-label="Dismiss" className="grid h-6 w-6 place-items-center rounded-[6px] hover:bg-[var(--hv)]" style={{ color: "var(--tx3)" }}>
          ✕
        </button>
      </div>
    </div>
  );
}

function Segmented({ value, onChange, options }: { value: string; onChange: (v: string) => void; options: { v: string; l: string }[] }) {
  return (
    <div className="flex rounded-[10px] border p-0.5" style={{ borderColor: "var(--bd)", background: "var(--card2)" }}>
      {options.map((o) => (
        <button key={o.v} type="button" onClick={() => onChange(o.v)} className="h-7 rounded-[8px] px-3 font-mono text-[11.5px] font-medium outline-none transition-colors focus-visible:ring-2" style={value === o.v ? { background: "var(--card)", color: "var(--tx)", boxShadow: "0 1px 2px rgba(0,0,0,.12), 0 0 0 1px var(--bd)" } : { color: "var(--tx3)" }}>
          {o.l}
        </button>
      ))}
    </div>
  );
}

function Switch({ on, onClick }: { on: boolean; onClick: () => void }) {
  return (
    <button type="button" role="switch" aria-checked={on} onClick={onClick} className="relative h-[18px] w-[30px] rounded-full outline-none transition-colors focus-visible:ring-2" style={{ background: on ? "var(--acc)" : "var(--bd2)" }}>
      <span className="absolute top-[2px] h-[14px] w-[14px] rounded-full bg-white shadow transition-all" style={{ left: on ? 14 : 2 }} />
    </button>
  );
}

function Avatar({ name }: { name: string }) {
  const h = hashStr(name) % 360;
  return (
    <span className="grid h-10 w-10 shrink-0 place-items-center rounded-full text-[15px] font-semibold text-white" style={{ background: `conic-gradient(from 200deg, hsl(${h} 80% 60%), hsl(${(h + 80) % 360} 80% 55%), hsl(${h} 80% 60%))`, boxShadow: "0 0 0 2px var(--card), 0 0 0 3.5px var(--acc2)" }}>
      {name.slice(0, 1).toUpperCase()}
    </span>
  );
}

/** Small generative preview tile — unique per component, no images needed. */
function Thumb({ c, size }: { c: CreatorComponent; size: number }) {
  const R = rng(hashStr(c.id));
  const kind = Math.floor(R() * 4);
  const h = c.hue;
  return (
    <span className="relative grid shrink-0 place-items-center overflow-hidden" style={{ width: size, height: size, borderRadius: size * 0.28, background: `linear-gradient(140deg, hsl(${h} 70% 22%), hsl(${(h + 30) % 360} 60% 12%))`, boxShadow: `inset 0 0 0 1px hsl(${h} 70% 60% / .25)` }}>
      <svg width={size} height={size} viewBox="0 0 32 32">
        {kind === 0 && [0, 1, 2].map((i) => <rect key={i} x={7 + i * 6.5} y={22 - (i + 1) * 4} width="4.5" height={(i + 1) * 4} rx="1" style={{ fill: `hsl(${h} 85% ${60 + i * 6}%)` }} />)}
        {kind === 1 && (
          <>
            <circle cx="16" cy="16" r="8" fill="none" strokeWidth="2.5" style={{ stroke: `hsl(${h} 85% 62%)` }} strokeDasharray="30 50" />
            <circle cx="16" cy="16" r="3" style={{ fill: `hsl(${h} 90% 70%)` }} />
          </>
        )}
        {kind === 2 && (
          <>
            <rect x="7" y="8" width="18" height="16" rx="3" fill="none" strokeWidth="2" style={{ stroke: `hsl(${h} 85% 62%)` }} />
            <path d="M7 13h18" strokeWidth="2" style={{ stroke: `hsl(${h} 85% 62%)` }} />
            <circle cx="10" cy="10.5" r="1" style={{ fill: `hsl(${h} 90% 75%)` }} />
          </>
        )}
        {kind === 3 && <path d="M6 22 L12 14 L17 18 L26 8" fill="none" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" style={{ stroke: `hsl(${h} 85% 62%)` }} />}
      </svg>
    </span>
  );
}

export default CreatorDashboard;
