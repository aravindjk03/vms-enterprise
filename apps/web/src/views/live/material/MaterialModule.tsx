/**
 * Material module (live): the gate screen, the register of stamped entries with their integrity check,
 * expected deliveries announced by stores, and the settings (checklist and seals) for administrators.
 *
 *   /materials           register (filters: today, waitlist, returnables, all) and entry detail
 *   /materials/gate      the guard's screen (MaterialGate.tsx)
 *   /materials/expected  announce a delivery before it arrives (stores / purchase)
 *   /materials/settings  checklist (versioned), company and security seals, chain check
 */
import React, { useEffect, useMemo, useState } from 'react';
import { CheckCircle2, FileText, Plus, ShieldAlert, ShieldCheck, Trash2, Upload, XCircle } from 'lucide-react';
import type { ColumnDef } from '@vms/ui';
import { colors } from '@vms/ui/tokens';
import { apiBlob, apiRequest, type SessionUser } from '../../../api/client.js';
import { PageHeader, useApi } from '../LiveViews.js';
import {
  BackLink,
  buttonStyle,
  describeError,
  ErrorNote,
  FormGrid,
  KeyValues,
  Notice,
  PagedTable,
  reference,
  Section,
  SelectField,
  Tabs,
  TextField,
  useMutation,
  usePagedList,
  useSites,
  when,
  Field,
} from '../service/shared.js';
import { SuggestInput } from '../common/SuggestInput.js';
import { FilterBar, ReasonAction, SearchInput, useOpenRecord, type RecordRouting } from '../common/forms.js';
import { MaterialGateView } from './MaterialGate.js';
import {
  DECISION_STYLE,
  StampBadge,
  has,
  openDocument,
  shrinkPhoto,
  todayLocal,
  type ChecklistItem,
  type ExpectedDelivery,
  type MaterialEntry,
  type MaterialEntryDetail,
  type MaterialSetup,
} from './shared.js';

export { MATERIAL_LIVE_ROUTES } from '../routes.js';

export const MaterialModule: React.FC<{ route: string; user: SessionUser } & RecordRouting> = ({ route, user, recordId, openRecord }) => {
  if (route === '/materials/gate') return <MaterialGateView user={user} />;
  if (route === '/materials/expected') return <ExpectedDeliveriesView user={user} />;
  if (route === '/materials/settings') return <MaterialSettingsView user={user} />;
  return <MaterialRegisterView user={user} recordId={recordId} openRecord={openRecord} />;
};

function useSiteChoice(user: SessionUser) {
  const sites = useSites();
  const [siteId, setSiteId] = useState('');
  useEffect(() => {
    if (siteId || !sites.length) return;
    setSiteId(sites.find(s => s.siteId === user.defaultSiteId)?.siteId ?? sites[0].siteId);
  }, [sites, siteId, user.defaultSiteId]);
  return { sites, siteId, setSiteId };
}

// ---------------------------------------------------------------------------------------------------------
// Register
// ---------------------------------------------------------------------------------------------------------

const VIEWS: Array<[string, string]> = [
  ['today', 'Today'],
  ['waitlist', 'Waiting outside'],
  ['returnables', 'Must come back'],
  ['all', 'All entries'],
];

