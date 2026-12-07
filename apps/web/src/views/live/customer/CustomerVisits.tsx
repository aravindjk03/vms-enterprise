/**
 * Live customer visits: one screen with quick views (today, upcoming, waiting for approval, NDA outstanding,
 * inside now, overstaying, completed, cancelled, all) and a visit-type filter (meetings, audits, inspections…),
 * replacing the separate sample screens. Detail shows the lifecycle actions the user may take.
 */
import React, { useEffect, useState } from 'react';
import { Plus, X } from 'lucide-react';
import type { ColumnDef } from '@vms/ui';
import { colors } from '@vms/ui/tokens';
import { apiRequest, type SessionUser } from '../../../api/client.js';
import { PageHeader, useApi } from '../LiveViews.js';
import { defaultSiteId, BackLink, buttonStyle, ErrorNote, Field, fmt, FormGrid, inputStyle, KeyValues, Notice, PagedTable, pill, Section, SelectField, Tabs, TextField, titleWithRef, usePagedList, useSites } from '../service/shared.js';
import { FilterBar, FilterSelect, FormDialog, has, Muted, ReasonAction, SearchInput, SimpleTable, useSend, type RecordRouting, useOpenRecord } from '../common/forms.js';
import { SuggestInput } from '../common/SuggestInput.js';

export const VISIT_VIEWS: Array<{ key: string; label: string }> = [
  { key: 'today', label: 'Today' },
  { key: 'upcoming', label: 'Upcoming' },
  { key: 'pending', label: 'Waiting for approval' },
  { key: 'nda', label: 'NDA outstanding' },
  { key: 'inside', label: 'Inside now' },
  { key: 'overstay', label: 'Overstaying' },
  { key: 'completed', label: 'Completed' },
  { key: 'cancelled', label: 'Cancelled / no-show' },
  { key: 'all', label: 'All' },
];

/** Old sample menu entries → view and type, so bookmarks and dashboard links keep working. */
export const VISIT_ROUTE_PRESETS: Record<string, { view?: string; type?: string; create?: boolean }> = {
  '/customers/visits': {},
  '/customers': { view: 'today' },
  '/customers/new': { create: true },
  '/customers/meetings': { view: 'all', type: 'CUSTOMER_MEETING' },
  '/customers/audits': { view: 'all', type: 'CUSTOMER_AUDIT' },
  '/customers/inspections': { view: 'all', type: 'CUSTOMER_INSPECTION' },
  '/customers/quality': { view: 'all', type: 'QUALITY_VISIT' },
  '/customers/technical': { view: 'all', type: 'TECHNICAL_VISIT' },
  '/customers/plant': { view: 'all', type: 'PLANT_VISIT' },
  '/customers/delegations': { view: 'all', type: 'DELEGATION_VISIT' },
  '/customers/expected': { view: 'today' },
  '/customers/inside': { view: 'inside' },
  '/customers/approvals': { view: 'pending' },
  '/customers/nda': { view: 'nda' },
  '/customers/exceptions': { view: 'overstay' },
  '/customers/completed': { view: 'completed' },
  '/customers/cancelled': { view: 'cancelled' },
  '/customers/history': { view: 'all' },
};

interface VisitRow {
  id: string;
  reference: string;
  title: string;
  typeCode: string;
  typeName: string | null;
  accountName: string;
  siteName: string;
  hostName: string;
  scheduledStart: string;
  scheduledEnd: string;
  actualEntry: string | null;
  status: string;
  ndaRequired: boolean;
  ndaSigned: boolean;
  participants: number;
  overstay: boolean;
}

function useVisitTypes() {
  const [types, setTypes] = useState<Array<{ code: string; name: string }>>([]);
  useEffect(() => {
    apiRequest<{ items: Array<{ code: string; name: string }> }>('/api/v1/customers/visit-types').then(r => setTypes(r.items)).catch(() => setTypes([]));
  }, []);
  return types;
}

