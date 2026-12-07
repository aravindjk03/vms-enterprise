/**
 * Live cross-domain screens: task inbox, gate desk and gate activity, emergency muster list and the
 * ESG / GHG activity ledger.
 */
import React, { useState } from 'react';
import { AlertTriangle, ArrowRight, Download, Printer, RefreshCw } from 'lucide-react';
import type { ColumnDef } from '@vms/ui';
import { colors, radius } from '@vms/ui/tokens';
import type { SessionUser } from '../../../api/client.js';
import { card, PageHeader, useApi } from '../LiveViews.js';
import { buttonStyle, ErrorNote, fmt, fmtDate, Notice, PagedTable, pill, reference, Section, titleWithRef, usePagedList, when } from '../service/shared.js';
import { FilterBar, FilterSelect, has, Muted, options, SimpleTable } from '../common/forms.js';

// ---------------------------------------------------------------------------
// Task inbox
// ---------------------------------------------------------------------------
interface InboxItem {
  kind: string;
  id: string;
  reference: string;
  title: string;
  siteName: string;
  submittedAt: string;
  dueAt: string | null;
  route: string;
}

const KIND_LABEL: Record<string, string> = {
  VISITOR_APPROVAL: 'Visit approval',
  CONTRACTOR_WORK_ORDER_APPROVAL: 'Contractor work order',
  SERVICE_REQUEST_APPROVAL: 'Service request',
  SERVICE_WORK_ORDER_APPROVAL: 'Service work order',
  SERVICE_COMPLETION_ACCEPTANCE: 'Completion to accept',
};

