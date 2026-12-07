/**
 * Safety & EHS (live): incidents (report, investigate, close) and contractor certificates
 * (qualifications and training, with expiring / expired views). Certificates are also reachable from the
 * contractor menu, so the old compliance, training, induction, qualification and medical pages land here.
 */
import React, { useEffect, useState } from 'react';
import { Plus } from 'lucide-react';
import type { ColumnDef } from '@vms/ui';
import { colors } from '@vms/ui/tokens';
import type { SessionUser } from '../../api/client.js';
import { PageHeader, useApi } from './LiveViews.js';
import { BackLink, buttonStyle, defaultSiteId, ErrorNote, fmt, fmtDate, FormGrid, KeyValues, PagedTable, pill, Section, SelectField, Tabs, TextField, titleWithRef, usePagedList, useSites, Field } from './service/shared.js';
import { FilterBar, FilterSelect, FormDialog, Muted, options, ReasonAction, SearchInput, useSend, type RecordRouting, useOpenRecord } from './common/forms.js';
import { SuggestInput } from './common/SuggestInput.js';

const SEVERITIES = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'] as const;
const severityColor: Record<string, string> = { CRITICAL: colors.status.danger.fg, HIGH: colors.status.danger.fg, MEDIUM: colors.status.warning.fg, LOW: colors.slate[600] };

/** Old sample routes → the tab they open. */
export const SAFETY_ROUTE_TABS: Record<string, string> = {
  '/safety': 'Incidents',
  '/contractors/compliance': 'Expiring certificates',
  '/contractors/training': 'Expiring certificates',
  '/contractors/inductions': 'Expiring certificates',
  '/contractors/qualifications': 'All certificates',
  '/contractors/medical': 'All certificates',
  '/contractors/expiring': 'Expiring certificates',
  '/contractors/certificates': 'Expiring certificates',
};

const TABS = ['Incidents', 'Closed incidents', 'Expiring certificates', 'Expired certificates', 'All certificates'];

export const SafetyView: React.FC<{ route: string; user: SessionUser } & RecordRouting> = ({ route, user, ...routing }) => {
  const contractorOnly = route.startsWith('/contractors');
  // Certificate tabs need contractor access; incident tabs belong to the safety screen only.
  const tabs = contractorOnly ? TABS.slice(2) : user.permissions.includes('CONTRACTOR_READ') ? TABS : TABS.slice(0, 2);
  const [tab, setTab] = useState(SAFETY_ROUTE_TABS[route] ?? tabs[0]);
  useEffect(() => setTab(SAFETY_ROUTE_TABS[route] ?? tabs[0]), [route]); // eslint-disable-line react-hooks/exhaustive-deps
  const [selected, setSelected] = useOpenRecord(routing);
  if (selected) return <IncidentDetail id={selected} onBack={() => setSelected(null)} />;
  return (
    <div>
      <PageHeader
        title={contractorOnly ? 'Contractor certificates' : 'Safety & EHS'}
        subtitle={contractorOnly ? 'Qualifications and training of contractor workers, and what expires in the next 30 days.' : 'Incidents reported on site, and the certificates contractor workers need to work here.'}
      />
      <Tabs tabs={tabs} active={tab} onChange={setTab} />
      {tab.endsWith('incidents') || tab === 'Incidents' ? (
        <IncidentList view={tab === 'Incidents' ? 'open' : 'closed'} onOpen={setSelected} />
      ) : (
        <CertificateList view={tab.startsWith('Expiring') ? 'expiring' : tab.startsWith('Expired') ? 'expired' : 'all'} user={user} />
      )}
    </div>
  );
};

interface IncidentRow {
  id: string;
  reference: string;
  typeName: string | null;
  severity: string;
  status: string;
  description: string;
  reportedAt: string;
  siteName: string;
  reportedBy: string | null;
}

