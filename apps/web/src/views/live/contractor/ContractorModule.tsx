/**
 * Live contractor management: companies and contracts, workers, work orders (approval, assignments,
 * permits to work, stop-work, completion) and gate attendance. Every button is shown only to roles
 * the server would allow; the server re-checks every action (permission, site, segregation of duties).
 */
import React, { useEffect, useMemo, useState } from 'react';
import { ClipboardCheck, LogIn, LogOut, Pause, Play, Plus, RefreshCw, ShieldCheck, UserPlus, XCircle } from 'lucide-react';
import type { ColumnDef } from '@vms/ui';
import { colors } from '@vms/ui/tokens';
import { ApiError, apiRequest, type SessionUser } from '../../../api/client.js';
import { PageHeader, useApi } from '../LiveViews.js';
import {
  BackLink,
  buttonStyle,
  describeError,
  ErrorNote,
  fmt,
  fmtDate,
  FormGrid,
  KeyValues,
  Notice,
  PagedTable,
  pill,
  Section,
  SelectField,
  TextField,
  titleWithRef,
  usePagedList,
  useSites,
  when,
  localDateString,
  reference,
  Field,
} from '../service/shared.js';
import { SuggestInput } from '../common/SuggestInput.js';
import { compact, FilterBar, FilterSelect, FormDialog, has, type RecordRouting, useOpenRecord, Muted, options, ReasonAction, SearchInput, SimpleTable, useSend } from '../common/forms.js';

const CLASSIFICATIONS = ['GENERAL_CONTRACTOR', 'ELECTRICAL', 'MECHANICAL', 'CIVIL', 'LOGISTICS', 'SECURITY', 'FACILITY_MANAGEMENT', 'SPECIALIZED'];
const SAFETY = ['GRADE_A', 'GRADE_B', 'GRADE_C', 'PROBATION'];
const WO_STATUSES = ['PENDING_APPROVAL', 'APPROVED', 'ACTIVE', 'ON_HOLD', 'COMPLETED', 'REJECTED', 'CANCELLED'];
const WORK_CATEGORIES = ['GENERAL', 'MECHANICAL', 'ELECTRICAL', 'CIVIL', 'HOT_WORK', 'WORK_AT_HEIGHT', 'CONFINED_SPACE', 'CLEANING'];
const PERMIT_TYPES = ['GENERAL', 'HOT_WORK', 'WORK_AT_HEIGHT', 'CONFINED_SPACE', 'ELECTRICAL_ISOLATION', 'EXCAVATION'];

export { CONTRACTOR_LIVE_ROUTES } from '../routes.js';

export const ContractorModule: React.FC<{ route: string; user: SessionUser } & RecordRouting> = ({ route, user, ...routing }) => {
  if (route === '/contractors/workers') return <WorkersView user={user} />;
  if (route === '/contractors/work-orders') return <WorkOrdersView user={user} {...routing} />;
  if (route === '/contractors/attendance' || route === '/contractors/inside') return <AttendanceView user={user} onSiteOnly={route === '/contractors/inside'} />;
  return <CompaniesView user={user} {...routing} />;
};

// ---------------------------------------------------------------------------
// Companies
// ---------------------------------------------------------------------------
interface CompanyRow {
  id: string;
  vendorCode: string;
  name: string;
  classification: string;
  safetyRating: string;
  status: string;
  insuranceExpiry: string | null;
  activeWorkers: number;
  workOrders: number;
}

const CompaniesView: React.FC<{ user: SessionUser } & RecordRouting> = ({ user, ...routing }) => {
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [creating, setCreating] = useState(false);
  const [selected, setSelected] = useOpenRecord(routing);
  const list = usePagedList<CompanyRow>('/api/v1/contractors/companies', { search, status });
  const today = localDateString();

  if (selected) return <CompanyDetail id={selected} user={user} onBack={() => { setSelected(null); void list.reload(); }} />;

  const columns: ColumnDef<CompanyRow>[] = [
    { key: 'name', header: 'Company', wrap: true, minWidth: '200px', render: r => titleWithRef(r.name, r.vendorCode) },
    { key: 'classification', header: 'Trade', render: r => options([r.classification])[0].label },
    { key: 'safetyRating', header: 'Safety', render: r => r.safetyRating.replace('GRADE_', 'Grade ') },
    {
      key: 'insuranceExpiry',
      header: 'Insurance until',
      render: r =>
        !r.insuranceExpiry ? (
          <Muted>not recorded</Muted>
        ) : r.insuranceExpiry < today ? (
          <span style={{ color: colors.status.danger.fg, fontWeight: 600 }}>Expired {fmtDate(r.insuranceExpiry)}</span>
        ) : (
          fmtDate(r.insuranceExpiry)
        ),
    },
    { key: 'activeWorkers', header: 'Active workers', align: 'right' },
    { key: 'workOrders', header: 'Work orders', align: 'right' },
    { key: 'status', header: 'Status', render: r => pill(r.status) },
  ];
  return (
    <div>
      <PageHeader
        title="Contractor companies"
        subtitle="Vendors approved to work at your sites, with their insurance, safety grade and workforce."
        actions={
          has(user, 'CONTRACTOR_WRITE') && (
            <button type="button" style={buttonStyle('primary')} onClick={() => setCreating(true)}>
              <Plus size={15} /> Register company
            </button>
          )
        }
      />
      <FilterBar>
        <SearchInput value={search} onChange={setSearch} placeholder="Search name or vendor code" />
        <FilterSelect label="Status" value={status} onChange={setStatus} options={options(['ACTIVE', 'SUSPENDED', 'INACTIVE'])} />
      </FilterBar>
      <PagedTable list={list} columns={columns} onRowClick={r => setSelected(r.id)} emptyTitle="No contractor companies match" />
      {creating && <CompanyForm onClose={() => setCreating(false)} onSaved={id => { setCreating(false); setSelected(id); }} />}
    </div>
  );
};