export const CustomerVisitsView: React.FC<{ route: string; user: SessionUser } & RecordRouting> = ({ route, user, ...routing }) => {
  const preset = VISIT_ROUTE_PRESETS[route] ?? {};
  const [view, setView] = useState(preset.view ?? 'today');
  const [type, setType] = useState(preset.type ?? '');
  const [search, setSearch] = useState('');
  const [creating, setCreating] = useState(!!preset.create);
  const [selected, setSelected] = useOpenRecord(routing);
  const types = useVisitTypes();
  useEffect(() => {
    setView(preset.view ?? 'today');
    setType(preset.type ?? '');
    if (preset.create) setCreating(true);
  }, [route]); // eslint-disable-line react-hooks/exhaustive-deps
  const list = usePagedList<VisitRow>('/api/v1/customers/visits', { view, type, search });
  if (selected) return <VisitDetail id={selected} user={user} onBack={() => { setSelected(null); void list.reload(); }} />;
  const columns: ColumnDef<VisitRow>[] = [
    { key: 'title', header: 'Visit', wrap: true, minWidth: '220px', render: r => titleWithRef(r.title, r.reference) },
    { key: 'accountName', header: 'Customer', wrap: true },
    { key: 'typeName', header: 'Type', wrap: true, render: r => r.typeName ?? r.typeCode },
    { key: 'scheduledStart', header: 'When', render: r => <span style={{ whiteSpace: 'nowrap' }}>{fmt(r.scheduledStart)}</span> },
    { key: 'hostName', header: 'Host', wrap: true },
    { key: 'participants', header: 'People', align: 'right' },
    {
      key: 'status',
      header: 'Status',
      render: r => (
        <span style={{ display: 'inline-flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
          {pill(r.status)}
          {r.overstay && <span style={{ fontSize: 12, color: colors.status.danger.fg, fontWeight: 600 }}>overstay</span>}
          {r.ndaRequired && !r.ndaSigned && ['PENDING', 'CONFIRMED'].includes(r.status) && <span style={{ fontSize: 12, color: colors.status.warning.fg }}>NDA due</span>}
        </span>
      ),
    },
  ];
  return (
    <div>
      <PageHeader
        title="Customer visits"
        subtitle="Meetings, audits, inspections and plant visits by customers: booking, approval, NDA, gate check-in and the closing debrief."
        actions={
          has(user, 'CUSTOMER_WRITE') && (
            <button type="button" style={buttonStyle('primary')} onClick={() => setCreating(true)}>
              <Plus size={15} /> New visit
            </button>
          )
        }
      />
      <Tabs tabs={VISIT_VIEWS.map(v => v.label)} active={VISIT_VIEWS.find(v => v.key === view)?.label ?? ''} onChange={l => setView(VISIT_VIEWS.find(v => v.label === l)?.key ?? 'all')} />
      <FilterBar>
        <SearchInput value={search} onChange={setSearch} placeholder="Search title, reference or customer" />
        <FilterSelect label="Type" value={type} onChange={setType} options={types.map(t => ({ value: t.code, label: t.name }))} />
      </FilterBar>
      <PagedTable list={list} columns={columns} onRowClick={r => setSelected(r.id)} emptyTitle="No customer visits here" />
      {creating && <VisitForm onClose={() => setCreating(false)} onSaved={id => { setCreating(false); setSelected(id); }} />}
    </div>
  );
};

const toIso = (local: string) => (local ? new Date(local).toISOString() : '');
const localInput = (d: Date) => new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);

const VisitForm: React.FC<{ onClose: () => void; onSaved: (id: string) => void }> = ({ onClose, onSaved }) => {
  const { send, busy, error, setError } = useSend();
  const sites = useSites();
  const types = useVisitTypes();
  const start = new Date(Date.now() + 24 * 3600_000);
  start.setMinutes(0, 0, 0);
  const [account, setAccount] = useState<{ text: string; id: string | null }>({ text: '', id: null });
  const [reps, setReps] = useState<Array<{ id: string; name: string; jobTitle: string | null }>>([]);
  const [chosenReps, setChosenReps] = useState<string[]>([]);
  const [guests, setGuests] = useState<Array<{ fullName: string; designation: string }>>([]);
  const [reqs, setReqs] = useState<Array<{ type: string; description: string }>>([]);
  const [f, setF] = useState({ siteId: '', typeCode: 'CUSTOMER_MEETING', title: '', purpose: '', department: '', start: localInput(start), end: localInput(new Date(start.getTime() + 3 * 3600_000)) });
  const set = (k: keyof typeof f) => (v: string) => setF(p => ({ ...p, [k]: v }));
  useEffect(() => {
    if (!f.siteId && sites.length) setF(p => ({ ...p, siteId: defaultSiteId(sites) }));
  }, [sites]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    setChosenReps([]);
    if (!account.id) return setReps([]);
    apiRequest<{ representatives: Array<{ id: string; name: string; jobTitle: string | null; status: string }> }>(`/api/v1/customers/accounts/${account.id}`)
      .then(a => setReps(a.representatives.filter(r => r.status === 'ACTIVE')))
      .catch(() => setReps([]));
  }, [account.id]);
  const people = chosenReps.length + guests.filter(g => g.fullName.trim().length > 1).length;
  return (
    <FormDialog
      title="New customer visit"
      submitLabel="Book visit"
      busy={busy}
      error={error}
      width={760}
      canSubmit={!!account.id && !!f.siteId && f.title.trim().length >= 3 && people > 0}
      onClose={onClose}
      onSubmit={async () => {
        if (!account.id) return setError('Choose the customer from the list.'), false;
        const r = await send<{ id: string }>('POST', '/api/v1/customers/visits', {
          accountId: account.id,
          siteId: f.siteId,
          typeCode: f.typeCode,
          title: f.title,
          purpose: f.purpose || undefined,
          department: f.department || undefined,
          scheduledStart: toIso(f.start),
          scheduledEnd: toIso(f.end),
          participants: [...chosenReps.map(repId => ({ repId })), ...guests.filter(g => g.fullName.trim().length > 1).map(g => ({ fullName: g.fullName.trim(), designation: g.designation || undefined }))],
          requirements: reqs.filter(r => r.type.trim() && r.description.trim()).map(r => ({ type: r.type.trim(), description: r.description.trim(), mandatory: true })),
        });
        if (r) onSaved(r.id);
        return false;
      }}
    >
      <FormGrid>
        <Field label="Customer" required>
          <SuggestInput source="customers" value={account.text} placeholder="Type to find the customer" onChange={(v, picked) => setAccount({ text: v, id: picked?.id ?? null })} />
          {account.text && !account.id && <span style={{ fontSize: 12, color: colors.status.warning.fg }}>Choose one from the list.</span>}
        </Field>
        <SelectField label="Site" value={f.siteId} onChange={set('siteId')} options={sites.map(s => ({ value: s.siteId, label: s.name }))} required />
        <SelectField label="Type of visit" value={f.typeCode} onChange={set('typeCode')} options={types.map(t => ({ value: t.code, label: t.name }))} required />
        <TextField label="Title" value={f.title} onChange={set('title')} required maxLength={255} placeholder="e.g. Quarterly quality review" />
        <TextField label="Starts" type="datetime-local" value={f.start} onChange={set('start')} required />
        <TextField label="Ends" type="datetime-local" value={f.end} onChange={set('end')} required />
        <Field label="Purpose">
          <SuggestInput source={['Quality review', 'Supplier audit', 'Product launch', 'Process review', 'Plant tour', 'Commercial meeting']} value={f.purpose} onChange={set('purpose')} maxLength={255} />
        </Field>
        <Field label="Department">
          <SuggestInput source={['Quality', 'Engineering', 'Production', 'Sales', 'Purchasing', 'Logistics', 'Management']} value={f.department} onChange={set('department')} maxLength={128} />
        </Field>
      </FormGrid>
      <Section title="Who is coming">
        {account.id && reps.length === 0 && <Muted>No representatives on file for this customer; add guests by name below.</Muted>}
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12 }}>
          {reps.map(r => (
            <label key={r.id} style={{ display: 'inline-flex', gap: 6, alignItems: 'center', fontSize: 13 }}>
              <input type="checkbox" checked={chosenReps.includes(r.id)} onChange={e => setChosenReps(c => (e.target.checked ? [...c, r.id] : c.filter(x => x !== r.id)))} />
              {r.name}
              {r.jobTitle ? <Muted> · {r.jobTitle}</Muted> : null}
            </label>
          ))}
        </div>
        {guests.map((g, i) => (
          <div key={i} style={{ display: 'flex', gap: 8, marginTop: 8 }}>
            <input aria-label="Guest name" style={inputStyle} value={g.fullName} placeholder="Full name" maxLength={200} onChange={e => setGuests(gs => gs.map((x, j) => (j === i ? { ...x, fullName: e.target.value } : x)))} />
            <input aria-label="Guest role" style={inputStyle} value={g.designation} placeholder="Role (optional)" maxLength={128} onChange={e => setGuests(gs => gs.map((x, j) => (j === i ? { ...x, designation: e.target.value } : x)))} />
            <button type="button" aria-label="Remove guest" style={buttonStyle()} onClick={() => setGuests(gs => gs.filter((_, j) => j !== i))}>
              <X size={14} />
            </button>
          </div>
        ))}
        <button type="button" style={{ ...buttonStyle(), marginTop: 8 }} onClick={() => setGuests(gs => [...gs, { fullName: '', designation: '' }])}>
          <Plus size={14} /> Add a guest by name
        </button>
      </Section>
      <Section title="Requirements before entry" note="Each must be marked as met before the gate lets the visit in.">
        {reqs.map((r, i) => (
          <div key={i} style={{ display: 'flex', gap: 8, marginBottom: 8 }}>
            <div style={{ width: 200 }}>
              <SuggestInput source={['PPE', 'SAFETY_BRIEFING', 'ESCORT', 'LAPTOP_DECLARATION', 'PHOTO_PERMIT', 'ID_CHECK']} value={r.type} uppercase onChange={v => setReqs(rs => rs.map((x, j) => (j === i ? { ...x, type: v } : x)))} />
            </div>
            <input aria-label="Requirement details" style={inputStyle} value={r.description} placeholder="What exactly is needed" maxLength={1000} onChange={e => setReqs(rs => rs.map((x, j) => (j === i ? { ...x, description: e.target.value } : x)))} />
            <button type="button" aria-label="Remove requirement" style={buttonStyle()} onClick={() => setReqs(rs => rs.filter((_, j) => j !== i))}>
              <X size={14} />
            </button>
          </div>
        ))}
        <button type="button" style={buttonStyle()} onClick={() => setReqs(rs => [...rs, { type: '', description: '' }])}>
          <Plus size={14} /> Add a requirement
        </button>
      </Section>
    </FormDialog>
  );
};

