/**
 * Sites & gates (live administration): each site with its time zone and gates; organization-wide
 * administrators add sites, site administrators with SYSTEM_ADMIN_MANAGE add, rename and retire gates.
 */
import React, { useState } from 'react';
import { MapPin, Plus } from 'lucide-react';
import { colors } from '@vms/ui/tokens';
import { PageHeader, useApi } from '../LiveViews.js';
import { buttonStyle, card, ErrorNote, Field, FormGrid, pill, SelectField, TextField } from '../service/shared.js';
import { FormDialog, Muted, useSend } from '../common/forms.js';
import { SuggestInput } from '../common/SuggestInput.js';

interface Gate {
  gateId: string;
  code: string;
  name: string;
  gateType: string;
  isActive: boolean;
}
interface Site {
  siteId: string;
  code: string;
  name: string;
  timeZone: string;
  status: string;
  organizationName: string | null;
  gates: Gate[];
}
interface SitesData {
  items: Site[];
  organizations: Array<{ organizationId: string; name: string }>;
  canManage: boolean;
  canAddSites: boolean;
}

const GATE_TYPES = ['PEDESTRIAN', 'COMMERCIAL_VEHICLE', 'PASSENGER_VEHICLE', 'MIXED', 'EMERGENCY_EXIT'];
const ZONES = (() => {
  try {
    return (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.('timeZone') ?? [];
  } catch {
    return [];
  }
})();

export const SitesView: React.FC = () => {
  const data = useApi<SitesData>('/api/v1/admin/sites');
  const [addingSite, setAddingSite] = useState(false);
  const [editSite, setEditSite] = useState<Site | null>(null);
  const [gateFor, setGateFor] = useState<{ site: Site; gate?: Gate } | null>(null);
  const { send, busy, error } = useSend();
  const d = data.data;
  return (
    <div>
      <PageHeader
        title="Sites & gates"
        subtitle="Facilities you run, their local time zone, and the gates people and vehicles pass through."
        actions={d?.canAddSites && <button type="button" style={buttonStyle('primary')} onClick={() => setAddingSite(true)}><Plus size={15} /> Add site</button>}
      />
      <ErrorNote error={data.error ?? error} />
      <div style={{ display: 'grid', gap: 16 }}>
        {d?.items.map(s => (
          <section key={s.siteId} style={{ ...card, padding: 16 }}>
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap' }}>
              <MapPin size={18} color={colors.slate[500]} style={{ marginTop: 3 }} />
              <div style={{ flex: 1, minWidth: 220 }}>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  <strong style={{ fontSize: 16 }}>{s.name}</strong> {pill(s.status)}
                </div>
                <Muted>{s.code} · {s.timeZone.replace(/_/g, ' ')}{s.organizationName ? ` · ${s.organizationName}` : ''}</Muted>
              </div>
              {d.canManage && (
                <div style={{ display: 'flex', gap: 8 }}>
                  <button type="button" style={buttonStyle()} onClick={() => setEditSite(s)}>Edit site</button>
                  <button type="button" style={buttonStyle()} onClick={() => setGateFor({ site: s })}><Plus size={14} /> Gate</button>
                </div>
              )}
            </div>
            <div style={{ marginTop: 12, display: 'grid', gap: 6 }}>
              {s.gates.length === 0 && <Muted>No gates yet.</Muted>}
              {s.gates.map(g => (
                <div key={g.gateId} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 10px', border: `1px solid ${colors.slate[200]}`, borderRadius: 8, opacity: g.isActive ? 1 : 0.6, flexWrap: 'wrap' }}>
                  <span style={{ flex: 1, minWidth: 200 }}>
                    <strong style={{ fontSize: 14 }}>{g.name}</strong> <Muted>{g.code} · {g.gateType.replace(/_/g, ' ').toLowerCase()}</Muted>
                  </span>
                  {!g.isActive && <Muted>Retired</Muted>}
                  {d.canManage && (
                    <>
                      <button type="button" style={buttonStyle()} onClick={() => setGateFor({ site: s, gate: g })}>Edit</button>
                      <button
                        type="button"
                        style={buttonStyle(g.isActive ? 'secondary' : 'primary')}
                        disabled={busy}
                        onClick={async () => {
                          if (await send('PATCH', `/api/v1/admin/gates/${g.gateId}`, { isActive: !g.isActive })) await data.reload();
                        }}
                      >
                        {g.isActive ? 'Retire' : 'Bring back'}
                      </button>
                    </>
                  )}
                </div>
              ))}
            </div>
          </section>
        ))}
      </div>
      {addingSite && d && <SiteForm organizations={d.organizations} onClose={() => setAddingSite(false)} onSaved={() => { setAddingSite(false); void data.reload(); }} />}
      {editSite && d && <SiteForm site={editSite} organizations={d.organizations} onClose={() => setEditSite(null)} onSaved={() => { setEditSite(null); void data.reload(); }} />}
      {gateFor && <GateForm site={gateFor.site} gate={gateFor.gate} onClose={() => setGateFor(null)} onSaved={() => { setGateFor(null); void data.reload(); }} />}
    </div>
  );
};

const SiteForm: React.FC<{ site?: Site; organizations: SitesData['organizations']; onClose: () => void; onSaved: () => void }> = ({ site, organizations, onClose, onSaved }) => {
  const { send, busy, error } = useSend();
  const [f, setF] = useState({
    code: site?.code ?? '',
    name: site?.name ?? '',
    timeZone: site?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    organizationId: organizations[0]?.organizationId ?? '',
    status: site?.status ?? 'ACTIVE',
  });
  const set = (k: keyof typeof f) => (v: string) => setF(p => ({ ...p, [k]: v }));
  return (
    <FormDialog
      title={site ? `Edit ${site.name}` : 'Add a site'}
      submitLabel={site ? 'Save' : 'Add site'}
      busy={busy}
      error={error}
      canSubmit={f.name.trim().length >= 2 && !!f.timeZone && (!!site || (f.code.trim().length > 0 && !!f.organizationId))}
      onClose={onClose}
      onSubmit={async () => {
        const r = site
          ? await send('PATCH', `/api/v1/admin/sites/${site.siteId}`, { name: f.name, timeZone: f.timeZone, status: f.status })
          : await send('POST', '/api/v1/admin/sites', { code: f.code, name: f.name, timeZone: f.timeZone, organizationId: f.organizationId });
        if (r) onSaved();
        return false;
      }}
    >
      <FormGrid>
        {!site && <TextField label="Code" value={f.code} onChange={set('code')} required maxLength={50} placeholder="e.g. PUNE-PLANT" />}
        <TextField label="Name" value={f.name} onChange={set('name')} required maxLength={255} />
        <Field label="Time zone" required>
          <SuggestInput source={ZONES} value={f.timeZone} onChange={set('timeZone')} placeholder="e.g. Asia/Kolkata" required />
        </Field>
        {!site && <SelectField label="Organization" value={f.organizationId} onChange={set('organizationId')} options={organizations.map(o => ({ value: o.organizationId, label: o.name }))} required />}
        {site && <SelectField label="Status" value={f.status} onChange={set('status')} options={[{ value: 'ACTIVE', label: 'Active' }, { value: 'INACTIVE', label: 'Inactive' }]} required />}
      </FormGrid>
    </FormDialog>
  );
};

const GateForm: React.FC<{ site: Site; gate?: Gate; onClose: () => void; onSaved: () => void }> = ({ site, gate, onClose, onSaved }) => {
  const { send, busy, error } = useSend();
  const [f, setF] = useState({ code: gate?.code ?? '', name: gate?.name ?? '', gateType: gate?.gateType ?? 'PEDESTRIAN' });
  const set = (k: keyof typeof f) => (v: string) => setF(p => ({ ...p, [k]: v }));
  return (
    <FormDialog
      title={gate ? `Edit ${gate.name}` : `Add a gate at ${site.name}`}
      submitLabel={gate ? 'Save' : 'Add gate'}
      busy={busy}
      error={error}
      canSubmit={f.name.trim().length >= 2 && f.gateType.trim().length > 0 && (!!gate || f.code.trim().length > 0)}
      onClose={onClose}
      onSubmit={async () => {
        const r = gate
          ? await send('PATCH', `/api/v1/admin/gates/${gate.gateId}`, { name: f.name, gateType: f.gateType })
          : await send('POST', '/api/v1/admin/gates', { siteId: site.siteId, ...f });
        if (r) onSaved();
        return false;
      }}
    >
      <FormGrid>
        {!gate && <TextField label="Code" value={f.code} onChange={set('code')} required maxLength={50} placeholder="e.g. G3" />}
        <TextField label="Name" value={f.name} onChange={set('name')} required maxLength={255} />
        <Field label="Gate type" required>
          <SuggestInput source={GATE_TYPES.map(t => ({ value: t, label: t.replace(/_/g, ' ').toLowerCase().replace(/^./, c => c.toUpperCase()) }))} value={f.gateType} onChange={set('gateType')} uppercase required />
        </Field>
      </FormGrid>
    </FormDialog>
  );
};