export const TaskInboxView: React.FC<{ navigate: (route: string) => void; canOpen: (route: string) => boolean }> = ({ navigate, canOpen }) => {
  const inbox = useApi<{ total: number; counts: Record<string, number>; items: InboxItem[] }>('/api/v1/tasks/inbox');
  const [kind, setKind] = useState('');
  const items = (inbox.data?.items ?? []).filter(i => !kind || i.kind === kind);
  const ageDays = (iso: string) => Math.floor((Date.now() - new Date(iso).getTime()) / 86_400_000);
  return (
    <div>
      <PageHeader
        title="My approvals"
        subtitle="Every decision waiting for you, oldest first. Items you raised yourself are not listed: someone else decides them."
        actions={
          <button type="button" style={buttonStyle()} onClick={() => void inbox.reload()}>
            <RefreshCw size={14} /> Refresh
          </button>
        }
      />
      <ErrorNote error={inbox.error} />
      {inbox.data && (
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '14px' }}>
          {[['', `All (${inbox.data.total})`], ...Object.entries(inbox.data.counts).map(([k, n]) => [k, `${KIND_LABEL[k] ?? k} (${n})`])].map(([k, l]) => (
            <button
              key={k}
              type="button"
              aria-pressed={kind === k}
              onClick={() => setKind(k)}
              style={{ ...buttonStyle(kind === k ? 'primary' : 'secondary'), minHeight: '30px', borderRadius: radius.full }}
            >
              {l}
            </button>
          ))}
        </div>
      )}
      <div style={{ ...card, overflow: 'hidden' }}>
        {inbox.loading && !inbox.data ? (
          <div style={{ padding: '24px', color: colors.slate[500] }}>Loading…</div>
        ) : items.length === 0 ? (
          <div style={{ padding: '32px', textAlign: 'center', color: colors.slate[500] }}>Nothing is waiting for you.</div>
        ) : (
          <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
            {items.map(i => {
              const age = ageDays(i.submittedAt);
              return (
                <li key={`${i.kind}-${i.id}`} style={{ display: 'flex', gap: '12px', alignItems: 'center', padding: '12px 16px', borderBottom: `1px solid ${colors.slate[100]}`, flexWrap: 'wrap' }}>
                  <div style={{ flex: '1 1 280px', minWidth: 0 }}>
                    <div style={{ fontSize: '12px', fontWeight: 600, color: colors.primary[700] }}>{KIND_LABEL[i.kind] ?? i.kind}</div>
                    {titleWithRef(i.title, i.reference)}
                  </div>
                  <div style={{ fontSize: '12px', color: colors.slate[600], minWidth: '160px' }}>
                    {i.siteName}
                    <div>
                      Waiting {age === 0 ? 'since today' : `${age} day${age === 1 ? '' : 's'}`}
                      {i.dueAt && <> · due {fmt(i.dueAt)}</>}
                    </div>
                  </div>
                  {canOpen(i.route) ? (
                    <button type="button" style={buttonStyle()} onClick={() => navigate(i.route)}>
                      Open <ArrowRight size={14} />
                    </button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
};

// ---------------------------------------------------------------------------
// People on site (gate desk, muster)
// ---------------------------------------------------------------------------
interface OnSitePerson {
  kind: 'VISITOR' | 'CONTRACTOR';
  id: string;
  name: string;
  company: string | null;
  reference: string;
  responsible: string | null;
  since: string | null;
  siteId: string;
  siteName: string;
  overstay: boolean;
}
interface OnSiteData {
  generatedAt: string;
  total: number;
  sites: Array<{ siteId: string; siteName: string; visitors: number; contractors: number; total: number }>;
  people: OnSitePerson[];
}

const Tile: React.FC<{ label: string; value: React.ReactNode; tone?: 'danger' }> = ({ label, value, tone }) => (
  <div style={{ ...card, padding: '14px 16px', minWidth: '160px', flex: '1 1 160px' }}>
    <div style={{ fontSize: '12px', color: colors.slate[500], fontWeight: 600 }}>{label}</div>
    <div style={{ fontSize: '26px', fontWeight: 700, color: tone === 'danger' ? colors.status.danger.fg : colors.slate[900] }}>{value}</div>
  </div>
);

function downloadCsv(filename: string, header: string[], rows: Array<Array<string | number | null>>) {
  const cell = (v: string | number | null) => {
    const s = v === null ? '' : String(v);
    // Neutralize spreadsheet formulas and quote every cell.
    const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
    return `"${safe.replace(/"/g, '""')}"`;
  };
  const csv = [header, ...rows].map(r => r.map(cell).join(',')).join('\r\n');
  const url = URL.createObjectURL(new Blob([`﻿${csv}`], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

const PeopleTable: React.FC<{ people: OnSitePerson[] }> = ({ people }) =>
  people.length === 0 ? (
    <Muted>Nobody is recorded as on site.</Muted>
  ) : (
    <SimpleTable
      rows={people.map(p => ({ ...p, id: `${p.kind}-${p.id}` }))}
      cols={[
        ['Name', p => <strong>{p.name}</strong>, { wrap: true }],
        ['Type', p => (p.kind === 'VISITOR' ? 'Visitor' : 'Contractor')],
        ['Company', p => p.company ?? '—', { wrap: true }],
        ['Reference', p => reference(p.reference)],
        ['Host / badge', p => p.responsible ?? '—', { wrap: true }],
        ['Site', p => p.siteName, { wrap: true }],
        ['Since', p => when(p.since)],
        ['', p => (p.overstay ? pill('OVERDUE') : null)],
      ]}
    />
  );

export const MusterView: React.FC = () => {
  const data = useApi<OnSiteData>('/api/v1/operations/on-site');
  const d = data.data;
  const exportCsv = () =>
    d &&
    downloadCsv(
      `muster-list-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.csv`,
      ['Accounted', 'Name', 'Type', 'Company', 'Reference', 'Host / badge', 'Site', 'On site since'],
      d.people.map(p => ['', p.name, p.kind, p.company, p.reference, p.responsible, p.siteName, p.since])
    );
  return (
    <div>
      <PageHeader
        title="Muster & occupancy"
        subtitle="Everyone recorded as inside right now: visitors checked in at a gate and contractor workers with an open attendance. Use it as the roll-call list in an evacuation."
        actions={
          <>
            <button type="button" style={buttonStyle()} onClick={() => void data.reload()}>
              <RefreshCw size={14} /> Refresh
            </button>
            <button type="button" style={buttonStyle()} disabled={!d} onClick={exportCsv}>
              <Download size={14} /> Export list
            </button>
            <button type="button" style={buttonStyle()} disabled={!d} onClick={() => window.print()}>
              <Printer size={14} /> Print
            </button>
          </>
        }
      />
      <Notice tone="warning">
        <AlertTriangle size={12} style={{ verticalAlign: '-1px' }} /> The list shows people recorded at the gates. Employees and anyone who entered without a gate record are not on it.
      </Notice>
      <ErrorNote error={data.error} />
      {d && (
        <>
          <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap', marginBottom: '16px' }}>
            <Tile label="On site now" value={d.total} />
            <Tile label="Visitors" value={d.people.filter(p => p.kind === 'VISITOR').length} />
            <Tile label="Contractor workers" value={d.people.filter(p => p.kind === 'CONTRACTOR').length} />
            <Tile label="Past their window" value={d.people.filter(p => p.overstay).length} tone={d.people.some(p => p.overstay) ? 'danger' : undefined} />
          </div>
          {d.sites.length > 1 && (
            <Section title="By site">
              <SimpleTable
                rows={d.sites.map(s => ({ ...s, id: s.siteId }))}
                cols={[
                  ['Site', s => s.siteName, { wrap: true }],
                  ['Visitors', s => s.visitors, { align: 'right' }],
                  ['Contractors', s => s.contractors, { align: 'right' }],
                  ['Total', s => <strong>{s.total}</strong>, { align: 'right' }],
                ]}
              />
            </Section>
          )}
          <Section title={`People on site (${d.total})`} note={`As of ${new Date(d.generatedAt).toLocaleString(undefined, { dateStyle: 'full', timeStyle: 'short' })}.`}>
            <PeopleTable people={d.people} />
          </Section>
        </>
      )}
    </div>
  );
};

// ---------------------------------------------------------------------------
// Gate desk and gate activity
// ---------------------------------------------------------------------------
interface GateEventRow {
  id: string;
  timestamp: string;
  eventType: string;
  result: string;
  reason: string | null;
  domain: string;
  gateName: string;
  siteName: string;
  operatorName: string | null;
  subjectName: string | null;
  subjectRef: string | null;
}

const gateColumns: ColumnDef<GateEventRow>[] = [
  { key: 'timestamp', header: 'Time', render: r => when(r.timestamp) },
  { key: 'subject', header: 'Person / supplier', wrap: true, minWidth: '180px', render: r => (r.subjectName ? titleWithRef(r.subjectName, r.subjectRef ?? '') : <Muted>{r.domain.toLowerCase()} record</Muted>) },
  { key: 'domain', header: 'Type', render: r => options([r.domain])[0].label },
  { key: 'eventType', header: 'Movement', render: r => (r.eventType === 'ENTRY' ? 'In' : r.eventType === 'EXIT' ? 'Out' : options([r.eventType])[0].label) },
  { key: 'result', header: 'Result', render: r => pill(r.result) },
  { key: 'reason', header: 'Reason', wrap: true, minWidth: '200px', render: r => r.reason ?? '' },
  { key: 'gateName', header: 'Gate', wrap: true },
  { key: 'operatorName', header: 'Operator', wrap: true, render: r => r.operatorName ?? '—' },
];

export const GateActivityView: React.FC = () => {
  const [result, setResult] = useState('');
  const [domain, setDomain] = useState('');
  const list = usePagedList<GateEventRow>('/api/v1/gate/events', { result, domain }, 50);
  return (
    <div>
      <PageHeader
        title="Gate activity"
        subtitle="Every entry, exit and refusal recorded at your gates. The ledger is append-only."
        actions={
          <button type="button" style={buttonStyle()} onClick={() => void list.reload()}>
            <RefreshCw size={14} /> Refresh
          </button>
        }
      />
      <FilterBar>
        <FilterSelect label="Result" value={result} onChange={setResult} options={options(['GRANTED', 'DENIED', 'HELD'])} />
        <FilterSelect label="Type" value={domain} onChange={setDomain} options={options(['VISITOR', 'CONTRACTOR'])} />
      </FilterBar>
      <PagedTable list={list} columns={gateColumns} emptyTitle="No gate activity recorded" />
    </div>
  );
};

export const GateDeskView: React.FC<{ user: SessionUser; navigate: (route: string) => void; canOpen: (route: string) => boolean }> = ({ user, navigate, canOpen }) => {
  const onSite = useApi<OnSiteData>('/api/v1/operations/on-site');
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const events = useApi<{ items: GateEventRow[]; total: number }>(`/api/v1/gate/events?limit=10&from=${encodeURIComponent(today.toISOString())}`);
  const denied = useApi<{ total: number }>(`/api/v1/gate/events?limit=1&result=DENIED&from=${encodeURIComponent(today.toISOString())}`);
  const d = onSite.data;
  const shortcuts: Array<[string, string]> = [
    ['/gate/check-in', 'Check in / out'],
    ['/visitors/expected', 'Expected visitors'],
    ['/visitors/inside', 'Visitors inside'],
    ['/contractors/attendance', has(user, 'CONTRACTOR_GATE_CHECKIN') ? 'Contractor check-in' : 'Contractor attendance'],
    ['/gate/activity', 'Full gate log'],
    ['/emergency', 'Muster list'],
  ];
  return (
    <div>
      <PageHeader
        title="Gate desk"
        subtitle={`Who is inside and what happened at your gates today${has(user, 'visitor.checkin', 'CONTRACTOR_GATE_CHECKIN') ? '; check people in and out from the visitor register and contractor attendance' : ''}.`}
        actions={
          <button type="button" style={buttonStyle()} onClick={() => { void onSite.reload(); void events.reload(); void denied.reload(); }}>
            <RefreshCw size={14} /> Refresh
          </button>
        }
      />
      <ErrorNote error={onSite.error ?? events.error} />
      <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap', marginBottom: '16px' }}>
        <Tile label="On site now" value={d?.total ?? '—'} />
        <Tile label="Visitors inside" value={d ? d.people.filter(p => p.kind === 'VISITOR').length : '—'} />
        <Tile label="Contractors inside" value={d ? d.people.filter(p => p.kind === 'CONTRACTOR').length : '—'} />
        <Tile label="Gate movements today" value={events.data?.total ?? '—'} />
        <Tile label="Refused today" value={denied.data?.total ?? '—'} tone={denied.data?.total ? 'danger' : undefined} />
      </div>
      <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '16px' }}>
        {shortcuts.filter(([r]) => canOpen(r)).map(([r, l]) => (
          <button key={r} type="button" style={buttonStyle(r === '/gate/check-in' ? 'primary' : 'secondary')} onClick={() => navigate(r)}>
            {l} <ArrowRight size={14} />
          </button>
        ))}
      </div>
      <Section title="Latest gate activity today">
        {events.data && events.data.items.length === 0 ? (
          <Muted>No gate activity yet today.</Muted>
        ) : (
          <SimpleTable
            rows={events.data?.items ?? []}
            cols={[
              ['Time', r => when(r.timestamp)],
              ['Person', r => <strong>{r.subjectName ?? '—'}</strong>, { wrap: true }],
              ['Movement', r => (r.eventType === 'ENTRY' ? 'In' : 'Out')],
              ['Result', r => pill(r.result)],
              ['Reason', r => r.reason ?? '', { wrap: true }],
              ['Gate', r => r.gateName, { wrap: true }],
            ]}
          />
        )}
      </Section>
      <Section title="On site now">{d ? <PeopleTable people={d.people} /> : <Muted>Loading…</Muted>}</Section>
    </div>
  );
};

// ---------------------------------------------------------------------------
// ESG / GHG activity ledger
// ---------------------------------------------------------------------------
interface EsgRow {
  id: string;
  referenceNumber: string;
  activityDate: string;
  domain: string;
  sourceId: string;
  activityType: string;
  quantity: number;
  unit: string;
  distance: number | null;
  occupancy: number | null;
  transportMode: string | null;
  scope: string | null;
  category: string | null;
  co2e: number | null;
  dataQuality: string;
  calculationStatus: string;
  siteName: string;
}
interface EsgSummary {
  totals: { activities: number; distanceKm: number; co2e: number; awaitingCalculation: number };
  byCategory: Array<{ domain: string; scope: string; category: string; activities: number; distanceKm: number; co2e: number; calculated: number }>;
  byStatus: Array<{ status: string; activities: number }>;
}

const number = (n: number | null | undefined, digits = 1) => (n === null || n === undefined ? '—' : n.toLocaleString(undefined, { maximumFractionDigits: digits }));

export const EsgLedgerView: React.FC = () => {
  const [domain, setDomain] = useState('');
  const [status, setStatus] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const filters = { domain, status, from, to };
  const query = new URLSearchParams(Object.entries(filters).filter(([, v]) => v) as Array<[string, string]>).toString();
  const summary = useApi<EsgSummary>(`/api/v1/esg/summary${query ? `?${query}` : ''}`);
  const list = usePagedList<EsgRow>('/api/v1/esg/activities', filters, 50);
  const s = summary.data;
  const columns: ColumnDef<EsgRow>[] = [
    { key: 'activityDate', header: 'Date', render: r => fmtDate(r.activityDate) },
    { key: 'referenceNumber', header: 'Activity', render: r => titleWithRef(options([r.activityType])[0].label, r.referenceNumber) },
    { key: 'domain', header: 'Source', render: r => options([r.domain])[0].label },
    { key: 'transportMode', header: 'Mode', render: r => r.transportMode ?? '—' },
    { key: 'distance', header: 'Distance (km)', align: 'right', render: r => number(r.distance) },
    { key: 'occupancy', header: 'Occupancy', align: 'right', render: r => r.occupancy ?? '—' },
    { key: 'scope', header: 'Scope / category', render: r => (r.scope ? `${r.scope.replace('_', ' ')}${r.category ? ` · ${r.category.replace(/_/g, ' ')}` : ''}` : <Muted>not mapped yet</Muted>) },
    { key: 'co2e', header: 'kg CO₂e', align: 'right', render: r => number(r.co2e, 3) },
    { key: 'dataQuality', header: 'Data', render: r => options([r.dataQuality])[0].label },
    { key: 'calculationStatus', header: 'Status', render: r => pill(r.calculationStatus) },
  ];
  return (
    <div>
      <PageHeader title="GHG activity ledger" subtitle="Activity data captured inside the operational workflows (visits, contractor commutes, service journeys), traceable to its source transaction." />
      <Notice>
        Emissions appear only after a methodology administrator maps the activity to an emission factor. Activities without a factor are counted as awaiting
        calculation; nothing is estimated in their place. Corrected activities are kept as superseded and never counted twice.
      </Notice>
      <ErrorNote error={summary.error} />
      <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap', marginBottom: '16px' }}>
        <Tile label="Activities" value={s ? number(s.totals.activities, 0) : '—'} />
        <Tile label="Distance (km)" value={s ? number(s.totals.distanceKm) : '—'} />
        <Tile label="kg CO₂e calculated" value={s ? number(s.totals.co2e, 2) : '—'} />
        <Tile label="Awaiting calculation" value={s ? number(s.totals.awaitingCalculation, 0) : '—'} />
      </div>
      <FilterBar>
        <FilterSelect label="Source" value={domain} onChange={setDomain} options={options(['VISITOR', 'CUSTOMER', 'CONTRACTOR', 'SERVICE', 'MATERIAL'])} />
        <FilterSelect label="Status" value={status} onChange={setStatus} options={options(['PENDING', 'CALCULATED', 'FAILED', 'SUPERSEDED'])} />
        <label style={{ fontSize: '13px', color: colors.slate[600], display: 'inline-flex', gap: '6px', alignItems: 'center' }}>
          From <input type="date" value={from} onChange={e => setFrom(e.target.value)} style={{ padding: '6px 8px', border: `1px solid ${colors.slate[300]}`, borderRadius: '6px' }} />
        </label>
        <label style={{ fontSize: '13px', color: colors.slate[600], display: 'inline-flex', gap: '6px', alignItems: 'center' }}>
          To <input type="date" value={to} onChange={e => setTo(e.target.value)} style={{ padding: '6px 8px', border: `1px solid ${colors.slate[300]}`, borderRadius: '6px' }} />
        </label>
      </FilterBar>
      {s && s.byCategory.length > 0 && (
        <Section title="By source and category">
          <SimpleTable
            rows={s.byCategory.map((c, i) => ({ ...c, id: String(i) }))}
            cols={[
              ['Source', c => options([c.domain])[0].label],
              ['Scope', c => (c.scope === 'UNMAPPED' ? <Muted>not mapped</Muted> : c.scope.replace('_', ' '))],
              ['Category', c => (c.category === 'UNMAPPED' ? <Muted>not mapped</Muted> : c.category.replace(/_/g, ' '))],
              ['Activities', c => c.activities, { align: 'right' }],
              ['Distance (km)', c => number(c.distanceKm), { align: 'right' }],
              ['kg CO₂e', c => (c.calculated ? number(c.co2e, 2) : <Muted>awaiting</Muted>), { align: 'right' }],
            ]}
          />
        </Section>
      )}
      <PagedTable list={list} columns={columns} emptyTitle="No activities captured for these filters" />
    </div>
  );
};