const CompanyForm: React.FC<{ onClose: () => void; onSaved: (id: string) => void }> = ({ onClose, onSaved }) => {
  const { send, busy, error } = useSend();
  const [f, setF] = useState({
    legalName: '', tradeName: '', vendorCode: '', taxIdentifier: '', classification: 'GENERAL_CONTRACTOR', safetyRating: 'GRADE_B',
    primaryContactName: '', primaryContactPhone: '', primaryContactEmail: '', insurancePolicyNumber: '', insuranceExpiryDate: '',
  });
  const set = (k: keyof typeof f) => (v: string) => setF(prev => ({ ...prev, [k]: v }));
  return (
    <FormDialog
      title="Register contractor company"
      description="A company with a tax ID that is already registered is refused, so each legal entity exists once."
      submitLabel="Register company"
      busy={busy}
      error={error}
      onClose={onClose}
      onSubmit={async () => {
        const r = await send<{ id: string }>('POST', '/api/v1/contractors/companies', compact(f));
        if (r) onSaved(r.id);
        return false;
      }}
    >
      <FormGrid>
        <TextField label="Legal name" value={f.legalName} onChange={set('legalName')} required maxLength={255} />
        <TextField label="Trading name" value={f.tradeName} onChange={set('tradeName')} maxLength={255} />
        <TextField label="Vendor code" value={f.vendorCode} onChange={set('vendorCode')} required maxLength={64} placeholder="e.g. NW-MECH-01" />
        <TextField label="Tax identifier" value={f.taxIdentifier} onChange={set('taxIdentifier')} maxLength={64} />
        <SelectField label="Trade" value={f.classification} onChange={set('classification')} options={options(CLASSIFICATIONS)} required />
        <SelectField label="Safety grade" value={f.safetyRating} onChange={set('safetyRating')} options={options(SAFETY)} required />
        <TextField label="Contact name" value={f.primaryContactName} onChange={set('primaryContactName')} maxLength={128} />
        <TextField label="Contact phone" value={f.primaryContactPhone} onChange={set('primaryContactPhone')} type="tel" maxLength={64} />
        <TextField label="Contact email" value={f.primaryContactEmail} onChange={set('primaryContactEmail')} type="email" maxLength={128} />
        <TextField label="Insurance policy" value={f.insurancePolicyNumber} onChange={set('insurancePolicyNumber')} maxLength={128} />
        <TextField label="Insurance valid until" value={f.insuranceExpiryDate} onChange={set('insuranceExpiryDate')} type="date" />
      </FormGrid>
    </FormDialog>
  );
};

interface CompanyDetailData {
  id: string;
  vendorCode: string;
  legalName: string;
  tradeName: string | null;
  taxIdentifier: string | null;
  classification: string;
  safetyRating: string;
  status: string;
  statusReason: string | null;
  primaryContactName: string | null;
  primaryContactPhone: string | null;
  primaryContactEmail: string | null;
  insurancePolicyNumber: string | null;
  insuranceExpiryDate: string | null;
  contracts: Array<{ id: string; contractNumber: string; title: string; contractType: string; startDate: string; endDate: string; status: string }>;
}

const CompanyDetail: React.FC<{ id: string; user: SessionUser; onBack: () => void }> = ({ id, user, onBack }) => {
  const detail = useApi<CompanyDetailData>(`/api/v1/contractors/companies/${id}`);
  const { send, busy, error, setError } = useSend();
  const [addContract, setAddContract] = useState(false);
  const c = detail.data;
  const canWrite = has(user, 'CONTRACTOR_WRITE');
  const setStatus = async (status: string, reason: string) => {
    const ok = await send('PATCH', `/api/v1/contractors/companies/${id}`, { status, reason });
    if (ok) await detail.reload();
    return !!ok;
  };
  return (
    <div>
      <BackLink onClick={onBack}>Contractor companies</BackLink>
      <ErrorNote error={detail.error} />
      {c && (
        <>
          <PageHeader
            title={c.tradeName ?? c.legalName}
            subtitle={`${c.legalName} · vendor ${c.vendorCode}`}
            meta={pill(c.status)}
            actions={
              canWrite && (
                <>
                  {c.status === 'ACTIVE' ? (
                    <ReasonAction label="Suspend" danger title="Suspend this company?" description="Its workers are refused at the gate until the company is reactivated." busy={busy} error={error} run={r => setStatus('SUSPENDED', r)} />
                  ) : (
                    <ReasonAction label="Reactivate" title="Reactivate this company?" description="Its workers may enter again when their own records allow it." busy={busy} error={error} run={r => setStatus('ACTIVE', r)} />
                  )}
                </>
              )
            }
          />
          {c.statusReason && c.status !== 'ACTIVE' && <Notice tone="warning">Reason: {c.statusReason}</Notice>}
          <Section title="Company">
            <KeyValues
              items={[
                ['Trade', options([c.classification])[0].label],
                ['Safety grade', c.safetyRating.replace('GRADE_', 'Grade ')],
                ['Tax identifier', c.taxIdentifier ?? '—'],
                ['Contact', [c.primaryContactName, c.primaryContactPhone, c.primaryContactEmail].filter(Boolean).join(' · ') || '—'],
                ['Insurance', c.insurancePolicyNumber ? `${c.insurancePolicyNumber}, until ${fmtDate(c.insuranceExpiryDate)}` : fmtDate(c.insuranceExpiryDate)],
              ]}
            />
          </Section>
          <Section
            title="Contracts"
            note="Work orders are raised against an active contract and must fall within its dates and sites."
            actions={
              canWrite && c.status === 'ACTIVE' && (
                <button type="button" style={buttonStyle()} onClick={() => { setError(null); setAddContract(true); }}>
                  <Plus size={14} /> Add contract
                </button>
              )
            }
          >
            {c.contracts.length === 0 ? (
              <Muted>No contracts yet.</Muted>
            ) : (
              <SimpleTable
                rows={c.contracts}
                cols={[
                  ['Contract', r => titleWithRef(r.title, r.contractNumber), { wrap: true }],
                  ['Type', r => options([r.contractType])[0].label],
                  ['Period', r => `${fmtDate(r.startDate)} – ${fmtDate(r.endDate)}`],
                  ['Status', r => pill(r.status)],
                ]}
              />
            )}
          </Section>
          {addContract && <ContractForm companyId={id} onClose={() => setAddContract(false)} onSaved={() => { setAddContract(false); void detail.reload(); }} />}
        </>
      )}
    </div>
  );
};

