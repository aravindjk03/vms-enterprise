/**
 * Gates & barriers: every gate the user can see, its barrier controller, "Open barrier" with a reason,
 * and the last commands sent. Administrators add controllers (the signing secret is shown once).
 */
import React, { useEffect, useState } from 'react';
import { DoorOpen, KeyRound, Pencil, Plus, RefreshCw, Wifi } from 'lucide-react';
import { colors } from '@vms/ui/tokens';
import { showToast } from '@vms/ui';
import { apiRequest } from '../../api/client.js';
import { card, ErrorNote, fmt, PageHeader } from './LiveViews.js';
import { FormDialog, Muted, SimpleTable } from './common/forms.js';
import { buttonStyle, describeError, Field, inputStyle } from './service/shared.js';
import { Chip, Dialog, DialogActions } from './admin/common.js';

interface Gate {
  id: string;
  code: string;
  name: string;
  gateType: string | null;
  active: boolean;
  siteId: string;
  siteName: string;
  deviceId: string | null;
  deviceCode: string | null;
  deviceName: string | null;
  endpointUrl?: string | null;
  autoOpenOnEntry: boolean | null;
  autoOpenOnExit: boolean | null;
  timeoutMs?: number | null;
  lastStatus: string | null;
  lastSeenAt: string | null;
  lastError: string | null;
  eventsToday: number;
  lastEventAt: string | null;
}
interface Command {
  id: string;
  action: string;
  direction: string | null;
  trigger: string;
  reason: string | null;
  requestedBy: string | null;
  createdAt: string;
  status: string;
  error: string | null;
  durationMs: number | null;
}
interface Draft {
  deviceId: string | null;
  gateId: string;
  gateName: string;
  deviceCode: string;
  name: string;
  endpointUrl: string;
  timeoutMs: string;
  autoOpenOnEntry: boolean;
  autoOpenOnExit: boolean;
  rotateSecret: boolean;
}

const statusTone = (s: string | null): 'primary' | 'warning' | 'neutral' => (s === 'DONE' ? 'primary' : s ? 'warning' : 'neutral');

