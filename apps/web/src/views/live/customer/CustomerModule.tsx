/**
 * Live customer accounts and authorized representatives. One account per legal entity; at most one
 * primary contact per account. Status changes carry a reason for the audit log.
 */
import React, { useState } from 'react';
import { Plus, Star, UserPlus } from 'lucide-react';
import type { ColumnDef } from '@vms/ui';
import type { SessionUser } from '../../../api/client.js';
import { PageHeader, useApi } from '../LiveViews.js';
import { BackLink, buttonStyle, ErrorNote, Field, fmt, FormGrid, KeyValues, Notice, PagedTable, pill, Section, SelectField, TextField, titleWithRef, usePagedList } from '../service/shared.js';
import { SuggestInput } from '../common/SuggestInput.js';
import { compact, FilterBar, FilterSelect, FormDialog, has, type RecordRouting, useOpenRecord, Muted, options, ReasonAction, SearchInput, SimpleTable, useSend } from '../common/forms.js';

const TIERS = ['STANDARD', 'TIER_1_STRATEGIC', 'OEM', 'KEY_ACCOUNT'];
const CLASSIFICATIONS = ['EXISTING_CUSTOMER', 'PROSPECTIVE_CUSTOMER', 'STRATEGIC_CUSTOMER', 'OEM_CUSTOMER', 'QUALITY_CUSTOMER', 'TECHNICAL_CUSTOMER', 'OTHER'];
const PHOTO = ['PROHIBITED', 'RESTRICTED', 'ALLOWED_WITH_ESCORT', 'ALLOWED'];

export { CUSTOMER_LIVE_ROUTES } from '../routes.js';
import { CustomerVisitsView } from './CustomerVisits.js';

export const CustomerModule: React.FC<{ route: string; user: SessionUser } & RecordRouting> = ({ route, user, ...routing }) =>
  route === '/customers/representatives' ? (
    <RepresentativesView />
  ) : route === '/customers/accounts' ? (
    <AccountsView user={user} {...routing} />
  ) : (
    <CustomerVisitsView route={route} user={user} {...routing} />
  );

interface AccountRow {
  id: string;
  accountCode: string;
  name: string;
  tier: string;
  classification: string;
  status: string;
  ndaRequired: boolean;
  representatives: number;
  primaryContact: string | null;
}

const AccountsView: React.FC<{ user: SessionUser } & RecordRouting> = ({ user, ...routing }) => {
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [creating, setCreating] = useState(false);
  const [selected, setSelected] = useOpenRecord(routing);
  const list = usePagedList<AccountRow>('/api/v1/customers/accounts', { search, status });
  if (selected) return <AccountDetail id={selected} user={user} onBack={() => { setSelected(null); void list.reload(); }} />;
  const columns: ColumnDef<AccountRow>[] = [
    { key: 'name', header: 'Customer', wrap: true, minWidth: '200px', render: r => titleWithRef(r.name, r.accountCode) },
    { key: 'tier', header: 'Tier', render: r => options([r.tier])[0].label },
    { key: 'classification', header: 'Relationship', wrap: true, render: r => options([r.classification])[0].label },
    { key: 'primaryContact', header: 'Primary contact', wrap: true, render: r => r.primaryContact ?? <Muted>none</Muted> },
    { key: 'representatives', header: 'Representatives', align: 'right' },
    { key: 'ndaRequired', header: 'NDA', render: r => (r.ndaRequired ? 'Required' : <Muted>Not required</Muted>) },
    { key: 'status', header: 'Status', render: r => pill(r.status) },
  ];
  return (
    <div>
      <PageHeader
        title="Customer accounts"
        subtitle="Customer organizations, their visit defaults (NDA, escort, photography) and authorized representatives."
        actions={
          has(user, 'CUSTOMER_WRITE') && (
            <button type="button" style={buttonStyle('primary')} onClick={() => setCreating(true)}>
              <Plus size={15} /> New account
            </button>
          )
        }
      />
      <FilterBar>
        <SearchInput value={search} onChange={setSearch} placeholder="Search name or account code" />
        <FilterSelect label="Status" value={status} onChange={setStatus} options={options(['ACTIVE', 'INACTIVE', 'SUSPENDED', 'ARCHIVED'])} />
      </FilterBar>
      <PagedTable list={list} columns={columns} onRowClick={r => setSelected(r.id)} emptyTitle="No customer accounts match" />
      {creating && <AccountForm onClose={() => setCreating(false)} onSaved={id => { setCreating(false); setSelected(id); }} />}
    </div>
  );
};

