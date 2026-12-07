/**
 * Passkeys: sign in with the phone, laptop or security key instead of a password, and the account
 * menu dialog to add or remove them. The browser does the cryptography (WebAuthn); the server keeps
 * only public keys.
 */
import React, { useEffect, useState } from 'react';
import { KeyRound, Trash2 } from 'lucide-react';
import { browserSupportsWebAuthn, startAuthentication, startRegistration, WebAuthnError } from '@simplewebauthn/browser';
import { colors } from '@vms/ui/tokens';
import type { PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/browser';
import { adoptSession, ApiError, apiRequest, publicPost, type SessionUser } from '../api/client.js';
import { Dialog, DialogActions } from '../views/live/admin/common.js';
import { buttonStyle, describeError, ErrorNote } from '../views/live/LiveViews.js';

export const passkeysSupported = (): boolean => {
  try {
    return browserSupportsWebAuthn();
  } catch {
    return false;
  }
};

/** Cancelled by the person (closed the prompt) rather than a real failure. */
const cancelled = (err: unknown) => err instanceof Error && (err.name === 'NotAllowedError' || (err instanceof WebAuthnError && err.code === 'ERROR_CEREMONY_ABORTED'));

/** Runs a passkey sign-in. Returns null when the person cancelled the device prompt. */
export async function signInWithPasskey(): Promise<SessionUser | null> {
  const start = await publicPost<{ options: PublicKeyCredentialRequestOptionsJSON; token: string }>('/api/v1/auth/passkeys/login/options', {});
  let response;
  try {
    response = await startAuthentication({ optionsJSON: start.options });
  } catch (err) {
    if (cancelled(err)) return null;
    throw err;
  }
  const session = await publicPost<{ accessToken: string; user: SessionUser }>('/api/v1/auth/passkeys/login/verify', { token: start.token, response });
  return adoptSession(session);
}

export function passkeyErrorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.status === 429 ? 'Too many sign-in attempts. Wait a minute and try again.' : err.message;
  if (err instanceof WebAuthnError && err.code === 'ERROR_INVALID_DOMAIN') return 'Passkeys need the secure (https) address of this site.';
  return 'This device could not use a passkey. Sign in with your password.';
}

interface Passkey {
  id: string;
  name: string;
  deviceType: string | null;
  backedUp: boolean;
  createdAt: string;
  lastUsedAt: string | null;
}

const fieldLabel: React.CSSProperties = { display: 'grid', gap: '6px', fontSize: '13px', fontWeight: 600, color: colors.slate[700] };
const input: React.CSSProperties = { height: '40px', padding: '0 12px', border: `1px solid ${colors.slate[300]}`, borderRadius: '8px', fontSize: '14px' };
const date = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : 'never');

function guessDeviceName(): string {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua)) return 'iPad';
  if (/Android/.test(ua)) return 'Android phone';
  if (/Macintosh/.test(ua)) return 'Mac';
  if (/Windows/.test(ua)) return 'Windows PC';
  return 'This device';
}