const ContractForm: React.FC<{ companyId: string; onClose: () => void; onSaved: () => void }> = ({ companyId, onClose, onSaved }) => {
  const { send, busy, error } = useSend();
  const sites = useSites();
  const [f, setF] = useState({ contractNumber: '', title: '', contractType: 'MASTER_SERVICES_AGREEMENT', startDate: localDateString(), endDate: '', scopeOfWork: '' });
  const [siteIds, setSiteIds] = useState<string[]>([]);
  const set = (k: keyof typeof f) => (v: string) => setF(prev => ({ ...prev, [k]: v }));
  return (
    <FormDialog
      title="Add contract"
      submitLabel="Add contract"
      busy={busy}
      error={error}
      onClose={onClose}
      onSubmit={async () => {
        const r = await send('POST', `/api/v1/contractors/companies/${companyId}/contracts`, { ...compact(f), authorizedSiteIds: siteIds.length ? siteIds : undefined });
        if (r) onSaved();
        return false;
      }}
    >
      <FormGrid>
        <TextField label="Contract number" value={f.contractNumber} onChange={set('contractNumber')} required maxLength={64} />
        <TextField label="Title" value={f.title} onChange={set('title')} required maxLength={255} />
        <SelectField label="Type" value={f.contractType} onChange={set('contractType')} options={options(['MASTER_SERVICES_AGREEMENT', 'FIXED_SCOPE', 'RATE_CONTRACT', 'ANNUAL_MAINTENANCE'])} required />
        <TextField label="Starts" value={f.startDate} onChange={set('startDate')} type="date" required />
        <TextField label="Ends" value={f.endDate} onChange={set('endDate')} type="date" required />
      </FormGrid>
      <TextField label="Scope of work" value={f.scopeOfWork} onChange={set('scopeOfWork')} multiline maxLength={4000} />
      <fieldset style={{ border: `1px solid ${colors.slate[200]}`, borderRadius: '8px', padding: '10px 12px' }}>
        <legend style={{ fontSize: '13px', fontWeight: 600, color: colors.slate[700] }}>Sites covered (none selected = all sites)</legend>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '12px' }}>
          {sites.map(s => (
            <label key={s.siteId} style={{ display: 'inline-flex', gap: '6px', alignItems: 'center', fontSize: '13px' }}>
              <input type="checkbox" checked={siteIds.includes(s.siteId)} onChange={e => setSiteIds(prev => (e.target.checked ? [...prev, s.siteId] : prev.filter(x => x !== s.siteId)))} />
              {s.name}
            </label>
          ))}
        </div>
      </fieldset>
    </FormDialog>
  );
};

// ---------------------------------------------------------------------------
// Workers
// ---------------------------------------------------------------------------
interface WorkerRow {
  id: string;
  name: string;
  badgeNumber: string;
  tradeSkill: string;
  companyId: string;
  companyName: string;
  medicalFitnessValid: boolean;
  medicalFitnessExpiry: string | null;
  status: string;
  onSite: boolean;
}

function useActiveCompanies() {
  const r = useApi<{ items: CompanyRow[] }>('/api/v1/contractors/companies?status=ACTIVE&limit=200');
  return (r.data?.items ?? []).map(c => ({ value: c.id, label: `${c.name} (${c.vendorCode})` }));
}

const WorkersView: React.FC<{ user: SessionUser }> = ({ user }) => {
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [companyId, setCompanyId] = useState('');
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<WorkerRow | null>(null);
  const companies = useActiveCompanies();
  const list = usePagedList<WorkerRow>('/api/v1/contractors/workers', { search, status, companyId });
  const today = localDateString();
  const columns: ColumnDef<WorkerRow>[] = [
    { key: 'name', header: 'Worker', wrap: true, minWidth: '180px', render: r => titleWithRef(r.name, r.badgeNumber) },
    { key: 'companyName', header: 'Company', wrap: true },
    { key: 'tradeSkill', header: 'Trade', wrap: true },
    {
      key: 'medical',
      header: 'Medical fitness',
      render: r =>
        !r.medicalFitnessValid ? pill('NOT_VERIFIED') : r.medicalFitnessExpiry && r.medicalFitnessExpiry < today ? pill('EXPIRED') : r.medicalFitnessExpiry ? `until ${fmtDate(r.medicalFitnessExpiry)}` : pill('VERIFIED'),
    },
    { key: 'onSite', header: 'On site', render: r => (r.onSite ? pill('CHECKED_IN') : <Muted>—</Muted>) },
    { key: 'status', header: 'Status', render: r => pill(r.status) },
  ];
  return (
    <div>
      <PageHeader
        title="Contractor workers"
        subtitle="Everyone who may work for a contractor at your sites. Suspended or restricted workers are refused at the gate."
        actions={
          has(user, 'CONTRACTOR_WRITE') && (
            <button type="button" style={buttonStyle('primary')} onClick={() => setCreating(true)}>
              <UserPlus size={15} /> Add worker
            </button>
          )
        }
      />
      <FilterBar>
        <SearchInput value={search} onChange={setSearch} placeholder="Search name or badge" />
        <FilterSelect label="Company" value={companyId} onChange={setCompanyId} options={companies} />
        <FilterSelect label="Status" value={status} onChange={setStatus} options={options(['ACTIVE', 'SUSPENDED', 'RESTRICTED', 'INACTIVE'])} />
      </FilterBar>
      <PagedTable list={list} columns={columns} onRowClick={has(user, 'CONTRACTOR_WRITE') ? r => setEditing(r) : undefined} emptyTitle="No workers match" />
      {creating && <WorkerForm companies={companies} onClose={() => setCreating(false)} onSaved={() => { setCreating(false); void list.reload(); }} />}
      {editing && <WorkerEdit worker={editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); void list.reload(); }} />}
    </div>
  );
};

