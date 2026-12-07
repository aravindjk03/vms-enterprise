/**
 * Vehicle register (live): registered vehicles with quick views (all, active, blocked, seen in the last
 * 30 days), registration, edits, and block / unblock with a reason. Visits come from the material gate.
 */
import React, { useState } from 'react';
import { Plus } from 'lucide-react';
import type { ColumnDef } from '@vms/ui';
import type { SessionUser } from '../../api/client.js';
import { PageHeader, useApi } from './LiveViews.js';
import { BackLink, buttonStyle, ErrorNote, Field, fmt, FormGrid, KeyValues, PagedTable, pill, Section, SelectField, Tabs, TextField, usePagedList } from './service/shared.js';
import { FilterBar, FormDialog, has, Muted, ReasonAction, SearchInput, SimpleTable, useSend, type RecordRouting, useOpenRecord } from './common/forms.js';
import { SuggestInput } from './common/SuggestInput.js';

const VIEWS = [
  { key: 'all', label: 'All vehicles' },
  { key: 'active', label: 'Active' },
  { key: 'blocked', label: 'Blocked' },
  { key: 'seen', label: 'Seen in last 30 days' },
];

interface VehicleRow {
  id: string;
  registrationPlate: string;
  typeName: string | null;
  typeCode: string | null;
  fuelName: string | null;
  fuelCode: string | null;
  make: string | null;
  model: string | null;
  year: number | null;
  grossWeightKg: string | null;
  status: string;
  lastSeenAt: string | null;
  lastSeenSite: string | null;
}

interface Reference {
  types: Array<{ code: string; name: string }>;
  fuels: Array<{ code: string; name: string }>;
  canManage: boolean;
}

export const VehiclesView: React.FC<{ user: SessionUser } & RecordRouting> = ({ user, ...routing }) => {
  const [view, setView] = useState('all');
  const [search, setSearch] = useState('');
  const [adding, setAdding] = useState(false);
  const [selected, setSelected] = useOpenRecord(routing);
  const ref = useApi<Reference>('/api/v1/vehicles/reference');
  const list = usePagedList<VehicleRow>('/api/v1/vehicles', { view, search });
  if (selected) return <VehicleDetail id={selected} reference={ref.data} onBack={() => { setSelected(null); void list.reload(); }} />;
  const columns: ColumnDef<VehicleRow>[] = [
    { key: 'registrationPlate', header: 'Registration', render: r => <strong style={{ fontFamily: 'JetBrains Mono, monospace' }}>{r.registrationPlate}</strong> },
    { key: 'typeName', header: 'Type', wrap: true, render: r => r.typeName ?? '—' },
    { key: 'make', header: 'Make / model', wrap: true, render: r => [r.make, r.model, r.year].filter(Boolean).join(' ') || '—' },
    { key: 'fuelName', header: 'Fuel', wrap: true, render: r => r.fuelName ?? '—' },
    { key: 'lastSeenAt', header: 'Last at the gate', wrap: true, render: r => (r.lastSeenAt ? <span>{fmt(r.lastSeenAt)} <Muted>{r.lastSeenSite}</Muted></span> : <Muted>Not yet</Muted>) },
    { key: 'status', header: 'Status', render: r => pill(r.status) },
  ];
  return (
    <div>
      <PageHeader
        title="Vehicles"
        subtitle="Vehicles registered with your organization, their last visit through a material gate, and any block on entry."
        actions={
          (ref.data?.canManage ?? has(user, 'VEHICLE_WRITE')) && (
            <button type="button" style={buttonStyle('primary')} onClick={() => setAdding(true)}>
              <Plus size={15} /> Register vehicle
            </button>
          )
        }
      />
      <Tabs tabs={VIEWS.map(v => v.label)} active={VIEWS.find(v => v.key === view)?.label ?? ''} onChange={l => setView(VIEWS.find(v => v.label === l)?.key ?? 'all')} />
      <FilterBar>
        <SearchInput value={search} onChange={setSearch} placeholder="Search registration, make or model" />
      </FilterBar>
      <PagedTable list={list} columns={columns} onRowClick={r => setSelected(r.id)} emptyTitle="No vehicles here" />
      {adding && <VehicleForm reference={ref.data} onClose={() => setAdding(false)} onSaved={id => { setAdding(false); setSelected(id); }} />}
    </div>
  );
};