const MaterialRegisterView: React.FC<{ user: SessionUser } & RecordRouting> = ({ user, recordId, openRecord }) => {
  const [openId, setOpenId] = useOpenRecord({ recordId, openRecord });
  const [view, setView] = useState('today');
  const [q, setQ] = useState('');
  const [decision, setDecision] = useState('');
  const list = usePagedList<MaterialEntry>('/api/v1/material/entries', { view, q: q || undefined, decision: decision || undefined }, 25);
  const today = todayLocal();

  if (openId) return <EntryDetail id={openId} user={user} onBack={() => setOpenId(null)} onOpen={setOpenId} />;

  const columns: ColumnDef<MaterialEntry>[] = [
    { key: 'decision', header: 'Stamp', render: r => <StampBadge decision={r.decision} /> },
    {
      key: 'supplierName',
      header: 'Supplier / material',
      render: r => (
        <div style={{ display: 'grid', gap: '2px', maxWidth: '360px' }}>
          <strong>{r.supplierName}</strong>
          <span style={{ fontSize: '12px', color: colors.slate[500] }}>{r.itemsDescription}</span>
        </div>
      ),
    },
    { key: 'poNumber', header: 'PO / invoice', render: r => <span style={{ fontSize: '12px' }}>{[r.poNumber && `PO ${r.poNumber}`, r.invoiceNumber && `Inv ${r.invoiceNumber}`].filter(Boolean).join(' · ') || '—'}</span> },
    { key: 'vehicleRegistration', header: 'Vehicle', render: r => r.vehicleRegistration ?? '—' },
    { key: 'decidedByName', header: 'Checked by', render: r => r.decidedByName },
    { key: 'decidedAt', header: 'When', render: r => when(r.decidedAt) },
    {
      key: 'returnDueDate',
      header: 'Note',
      render: r =>
        r.supersededBy ? (
          <span style={{ fontSize: '12px', color: colors.slate[500] }}>Decided later</span>
        ) : r.isReturnable ? (
          <span style={{ fontSize: '12px', fontWeight: 600, color: r.returnedAt ? colors.slate[500] : r.returnDueDate && r.returnDueDate < today ? '#b91c1c' : colors.slate[700] }}>
            {r.returnedAt ? 'Returned' : `Due back ${r.returnDueDate}`}
          </span>
        ) : r.decision !== 'APPROVED' ? (
          <span style={{ fontSize: '12px', color: colors.slate[600] }}>{r.reason}</span>
        ) : null,
    },
    { key: 'reference', header: 'Reference', render: r => reference(r.reference) },
  ];

  return (
    <>
      <PageHeader
        title="Material gate register"
        subtitle="Every truck checked at the gate, with its stamped and signed copy. Records cannot be edited: a waitlisted truck is decided by a new entry."
        actions={
          has(user, 'material.gate_entry') ? (
            <a href="#/materials/gate" style={{ ...buttonStyle('primary'), textDecoration: 'none' }}>
              Open the gate screen
            </a>
          ) : undefined
        }
      />
      <Tabs tabs={VIEWS.map(v => v[1])} active={VIEWS.find(v => v[0] === view)![1]} onChange={t => setView(VIEWS.find(v => v[1] === t)![0])} />
      <FilterBar>
        <SearchInput value={q} onChange={setQ} placeholder="Supplier, PO, invoice, vehicle or reference" />
        {view !== 'waitlist' && view !== 'returnables' && (
          <select style={{ ...buttonStyle(), minWidth: '160px' }} value={decision} onChange={e => setDecision(e.target.value)} aria-label="Decision">
            <option value="">Every decision</option>
            <option value="APPROVED">Approved</option>
            <option value="WAITLIST">Waitlist</option>
            <option value="REJECTED">Rejected</option>
          </select>
        )}
      </FilterBar>
      <PagedTable list={list} columns={columns} onRowClick={r => setOpenId(r.id)} emptyTitle="No entries" />
    </>
  );
};

const Integrity: React.FC<{ i: MaterialEntryDetail['integrity'] }> = ({ i }) => {
  const ok = i.hashOk && i.signature === 'valid' && i.linkOk;
  return (
    <div
      role="status"
      style={{
        display: 'flex',
        gap: '12px',
        alignItems: 'center',
        padding: '12px 14px',
        borderRadius: '10px',
        background: ok ? '#f0fdf4' : '#fef2f2',
        border: `1px solid ${ok ? '#86efac' : '#fca5a5'}`,
        color: ok ? '#14532d' : '#7f1d1d',
        marginBottom: '16px',
      }}
    >
      {ok ? <ShieldCheck size={26} /> : <ShieldAlert size={26} />}
      <div>
        <strong>{ok ? 'Genuine record: signature valid and unchanged since it was made.' : 'Warning: this record does not pass the integrity check.'}</strong>
        <div style={{ fontSize: '12px' }}>
          Content {i.hashOk ? 'unchanged' : 'CHANGED'} · signature {i.signature === 'valid' ? 'valid' : i.signature === 'unknown-key' ? 'made with an unknown key' : 'NOT VALID'} · chain link {i.linkOk ? 'intact' : 'BROKEN'}
        </div>
      </div>
    </div>
  );
};