interface VisitDetailData {
  id: string;
  reference: string;
  title: string;
  purpose: string | null;
  department: string | null;
  typeCode: string;
  accountName: string;
  siteName: string;
  siteId: string;
  hostName: string;
  scheduledStart: string;
  scheduledEnd: string;
  actualEntry: string | null;
  actualExit: string | null;
  status: string;
  version: number;
  ndaRequired: boolean;
  ndaSigned: boolean;
  ndaDocumentRef: string | null;
  escortRequired: boolean;
  photographyPolicy: string;
  statusReason: string | null;
  closure: { notes: string; followUpRequired: boolean } | null;
  participants: Array<{ id: string; name: string; designation: string | null; isLead: boolean; presence: string }>;
  requirements: Array<{ id: string; type: string; description: string; mandatory: boolean; fulfilled: boolean }>;
  can: { approve: boolean; edit: boolean; gate: boolean };
}

const VisitDetail: React.FC<{ id: string; user: SessionUser; onBack: () => void }> = ({ id, onBack }) => {
  const detail = useApi<VisitDetailData>(`/api/v1/customers/visits/${id}`);
  const { send, busy, error } = useSend();
  const [gateId, setGateId] = useState('');
  const [closing, setClosing] = useState(false);
  const [notes, setNotes] = useState('');
  const [followUp, setFollowUp] = useState(false);
  const v = detail.data;
  const gates = useApi<{ items: Array<{ gateId: string; name: string; isActive: boolean }> }>(v ? `/api/v1/gates?siteId=${v.siteId}` : null);
  const act = async (path: string, body: Record<string, unknown> = {}) => {
    const r = await send('POST', `/api/v1/customers/visits/${id}/${path}`, body);
    if (r) await detail.reload();
    return !!r;
  };
  if (!v) return <div><BackLink onClick={onBack}>Customer visits</BackLink><ErrorNote error={detail.error} /></div>;
  const open = ['PENDING', 'CONFIRMED'].includes(v.status);
  const unmet = v.requirements.filter(r => r.mandatory && !r.fulfilled).length + (v.ndaRequired && !v.ndaSigned ? 1 : 0);
  return (
    <div>
      <BackLink onClick={onBack}>Customer visits</BackLink>
      <PageHeader title={v.title} subtitle={`${v.reference} · ${v.accountName} · ${v.siteName}`} meta={pill(v.status)} />
      <ErrorNote error={error} />
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 16, alignItems: 'flex-end' }}>
        {v.can.approve && (
          <>
            <button type="button" style={buttonStyle('primary')} disabled={busy} onClick={() => void act('approve')}>Approve</button>
            <ReasonAction label="Reject" title="Reject this visit?" description="The host sees the reason." danger busy={busy} error={error} run={reason => act('reject', { reason })} />
          </>
        )}
        {v.can.edit && open && v.ndaRequired && !v.ndaSigned && (
          <button type="button" style={buttonStyle()} disabled={busy} onClick={() => void act('nda')}>Record signed NDA</button>
        )}
        {v.can.gate && (v.status === 'CONFIRMED' || v.status === 'ON_PREMISES') && (
          <>
            <label style={{ fontSize: 13 }}>
              Gate{' '}
              <select style={{ ...inputStyle, width: 'auto' }} value={gateId} onChange={e => setGateId(e.target.value)}>
                <option value="">Not recorded</option>
                {gates.data?.items.filter(g => g.isActive).map(g => <option key={g.gateId} value={g.gateId}>{g.name}</option>)}
              </select>
            </label>
            {v.status === 'CONFIRMED' ? (
              <button type="button" style={buttonStyle('primary')} disabled={busy} onClick={() => void act('check-in', gateId ? { gateId } : {})}>Check in</button>
            ) : (
              <button type="button" style={buttonStyle('primary')} disabled={busy} onClick={() => void act('check-out', gateId ? { gateId } : {})}>Check out</button>
            )}
          </>
        )}
        {v.can.edit && v.status === 'CHECKED_OUT' && <button type="button" style={buttonStyle('primary')} onClick={() => setClosing(true)}>Close with debrief</button>}
        {v.can.edit && open && <ReasonAction label="Cancel visit" title="Cancel this visit?" description="Participants are no longer expected." danger busy={busy} error={error} run={reason => act('cancel', { reason })} />}
      </div>
      {v.status === 'CONFIRMED' && unmet > 0 && <Notice tone="warning">Before check-in: {unmet} item(s) still open (NDA or requirements below).</Notice>}
      {v.statusReason && <Notice>Reason: {v.statusReason}</Notice>}
      <Section title="Visit">
        <KeyValues
          items={[
            ['Type', v.typeCode.replace(/_/g, ' ').toLowerCase()],
            ['Host', v.hostName],
            ['Scheduled', `${fmt(v.scheduledStart)} – ${fmt(v.scheduledEnd)}${v.version > 1 ? ` (rescheduled ${v.version - 1}×)` : ''}`],
            ['Arrived', fmt(v.actualEntry) || '—'],
            ['Left', fmt(v.actualExit) || '—'],
            ['Purpose', v.purpose ?? '—'],
            ['NDA', v.ndaRequired ? (v.ndaSigned ? 'Signed' : 'Required, not signed') : 'Not required'],
            ['Escort', v.escortRequired ? 'Required' : 'Not required'],
            ['Photography', v.photographyPolicy.replace(/_/g, ' ').toLowerCase()],
          ]}
        />
      </Section>
      <Section title={`People (${v.participants.length})`}>
        <SimpleTable rows={v.participants} cols={[['Name', p => `${p.name}${p.isLead ? ' (lead)' : ''}`], ['Role', p => p.designation ?? ''], ['Where', p => pill(p.presence)]]} />
      </Section>
      {v.requirements.length > 0 && (
        <Section title="Requirements before entry">
          <SimpleTable
            rows={v.requirements}
            cols={[
              ['Requirement', r => r.type.replace(/_/g, ' ').toLowerCase()],
              ['Details', r => r.description, { wrap: true }],
              ['', r => (r.fulfilled ? 'Met' : v.can.edit && open ? <button type="button" style={buttonStyle()} disabled={busy} onClick={() => void act(`requirements/${r.id}/fulfil`)}>Mark as met</button> : 'Open')],
            ]}
          />
        </Section>
      )}
      {v.closure && (
        <Section title="Debrief">
          <p style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{v.closure.notes}</p>
          {v.closure.followUpRequired && <Notice tone="warning">Follow-up actions required.</Notice>}
        </Section>
      )}
      {closing && (
        <FormDialog title="Close the visit" submitLabel="Close visit" busy={busy} error={error} canSubmit={notes.trim().length >= 3} onClose={() => setClosing(false)} onSubmit={() => act('close', { notes, followUpRequired: followUp })}>
          <TextField label="Debrief notes" value={notes} onChange={setNotes} multiline required maxLength={4000} />
          <label style={{ display: 'flex', gap: 8, fontSize: 14 }}>
            <input type="checkbox" checked={followUp} onChange={e => setFollowUp(e.target.checked)} /> Follow-up actions are needed
          </label>
        </FormDialog>
      )}
    </div>
  );
};
