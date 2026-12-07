/** Administration → Single sign-on: OpenID Connect providers people can sign in with. */
import React, { useEffect, useState } from 'react';
import { Copy, Pencil, Plus, Trash2 } from 'lucide-react';
import { colors } from '@vms/ui/tokens';
import { showToast } from '@vms/ui';
import { apiRequest } from '../../../api/client.js';
import { card, ErrorNote, PageHeader } from '../LiveViews.js';
import { FormDialog, Muted } from '../common/forms.js';
import { buttonStyle, describeError, Field, inputStyle } from '../service/shared.js';
import { Chip } from './common.js';

interface Provider {
  id: string;
  name: string;
  issuerUrl: string;
  clientId: string;
  hasClientSecret: boolean;
  scopes: string;
  allowedDomains: string[];
  linkByEmail: boolean;
  enabled: boolean;
  linkedUsers: number;
}
interface ListResult {
  items: Provider[];
  callbackUrl: string | null;
  canEdit: boolean;
}

type Draft = Omit<Provider, 'id' | 'hasClientSecret' | 'linkedUsers' | 'allowedDomains'> & { clientSecret: string; domains: string };
const EMPTY: Draft = { name: '', issuerUrl: 'https://', clientId: '', clientSecret: '', scopes: 'openid email profile', domains: '', linkByEmail: true, enabled: true };