const EntryDetail: React.FC<{ id: string; user: SessionUser; onBack: () => void; onOpen: (id: string) => void }> = ({ id, user, onBack, onOpen }) => {
  const entry = useApi<MaterialEntryDetail>(`/api/v1/material/entries/${id}`);
  const [photo, setPhoto] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const e = entry.data;
  useEffect(() => {
    if (!e?.hasPhoto) return;
    let url: string | null = null;
    apiBlob(`/api/v1/material/entries/${id}/photo`)
      .then(b => {
        url = URL.createObjectURL(b);
        setPhoto(url);
      })
      .catch(() => setPhoto(null));
    return () => {
      if (url) URL.revokeObjectURL(url);
    };
  }, [e?.hasPhoto, id]);
  if (!e) return (
    <>
      <BackLink onClick={onBack}>Material register</BackLink>
      <ErrorNote error={entry.error} />
      {!entry.error && <p>Loading…</p>}
    </>
  );
  const p = e.payload;
  return (
    <>
      <BackLink onClick={onBack}>Material register</BackLink>
      <PageHeader
        title={e.supplierName}
        subtitle={`${e.direction === 'INWARD' ? 'Coming in' : 'Going out'} · ${e.siteName ?? ''}${e.gateName ? ` · ${e.gateName}` : ''} · ${e.reference}`}
        meta={<StampBadge decision={e.decision} />}
        actions={
          <button type="button" style={buttonStyle('primary')} onClick={() => void openDocument(e.id, `${e.reference}-${e.decision.toLowerCase()}`).catch(err => setError(describeError(err)))}>
            <FileText size={14} /> Stamped copy (PDF)
          </button>
        }
      />
      <ErrorNote error={error} />
      <Integrity i={e.integrity} />
      {e.supersededBy && (
        <Notice tone="warning">
          This waitlist entry was decided later.{' '}
          <button type="button" style={{ ...buttonStyle(), padding: '2px 8px' }} onClick={() => onOpen(e.supersededBy!)}>
            Open the decision
          </button>
        </Notice>
      )}
      <Section title="Delivery">
        <KeyValues
          items={[
            ['Purchase order', e.poNumber],
            ['Invoice', e.invoiceNumber ? `${e.invoiceNumber}${p.invoiceDate ? ` (${p.invoiceDate})` : ''}` : null],
            ['Invoice amount', p.invoiceAmount != null ? `${p.currency ?? ''} ${p.invoiceAmount.toLocaleString()}` : null],
            ['Delivery challan', p.challanNumber ?? null],
            ['Vehicle', e.vehicleRegistration],
            ['Driver', p.driverName ?? null],
            ['Material', e.itemsDescription],
            ['Returnable', e.isReturnable ? `Yes, due back ${e.returnDueDate}${e.returned ? ` · returned ${new Date(e.returned.at).toLocaleDateString()} (${e.returned.by})` : ''}` : 'No'],
          ]}
        />
      </Section>
      <Section title="Decision">
        <KeyValues
          items={[
            ['Decision', <span key="d" style={{ color: DECISION_STYLE[e.decision].solid, fontWeight: 700 }}>{DECISION_STYLE[e.decision].word}</span>],
            ['Reason', e.reason],
            ['Checked and decided by', e.decidedByName],
            ['When', when(e.decidedAt)],
            ['Verification code', <span key="c" style={{ fontFamily: 'JetBrains Mono, monospace' }}>{e.verificationCode.replace(/(.{4})(?=.)/g, '$1-')}</span>],
            ['Record', `#${e.chainSeq} · ${e.recordHash.slice(0, 16)}…`],
          ]}
        />
      </Section>
      <Section title="PO and invoice check (at the time of the decision)">
        {[...p.checks.passed.map(t => ['OK', '#15803d', t]), ...p.checks.warnings.map(t => ['Note', '#b45309', t]), ...p.checks.problems.map(t => ['Fail', '#dc2626', t])].map(([tag, c, t]) => (
          <div key={t} style={{ display: 'flex', gap: '10px', fontSize: '13px', padding: '3px 0' }}>
            <strong style={{ minWidth: '40px', color: c }}>{tag}</strong> {t}
          </div>
        ))}
        {!p.checks.passed.length && !p.checks.warnings.length && !p.checks.problems.length && <span style={{ fontSize: '13px', color: colors.slate[500] }}>No PO or invoice was given.</span>}
      </Section>
      <Section title={`Checklist (version ${p.checklist.version})`}>
        {p.checklist.items.map(i => (
          <div key={i.id} style={{ display: 'flex', gap: '10px', fontSize: '13px', padding: '4px 0', borderTop: `1px solid ${colors.slate[100]}` }}>
            <strong style={{ minWidth: '40px', color: i.answer === 'YES' ? '#15803d' : i.answer === 'NO' ? '#dc2626' : colors.slate[500] }}>{i.answer === 'NA' ? 'N/A' : i.answer}</strong>
            {i.text} {i.required && <span style={{ color: colors.slate[500] }}>(required)</span>}
          </div>
        ))}
      </Section>
      {photo && (
        <Section title="Load photo">
          <img src={photo} alt="Load at the gate" style={{ maxWidth: '100%', maxHeight: '420px', borderRadius: '8px' }} />
        </Section>
      )}
      {e.history.length > 1 && (
        <Section title="History of this delivery">
          {e.history.map(h => (
            <div key={h.id} style={{ display: 'flex', alignItems: 'center', gap: '10px', padding: '6px 0', fontSize: '13px' }}>
              <StampBadge decision={h.decision} />
              <span>
                {when(h.decidedAt)} by {h.decidedByName}
                {h.reason ? ` — ${h.reason}` : ''}
              </span>
              {h.id !== e.id && (
                <button type="button" style={{ ...buttonStyle(), padding: '2px 8px' }} onClick={() => onOpen(h.id)}>
                  Open
                </button>
              )}
            </div>
          ))}
        </Section>
      )}
      {!has(user, 'material.gate_entry', 'material.approve') && null}
    </>
  );
};