const IncidentList: React.FC<{ view: string; onOpen: (id: string) => void }> = ({ view, onOpen }) => {
  const [search, setSearch] = useState('');
  const [severity, setSeverity] = useState('');
  const [reporting, setReporting] = useState(false);
  const list = usePagedList<IncidentRow>('/api/v1/safety/incidents', { view, severity, search });
  const columns: ColumnDef<IncidentRow>[] = [
    { key: 'reference', header: 'Incident', wrap: true, minWidth: '220px', render: r => titleWithRef(r.typeName ?? 'Incident', r.reference) },
    { key: 'description', header: 'What happened', wrap: true, minWidth: '260px', render: r => r.description.length > 140 ? `${r.description.slice(0, 140)}…` : r.description },
    { key: 'severity', header: 'Severity', render: r => <strong style={{ color: severityColor[r.severity], fontSize: 12 }}>{r.severity}</strong> },
    { key: 'siteName', header: 'Site', wrap: true },
    { key: 'reportedAt', header: 'Reported', render: r => <span style={{ whiteSpace: 'nowrap' }}>{fmt(r.reportedAt)}</span> },
    { key: 'status', header: 'Status', render: r => pill(r.status) },
  ];
  return (
    <>
      <FilterBar>
        <SearchInput value={search} onChange={setSearch} placeholder="Search description, reference or type" />
        <FilterSelect label="Severity" value={severity} onChange={setSeverity} options={options(SEVERITIES)} />
        <button type="button" style={{ ...buttonStyle('primary'), marginLeft: 'auto' }} onClick={() => setReporting(true)}>
          <Plus size={15} /> Report incident
        </button>
      </FilterBar>
      <PagedTable list={list} columns={columns} onRowClick={r => onOpen(r.id)} emptyTitle={view === 'open' ? 'No open incidents' : 'No closed incidents'} />
      {reporting && <IncidentForm onClose={() => setReporting(false)} onSaved={id => { setReporting(false); onOpen(id); }} />}
    </>
  );
};

const IncidentForm: React.FC<{ onClose: () => void; onSaved: (id: string) => void }> = ({ onClose, onSaved }) => {
  const sites = useSites();
  const { send, busy, error } = useSend();
  const [f, setF] = useState({ siteId: '', type: '', severity: 'MEDIUM', description: '' });
  useEffect(() => {
    if (!f.siteId && sites.length) setF(p => ({ ...p, siteId: defaultSiteId(sites) }));
  }, [sites]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <FormDialog
      title="Report an incident"
      description="Everyone with safety access sees it straight away. Add what happened, where and who was involved."
      submitLabel="Report"
      busy={busy}
      error={error}
      canSubmit={!!f.siteId && f.type.trim().length >= 2 && f.description.trim().length >= 5}
      onClose={onClose}
      onSubmit={async () => {
        const r = await send<{ id: string }>('POST', '/api/v1/safety/incidents', f);
        if (r) onSaved(r.id);
        return false;
      }}
    >
      <FormGrid>
        <SelectField label="Site" value={f.siteId} onChange={v => setF({ ...f, siteId: v })} options={sites.map(s => ({ value: s.siteId, label: s.name }))} required />
        <Field label="Type" required>
          <SuggestInput source="list:INCIDENT_TYPE" value={f.type} onChange={v => setF({ ...f, type: v })} placeholder="Pick or type" required />
        </Field>
        <SelectField label="Severity" value={f.severity} onChange={v => setF({ ...f, severity: v })} options={options(SEVERITIES)} required />
      </FormGrid>
      <TextField label="What happened" value={f.description} onChange={v => setF({ ...f, description: v })} multiline required maxLength={4000} />
    </FormDialog>
  );
};

interface IncidentDetailData extends IncidentRow {
  next: string[];
  log: Array<{ action: string; at: string; reason: string | null; by: string | null }>;
}

const NEXT_LABEL: Record<string, string> = { INVESTIGATING: 'Start investigation', CLOSED: 'Close incident', OPEN: 'Reopen' };