export const SsoView: React.FC = () => {
  const [data, setData] = useState<ListResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: string | null; draft: Draft; hasSecret: boolean } | null>(null);
  const [deleting, setDeleting] = useState<Provider | null>(null);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const load = () =>
    apiRequest<ListResult>('/api/v1/admin/sso-providers')
      .then(setData)
      .catch(err => setError(describeError(err)));
  useEffect(() => void load(), []);

  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setEditing(e => (e ? { ...e, draft: { ...e.draft, [k]: v } } : e));

  const save = async (): Promise<boolean> => {
    if (!editing) return false;
    setBusy(true);
    setFormError(null);
    const d = editing.draft;
    const body = {
      name: d.name.trim(),
      issuerUrl: d.issuerUrl.trim(),
      clientId: d.clientId.trim(),
      // On edit, an empty box keeps the stored secret.
      clientSecret: editing.id && !d.clientSecret ? undefined : d.clientSecret || null,
      scopes: d.scopes.trim() || 'openid email profile',
      allowedDomains: d.domains.split(/[\s,;]+/).map(s => s.trim().toLowerCase()).filter(Boolean),
      linkByEmail: d.linkByEmail,
      enabled: d.enabled,
    };
    try {
      await apiRequest(editing.id ? `/api/v1/admin/sso-providers/${editing.id}` : '/api/v1/admin/sso-providers', { method: editing.id ? 'PUT' : 'POST', body });
      showToast(editing.id ? 'Provider saved.' : 'Provider added.');
      await load();
      return true;
    } catch (err) {
      setFormError(describeError(err));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const remove = async (): Promise<boolean> => {
    if (!deleting) return false;
    setBusy(true);
    setFormError(null);
    try {
      await apiRequest(`/api/v1/admin/sso-providers/${deleting.id}`, { method: 'DELETE' });
      showToast(`Removed ${deleting.name}.`);
      await load();
      return true;
    } catch (err) {
      setFormError(describeError(err));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const edit = (p: Provider) =>
    setEditing({
      id: p.id,
      hasSecret: p.hasClientSecret,
      draft: { name: p.name, issuerUrl: p.issuerUrl, clientId: p.clientId, clientSecret: '', scopes: p.scopes, domains: p.allowedDomains.join(', '), linkByEmail: p.linkByEmail, enabled: p.enabled },
    });

  return (
    <div>
      <PageHeader
        title="Single sign-on"
        subtitle="Let people sign in with their company account (Microsoft Entra ID, Google Workspace, Okta, Keycloak or any OpenID Connect provider). Accounts are never created automatically: people must already exist here."
        actions={
          data?.canEdit ? (
            <button type="button" style={buttonStyle('primary')} onClick={() => setEditing({ id: null, draft: { ...EMPTY }, hasSecret: false })}>
              <Plus size={15} /> Add provider
            </button>
          ) : undefined
        }
      />
      <ErrorNote error={error} />
      {data && (
        <div style={{ ...card, padding: '14px 18px', marginBottom: '16px', fontSize: '13px', color: colors.slate[700] }}>
          <strong>Redirect (callback) address</strong> to register at the provider:{' '}
          {data.callbackUrl ? (
            <>
              <code style={{ background: colors.slate[100], padding: '2px 6px', borderRadius: '6px' }}>{data.callbackUrl}</code>{' '}
              <button
                type="button"
                style={{ ...buttonStyle(), height: '28px', padding: '0 8px' }}
                onClick={() => void navigator.clipboard?.writeText(data.callbackUrl!).then(() => showToast('Copied.'))}
                aria-label="Copy the callback address"
              >
                <Copy size={13} />
              </button>
            </>
          ) : (
            <span style={{ color: colors.status.warning.fg }}>set PUBLIC_BASE_URL on the server first.</span>
          )}
        </div>
      )}
      {data && data.items.length === 0 && (
        <div style={{ ...card, padding: '24px', textAlign: 'center', color: colors.slate[600] }}>No providers yet. People sign in with a username and password (and passkeys).</div>
      )}
      <div style={{ display: 'grid', gap: '12px' }}>
        {data?.items.map(p => (
          <div key={p.id} style={{ ...card, padding: '16px 18px', display: 'flex', gap: '16px', alignItems: 'flex-start', flexWrap: 'wrap' }}>
            <div style={{ flex: 1, minWidth: '260px' }}>
              <div style={{ display: 'flex', gap: '8px', alignItems: 'center', fontWeight: 600, color: colors.slate[900] }}>
                {p.name} {p.enabled ? <Chip tone="primary">On</Chip> : <Chip tone="warning">Off</Chip>}
              </div>
              <div style={{ fontSize: '13px', color: colors.slate[600], marginTop: '4px', wordBreak: 'break-all' }}>{p.issuerUrl}</div>
              <div style={{ fontSize: '12px', color: colors.slate[500], marginTop: '4px' }}>
                Client {p.clientId} · {p.hasClientSecret ? 'secret stored' : 'no secret (public client)'} · {p.linkedUsers} linked user(s)
                {p.allowedDomains.length ? ` · only ${p.allowedDomains.join(', ')}` : ''}
                {p.linkByEmail ? ' · links by verified e-mail' : ' · links only by stored identity'}
              </div>
            </div>
            {data.canEdit && (
              <div style={{ display: 'flex', gap: '8px' }}>
                <button type="button" style={buttonStyle()} onClick={() => edit(p)}>
                  <Pencil size={14} /> Edit
                </button>
                <button type="button" style={buttonStyle('danger')} onClick={() => setDeleting(p)}>
                  <Trash2 size={14} /> Remove
                </button>
              </div>
            )}
          </div>
        ))}
      </div>
      {data && !data.canEdit && <p style={{ fontSize: '13px', color: colors.slate[500] }}>Only organization-wide administrators change single sign-on.</p>}

      {editing && (
        <FormDialog
          title={editing.id ? `Edit ${editing.draft.name}` : 'Add a sign-in provider'}
          submitLabel="Save"
          busy={busy}
          error={formError}
          canSubmit={editing.draft.name.trim().length > 1 && /^https?:\/\/.+/.test(editing.draft.issuerUrl.trim()) && editing.draft.clientId.trim().length > 0}
          onClose={() => {
            setEditing(null);
            setFormError(null);
          }}
          onSubmit={save}
        >
          <Field label="Button name (people see “Sign in with …”)">
            <input value={editing.draft.name} onChange={e => set('name', e.target.value)} style={inputStyle} placeholder="Microsoft" maxLength={100} />
          </Field>
          <Field label="Issuer address">
            <input value={editing.draft.issuerUrl} onChange={e => set('issuerUrl', e.target.value)} style={inputStyle} placeholder="https://login.microsoftonline.com/<tenant-id>/v2.0" />
          </Field>
          <Field label="Client ID">
            <input value={editing.draft.clientId} onChange={e => set('clientId', e.target.value)} style={inputStyle} autoComplete="off" />
          </Field>
          <Field label={editing.id && editing.hasSecret ? 'Client secret (leave empty to keep the stored one)' : 'Client secret'}>
            <input type="password" value={editing.draft.clientSecret} onChange={e => set('clientSecret', e.target.value)} style={inputStyle} autoComplete="new-password" />
          </Field>
          <Field label="Allowed e-mail domains (optional, comma separated)">
            <input value={editing.draft.domains} onChange={e => set('domains', e.target.value)} style={inputStyle} placeholder="example.com, example.co.uk" />
          </Field>
          <Field label="Scopes">
            <input value={editing.draft.scopes} onChange={e => set('scopes', e.target.value)} style={inputStyle} />
          </Field>
          <label style={{ display: 'flex', gap: '8px', fontSize: '14px', alignItems: 'flex-start' }}>
            <input type="checkbox" checked={editing.draft.linkByEmail} onChange={e => set('linkByEmail', e.target.checked)} style={{ marginTop: '3px' }} />
            <span>
              Match people by e-mail on their first sign-in
              <Muted> — only when the provider confirms the address is verified</Muted>
            </span>
          </label>
          <label style={{ display: 'flex', gap: '8px', fontSize: '14px' }}>
            <input type="checkbox" checked={editing.draft.enabled} onChange={e => set('enabled', e.target.checked)} /> Show on the sign-in page
          </label>
        </FormDialog>
      )}
      {deleting && (
        <FormDialog
          title={`Remove ${deleting.name}?`}
          description={`${deleting.linkedUsers} user(s) are linked to it. They will have to sign in with their password (or a passkey).`}
          submitLabel="Remove"
          busy={busy}
          error={formError}
          onClose={() => {
            setDeleting(null);
            setFormError(null);
          }}
          onSubmit={remove}
        >
          <span />
        </FormDialog>
      )}
    </div>
  );
};