// ---------------------------------------------------------------------------------------------------------
// Expected deliveries (stores / purchase)
// ---------------------------------------------------------------------------------------------------------

const blankExpected = () => ({
  direction: 'INWARD',
  supplierName: '',
  poNumber: '',
  invoiceNumber: '',
  expectedDate: todayLocal(),
  vehicleRegistration: '',
  itemsDescription: '',
  isReturnable: false,
  returnDueDate: '',
  notes: '',
});

const ExpectedDeliveriesView: React.FC<{ user: SessionUser }> = ({ user }) => {
  const { sites, siteId, setSiteId } = useSiteChoice(user);
  const list = useApi<{ today: string; items: ExpectedDelivery[] }>(siteId ? `/api/v1/material/expected?siteId=${siteId}&status=ALL&days=14` : null);
  const canAnnounce = has(user, 'material.create');
  const [form, setForm] = useState(blankExpected);
  const [show, setShow] = useState(false);
  const m = useMutation();
  const set = (k: keyof ReturnType<typeof blankExpected>, v: string | boolean) => setForm(f => ({ ...f, [k]: v }));

  const save = async () => {
    const res = await m.run('/api/v1/material/expected', {
      siteId,
      direction: form.direction,
      supplierName: form.supplierName,
      poNumber: form.poNumber || null,
      invoiceNumber: form.invoiceNumber || null,
      expectedDate: form.expectedDate,
      vehicleRegistration: form.vehicleRegistration || null,
      itemsDescription: form.itemsDescription,
      isReturnable: form.isReturnable,
      returnDueDate: form.isReturnable ? form.returnDueDate : null,
      notes: form.notes || null,
    });
    if (res) {
      setForm(blankExpected());
      setShow(false);
      void list.reload();
    }
  };
  const cancel = async (x: ExpectedDelivery, reason: string) => {
    const ok = await m.run(`/api/v1/material/expected/${x.id}/cancel`, { reason });
    if (ok) void list.reload();
    return !!ok;
  };

  return (
    <>
      <PageHeader
        title="Expected deliveries"
        subtitle="Tell the gate which trucks are coming. The guard picks the truck from the list instead of typing, and the PO is checked before it arrives."
        actions={
          canAnnounce ? (
            <button type="button" style={buttonStyle('primary')} onClick={() => setShow(s => !s)}>
              <Plus size={14} /> Announce a delivery
            </button>
          ) : undefined
        }
      />
      <FilterBar>
        <select style={{ ...buttonStyle(), minWidth: '220px' }} value={siteId} onChange={e => setSiteId(e.target.value)} aria-label="Site">
          {sites.map(s => (
            <option key={s.siteId} value={s.siteId}>
              {s.name}
            </option>
          ))}
        </select>
      </FilterBar>
      <ErrorNote error={m.error} />
      {show && canAnnounce && (
        <Section title="Announce a delivery">
          <FormGrid>
            <SelectField label="Direction" value={form.direction} onChange={v => set('direction', v)} options={[{ value: 'INWARD', label: 'Coming in' }, { value: 'OUTWARD', label: 'Going out' }]} required />
            <Field label="Supplier / company" required>
              <SuggestInput source="suppliers" value={form.supplierName} onChange={v => set('supplierName', v)} placeholder="Pick or type" required />
            </Field>
            <Field label="PO number">
              <SuggestInput source="po-numbers" value={form.poNumber} onChange={v => set('poNumber', v)} />
            </Field>
            <TextField label="Invoice number (if known)" value={form.invoiceNumber} onChange={v => set('invoiceNumber', v)} />
            <TextField label="Expected on" type="date" value={form.expectedDate} onChange={v => set('expectedDate', v)} required />
            <Field label="Vehicle number (if known)">
              <SuggestInput source="vehicles" uppercase value={form.vehicleRegistration} onChange={v => set('vehicleRegistration', v)} />
            </Field>
          </FormGrid>
          <div style={{ marginTop: '12px' }}>
            <TextField label="What material?" value={form.itemsDescription} onChange={v => set('itemsDescription', v)} multiline required />
          </div>
          <label style={{ display: 'flex', alignItems: 'center', gap: '8px', margin: '12px 0', fontSize: '13px' }}>
            <input type="checkbox" checked={form.isReturnable} onChange={e => set('isReturnable', e.target.checked)} /> Returnable: must come back
          </label>
          {form.isReturnable && (
            <div style={{ maxWidth: '240px' }}>
              <TextField label="Due back on" type="date" value={form.returnDueDate} onChange={v => set('returnDueDate', v)} required />
            </div>
          )}
          <TextField label="Note for the gate" value={form.notes} onChange={v => set('notes', v)} multiline />
          <div style={{ marginTop: '12px', display: 'flex', gap: '8px' }}>
            <button type="button" style={buttonStyle('primary')} disabled={m.busy || !siteId || !form.supplierName.trim() || !form.itemsDescription.trim()} onClick={() => void save()}>
              Save
            </button>
            <button type="button" style={buttonStyle()} onClick={() => setShow(false)}>
              Close
            </button>
          </div>
        </Section>
      )}
      <Section title="Coming up (last 2 days to the next 14)">
        <ErrorNote error={list.error} />
        {!list.data && !list.error && <p>Loading…</p>}
        {list.data?.items.length === 0 && <p style={{ fontSize: '13px', color: colors.slate[500] }}>Nothing announced.</p>}
        {list.data?.items.map(x => (
          <div key={x.id} style={{ display: 'flex', gap: '12px', alignItems: 'center', padding: '8px 0', borderTop: `1px solid ${colors.slate[100]}`, fontSize: '13px', flexWrap: 'wrap' }}>
            <span style={{ minWidth: '92px', fontWeight: 600 }}>{x.expectedDate}</span>
            <span style={{ flex: '1 1 260px' }}>
              <strong>{x.supplierName}</strong> — {x.itemsDescription}
              <span style={{ display: 'block', color: colors.slate[500] }}>{[x.poNumber && `PO ${x.poNumber}`, x.vehicleRegistration, x.isReturnable && `returnable, due ${x.returnDueDate}`].filter(Boolean).join(' · ')}</span>
            </span>
            <span style={{ fontWeight: 600, color: x.status === 'ARRIVED' ? '#15803d' : x.status === 'CANCELLED' ? colors.slate[500] : colors.primary[700] }}>{x.status === 'EXPECTED' ? 'Expected' : x.status === 'ARRIVED' ? 'Arrived' : 'Cancelled'}</span>
            {canAnnounce && x.status === 'EXPECTED' && (
              <ReasonAction
                label="Cancel"
                title={`Cancel the delivery from ${x.supplierName}?`}
                description="The gate stops expecting this truck. The reason is kept in the audit log."
                danger
                busy={m.busy}
                error={m.error}
                run={reason => cancel(x, reason)}
              />
            )}
          </div>
        ))}
      </Section>
    </>
  );
};