const VehicleForm: React.FC<{ reference: Reference | null; initial?: VehicleRow; onClose: () => void; onSaved: (id: string) => void }> = ({ reference, initial, onClose, onSaved }) => {
  const { send, busy, error } = useSend();
  const [f, setF] = useState({
    registrationPlate: initial?.registrationPlate ?? '',
    typeCode: initial?.typeCode ?? '',
    fuelCode: initial?.fuelCode ?? '',
    make: initial?.make ?? '',
    model: initial?.model ?? '',
    year: initial?.year ? String(initial.year) : '',
    grossWeightKg: initial?.grossWeightKg ? String(Number(initial.grossWeightKg)) : '',
  });
  const set = (k: keyof typeof f) => (v: string) => setF(p => ({ ...p, [k]: v }));
  return (
    <FormDialog
      title={initial ? `Edit ${initial.registrationPlate}` : 'Register a vehicle'}
      submitLabel={initial ? 'Save' : 'Register'}
      busy={busy}
      error={error}
      canSubmit={f.registrationPlate.trim().length >= 3}
      onClose={onClose}
      onSubmit={async () => {
        const body: Record<string, unknown> = {};
        if (!initial) body.registrationPlate = f.registrationPlate;
        for (const k of ['typeCode', 'fuelCode', 'make', 'model'] as const) if (f[k].trim()) body[k] = f[k].trim();
        if (f.year) body.year = Number(f.year);
        if (f.grossWeightKg) body.grossWeightKg = Number(f.grossWeightKg);
        const r = initial ? await send('PATCH', `/api/v1/vehicles/${initial.id}`, body) : await send<{ id: string }>('POST', '/api/v1/vehicles', body);
        if (r) onSaved(initial ? initial.id : (r as { id: string }).id);
        return false;
      }}
    >
      <FormGrid>
        {!initial && (
          <Field label="Registration" required>
            <SuggestInput source="vehicles" value={f.registrationPlate} onChange={set('registrationPlate')} uppercase placeholder="e.g. MH 12 AB 1234" required />
          </Field>
        )}
        <SelectField label="Type" value={f.typeCode} onChange={set('typeCode')} options={(reference?.types ?? []).map(t => ({ value: t.code, label: t.name }))} />
        <SelectField label="Fuel" value={f.fuelCode} onChange={set('fuelCode')} options={(reference?.fuels ?? []).map(t => ({ value: t.code, label: t.name }))} />
        <Field label="Make">
          <SuggestInput source="list:VEHICLE_MAKE" value={f.make} onChange={set('make')} placeholder="Pick or type" maxLength={100} />
        </Field>
        <TextField label="Model" value={f.model} onChange={set('model')} maxLength={100} />
        <TextField label="Year" type="number" value={f.year} onChange={set('year')} />
        <TextField label="Gross weight (kg)" type="number" value={f.grossWeightKg} onChange={set('grossWeightKg')} />
      </FormGrid>
    </FormDialog>
  );
};

interface VehicleDetailData extends VehicleRow {
  createdAt: string;
  canManage: boolean;
  history: Array<{ status: string; changedAt: string; remarks: string | null; changedBy: string | null }>;
  visits: Array<{ id: string; reference: string; supplierName: string; direction: string; status: string; createdAt: string; siteName: string }>;
}

const VehicleDetail: React.FC<{ id: string; reference: Reference | null; onBack: () => void }> = ({ id, reference, onBack }) => {
  const d = useApi<VehicleDetailData>(`/api/v1/vehicles/${id}`);
  const { send, busy, error } = useSend();
  const [editing, setEditing] = useState(false);
  const v = d.data;
  if (!v) return <div><BackLink onClick={onBack}>Vehicles</BackLink><ErrorNote error={d.error} /></div>;
  const block = async (path: 'block' | 'unblock', reason: string) => {
    const r = await send('POST', `/api/v1/vehicles/${id}/${path}`, { reason });
    if (r) await d.reload();
    return !!r;
  };
  return (
    <div>
      <BackLink onClick={onBack}>Vehicles</BackLink>
      <PageHeader title={v.registrationPlate} subtitle={[v.typeName, v.make, v.model, v.year].filter(Boolean).join(' · ') || 'Vehicle'} meta={pill(v.status)} />
      {v.canManage && (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 16 }}>
          <button type="button" style={buttonStyle()} onClick={() => setEditing(true)}>Edit details</button>
          {v.status === 'BLOCKED' ? (
            <ReasonAction label="Unblock" title="Allow this vehicle again?" description="Say why the block is lifted." busy={busy} error={error} run={r => block('unblock', r)} />
          ) : (
            <ReasonAction label="Block entry" title="Block this vehicle?" description="Gate staff see the block and the reason." danger busy={busy} error={error} run={r => block('block', r)} />
          )}
        </div>
      )}
      <Section title="Details">
        <KeyValues items={[['Fuel', v.fuelName ?? '—'], ['Gross weight', v.grossWeightKg ? `${Number(v.grossWeightKg).toLocaleString()} kg` : '—'], ['Registered', fmt(v.createdAt)]]} />
      </Section>
      <Section title="Recent gate visits">
        {v.visits.length ? (
          <SimpleTable rows={v.visits} cols={[['When', r => fmt(r.createdAt)], ['Reference', r => r.reference], ['Direction', r => (r.direction === 'OUTWARD' ? 'Out' : 'In')], ['Supplier', r => r.supplierName, { wrap: true }], ['Site', r => r.siteName, { wrap: true }], ['Decision', r => pill(r.status)]]} />
        ) : (
          <Muted>No material gate entries for this registration yet.</Muted>
        )}
      </Section>
      <Section title="Status history">
        {v.history.length ? (
          <SimpleTable rows={v.history.map((h, i) => ({ ...h, id: String(i) }))} cols={[['When', r => fmt(r.changedAt)], ['Status', r => pill(r.status)], ['By', r => r.changedBy ?? '—'], ['Reason', r => r.remarks ?? '', { wrap: true }]]} />
        ) : (
          <Muted>No changes recorded.</Muted>
        )}
      </Section>
      {editing && <VehicleForm reference={reference} initial={v} onClose={() => setEditing(false)} onSaved={() => { setEditing(false); void d.reload(); }} />}
    </div>
  );
};
