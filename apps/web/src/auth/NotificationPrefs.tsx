/** Account menu → Notifications: where the user is told about approvals, arrivals and deliveries. */
import React, { useEffect, useState } from 'react';
import { BellRing } from 'lucide-react';
import { colors } from '@vms/ui/tokens';
import { apiRequest } from '../api/client.js';
import { Dialog, DialogActions } from '../views/live/admin/common.js';
import { buttonStyle, describeError, ErrorNote } from '../views/live/LiveViews.js';

interface Prefs {
  email: string;
  phone: string | null;
  notifyEmail: boolean;
  notifySms: boolean;
  channels: { email: { configured: boolean }; sms: { configured: boolean } };
}

const row: React.CSSProperties = { display: 'flex', alignItems: 'flex-start', gap: '10px', fontSize: '14px', color: colors.slate[800], cursor: 'pointer' };

export const NotificationPrefsDialog: React.FC<{ onClose: () => void; onSaved: () => void }> = ({ onClose, onSaved }) => {
  const [prefs, setPrefs] = useState<Prefs | null>(null);
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState(true);
  const [sms, setSms] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    apiRequest<Prefs>('/api/v1/account/notifications')
      .then(p => {
        setPrefs(p);
        setPhone(p.phone ?? '');
        setEmail(p.notifyEmail);
        setSms(p.notifySms);
      })
      .catch(err => setError(describeError(err)));
  }, []);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await apiRequest('/api/v1/account/notifications', { method: 'PUT', body: { phone: phone.trim() || null, notifyEmail: email, notifySms: sms } });
      onSaved();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog title="Notifications" icon={<BellRing size={20} />} onClose={onClose} description="You are told when a visitor needs your approval or has arrived, and when a delivery you announced reaches the gate.">
      <ErrorNote error={error} />
      {!prefs && !error && <p style={{ fontSize: '14px', color: colors.slate[500] }}>Loading…</p>}
      {prefs && (
        <div style={{ display: 'grid', gap: '14px' }}>
          <label style={row}>
            <input type="checkbox" checked={email} onChange={e => setEmail(e.target.checked)} style={{ marginTop: '3px' }} />
            <span>
              E-mail to <strong>{prefs.email}</strong>
              {!prefs.channels.email.configured && <span style={{ display: 'block', fontSize: '12px', color: colors.status.warning.fg }}>E-mail sending is not set up on the server yet.</span>}
            </span>
          </label>
          <label style={{ display: 'grid', gap: '6px', fontSize: '13px', fontWeight: 600, color: colors.slate[700] }}>
            Mobile number (with country code)
            <input
              value={phone}
              onChange={e => setPhone(e.target.value)}
              placeholder="+1 313 555 0100"
              inputMode="tel"
              autoComplete="tel"
              style={{ height: '40px', padding: '0 12px', border: `1px solid ${colors.slate[300]}`, borderRadius: '8px', fontSize: '14px' }}
            />
          </label>
          <label style={row}>
            <input type="checkbox" checked={sms} onChange={e => setSms(e.target.checked)} style={{ marginTop: '3px' }} />
            <span>
              Text messages (SMS) to this number
              {!prefs.channels.sms.configured && <span style={{ display: 'block', fontSize: '12px', color: colors.status.warning.fg }}>SMS sending is not set up on the server yet.</span>}
            </span>
          </label>
        </div>
      )}
      <DialogActions>
        <button type="button" style={buttonStyle()} onClick={onClose}>
          Cancel
        </button>
        <button type="button" style={buttonStyle('primary')} disabled={!prefs || busy} onClick={() => void save()}>
          {busy ? 'Saving…' : 'Save'}
        </button>
      </DialogActions>
    </Dialog>
  );
};