const WorkerForm: React.FC<{ companies: Array<{ value: string; label: string }>; onClose: () => void; onSaved: () => void }> = ({ companies, onClose, onSaved }) => {
  const { send, busy, error } = useSend();
  const [f, setF] = useState({ companyId: '', firstName: '', lastName: '', badgeNumber: '', tradeSkill: '', designation: '', phone: '', email: '', medicalFitnessExpiry: '' });
  const set = (k: keyof typeof f) => (v: string) => setF(prev => ({ ...prev, [k]: v }));
  return (
    <FormDialog
      title="Add contractor worker"
      submitLabel="Add worker"
      busy={busy}
      error={error}
      onClose={onClose}
      onSubmit={async () => {
        const r = await send('POST', '/api/v1/contractors/workers', compact(f));
        if (r) onSaved();
        return false;
      }}
    >
      <FormGrid>
        <SelectField label="Company" value={f.companyId} onChange={set('companyId')} options={companies} required />
        <TextField label="First name" value={f.firstName} onChange={set('firstName')} required maxLength={128} />
        <TextField label="Last name" value={f.lastName} onChange={set('lastName')} required maxLength={128} />
        <TextField label="Badge number" value={f.badgeNumber} onChange={set('badgeNumber')} required maxLength={64} />
        <Field label="Trade / skill" required>
          <SuggestInput source="list:TRADE" value={f.tradeSkill} onChange={set('tradeSkill')} maxLength={64} placeholder="Pick or type" required />
        </Field>
        <TextField label="Designation" value={f.designation} onChange={set('designation')} maxLength={128} />
        <TextField label="Phone" value={f.phone} onChange={set('phone')} type="tel" maxLength={64} />
        <TextField label="Email" value={f.email} onChange={set('email')} type="email" maxLength={128} />
        <TextField label="Medical fitness valid until" value={f.medicalFitnessExpiry} onChange={set('medicalFitnessExpiry')} type="date" />
      </FormGrid>
    </FormDialog>
  );
};