const IncidentDetail: React.FC<{ id: string; onBack: () => void }> = ({ id, onBack }) => {
  const d = useApi<IncidentDetailData>(`/api/v1/safety/incidents/${id}`);
  const { send, busy, error } = useSend();
  const i = d.data;
  if (!i) return <div><BackLink onClick={onBack}>Safety & EHS</BackLink><ErrorNote error={d.error} /></div>;
  return (
    <div>
      <BackLink onClick={onBack}>Safety & EHS</BackLink>
      <PageHeader title={i.typeName ?? 'Incident'} subtitle={`${i.reference} · ${i.siteName}`} meta={pill(i.status)} />
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 16 }}>
        {i.next.map(s => (
          <ReasonAction
            key={s}
            label={NEXT_LABEL[s] ?? s}
            title={`${NEXT_LABEL[s] ?? s}?`}
            description={s === 'CLOSED' ? 'Record the outcome and the corrective action taken.' : 'Add a note for the record.'}
            danger={s === 'OPEN'}
            busy={busy}
            error={error}
            run={async note => {
              const r = await send('POST', `/api/v1/safety/incidents/${id}/status`, { status: s, note });
              if (r) await d.reload();
              return !!r;
            }}
          />
        ))}
      </div>
      <Section title="Details">
        <KeyValues
          items={[
            ['Severity', <strong key="s" style={{ color: severityColor[i.severity] }}>{i.severity}</strong>],
            ['Reported', `${fmt(i.reportedAt)}${i.reportedBy ? ` by ${i.reportedBy}` : ''}`],
            ['What happened', <span key="d" style={{ whiteSpace: 'pre-wrap' }}>{i.description}</span>],
          ]}
        />
      </Section>
      <Section title="History">
        {i.log.map((l, n) => (
          <div key={n} style={{ padding: '8px 0', borderBottom: `1px solid ${colors.slate[100]}`, fontSize: 13 }}>
            <strong>{l.action.replace('INCIDENT_', '').toLowerCase().replace(/^./, c => c.toUpperCase())}</strong> <Muted>{fmt(l.at)}{l.by ? ` · ${l.by}` : ''}</Muted>
            {l.reason && <div style={{ color: colors.slate[700], marginTop: 2 }}>{l.reason}</div>}
          </div>
        ))}
      </Section>
    </div>
  );
};

interface CertRow {
  id: string;
  kind: string;
  name: string;
  issuer: string | null;
  issuedOn: string;
  expiresOn: string | null;
  status: string;
  workerName: string;
  badge: string | null;
  companyName: string | null;
  daysLeft: number | null;
}

export const CertificateList: React.FC<{ view: string; user: SessionUser }> = ({ view }) => {
  const [search, setSearch] = useState('');
  const [kind, setKind] = useState('');
  const [adding, setAdding] = useState(false);
  const list = usePagedList<CertRow>('/api/v1/contractors/certificates', { view, kind, search });
  const { send, busy, error } = useSend();
  const canManage = (list.data as { canManage?: boolean } | null)?.canManage;
  const columns: ColumnDef<CertRow>[] = [
    { key: 'workerName', header: 'Worker', wrap: true, render: r => titleWithRef(r.workerName, [r.badge, r.companyName].filter(Boolean).join(' · ')) },
    { key: 'name', header: 'Certificate', wrap: true, render: r => <span>{r.name} <Muted>{r.kind === 'TRAINING' ? 'training' : 'qualification'}</Muted></span> },
    { key: 'issuedOn', header: 'Issued', render: r => fmtDate(r.issuedOn) },
    {
      key: 'expiresOn',
      header: 'Expires',
      render: r =>
        r.expiresOn ? (
          <span style={{ whiteSpace: 'nowrap', color: r.daysLeft !== null && r.daysLeft < 0 ? colors.status.danger.fg : r.daysLeft !== null && r.daysLeft <= 30 ? colors.status.warning.fg : undefined }}>
            {fmtDate(r.expiresOn)} {r.daysLeft !== null && <Muted>({r.daysLeft < 0 ? `${-r.daysLeft} days ago` : `${r.daysLeft} days`})</Muted>}
          </span>
        ) : (
          <Muted>No expiry</Muted>
        ),
    },
    { key: 'status', header: 'Status', render: r => pill(r.daysLeft !== null && r.daysLeft < 0 && r.status === 'VALID' ? 'EXPIRED' : r.status) },
    ...(canManage
      ? [{
          key: 'id',
          header: '',
          render: (r: CertRow) =>
            r.status === 'VALID' && (r.daysLeft === null || r.daysLeft >= 0) ? (
              <ReasonAction label="Revoke" title="Revoke this certificate?" description="The worker no longer counts as holding it." danger busy={busy} error={error}
                run={async reason => { const ok = await send('POST', `/api/v1/contractors/certificates/${r.id}/revoke`, { reason }); if (ok) await list.reload(); return !!ok; }} />
            ) : null,
        } as ColumnDef<CertRow>]
      : []),
  ];
  return (
    <>
      <FilterBar>
        <SearchInput value={search} onChange={setSearch} placeholder="Search worker, company or certificate" />
        <FilterSelect label="Kind" value={kind} onChange={setKind} options={[{ value: 'QUALIFICATION', label: 'Qualifications' }, { value: 'TRAINING', label: 'Training' }]} />
        {canManage && (
          <button type="button" style={{ ...buttonStyle('primary'), marginLeft: 'auto' }} onClick={() => setAdding(true)}>
            <Plus size={15} /> Add certificate
          </button>
        )}
      </FilterBar>
      <PagedTable list={list} columns={columns} emptyTitle={view === 'expiring' ? 'Nothing expires in the next 30 days' : 'No certificates here'} />
      {adding && <CertificateForm onClose={() => setAdding(false)} onSaved={() => { setAdding(false); void list.reload(); }} />}
    </>
  );
};