// ---------------------------------------------------------------------------------------------------------
// Settings: checklist and seals
// ---------------------------------------------------------------------------------------------------------

const MaterialSettingsView: React.FC<{ user: SessionUser }> = ({ user }) => {
  const { sites, siteId, setSiteId } = useSiteChoice(user);
  const setup = useApi<MaterialSetup>(siteId ? `/api/v1/material/setup?siteId=${siteId}` : null);
  const history = useApi<{ items: Array<{ id: string; scope: string; version: number; items: ChecklistItem[]; changeNote: string | null; changedBy: string; changedAt: string }> }>(
    siteId ? `/api/v1/material/checklist/history?siteId=${siteId}` : null
  );
  const [tab, setTab] = useState('Gate checklist');
  const s = setup.data;
  if (s && !s.can.configure) {
    return <Notice tone="warning">Only administrators change the material gate checklist and seals.</Notice>;
  }
  return (
    <>
      <PageHeader title="Material gate settings" subtitle="The checklist the gate must answer, and the two seals printed on every stamped copy. Gate staff can answer the checklist but never change it." />
      <FilterBar>
        <select style={{ ...buttonStyle(), minWidth: '220px' }} value={siteId} onChange={e => setSiteId(e.target.value)} aria-label="Site">
          {sites.map(x => (
            <option key={x.siteId} value={x.siteId}>
              {x.name}
            </option>
          ))}
        </select>
      </FilterBar>
      <Tabs tabs={['Gate checklist', ...(s?.can.configureSeals ? ['Seals'] : []), 'Integrity check']} active={tab} onChange={setTab} />
      <ErrorNote error={setup.error} />
      {s && tab === 'Gate checklist' && (
        <ChecklistEditor
          key={`${siteId}-${s.checklist?.id}`}
          setup={s}
          siteId={siteId}
          onSaved={() => {
            void setup.reload();
            void history.reload();
          }}
          history={history.data?.items ?? []}
        />
      )}
      {s && tab === 'Seals' && <SealsEditor setup={s} onSaved={() => void setup.reload()} />}
      {tab === 'Integrity check' && <ChainCheck />}
    </>
  );
};

