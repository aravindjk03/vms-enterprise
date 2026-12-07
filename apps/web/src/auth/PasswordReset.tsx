/**
 * Forgotten password: ask for a link by e-mail (ForgotPasswordView, from the sign-in page), then choose a
 * new password from the link (ResetPasswordView, public page #/reset-password/<token>).
 */
import React, { useMemo, useState } from 'react';
import { colors } from '@vms/ui/tokens';
import { ApiError, publicPost } from '../api/client.js';
import { AuthLayout, ErrorBox, Heading, PasswordInput, PolicyChecklist, PrimaryButton, TextInput, passwordChecks } from './AuthViews.js';

const linkButton: React.CSSProperties = { border: 'none', background: 'none', padding: 0, fontSize: '14px', color: colors.primary[700], cursor: 'pointer', fontWeight: 600 };

export const ForgotPasswordView: React.FC<{ tenantCode: string; onBack: () => void }> = ({ tenantCode: initialTenant, onBack }) => {
  const [tenantCode, setTenantCode] = useState(initialTenant);
  const [identifier, setIdentifier] = useState('');
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await publicPost<{ message: string }>('/api/v1/auth/password-reset', { tenantCode: tenantCode.trim(), identifier: identifier.trim() });
      setSent(r.message);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'The server could not be reached. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthLayout>
      <Heading title="Forgot your password?" text="Enter your organization code and your username or e-mail address. We will e-mail you a link to choose a new password." />
      {sent ? (
        <div style={{ display: 'grid', gap: '16px' }}>
          <ErrorBox tone="info">{sent}</ErrorBox>
          <p style={{ margin: 0, fontSize: '14px', color: colors.slate[600] }}>No e-mail after a few minutes? Check the spam folder, or ask your administrator for a temporary password.</p>
          <button type="button" style={linkButton} onClick={onBack}>
            ← Back to sign in
          </button>
        </div>
      ) : (
        <form onSubmit={submit} style={{ display: 'grid', gap: '16px' }}>
          {error && <ErrorBox>{error}</ErrorBox>}
          <TextInput id="reset-tenant" label="Organization code" value={tenantCode} onChange={e => setTenantCode(e.target.value)} autoComplete="organization" required autoFocus={!tenantCode} />
          <TextInput id="reset-identifier" label="Username or e-mail" value={identifier} onChange={e => setIdentifier(e.target.value)} autoComplete="username" required autoFocus={!!tenantCode} />
          <PrimaryButton busy={busy} disabled={tenantCode.trim().length < 2 || identifier.trim().length < 2}>
            {busy ? 'Sending…' : 'Send me a link'}
          </PrimaryButton>
          <button type="button" style={linkButton} onClick={onBack}>
            ← Back to sign in
          </button>
        </form>
      )}
    </AuthLayout>
  );
};

export const ResetPasswordView: React.FC<{ token: string }> = ({ token }) => {
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const allOk = useMemo(() => passwordChecks(next).every(c => c.ok), [next]);
  const mismatch = confirm.length > 0 && confirm !== next;

  const toSignIn = () => {
    window.location.hash = '#/';
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!allOk || next !== confirm) return;
    setBusy(true);
    setError(null);
    try {
      const r = await publicPost<{ message: string }>('/api/v1/auth/password-reset/confirm', { token, newPassword: next });
      setDone(r.message);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'The server could not be reached. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthLayout>
      <Heading title="Choose a new password" text="The link works once and for 30 minutes. Everyone signed in with your old password will be signed out." />
      {done ? (
        <div style={{ display: 'grid', gap: '16px' }}>
          <ErrorBox tone="info">{done}</ErrorBox>
          <button type="button" onClick={toSignIn} style={{ height: '44px', border: 'none', borderRadius: '10px', background: colors.primary[600], color: '#fff', fontSize: '15px', fontWeight: 700, cursor: 'pointer' }}>
            Go to sign in
          </button>
        </div>
      ) : (
        <form onSubmit={submit} style={{ display: 'grid', gap: '16px' }}>
          {error && <ErrorBox>{error}</ErrorBox>}
          <PasswordInput id="reset-new" label="New password" value={next} onChange={setNext} autoComplete="new-password" autoFocus />
          <PolicyChecklist password={next} />
          <div>
            <PasswordInput id="reset-confirm" label="Confirm new password" value={confirm} onChange={setConfirm} autoComplete="new-password" />
            {mismatch && <div style={{ marginTop: '6px', fontSize: '13px', color: colors.status.danger.fg }}>The passwords do not match.</div>}
          </div>
          <PrimaryButton busy={busy} disabled={!allOk || next !== confirm}>
            {busy ? 'Saving…' : 'Save new password'}
          </PrimaryButton>
          <button type="button" style={linkButton} onClick={toSignIn}>
            ← Back to sign in
          </button>
        </form>
      )}
    </AuthLayout>
  );
};