const AccountForm: React.FC<{ onClose: () => void; onSaved: (id: string) => void }> = ({ onClose, onSaved }) => {
  const { send, busy, error } = useSend();
  const [f, setF] = useState({ accountCode: '', accountName: '', legalName: '', taxIdentifier: '', tier: 'STANDARD', classification: 'EXISTING_CUSTOMER', photographyPolicy: 'RESTRICTED', notes: '' });
  const [nda, setNda] = useState(true);
  const [escort, setEscort] = useState(true);
  const set = (k: keyof typeof f) => (v: string) => setF(prev => ({ ...prev, [k]: v }));
  return (
    <FormDialog
      title="New customer account"
      submitLabel="Create account"
      busy={busy}
      error={error}
      onClose={onClose}
      onSubmit={async () => {
        const r = await send<{ id: string }>('POST', '/api/v1/customers/accounts', { ...compact(f), ndaRequired: nda, escortRequired: escort });
        if (r) onSaved(r.id);
        return false;
      }}
    >
      <FormGrid>
        <TextField label="Account code" value={f.accountCode} onChange={set('accountCode')} required maxLength={64} />
        <TextField label="Account name" value={f.accountName} onChange={set('accountName')} required maxLength={255} />
        <TextField label="Legal name" value={f.legalName} onChange={set('legalName')} maxLength={255} />
        <TextField label="Tax identifier" value={f.taxIdentifier} onChange={set('taxIdentifier')} maxLength={64} />
        <SelectField label="Tier" value={f.tier} onChange={set('tier')} options={options(TIERS)} required />
        <SelectField label="Relationship" value={f.classification} onChange={set('classification')} options={options(CLASSIFICATIONS)} required />
        <SelectField label="Photography" value={f.photographyPolicy} onChange={set('photographyPolicy')} options={options(PHOTO)} required />
      </FormGrid>
      <div style={{ display: 'flex', gap: '18px', flexWrap: 'wrap', fontSize: '13px' }}>
        <label style={{ display: 'inline-flex', gap: '6px', alignItems: 'center' }}>
          <input type="checkbox" checked={nda} onChange={e => setNda(e.target.checked)} /> Visits need a signed NDA
        </label>
        <label style={{ display: 'inline-flex', gap: '6px', alignItems: 'center' }}>
          <input type="checkbox" checked={escort} onChange={e => setEscort(e.target.checked)} /> Visitors are escorted
        </label>
      </div>
      <TextField label="Notes" value={f.notes} onChange={set('notes')} multiline maxLength={2000} />
    </FormDialog>
  );
};

interface AccountDetailData {
  id: string;
  accountCode: string;
  name: string;
  legalName: string;
  taxIdentifier: string | null;
  tier: string;
  classification: string;
  status: string;
  statusReason: string | null;
  ndaRequired: boolean;
  escortRequired: boolean;
  photographyPolicy: string;
  notes: string | null;
  commercialOwner: string | null;
  createdAt: string;
  representatives: Array<{ id: string; name: string; jobTitle: string | null; department: string | null; email: string | null; phone: string | null; isPrimary: boolean; status: string }>;
}