const slug = (text: string, taken: Set<string>) => {
  const base = text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32) || 'item';
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  return id;
};

const ChecklistEditor: React.FC<{ setup: MaterialSetup; siteId: string; onSaved: () => void; history: Array<{ id: string; scope: string; version: number; items: ChecklistItem[]; changeNote: string | null; changedBy: string; changedAt: string }> }> = ({
  setup,
  siteId,
  onSaved,
  history,
}) => {
  const [items, setItems] = useState<ChecklistItem[]>(setup.checklist?.items ?? []);
  const [note, setNote] = useState('');
  const [scope, setScope] = useState<'SITE' | 'ORGANIZATION'>(setup.checklist?.scope === 'ORGANIZATION' && setup.can.configureOrganization ? 'ORGANIZATION' : 'SITE');
  const m = useMutation();
  const [saved, setSaved] = useState<number | null>(null);
  const changed = useMemo(() => JSON.stringify(items) !== JSON.stringify(setup.checklist?.items ?? []), [items, setup.checklist]);
  const update = (i: number, patch: Partial<ChecklistItem>) => setItems(list => list.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  const move = (i: number, d: -1 | 1) =>
    setItems(list => {
      const next = [...list];
      const [x] = next.splice(i, 1);
      next.splice(i + d, 0, x);
      return next;
    });
  const valid = items.length > 0 && items.every(i => i.text.trim().length >= 3) && items.some(i => i.required);

  const save = async () => {
    const res = await m.run<{ version: number }>('/api/v1/material/checklist', { siteId: scope === 'SITE' ? siteId : null, items: items.map(i => ({ ...i, text: i.text.trim() })), changeNote: note || null });
    if (res) {
      setSaved(res.version);
      setNote('');
      onSaved();
    }
  };

  return (
    <>
      <Section
        title={`Checklist in force: ${setup.checklist?.scope === 'SITE' ? 'this site' : 'whole organization'}, version ${setup.checklist?.version ?? '—'}`}
        note={setup.checklist ? `Last changed by ${setup.checklist.changedBy} on ${new Date(setup.checklist.changedAt).toLocaleString()}.` : undefined}
      >
        {saved && <Notice>Saved as version {saved}. The gate uses it from the next truck; earlier entries keep the version they were checked with.</Notice>}
        <ErrorNote error={m.error} />
        {items.map((it, i) => (
          <div key={it.id} style={{ display: 'flex', gap: '8px', alignItems: 'center', padding: '6px 0', borderTop: `1px solid ${colors.slate[100]}`, flexWrap: 'wrap' }}>
            <span style={{ width: '22px', color: colors.slate[500], fontSize: '12px' }}>{i + 1}.</span>
            <input style={{ ...buttonStyle(), flex: '1 1 320px', textAlign: 'left', cursor: 'text' }} value={it.text} onChange={e => update(i, { text: e.target.value })} aria-label={`Item ${i + 1}`} maxLength={200} />
            <label style={{ display: 'flex', gap: '6px', alignItems: 'center', fontSize: '13px' }}>
              <input type="checkbox" checked={it.required} onChange={e => update(i, { required: e.target.checked })} /> Required
            </label>
            <button type="button" style={buttonStyle()} disabled={i === 0} onClick={() => move(i, -1)} aria-label="Move up">
              ↑
            </button>
            <button type="button" style={buttonStyle()} disabled={i === items.length - 1} onClick={() => move(i, 1)} aria-label="Move down">
              ↓
            </button>
            <button type="button" style={buttonStyle('danger')} onClick={() => setItems(list => list.filter((_, j) => j !== i))} aria-label="Remove">
              <Trash2 size={14} />
            </button>
          </div>
        ))}
        <button
          type="button"
          style={{ ...buttonStyle(), marginTop: '8px' }}
          disabled={items.length >= 30}
          onClick={() => setItems(list => [...list, { id: slug(`item ${list.length + 1}`, new Set(list.map(x => x.id))), text: '', required: true }])}
        >
          <Plus size={14} /> Add a line
        </button>
        <p style={{ fontSize: '12px', color: colors.slate[500] }}>Required lines must be answered “Yes” before the guard can approve. Optional lines may be answered “N/A”.</p>
        <FormGrid>
          {setup.can.configureOrganization && (
            <SelectField
              label="Save for"
              value={scope}
              onChange={v => setScope(v as 'SITE' | 'ORGANIZATION')}
              options={[
                { value: 'SITE', label: 'This site only' },
                { value: 'ORGANIZATION', label: 'Every site without its own checklist' },
              ]}
              required
            />
          )}
          <TextField label="What changed and why" value={note} onChange={setNote} />
        </FormGrid>
        <div style={{ marginTop: '10px' }}>
          <button type="button" style={buttonStyle('primary')} disabled={!changed || !valid || m.busy} onClick={() => void save()}>
            Save as a new version
          </button>
        </div>
      </Section>
      <Section title="Earlier versions" note="Versions are never deleted, so every stamped copy can be traced to the checklist it used.">
        {history.map(h => (
          <details key={h.id} style={{ fontSize: '13px', padding: '4px 0' }}>
            <summary>
              {h.scope === 'SITE' ? 'Site' : 'Organization'} version {h.version} — {h.changedBy}, {new Date(h.changedAt).toLocaleString()}
              {h.changeNote ? ` — ${h.changeNote}` : ''}
            </summary>
            <ol>
              {h.items.map(i => (
                <li key={i.id}>
                  {i.text} {i.required ? '(required)' : ''}
                </li>
              ))}
            </ol>
          </details>
        ))}
      </Section>
    </>
  );
};

const SealsEditor: React.FC<{ setup: MaterialSetup; onSaved: () => void }> = ({ setup, onSaved }) => (
  <div style={{ display: 'grid', gap: '16px', gridTemplateColumns: 'repeat(auto-fit, minmax(min(320px, 100%), 1fr))' }}>
    <SealCard kind="COMPANY" title="Company seal" seal={setup.seals.company} onSaved={onSaved} />
    <SealCard kind="SECURITY" title="Security department seal" seal={setup.seals.security} onSaved={onSaved} />
  </div>
);

const SealCard: React.FC<{ kind: 'COMPANY' | 'SECURITY'; title: string; seal: MaterialSetup['seals']['company']; onSaved: () => void }> = ({ kind, title, seal, onSaved }) => {
  const [label, setLabel] = useState(seal.label);
  const [image, setImage] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const m = useMutation();
  const pick = async (file: File | undefined) => {
    setErr(null);
    if (!file) return;
    if (!['image/png', 'image/jpeg'].includes(file.type)) return setErr('Use a PNG or JPEG scan of the seal.');
    if (file.size > 400 * 1024) {
      try {
        setImage(await shrinkPhoto(file));
      } catch (e) {
        setErr(describeError(e));
      }
      return;
    }
    const reader = new FileReader();
    reader.onload = () => setImage(String(reader.result));
    reader.readAsDataURL(file);
  };
  const save = async () => {
    if (await m.run('/api/v1/material/seals', { kind, label, image })) {
      setImage(null);
      onSaved();
    }
  };
  const preview = image ?? seal.image;
  return (
    <Section title={title} note={seal.version ? `Version ${seal.version}. Older versions stay on the documents they were printed on.` : 'Not set yet: a round seal with the text below is drawn.'}>
      <div style={{ display: 'flex', gap: '16px', alignItems: 'center', flexWrap: 'wrap' }}>
        <div style={{ width: '120px', height: '120px', borderRadius: '50%', border: `2px dashed ${colors.slate[300]}`, display: 'grid', placeItems: 'center', overflow: 'hidden', background: '#fff' }}>
          {preview ? <img src={preview} alt={title} style={{ maxWidth: '100%', maxHeight: '100%' }} /> : <span style={{ fontSize: '11px', textAlign: 'center', padding: '8px', color: colors.slate[500] }}>{label.toUpperCase()}</span>}
        </div>
        <div style={{ flex: '1 1 200px' }}>
          <TextField label="Text on the seal" value={label} onChange={setLabel} maxLength={120} required />
          <label style={{ ...buttonStyle(), marginTop: '8px', cursor: 'pointer', display: 'inline-flex' }}>
            <Upload size={14} /> Upload scan (PNG/JPEG)
            <input type="file" accept="image/png,image/jpeg" style={{ display: 'none' }} onChange={e => void pick(e.target.files?.[0])} />
          </label>
        </div>
      </div>
      <ErrorNote error={err ?? m.error} />
      <button type="button" style={{ ...buttonStyle('primary'), marginTop: '10px' }} disabled={m.busy || label.trim().length < 2 || (!image && label === seal.label)} onClick={() => void save()}>
        Save new version
      </button>
    </Section>
  );
};

const ChainCheck: React.FC = () => {
  const [result, setResult] = useState<{ records: number; intact: boolean; problems: Array<{ reference: string; chainSeq: number; problem: string }>; keyId: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      setResult(await apiRequest('/api/v1/material/chain/verify'));
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section title="Check every stamped record" note="Re-computes the fingerprint and signature of every material entry and checks that none was removed or changed, including directly in the database.">
      <button type="button" style={buttonStyle('primary')} disabled={busy} onClick={() => void run()}>
        {busy ? 'Checking…' : 'Run the check'}
      </button>
      <ErrorNote error={error} />
      {result && (
        <div style={{ marginTop: '12px', fontSize: '14px' }}>
          {result.intact ? (
            <div style={{ display: 'flex', gap: '8px', alignItems: 'center', color: '#15803d', fontWeight: 600 }}>
              <CheckCircle2 size={20} /> All {result.records} records are intact.
            </div>
          ) : (
            <>
              <div style={{ display: 'flex', gap: '8px', alignItems: 'center', color: '#b91c1c', fontWeight: 600 }}>
                <XCircle size={20} /> {result.problems.length} problem(s) in {result.records} records:
              </div>
              <ul>
                {result.problems.map(p => (
                  <li key={`${p.chainSeq}-${p.problem}`}>
                    #{p.chainSeq} {p.reference}: {p.problem}
                  </li>
                ))}
              </ul>
            </>
          )}
          <div style={{ fontSize: '12px', color: colors.slate[500] }}>Signing key {result.keyId}</div>
        </div>
      )}
    </Section>
  );
};