const WorkerEdit: React.FC<{ worker: WorkerRow; onClose: () => void; onSaved: () => void }> = ({ worker, onClose, onSaved }) => {
  const { send, busy, error } = useSend();
  const [status, setStatus] = useState(worker.status);
  const [reason, setReason] = useState('');
  const [medicalValid, setMedicalValid] = useState(worker.medicalFitnessValid);
  const [expiry, setExpiry] = useState(worker.medicalFitnessExpiry ?? '');
  const statusChanged = status !== worker.status;
  return (
    <FormDialog
      title={worker.name}
      description={`${worker.companyName} · badge ${worker.badgeNumber}`}
      submitLabel="Save"
      busy={busy}
      error={error}
      width={520}
      canSubmit={!statusChanged || reason.trim().length >= 3}
      onClose={onClose}
      onSubmit={async () => {
        const body: Record<string, unknown> = { medicalFitnessValid: medicalValid, medicalFitnessExpiry: expiry || null };
        if (statusChanged) Object.assign(body, { status, reason: reason.trim() });
        const r = await send('PATCH', `/api/v1/contractors/workers/${worker.id}`, body);
        if (r) onSaved();
        return false;
      }}
    >
      <FormGrid>
        <SelectField label="Status" value={status} onChange={setStatus} options={options(['ACTIVE', 'SUSPENDED', 'RESTRICTED', 'INACTIVE'])} required />
        <TextField label="Medical fitness valid until" value={expiry} onChange={setExpiry} type="date" />
      </FormGrid>
      <label style={{ display: 'inline-flex', gap: '8px', alignItems: 'center', fontSize: '13px' }}>
        <input type="checkbox" checked={medicalValid} onChange={e => setMedicalValid(e.target.checked)} /> Medical fitness certificate checked and valid
      </label>
      {statusChanged && (
        <>
          {status !== 'ACTIVE' && <Notice tone="warning">The worker's active assignments end and the gate refuses them.</Notice>}
          <TextField label="Reason for the audit log" value={reason} onChange={setReason} required multiline maxLength={1000} />
        </>
      )}
    </FormDialog>
  );
};

// ---------------------------------------------------------------------------
// Work orders
// ---------------------------------------------------------------------------
interface WorkOrderRow {
  id: string;
  referenceNumber: string;
  title: string;
  status: string;
  siteName: string;
  companyName: string;
  authorizedWorkers: number;
  assignedWorkers: number;
  onSite: number;
  permitRequired: boolean;
  startDate: string;
  endDate: string;
}

const WorkOrdersView: React.FC<{ user: SessionUser } & RecordRouting> = ({ user, ...routing }) => {
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [creating, setCreating] = useState(false);
  const [selected, setSelected] = useOpenRecord(routing);
  const list = usePagedList<WorkOrderRow>('/api/v1/contractors/work-orders', { search, status });
  if (selected) return <WorkOrderDetail id={selected} user={user} onBack={() => { setSelected(null); void list.reload(); }} />;
  const columns: ColumnDef<WorkOrderRow>[] = [
    { key: 'title', header: 'Work order', wrap: true, minWidth: '220px', render: r => titleWithRef(r.title, r.referenceNumber) },
    {
      key: 'companyName', header: 'Contractor and site', wrap: true, minWidth: '200px',
      render: r => (
        <div>
          <div>{r.companyName}</div>
          <Muted>{r.siteName}</Muted>
        </div>
      ),
    },
    { key: 'period', header: 'Period', render: r => <span style={{ whiteSpace: 'nowrap' }}>{fmtDate(r.startDate)} – {fmtDate(r.endDate)}</span> },
    {
      key: 'workers', header: 'Workers', render: r => (
        <div style={{ whiteSpace: 'nowrap' }}>
          <div>{r.assignedWorkers} of {r.authorizedWorkers} assigned</div>
          <Muted>{r.onSite > 0 ? `${r.onSite} on site now` : 'None on site'}</Muted>
        </div>
      ),
    },
    { key: 'permitRequired', header: 'Permit', render: r => (r.permitRequired ? 'Required' : <Muted>Not required</Muted>) },
    { key: 'status', header: 'Status', render: r => pill(r.status) },
  ];
  return (
    <div>
      <PageHeader
        title="Contractor work orders"
        subtitle="Approved work orders define who may come in, when, how many and under which permit."
        actions={
          has(user, 'CONTRACTOR_WRITE') && (
            <button type="button" style={buttonStyle('primary')} onClick={() => setCreating(true)}>
              <Plus size={15} /> New work order
            </button>
          )
        }
      />
      <FilterBar>
        <SearchInput value={search} onChange={setSearch} placeholder="Search title or reference" />
        <FilterSelect label="Status" value={status} onChange={setStatus} options={options(WO_STATUSES)} />
      </FilterBar>
      <PagedTable list={list} columns={columns} onRowClick={r => setSelected(r.id)} emptyTitle="No work orders match" />
      {creating && <WorkOrderForm defaultSiteId={user.defaultSiteId} onClose={() => setCreating(false)} onSaved={id => { setCreating(false); setSelected(id); }} />}
    </div>
  );
};

const WorkOrderForm: React.FC<{ defaultSiteId: string | null; onClose: () => void; onSaved: (id: string) => void }> = ({ defaultSiteId, onClose, onSaved }) => {
  const { send, busy, error } = useSend();
  const sites = useSites();
  // Start on the user's own site (or the only one they have).
  useEffect(() => {
    if (!sites.length) return;
    const pick = sites.find(x => x.siteId === defaultSiteId)?.siteId ?? (sites.length === 1 ? sites[0].siteId : '');
    if (pick) setF(prev => (prev.siteId ? prev : { ...prev, siteId: pick }));
  }, [sites, defaultSiteId]);
  const contracts = useApi<{ items: Array<{ id: string; contractNumber: string; title: string; companyName: string; startDate: string; endDate: string }> }>(
    '/api/v1/contractors/contracts?activeOnly=true'
  );
  const [f, setF] = useState({
    siteId: '', contractId: '', title: '', scopeOfWork: '', workCategory: 'GENERAL', workLocation: '', authorizedWorkerCount: '1',
    startDate: localDateString(), endDate: localDateString(), safetyPermitRequired: false,
  });
  const set = (k: keyof typeof f) => (v: string) => setF(prev => ({ ...prev, [k]: v }));
  const contract = contracts.data?.items.find(c => c.id === f.contractId);
  return (
    <FormDialog
      title="New contractor work order"
      description="The work order waits for approval by EHS or site management; the person who raises it cannot approve it."
      submitLabel="Submit for approval"
      busy={busy}
      error={error}
      onClose={onClose}
      onSubmit={async () => {
        const r = await send<{ id: string }>('POST', '/api/v1/contractors/work-orders', {
          ...compact({ ...f, safetyPermitRequired: undefined, authorizedWorkerCount: undefined }),
          authorizedWorkerCount: Number(f.authorizedWorkerCount),
          safetyPermitRequired: f.safetyPermitRequired,
        });
        if (r) onSaved(r.id);
        return false;
      }}
    >
      <FormGrid>
        <SelectField label="Site" value={f.siteId} onChange={set('siteId')} options={sites.map(s => ({ value: s.siteId, label: s.name }))} required />
        <SelectField
          label="Contract"
          value={f.contractId}
          onChange={set('contractId')}
          options={(contracts.data?.items ?? []).map(c => ({ value: c.id, label: `${c.companyName} — ${c.contractNumber}` }))}
          required
        />
        <TextField label="Title" value={f.title} onChange={set('title')} required maxLength={255} />
        <SelectField label="Category" value={f.workCategory} onChange={set('workCategory')} options={options(WORK_CATEGORIES)} required />
        <TextField label="Location" value={f.workLocation} onChange={set('workLocation')} maxLength={255} />
        <TextField label="Workers allowed" value={f.authorizedWorkerCount} onChange={set('authorizedWorkerCount')} type="number" required />
        <TextField label="Starts" value={f.startDate} onChange={set('startDate')} type="date" required />
        <TextField label="Ends" value={f.endDate} onChange={set('endDate')} type="date" required />
      </FormGrid>
      {contract && <Muted>Contract period: {fmtDate(contract.startDate)} – {fmtDate(contract.endDate)}</Muted>}
      <TextField label="Scope of work" value={f.scopeOfWork} onChange={set('scopeOfWork')} required multiline maxLength={4000} />
      <label style={{ display: 'inline-flex', gap: '8px', alignItems: 'center', fontSize: '13px' }}>
        <input type="checkbox" checked={f.safetyPermitRequired} onChange={e => setF(prev => ({ ...prev, safetyPermitRequired: e.target.checked }))} /> A permit to work is
        required (nobody enters until EHS issues one)
      </label>
    </FormDialog>
  );
};

interface WorkOrderDetailData {
  id: string;
  referenceNumber: string;
  title: string;
  scopeOfWork: string;
  workCategory: string;
  workLocation: string | null;
  status: string;
  siteId: string;
  siteName: string;
  companyId: string;
  companyName: string;
  contractNumber: string;
  authorizedWorkers: number;
  permitRequired: boolean;
  startDate: string;
  endDate: string;
  createdBy: string | null;
  createdByName: string | null;
  decidedByName: string | null;
  decidedAt: string | null;
  decisionReason: string | null;
  assignments: Array<{ id: string; workerId: string; workerName: string; badgeNumber: string; tradeSkill: string; assignedFrom: string; assignedTo: string; status: string; onSite: boolean }>;
  permits: Array<{ id: string; permitType: string; zoneName: string; validFrom: string; validTo: string; status: string }>;
}

const WorkOrderDetail: React.FC<{ id: string; user: SessionUser; onBack: () => void }> = ({ id, user, onBack }) => {
  const detail = useApi<WorkOrderDetailData>(`/api/v1/contractors/work-orders/${id}`);
  const { send, busy, error, setError } = useSend();
  const [assigning, setAssigning] = useState(false);
  const [issuing, setIssuing] = useState(false);
  const w = detail.data;
  if (!w) return <div><BackLink onClick={onBack}>Work orders</BackLink><ErrorNote error={detail.error} /></div>;

  const act = async (path: string, body: Record<string, unknown> = {}) => {
    const r = await send('POST', `/api/v1/contractors/work-orders/${id}/${path}`, body);
    if (r) await detail.reload();
    return !!r;
  };
  const canApprove = has(user, 'CONTRACTOR_APPROVE') && w.createdBy !== user.userId;
  const peopleOnSite = w.assignments.filter(a => a.onSite).length;
  const canWrite = has(user, 'CONTRACTOR_WRITE');
  const open = ['PENDING_APPROVAL', 'APPROVED', 'ACTIVE'].includes(w.status);
  const activeAssignments = w.assignments.filter(a => a.status === 'ACTIVE');

  return (
    <div>
      <BackLink onClick={onBack}>Work orders</BackLink>
      <PageHeader
        title={w.title}
        subtitle={`${w.referenceNumber} · ${w.companyName} · ${w.siteName}`}
        meta={pill(w.status)}
        actions={
          <>
            {w.status === 'PENDING_APPROVAL' && canApprove && (
              <>
                <button type="button" style={buttonStyle('primary')} disabled={busy} onClick={() => void act('approve')}>
                  <ClipboardCheck size={15} /> Approve
                </button>
                <ReasonAction label="Reject" danger title="Reject this work order?" description="The contractor cannot start; the reason is recorded." busy={busy} error={error} run={r => act('reject', { reason: r })} />
              </>
            )}
            {w.status === 'PENDING_APPROVAL' && has(user, 'CONTRACTOR_APPROVE') && !canApprove && <Muted>You raised this work order, so someone else approves it.</Muted>}
            {['APPROVED', 'ACTIVE'].includes(w.status) && has(user, 'CONTRACTOR_APPROVE') && (
              <ReasonAction label="Stop work" danger icon={<Pause size={14} />} title="Put this work on hold?" description="Nobody from this work order is let in until work resumes." busy={busy} error={error} run={r => act('hold', { reason: r })} />
            )}
            {w.status === 'ON_HOLD' && has(user, 'CONTRACTOR_APPROVE') && (
              <button type="button" style={buttonStyle()} disabled={busy} onClick={() => void act('resume')}>
                <Play size={14} /> Resume work
              </button>
            )}
            {['APPROVED', 'ACTIVE', 'ON_HOLD'].includes(w.status) && canWrite && (
              <button
                type="button"
                style={{ ...buttonStyle(), opacity: busy || peopleOnSite > 0 ? 0.6 : 1 }}
                disabled={busy || peopleOnSite > 0}
                title={peopleOnSite > 0 ? `${peopleOnSite} worker${peopleOnSite === 1 ? ' is' : 's are'} still on site; check them out first.` : undefined}
                onClick={() => void act('complete')}
              >
                <ShieldCheck size={14} /> Mark complete
              </button>
            )}
            {['PENDING_APPROVAL', 'APPROVED', 'ON_HOLD'].includes(w.status) && canWrite && (
              <ReasonAction label="Cancel" danger icon={<XCircle size={14} />} title="Cancel this work order?" description="Assignments end; nobody can enter under it." busy={busy} error={error} run={r => act('cancel', { reason: r })} />
            )}
          </>
        }
      />
      <ErrorNote error={error} />
      <Section title="Details">
        <KeyValues
          items={[
            ['Contract', w.contractNumber],
            ['Category', options([w.workCategory])[0].label],
            ['Location', w.workLocation ?? '—'],
            ['Period', `${fmtDate(w.startDate)} – ${fmtDate(w.endDate)}`],
            ['Workers allowed', String(w.authorizedWorkers)],
            ['Permit to work', w.permitRequired ? 'Required' : 'Not required'],
            ['Raised by', w.createdByName ?? '—'],
            [w.status === 'REJECTED' ? 'Rejected by' : 'Approved by', w.decidedByName ? `${w.decidedByName} · ${fmt(w.decidedAt)}` : <Muted>not decided yet</Muted>],
            ...(w.decisionReason ? ([['Decision note', w.decisionReason]] as Array<[string, React.ReactNode]>) : []),
          ]}
        />
        <div style={{ marginTop: '14px', fontSize: '12px', fontWeight: 600, color: colors.slate[500] }}>Scope of work</div>
        <p style={{ margin: '3px 0 0', fontSize: '14px', color: colors.slate[800], whiteSpace: 'pre-wrap' }}>{w.scopeOfWork}</p>
      </Section>
      <Section
        title={`Workers (${activeAssignments.length} of ${w.authorizedWorkers})`}
        actions={
          canWrite && open && activeAssignments.length < w.authorizedWorkers && (
            <button type="button" style={buttonStyle()} onClick={() => { setError(null); setAssigning(true); }}>
              <UserPlus size={14} /> Assign worker
            </button>
          )
        }
      >
        {w.assignments.length === 0 ? (
          <Muted>No workers assigned. Only assigned workers are let in.</Muted>
        ) : (
          <SimpleTable
            rows={w.assignments}
            cols={[
              ['Worker', a => titleWithRef(a.workerName, a.badgeNumber), { wrap: true }],
              ['Trade', a => a.tradeSkill, { wrap: true }],
              ['From – to', a => `${fmtDate(a.assignedFrom)} – ${fmtDate(a.assignedTo)}`],
              ['On site', a => (a.onSite ? pill('CHECKED_IN') : <Muted>—</Muted>)],
              ['Status', a => pill(a.status)],
              [
                '',
                a =>
                  canWrite && a.status === 'ACTIVE' && !a.onSite ? (
                    <ReasonAction label="End" title={`End ${a.workerName}'s assignment?`} description="They are refused at the gate for this work order." busy={busy} error={error} run={r => act(`assignments/${a.id}/end`, { reason: r })} />
                  ) : null,
              ],
            ]}
          />
        )}
      </Section>
      <Section
        title="Permits to work"
        note={w.permitRequired ? 'Entry needs a permit that is valid at the time of entry.' : 'Not required for this work, but EHS may still issue one.'}
        actions={
          has(user, 'PTW_APPROVE') && ['APPROVED', 'ACTIVE', 'ON_HOLD'].includes(w.status) && (
            <button type="button" style={buttonStyle()} onClick={() => { setError(null); setIssuing(true); }}>
              <ShieldCheck size={14} /> Issue permit
            </button>
          )
        }
      >
        {w.permits.length === 0 ? (
          <Muted>No permits issued.</Muted>
        ) : (
          <SimpleTable
            rows={w.permits}
            cols={[
              ['Type', p => options([p.permitType])[0].label],
              ['Zone', p => p.zoneName, { wrap: true }],
              ['Valid', p => `${fmt(p.validFrom)} – ${fmt(p.validTo)}`],
              ['Status', p => pill(new Date(p.validTo) < new Date() && p.status === 'ACTIVE' ? 'EXPIRED' : p.status)],
              [
                '',
                p =>
                  has(user, 'PTW_APPROVE') && p.status === 'ACTIVE' ? (
                    <ReasonAction label="Revoke" danger title="Revoke this permit?" description="Entries that need it are refused from now on." busy={busy} error={error} run={r => act(`permits/${p.id}/revoke`, { reason: r })} />
                  ) : null,
              ],
            ]}
          />
        )}
      </Section>
      {assigning && <AssignDialog wo={w} onClose={() => setAssigning(false)} onSaved={() => { setAssigning(false); void detail.reload(); }} />}
      {issuing && <PermitDialog wo={w} onClose={() => setIssuing(false)} onSaved={() => { setIssuing(false); void detail.reload(); }} />}
    </div>
  );
};

const AssignDialog: React.FC<{ wo: WorkOrderDetailData; onClose: () => void; onSaved: () => void }> = ({ wo, onClose, onSaved }) => {
  const { send, busy, error } = useSend();
  const workers = useApi<{ items: WorkerRow[] }>(`/api/v1/contractors/workers?companyId=${wo.companyId}&status=ACTIVE&limit=200`);
  const assigned = new Set(wo.assignments.filter(a => a.status === 'ACTIVE').map(a => a.workerId));
  const [workerId, setWorkerId] = useState('');
  const [from, setFrom] = useState(wo.startDate);
  const [to, setTo] = useState(wo.endDate);
  return (
    <FormDialog
      title="Assign worker"
      description={`Workers of ${wo.companyName} only, within ${fmtDate(wo.startDate)} – ${fmtDate(wo.endDate)}.`}
      submitLabel="Assign"
      busy={busy}
      error={error}
      width={520}
      onClose={onClose}
      onSubmit={async () => {
        const r = await send('POST', `/api/v1/contractors/work-orders/${wo.id}/assignments`, { workerId, assignedFrom: from, assignedTo: to });
        if (r) onSaved();
        return false;
      }}
    >
      <SelectField
        label="Worker"
        value={workerId}
        onChange={setWorkerId}
        required
        options={(workers.data?.items ?? []).filter(x => !assigned.has(x.id)).map(x => ({ value: x.id, label: `${x.name} (${x.badgeNumber}) — ${x.tradeSkill}` }))}
      />
      <FormGrid>
        <TextField label="From" value={from} onChange={setFrom} type="date" required />
        <TextField label="To" value={to} onChange={setTo} type="date" required />
      </FormGrid>
    </FormDialog>
  );
};

/** 'YYYY-MM-DDTHH:mm' in local time, for datetime-local inputs. */
const localDateTime = (d: Date) => `${localDateString(d)}T${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;

const PermitDialog: React.FC<{ wo: WorkOrderDetailData; onClose: () => void; onSaved: () => void }> = ({ wo, onClose, onSaved }) => {
  const { send, busy, error } = useSend();
  const zones = useApi<{ items: Array<{ zoneId: string; name: string; securityLevel: string }> }>(`/api/v1/zones?siteId=${wo.siteId}`);
  const [permitType, setPermitType] = useState(wo.workCategory && PERMIT_TYPES.includes(wo.workCategory) ? wo.workCategory : 'GENERAL');
  const [zoneId, setZoneId] = useState('');
  const [from, setFrom] = useState(() => localDateTime(new Date()));
  const [to, setTo] = useState(() => localDateTime(new Date(Date.now() + 8 * 3600_000)));
  return (
    <FormDialog
      title="Issue permit to work"
      description="Issue the permit after the site safety checks are done. It is valid for at most 31 days."
      submitLabel="Issue permit"
      busy={busy}
      error={error}
      width={520}
      onClose={onClose}
      onSubmit={async () => {
        const r = await send('POST', `/api/v1/contractors/work-orders/${wo.id}/permits`, {
          permitType,
          zoneId,
          validFrom: new Date(from).toISOString(),
          validTo: new Date(to).toISOString(),
        });
        if (r) onSaved();
        return false;
      }}
    >
      <FormGrid>
        <SelectField label="Permit type" value={permitType} onChange={setPermitType} options={options(PERMIT_TYPES)} required />
        <SelectField label="Zone" value={zoneId} onChange={setZoneId} options={(zones.data?.items ?? []).map(z => ({ value: z.zoneId, label: `${z.name} (${z.securityLevel.toLowerCase().replace(/_/g, ' ')})` }))} required />
        <TextField label="Valid from" value={from} onChange={setFrom} type="datetime-local" required />
        <TextField label="Valid to" value={to} onChange={setTo} type="datetime-local" required />
      </FormGrid>
    </FormDialog>
  );
};

// ---------------------------------------------------------------------------
// Gate attendance
// ---------------------------------------------------------------------------
interface AttendanceRow {
  id: string;
  workerName: string;
  badgeNumber: string;
  companyName: string;
  workOrderRef: string;
  siteName: string;
  gateId: string | null;
  gateName: string | null;
  entryTime: string | null;
  exitTime: string | null;
  hoursWorked: string | null;
  presenceStatus: string;
}

const AttendanceView: React.FC<{ user: SessionUser; onSiteOnly: boolean }> = ({ user, onSiteOnly }) => {
  const canGate = has(user, 'CONTRACTOR_GATE_CHECKIN');
  const [date, setDate] = useState(onSiteOnly ? '' : localDateString());
  const list = usePagedList<AttendanceRow>('/api/v1/contractors/attendance', { onSite: onSiteOnly ? 'true' : undefined, date: date || undefined }, 50);
  const workOrders = useApi<{ items: Array<WorkOrderRow & { siteId: string }> }>(canGate ? '/api/v1/contractors/work-orders?open=true&limit=200' : null);
  const [workOrderId, setWorkOrderId] = useState('');
  const wo = workOrders.data?.items.find(w => w.id === workOrderId);
  const gates = useApi<{ items: Array<{ gateId: string; name: string; isActive: boolean }> }>(wo ? `/api/v1/gates?siteId=${wo.siteId}` : null);
  const [gateId, setGateId] = useState('');
  const [badge, setBadge] = useState('');
  const { send, busy, error, setError } = useSend();
  const [message, setMessage] = useState<string | null>(null);
  const activeGates = useMemo(() => (gates.data?.items ?? []).filter(g => g.isActive), [gates.data]);
  useEffect(() => {
    if (activeGates.length && !activeGates.some(g => g.gateId === gateId)) setGateId(activeGates[0].gateId);
  }, [activeGates, gateId]);

  // A refusal is shown with each reason on its own line, so the guard can tell the worker what to fix.
  const [denial, setDenial] = useState<{ message: string; reasons: string[] } | null>(null);
  const [checking, setChecking] = useState(false);
  const checkIn = async () => {
    setMessage(null);
    setDenial(null);
    setError(null);
    setChecking(true);
    try {
      const r = await apiRequest<{ workerName: string }>('/api/v1/contractors/attendance/check-in', { method: 'POST', body: { gateId, workOrderId, badgeNumber: badge.trim() } });
      setMessage(`${r.workerName} checked in.`);
      setBadge('');
      void list.reload();
    } catch (err) {
      if (err instanceof ApiError && err.reasons?.length) setDenial({ message: err.message, reasons: err.reasons });
      else setError(describeError(err));
    } finally {
      setChecking(false);
    }
  };
  const checkOut = async (row: AttendanceRow) => {
    setMessage(null);
    setDenial(null);
    // Out through the gate chosen above, or the one the worker came in by.
    const exitGate = gateId || row.gateId;
    if (!exitGate) {
      setError('Choose the gate you are working at first.');
      return;
    }
    const r = await send<{ hoursWorked: number }>('POST', `/api/v1/contractors/attendance/${row.id}/check-out`, { gateId: exitGate });
    if (r) {
      setMessage(`${row.workerName} checked out after ${r.hoursWorked} h.`);
      void list.reload();
    }
  };

  const columns: ColumnDef<AttendanceRow>[] = [
    { key: 'workerName', header: 'Worker', wrap: true, minWidth: '180px', render: r => titleWithRef(r.workerName, r.badgeNumber) },
    { key: 'companyName', header: 'Company', wrap: true },
    { key: 'workOrderRef', header: 'Work order', render: r => reference(r.workOrderRef) },
    { key: 'gateName', header: 'Gate', wrap: true, minWidth: '180px' },
    { key: 'entryTime', header: 'In', render: r => when(r.entryTime) },
    { key: 'exitTime', header: 'Out', render: r => (r.exitTime ? when(r.exitTime) : pill('CHECKED_IN')) },
    { key: 'hoursWorked', header: 'Hours', align: 'right', render: r => r.hoursWorked ?? '—' },
    {
      key: 'action',
      header: '',
      render: r =>
        canGate && !r.exitTime ? (
          <button type="button" style={buttonStyle()} disabled={busy} onClick={e => { e.stopPropagation(); void checkOut(r); }}>
            <LogOut size={14} /> Check out
          </button>
        ) : null,
    },
  ];

  return (
    <div>
      <PageHeader
        title={onSiteOnly ? 'Contractors on site' : 'Contractor gate attendance'}
        subtitle="Entry is decided by the server from the records: company, insurance, contract, work order, assignment, medical fitness, permit and headcount. Refusals are logged."
        actions={
          <button type="button" style={buttonStyle()} onClick={() => void list.reload()}>
            <RefreshCw size={14} /> Refresh
          </button>
        }
      />
      {canGate && (
        <Section title="Check a worker in" note="Scan or type the badge number of the worker at the gate.">
          <form
            onSubmit={e => {
              e.preventDefault();
              void checkIn();
            }}
          >
            <FormGrid>
              <SelectField
                label="Work order"
                value={workOrderId}
                onChange={setWorkOrderId}
                required
                options={(workOrders.data?.items ?? [])
                  .filter(w => ['APPROVED', 'ACTIVE', 'ON_HOLD'].includes(w.status))
                  .map(w => ({ value: w.id, label: `${w.title} · ${w.companyName}${w.status === 'ON_HOLD' ? ' (on hold)' : ''}` }))}
              />
              <SelectField label="Gate" value={gateId} onChange={setGateId} required options={activeGates.map(g => ({ value: g.gateId, label: g.name }))} />
              <TextField label="Badge number" value={badge} onChange={setBadge} required maxLength={64} />
            </FormGrid>
            <div style={{ marginTop: '12px', display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
              <button type="submit" disabled={checking || !workOrderId || !gateId || !badge.trim()} style={{ ...buttonStyle('primary'), opacity: checking || !workOrderId || !gateId || !badge.trim() ? 0.6 : 1 }}>
                <LogIn size={15} /> {checking ? 'Checking…' : 'Check in'}
              </button>
              {message && <span role="status" style={{ fontSize: '13px', color: colors.status.approved.fg }}>{message}</span>}
            </div>
          </form>
          {denial && (
            <div role="alert" style={{ marginTop: '12px', padding: '12px 14px', borderRadius: '8px', border: `1px solid ${colors.status.rejected.border}`, background: colors.status.rejected.bg, color: colors.status.rejected.fg }}>
              <div style={{ fontWeight: 700, fontSize: '14px', display: 'flex', alignItems: 'center', gap: '6px' }}>
                <XCircle size={16} /> {denial.message}
              </div>
              <ul style={{ margin: '6px 0 0', paddingLeft: '22px', fontSize: '13px', lineHeight: 1.6 }}>
                {denial.reasons.map(r => (
                  <li key={r}>{r}</li>
                ))}
              </ul>
              <div style={{ marginTop: '6px', fontSize: '12px', opacity: 0.85 }}>The refusal is recorded in the gate log.</div>
            </div>
          )}
          <div style={{ marginTop: '10px' }}>
            <ErrorNote error={error} />
          </div>
        </Section>
      )}
      {!onSiteOnly && (
        <FilterBar>
          <label style={{ fontSize: '13px', color: colors.slate[600], display: 'inline-flex', gap: '6px', alignItems: 'center' }}>
            Shift date
            <input type="date" value={date} onChange={e => setDate(e.target.value)} style={{ padding: '6px 8px', border: `1px solid ${colors.slate[300]}`, borderRadius: '6px' }} />
          </label>
        </FilterBar>
      )}
      <PagedTable list={list} columns={columns} emptyTitle={onSiteOnly ? 'No contractors are on site' : 'No attendance for this day'} />
    </div>
  );
};