const AccountDetail: React.FC<{ id: string; user: SessionUser; onBack: () => void }> = ({ id, user, onBack }) => {
  const detail = useApi<AccountDetailData>(`/api/v1/customers/accounts/${id}`);
  const { send, busy, error, setError } = useSend();
  const [adding, setAdding] = useState(false);
  const a = detail.data;
  const canWrite = has(user, 'CUSTOMER_WRITE');
  const patchAccount = async (body: Record<string, unknown>) => {
    const r = await send('PATCH', `/api/v1/customers/accounts/${id}`, body);
    if (r) await detail.reload();
    return !!r;
  };
  const patchRep = async (repId: string, body: Record<string, unknown>) => {
    const r = await send('PATCH', `/api/v1/customers/representatives/${repId}`, body);
    if (r) await detail.reload();
    return !!r;
  };
  return (
    <div>
      <BackLink onClick={onBack}>Customer accounts</BackLink>
      <ErrorNote error={detail.error} />
      {a && (
        <>
          <PageHeader
            title={a.name}
            subtitle={`${a.legalName} · ${a.accountCode}`}
            meta={pill(a.status)}
            actions={
              canWrite &&
              (a.status === 'ACTIVE' ? (
                <ReasonAction label="Suspend" danger title="Suspend this account?" description="No new representatives can be added while the account is suspended." busy={busy} error={error} run={r => patchAccount({ status: 'SUSPENDED', reason: r })} />
              ) : (
                <ReasonAction label="Reactivate" title="Reactivate this account?" description="The account can be used for visits again." busy={busy} error={error} run={r => patchAccount({ status: 'ACTIVE', reason: r })} />
              ))
            }
          />
          {a.statusReason && a.status !== 'ACTIVE' && <Notice tone="warning">Reason: {a.statusReason}</Notice>}
          <ErrorNote error={error} />
          <Section title="Account">
            <KeyValues
              items={[
                ['Tier', options([a.tier])[0].label],
                ['Relationship', options([a.classification])[0].label],
                ['NDA for visits', a.ndaRequired ? 'Required' : 'Not required'],
                ['Escort', a.escortRequired ? 'Required' : 'Not required'],
                ['Photography', options([a.photographyPolicy])[0].label],
                ['Tax identifier', a.taxIdentifier ?? '—'],
                ['Commercial owner', a.commercialOwner ?? '—'],
                ['Created', fmt(a.createdAt)],
              ]}
            />
            {a.notes && <p style={{ margin: '12px 0 0', fontSize: '14px', whiteSpace: 'pre-wrap' }}>{a.notes}</p>}
          </Section>
          <Section
            title="Representatives"
            actions={
              canWrite && a.status === 'ACTIVE' && (
                <button type="button" style={buttonStyle()} onClick={() => { setError(null); setAdding(true); }}>
                  <UserPlus size={14} /> Add representative
                </button>
              )
            }
          >
            {a.representatives.length === 0 ? (
              <Muted>No representatives yet.</Muted>
            ) : (
              <SimpleTable
                rows={a.representatives}
                cols={[
                  ['Name', r => <span>{r.name} {r.isPrimary && <Star size={12} aria-label="Primary contact" style={{ verticalAlign: '-1px' }} />}</span>],
                  ['Role', r => [r.jobTitle, r.department].filter(Boolean).join(', ') || '—', { wrap: true }],
                  ['Contact', r => [r.email, r.phone].filter(Boolean).join(' · ') || '—', { wrap: true }],
                  ['Status', r => pill(r.status)],
                  [
                    '',
                    r =>
                      canWrite ? (
                        <div style={{ display: 'flex', gap: '6px' }}>
                          {!r.isPrimary && r.status === 'ACTIVE' && (
                            <button type="button" style={buttonStyle()} disabled={busy} onClick={() => void patchRep(r.id, { isPrimary: true })}>
                              Make primary
                            </button>
                          )}
                          <button type="button" style={buttonStyle()} disabled={busy} onClick={() => void patchRep(r.id, { status: r.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE' })}>
                            {r.status === 'ACTIVE' ? 'Deactivate' : 'Reactivate'}
                          </button>
                        </div>
                      ) : null,
                  ],
                ]}
              />
            )}
          </Section>
          {adding && <RepForm accountId={id} onClose={() => setAdding(false)} onSaved={() => { setAdding(false); void detail.reload(); }} />}
        </>
      )}
    </div>
  );
};

const RepForm: React.FC<{ accountId: string; onClose: () => void; onSaved: () => void }> = ({ accountId, onClose, onSaved }) => {
  const { send, busy, error } = useSend();
  const [f, setF] = useState({ firstName: '', lastName: '', jobTitle: '', department: '', email: '', phone: '' });
  const [primary, setPrimary] = useState(false);
  const set = (k: keyof typeof f) => (v: string) => setF(prev => ({ ...prev, [k]: v }));
  return (
    <FormDialog
      title="Add representative"
      submitLabel="Add"
      busy={busy}
      error={error}
      width={560}
      onClose={onClose}
      onSubmit={async () => {
        const r = await send('POST', `/api/v1/customers/accounts/${accountId}/representatives`, { ...compact(f), isPrimary: primary });
        if (r) onSaved();
        return false;
      }}
    >
      <FormGrid>
        <TextField label="First name" value={f.firstName} onChange={set('firstName')} required maxLength={128} />
        <TextField label="Last name" value={f.lastName} onChange={set('lastName')} required maxLength={128} />
        <TextField label="Job title" value={f.jobTitle} onChange={set('jobTitle')} maxLength={128} />
        <Field label="Department">
          <SuggestInput source="list:DEPARTMENT" value={f.department} onChange={set('department')} maxLength={128} placeholder="Pick or type" />
        </Field>
        <TextField label="Email" value={f.email} onChange={set('email')} type="email" maxLength={255} />
        <TextField label="Phone" value={f.phone} onChange={set('phone')} type="tel" maxLength={64} />
      </FormGrid>
      <label style={{ display: 'inline-flex', gap: '6px', alignItems: 'center', fontSize: '13px' }}>
        <input type="checkbox" checked={primary} onChange={e => setPrimary(e.target.checked)} /> Primary contact (replaces the current one)
      </label>
    </FormDialog>
  );
};

interface RepRow {
  id: string;
  name: string;
  jobTitle: string | null;
  accountName: string;
  email: string | null;
  phone: string | null;
  isPrimary: boolean;
  status: string;
}

const RepresentativesView: React.FC = () => {
  const [search, setSearch] = useState('');
  const list = usePagedList<RepRow>('/api/v1/customers/representatives', { search });
  const columns: ColumnDef<RepRow>[] = [
    { key: 'name', header: 'Representative', wrap: true, render: r => <strong>{r.name}</strong> },
    { key: 'accountName', header: 'Customer', wrap: true },
    { key: 'jobTitle', header: 'Job title', wrap: true, render: r => r.jobTitle ?? '—' },
    { key: 'contact', header: 'Contact', wrap: true, render: r => [r.email, r.phone].filter(Boolean).join(' · ') || '—' },
    { key: 'isPrimary', header: 'Primary', render: r => (r.isPrimary ? pill('PRIMARY') : null) },
    { key: 'status', header: 'Status', render: r => pill(r.status) },
  ];
  return (
    <div>
      <PageHeader title="Customer representatives" subtitle="People authorized to visit on behalf of a customer. Add or change them from the customer account." />
      <FilterBar>
        <SearchInput value={search} onChange={setSearch} placeholder="Search name or customer" />
      </FilterBar>
      <PagedTable list={list} columns={columns} emptyTitle="No representatives match" />
    </div>
  );
};