export const PasskeysDialog: React.FC<{ onClose: () => void; onChanged: (note: string) => void }> = ({ onClose, onChanged }) => {
  const [items, setItems] = useState<Passkey[] | null>(null);
  const [available, setAvailable] = useState(true);
  const [mode, setMode] = useState<{ kind: 'list' } | { kind: 'add' } | { kind: 'remove'; key: Passkey }>({ kind: 'list' });
  const [password, setPassword] = useState('');
  const [name, setName] = useState(guessDeviceName);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const supported = passkeysSupported();

  const load = () =>
    apiRequest<{ items: Passkey[]; available: boolean }>('/api/v1/auth/passkeys')
      .then(r => {
        setItems(r.items);
        setAvailable(r.available);
      })
      .catch(err => setError(describeError(err)));
  useEffect(() => void load(), []);

  const back = () => {
    setMode({ kind: 'list' });
    setPassword('');
    setError(null);
  };

  const add = async () => {
    setBusy(true);
    setError(null);
    try {
      const start = await apiRequest<{ options: PublicKeyCredentialCreationOptionsJSON; token: string }>('/api/v1/auth/passkeys/register/options', {
        method: 'POST',
        body: { currentPassword: password },
      });
      let response;
      try {
        response = await startRegistration({ optionsJSON: start.options });
      } catch (err) {
        if (cancelled(err)) return;
        if (err instanceof WebAuthnError && err.code === 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED') {
          setError('This device already has a passkey for your account.');
          return;
        }
        throw err;
      }
      await apiRequest('/api/v1/auth/passkeys/register/verify', { method: 'POST', body: { token: start.token, name: name.trim(), response } });
      back();
      await load();
      onChanged('Passkey added. Next time, choose "Sign in with a passkey".');
    } catch (err) {
      setError(err instanceof ApiError ? describeError(err) : passkeyErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (key: Passkey) => {
    setBusy(true);
    setError(null);
    try {
      await apiRequest(`/api/v1/auth/passkeys/${key.id}/remove`, { method: 'POST', body: { currentPassword: password } });
      back();
      await load();
      onChanged(`Removed the passkey "${key.name}".`);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      title="Passkeys"
      icon={<KeyRound size={20} />}
      onClose={onClose}
      description="Sign in with your phone, laptop or security key and its screen lock (fingerprint, face or PIN) instead of typing a password. A passkey also counts as two-step sign-in."
    >
      <ErrorNote error={error} />
      {!supported && <p style={{ fontSize: '14px', color: colors.status.warning.fg }}>This browser cannot use passkeys.</p>}
      {supported && !available && <p style={{ fontSize: '14px', color: colors.status.warning.fg }}>Passkeys are not set up on this server yet. Ask your administrator.</p>}

      {mode.kind === 'list' && (
        <>
          {!items && !error && <p style={{ fontSize: '14px', color: colors.slate[500] }}>Loading…</p>}
          {items && items.length === 0 && <p style={{ fontSize: '14px', color: colors.slate[600] }}>You have no passkeys yet.</p>}
          {items && items.length > 0 && (
            <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: '8px' }}>
              {items.map(k => (
                <li key={k.id} style={{ display: 'flex', alignItems: 'center', gap: '12px', padding: '10px 12px', border: `1px solid ${colors.slate[200]}`, borderRadius: '10px' }}>
                  <KeyRound size={18} color={colors.slate[500]} />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontWeight: 600, fontSize: '14px', color: colors.slate[900] }}>{k.name}</div>
                    <div style={{ fontSize: '12px', color: colors.slate[500] }}>
                      Added {date(k.createdAt)} · last used {date(k.lastUsedAt)}
                      {k.backedUp ? ' · synced' : ''}
                    </div>
                  </div>
                  <button type="button" style={buttonStyle()} aria-label={`Remove ${k.name}`} onClick={() => setMode({ kind: 'remove', key: k })}>
                    <Trash2 size={14} /> Remove
                  </button>
                </li>
              ))}
            </ul>
          )}
          <DialogActions>
            <button type="button" style={buttonStyle()} onClick={onClose}>
              Close
            </button>
            <button type="button" style={buttonStyle('primary')} disabled={!supported || !available || !items} onClick={() => setMode({ kind: 'add' })}>
              Add a passkey
            </button>
          </DialogActions>
        </>
      )}

      {mode.kind === 'add' && (
        <form
          onSubmit={e => {
            e.preventDefault();
            void add();
          }}
          style={{ display: 'grid', gap: '14px' }}
        >
          <label style={fieldLabel}>
            Name for this passkey
            <input value={name} onChange={e => setName(e.target.value)} maxLength={100} style={input} />
          </label>
          <label style={fieldLabel}>
            Your current password
            <input type="password" value={password} onChange={e => setPassword(e.target.value)} autoComplete="current-password" autoFocus style={input} />
          </label>
          <p style={{ margin: 0, fontSize: '13px', color: colors.slate[600] }}>Your device will ask for its screen lock to create the passkey.</p>
          <DialogActions>
            <button type="button" style={buttonStyle()} onClick={back}>
              Back
            </button>
            <button type="submit" style={buttonStyle('primary')} disabled={busy || !password || !name.trim()}>
              {busy ? 'Waiting for the device…' : 'Create passkey'}
            </button>
          </DialogActions>
        </form>
      )}

      {mode.kind === 'remove' && (
        <form
          onSubmit={e => {
            e.preventDefault();
            void remove(mode.key);
          }}
          style={{ display: 'grid', gap: '14px' }}
        >
          <p style={{ margin: 0, fontSize: '14px', color: colors.slate[700] }}>
            Remove <strong>{mode.key.name}</strong>? It will no longer sign you in. (Also delete it from the device in its password settings.)
          </p>
          <label style={fieldLabel}>
            Your current password
            <input type="password" value={password} onChange={e => setPassword(e.target.value)} autoComplete="current-password" autoFocus style={input} />
          </label>
          <DialogActions>
            <button type="button" style={buttonStyle()} onClick={back}>
              Back
            </button>
            <button type="submit" style={buttonStyle('danger')} disabled={busy || !password}>
              {busy ? 'Removing…' : 'Remove passkey'}
            </button>
          </DialogActions>
        </form>
      )}
    </Dialog>
  );
};