export const GatesView: React.FC = () => {
  const [data, setData] = useState<{ items: Gate[]; can: { open: boolean; configure: boolean } } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState<Gate | null>(null);
  const [direction, setDirection] = useState<'ENTRY' | 'EXIT'>('ENTRY');
  const [reason, setReason] = useState('');
  const [editing, setEditing] = useState<Draft | null>(null);
  const [secret, setSecret] = useState<{ gate: string; secret: string } | null>(null);
  const [history, setHistory] = useState<{ gate: Gate; items: Command[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const load = () =>
    apiRequest<{ items: Gate[]; can: { open: boolean; configure: boolean } }>('/api/v1/gate-barriers')
      .then(d => {
        setData(d);
        setError(null);
      })
      .catch(err => setError(describeError(err)));
  useEffect(() => void load(), []);

  const showHistory = (gate: Gate) =>
    apiRequest<{ items: Command[] }>(`/api/v1/gates/${gate.id}/commands`)
      .then(r => setHistory({ gate, items: r.items }))
      .catch(err => showToast(describeError(err)));

  const open = async (): Promise<boolean> => {
    if (!opening) return false;
    setBusy(true);
    setFormError(null);
    try {
      await apiRequest(`/api/v1/gates/${opening.id}/open`, { method: 'POST', body: { direction, reason: reason.trim() } });
      showToast(`${opening.name}: barrier opened.`);
      setReason('');
      await load();
      return true;
    } catch (err) {
      setFormError(describeError(err));
      await load();
      return false;
    } finally {
      setBusy(false);
    }
  };

  const test = async (g: Gate) => {
    try {
      const r = await apiRequest<{ status: string; error?: string; durationMs?: number }>(`/api/v1/gate-devices/${g.deviceId}/test`, { method: 'POST' });
      showToast(r.status === 'DONE' ? `${g.name}: controller answered in ${r.durationMs ?? '?'} ms.` : `${g.name}: ${r.error ?? 'no answer'}.`);
    } catch (err) {
      showToast(describeError(err));
    }
    await load();
  };

  const save = async (): Promise<boolean> => {
    if (!editing) return false;
    setBusy(true);
    setFormError(null);
    const body = {
      gateId: editing.gateId,
      deviceCode: editing.deviceCode.trim(),
      name: editing.name.trim() || undefined,
      endpointUrl: editing.endpointUrl.trim(),
      timeoutMs: Number(editing.timeoutMs) || 3000,
      autoOpenOnEntry: editing.autoOpenOnEntry,
      autoOpenOnExit: editing.autoOpenOnExit,
      ...(editing.deviceId ? { rotateSecret: editing.rotateSecret } : {}),
    };
    try {
      const r = await apiRequest<{ id: string; secret?: string }>(editing.deviceId ? `/api/v1/gate-devices/${editing.deviceId}` : '/api/v1/gate-devices', {
        method: editing.deviceId ? 'PUT' : 'POST',
        body,
      });
      if (r.secret) setSecret({ gate: editing.gateName, secret: r.secret });
      else showToast('Controller saved.');
      await load();
      return true;
    } catch (err) {
      setFormError(describeError(err));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const remove = async (g: Gate) => {
    if (!g.deviceId) return;
    try {
      await apiRequest(`/api/v1/gate-devices/${g.deviceId}/deactivate`, { method: 'POST' });
      showToast(`${g.name}: controller removed.`);
      setEditing(null);
      await load();
    } catch (err) {
      setFormError(describeError(err));
    }
  };

  const configure = (g: Gate) =>
    setEditing({
      deviceId: g.deviceId,
      gateId: g.id,
      gateName: g.name,
      deviceCode: g.deviceCode ?? `${g.code}-BARRIER`,
      name: g.deviceName ?? '',
      endpointUrl: g.endpointUrl ?? 'https://',
      timeoutMs: String(g.timeoutMs ?? 3000),
      autoOpenOnEntry: !!g.autoOpenOnEntry,
      autoOpenOnExit: !!g.autoOpenOnExit,
      rotateSecret: false,
    });

  const sites = [...new Set(data?.items.map(g => g.siteName) ?? [])];

  return (
    <div>
      <PageHeader
        title="Gates & barriers"
        subtitle="Open a barrier from here when someone has to be let through by hand. Every opening is recorded with who asked and why. Controllers can also open the barrier on their own after a granted check-in."
        actions={
          <button type="button" style={buttonStyle()} onClick={() => void load()}>
            <RefreshCw size={14} /> Refresh
          </button>
        }
      />
      <ErrorNote error={error} />
      {data && data.items.length === 0 && <div style={{ ...card, padding: 24, textAlign: 'center', color: colors.slate[600] }}>No gates at your sites.</div>}
      {sites.map(site => (
        <section key={site} style={{ marginBottom: 20 }}>
          <h2 style={{ fontSize: 15, fontWeight: 600, color: colors.slate[700], margin: '0 0 10px' }}>{site}</h2>
          <div style={{ display: 'grid', gap: 12, gridTemplateColumns: 'repeat(auto-fill, minmax(320px, 1fr))' }}>
            {data!.items
              .filter(g => g.siteName === site)
              .map(g => (
                <div key={g.id} style={{ ...card, padding: '16px 18px', display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                    <div>
                      <div style={{ fontWeight: 600, color: colors.slate[900] }}>{g.name}</div>
                      <div style={{ fontSize: 12, color: colors.slate[500] }}>
                        {g.code} · {g.eventsToday} movement(s) today{g.lastEventAt ? ` · last ${fmt(g.lastEventAt)}` : ''}
                      </div>
                    </div>
                    {!g.active ? <Chip tone="warning">Not in use</Chip> : g.deviceId ? <Chip tone={statusTone(g.lastStatus)}>{g.lastStatus === 'DONE' ? 'Controller OK' : g.lastStatus ? 'Last command failed' : 'Not tried yet'}</Chip> : <Chip tone="neutral">No controller</Chip>}
                  </div>
                  {g.deviceId ? (
                    <div style={{ fontSize: 13, color: colors.slate[600] }}>
                      <KeyRound size={13} style={{ verticalAlign: '-2px' }} /> {g.deviceName || g.deviceCode}
                      {g.autoOpenOnEntry || g.autoOpenOnExit ? ` · opens by itself on ${[g.autoOpenOnEntry && 'entry', g.autoOpenOnExit && 'exit'].filter(Boolean).join(' and ')}` : ' · opens only by hand'}
                      {g.lastError && g.lastStatus !== 'DONE' && <div style={{ color: colors.status.warning.fg, marginTop: 4 }}>{g.lastError}</div>}
                    </div>
                  ) : (
                    <Muted>Barrier is opened by hand at the gate.</Muted>
                  )}
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 'auto' }}>
                    {data!.can.open && g.deviceId && g.active && (
                      <button type="button" style={buttonStyle('primary')} onClick={() => { setOpening(g); setDirection('ENTRY'); setReason(''); setFormError(null); }}>
                        <DoorOpen size={14} /> Open barrier
                      </button>
                    )}
                    {g.deviceId && (
                      <button type="button" style={buttonStyle()} onClick={() => void showHistory(g)}>
                        Recent commands
                      </button>
                    )}
                    {data!.can.configure && g.deviceId && (
                      <button type="button" style={buttonStyle()} onClick={() => void test(g)}>
                        <Wifi size={14} /> Test
                      </button>
                    )}
                    {data!.can.configure && (
                      <button type="button" style={buttonStyle()} onClick={() => { configure(g); setFormError(null); }}>
                        {g.deviceId ? <Pencil size={14} /> : <Plus size={14} />} {g.deviceId ? 'Controller' : 'Add controller'}
                      </button>
                    )}
                  </div>
                </div>
              ))}
          </div>
        </section>
      ))}

      {opening && (
        <FormDialog
          title={`Open ${opening.name}?`}
          description="Use this only when the person cannot be checked in the normal way. The supervisor sees who opened it and why."
          submitLabel="Open barrier"
          busy={busy}
          error={formError}
          canSubmit={reason.trim().length >= 3}
          onClose={() => setOpening(null)}
          onSubmit={open}
        >
          <Field label="Direction">
            <select value={direction} onChange={e => setDirection(e.target.value as 'ENTRY' | 'EXIT')} style={inputStyle}>
              <option value="ENTRY">Entry</option>
              <option value="EXIT">Exit</option>
            </select>
          </Field>
          <Field label="Reason">
            <input value={reason} onChange={e => setReason(e.target.value)} style={inputStyle} maxLength={300} placeholder="e.g. Ambulance arriving" list="gate-open-reasons" autoFocus />
            <datalist id="gate-open-reasons">
              <option value="Emergency vehicle" />
              <option value="Badge reader not working" />
              <option value="Delivery waved through by supervisor" />
              <option value="Maintenance test" />
            </datalist>
          </Field>
        </FormDialog>
      )}

      {editing && (
        <FormDialog
          title={editing.deviceId ? `Controller for ${editing.gateName}` : `Add a controller to ${editing.gateName}`}
          description="The controller receives a signed HTTPS request for each opening and must check the signature. See docs/integrations/GATE_CONTROLLERS.md."
          submitLabel="Save"
          busy={busy}
          error={formError}
          canSubmit={editing.deviceCode.trim().length >= 2 && /^https?:\/\/.+/.test(editing.endpointUrl.trim())}
          onClose={() => setEditing(null)}
          onSubmit={save}
        >
          <Field label="Controller code">
            <input value={editing.deviceCode} onChange={e => setEditing({ ...editing, deviceCode: e.target.value })} style={inputStyle} maxLength={64} />
          </Field>
          <Field label="Name (optional)">
            <input value={editing.name} onChange={e => setEditing({ ...editing, name: e.target.value })} style={inputStyle} maxLength={120} placeholder="Main boom barrier" />
          </Field>
          <Field label="Controller address">
            <input value={editing.endpointUrl} onChange={e => setEditing({ ...editing, endpointUrl: e.target.value })} style={inputStyle} placeholder="https://10.20.0.15/vms/command" />
          </Field>
          <Field label="Wait for an answer (milliseconds)">
            <input type="number" min={500} max={15000} step={100} value={editing.timeoutMs} onChange={e => setEditing({ ...editing, timeoutMs: e.target.value })} style={inputStyle} />
          </Field>
          <label style={{ display: 'flex', gap: 8, fontSize: 14 }}>
            <input type="checkbox" checked={editing.autoOpenOnEntry} onChange={e => setEditing({ ...editing, autoOpenOnEntry: e.target.checked })} /> Open by itself after a granted check-in
          </label>
          <label style={{ display: 'flex', gap: 8, fontSize: 14 }}>
            <input type="checkbox" checked={editing.autoOpenOnExit} onChange={e => setEditing({ ...editing, autoOpenOnExit: e.target.checked })} /> Open by itself after a check-out
          </label>
          {editing.deviceId && (
            <>
              <label style={{ display: 'flex', gap: 8, fontSize: 14 }}>
                <input type="checkbox" checked={editing.rotateSecret} onChange={e => setEditing({ ...editing, rotateSecret: e.target.checked })} /> Issue a new secret (the old one stops working at once)
              </label>
              <button type="button" style={{ ...buttonStyle('danger'), alignSelf: 'flex-start' }} onClick={() => void remove({ id: editing.gateId, name: editing.gateName, deviceId: editing.deviceId } as Gate)}>
                Remove controller
              </button>
            </>
          )}
        </FormDialog>
      )}

      {secret && (
        <Dialog title={`Secret for ${secret.gate}`} description="Enter this in the controller now. It is not shown again; if it is lost, issue a new one." onClose={() => setSecret(null)}>
          <code style={{ display: 'block', padding: 10, background: colors.slate[100], borderRadius: 6, wordBreak: 'break-all', fontSize: 13 }}>{secret.secret}</code>
          <DialogActions>
            <button type="button" style={buttonStyle()} onClick={() => void navigator.clipboard?.writeText(secret.secret).then(() => showToast('Copied.'))}>
              Copy
            </button>
            <button type="button" style={buttonStyle('primary')} onClick={() => setSecret(null)}>
              I have saved it
            </button>
          </DialogActions>
        </Dialog>
      )}

      {history && (
        <Dialog title={`Recent commands — ${history.gate.name}`} onClose={() => setHistory(null)}>
          {history.items.length === 0 ? (
            <Muted>No commands yet.</Muted>
          ) : (
            <SimpleTable
              rows={history.items}
              cols={[
                ['When', c => fmt(c.createdAt)],
                ['What', c => `${c.action === 'PING' ? 'Test' : 'Open'}${c.direction ? ` (${c.direction.toLowerCase()})` : ''} · ${c.trigger.toLowerCase()}`],
                ['By', c => c.requestedBy ?? 'automatic'],
                ['Reason', c => c.reason ?? '', { wrap: true }],
                ['Result', c => <Chip tone={statusTone(c.status)}>{c.status === 'DONE' ? `Done${c.durationMs != null ? ` · ${c.durationMs} ms` : ''}` : c.error ?? c.status}</Chip>, { wrap: true }],
              ]}
            />
          )}
          <DialogActions>
            <button type="button" style={buttonStyle('primary')} onClick={() => setHistory(null)}>
              Close
            </button>
          </DialogActions>
        </Dialog>
      )}
    </div>
  );
};