const CertificateForm: React.FC<{ onClose: () => void; onSaved: () => void }> = ({ onClose, onSaved }) => {
  const { send, busy, error } = useSend();
  const [f, setF] = useState({ kind: 'TRAINING', workerId: '', worker: '', name: '', issuer: '', issuedOn: '', expiresOn: '', certificate: '' });
  return (
    <FormDialog
      title="Add a certificate"
      submitLabel="Add"
      busy={busy}
      error={error}
      canSubmit={!!f.workerId && f.name.trim().length >= 2 && !!f.issuedOn && (f.kind === 'QUALIFICATION' || !!f.expiresOn)}
      onClose={onClose}
      onSubmit={async () => {
        const r = await send('POST', '/api/v1/contractors/certificates', {
          kind: f.kind, workerId: f.workerId, name: f.name, issuedOn: f.issuedOn,
          ...(f.expiresOn ? { expiresOn: f.expiresOn } : {}), ...(f.issuer ? { issuer: f.issuer } : {}), ...(f.certificate ? { certificate: f.certificate } : {}),
        });
        if (r) onSaved();
        return false;
      }}
    >
      <FormGrid>
        <SelectField label="Kind" value={f.kind} onChange={v => setF({ ...f, kind: v })} options={[{ value: 'TRAINING', label: 'Training' }, { value: 'QUALIFICATION', label: 'Qualification' }]} required />
        <Field label="Worker" required>
          <SuggestInput source="workers" value={f.worker} onChange={(v, picked) => setF({ ...f, worker: v, workerId: picked?.id ?? '' })} placeholder="Search name or badge" required />
        </Field>
        <Field label={f.kind === 'TRAINING' ? 'Training' : 'Qualification'} required>
          <SuggestInput source={f.kind === 'TRAINING' ? 'list:TRAINING_TYPE' : 'list:QUALIFICATION'} value={f.name} onChange={v => setF({ ...f, name: v })} placeholder="Pick or type" required />
        </Field>
        {f.kind === 'QUALIFICATION' && <TextField label="Issued by" value={f.issuer} onChange={v => setF({ ...f, issuer: v })} maxLength={255} />}
        <TextField label={f.kind === 'TRAINING' ? 'Completed on' : 'Issued on'} type="date" value={f.issuedOn} onChange={v => setF({ ...f, issuedOn: v })} required />
        <TextField label="Expires on" type="date" value={f.expiresOn} onChange={v => setF({ ...f, expiresOn: v })} required={f.kind === 'TRAINING'} />
        <TextField label="Certificate number" value={f.certificate} onChange={v => setF({ ...f, certificate: v })} maxLength={128} />
      </FormGrid>
      {f.worker && !f.workerId && <Muted>Pick the worker from the list so the certificate is linked to them.</Muted>}
    </FormDialog>
  );
};
