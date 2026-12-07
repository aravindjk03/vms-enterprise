/**
 * Public check of a stamped material gate document (no sign-in): open by scanning the QR code on the
 * document (#/verify/<code>) or type the code. The server says whether the record is genuine (content
 * unchanged, signature valid, chain intact) and shows what the genuine document says, so a doctored copy
 * shows a difference. A PDF file can also be checked: its SHA-256 is computed here in the browser and only
 * the fingerprint is sent.
 */
import React, { useEffect, useState } from 'react';
import { FileSearch, ShieldAlert, ShieldCheck } from 'lucide-react';

interface PublicEntry {
  genuine: boolean;
  checks: { content: boolean; signature: 'valid' | 'invalid' | 'unknown-key'; chain: boolean };
  organization: string;
  site: string;
  reference: string;
  direction: 'INWARD' | 'OUTWARD';
  decision: 'APPROVED' | 'REJECTED' | 'WAITLIST';
  reason: string | null;
  supplierName: string;
  poNumber: string | null;
  invoiceNumber: string | null;
  vehicleRegistration: string | null;
  decidedByName: string;
  decidedAt: string;
  recordFingerprint: string;
  documentSha256: string | null;
  laterDecision: { decision: string; at: string } | null;
}

const COLOR = { APPROVED: '#15803d', REJECTED: '#dc2626', WAITLIST: '#d97706' } as const;
const cleanCode = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(path, { credentials: 'omit' });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error?.message ?? 'The check could not be done. Try again.');
  return body as T;
}

export const VerifyDocumentView: React.FC<{ initialCode: string }> = ({ initialCode }) => {
  const [code, setCode] = useState(cleanCode(initialCode));
  const [entry, setEntry] = useState<PublicEntry | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [fileResult, setFileResult] = useState<{ name: string; matches: boolean; entry?: PublicEntry } | null>(null);

  const check = async (c: string) => {
    if (c.length !== 12) return;
    setBusy(true);
    setError(null);
    setEntry(null);
    try {
      setEntry(await getJson<PublicEntry>(`/api/v1/public/material/verify/${c}`));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    void check(cleanCode(initialCode));
  }, [initialCode]);

  const checkFile = async (file: File | undefined) => {
    if (!file) return;
    setFileResult(null);
    setError(null);
    try {
      if (!crypto?.subtle) throw new Error('This browser cannot check files here. Use the code printed on the document instead.');
      const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
      const hex = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
      const r = await getJson<{ matches: boolean; entry?: PublicEntry }>(`/api/v1/public/material/document/${hex}`);
      setFileResult({ name: file.name, ...r });
      if (r.entry) setEntry(r.entry);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const e = entry;
  return (
    <main style={{ minHeight: '100vh', background: '#f1f5f9', padding: '24px 16px', fontFamily: 'Inter, system-ui, sans-serif', color: '#0f172a' }}>
      <div style={{ maxWidth: '640px', margin: '0 auto' }}>
        <h1 style={{ fontSize: '26px', margin: '0 0 4px' }}>Check a material gate document</h1>
        <p style={{ margin: '0 0 18px', color: '#475569', fontSize: '16px' }}>Enter the verification code printed under the QR code, or choose the PDF file.</p>
        <form
          onSubmit={ev => {
            ev.preventDefault();
            void check(code);
          }}
          style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '12px' }}
        >
          <input
            value={code.replace(/(.{4})(?=.)/g, '$1-')}
            onChange={ev => setCode(cleanCode(ev.target.value))}
            placeholder="XXXX-XXXX-XXXX"
            aria-label="Verification code"
            style={{ flex: '1 1 220px', minHeight: '52px', fontSize: '22px', letterSpacing: '0.08em', fontFamily: 'JetBrains Mono, monospace', padding: '8px 14px', borderRadius: '10px', border: '1.5px solid #94a3b8' }}
          />
          <button type="submit" disabled={code.length !== 12 || busy} style={{ minHeight: '52px', padding: '0 22px', fontSize: '18px', fontWeight: 700, borderRadius: '10px', border: 'none', background: code.length === 12 ? '#1d4ed8' : '#94a3b8', color: '#fff', cursor: 'pointer' }}>
            {busy ? 'Checking…' : 'Check'}
          </button>
        </form>
        <label style={{ display: 'inline-flex', gap: '8px', alignItems: 'center', fontSize: '15px', cursor: 'pointer', padding: '10px 14px', borderRadius: '10px', border: '1.5px solid #cbd5e1', background: '#fff' }}>
          <FileSearch size={18} /> Check a PDF file
          <input type="file" accept="application/pdf" style={{ display: 'none' }} onChange={ev => void checkFile(ev.target.files?.[0])} />
        </label>

        {fileResult && (
          <div
            role="status"
            style={{ marginTop: '16px', padding: '14px', borderRadius: '12px', fontSize: '16px', fontWeight: 600, background: fileResult.matches ? '#f0fdf4' : '#fef2f2', border: `1.5px solid ${fileResult.matches ? '#86efac' : '#fca5a5'}`, color: fileResult.matches ? '#14532d' : '#7f1d1d' }}
          >
            {fileResult.matches
              ? `“${fileResult.name}” is exactly the document that was issued.`
              : `“${fileResult.name}” is NOT an original document. It was changed after it was issued, or it was never issued. Check its code above to see what the genuine record says.`}
          </div>
        )}
        {error && (
          <div role="alert" style={{ marginTop: '16px', padding: '14px', borderRadius: '12px', background: '#fef2f2', border: '1.5px solid #fca5a5', color: '#7f1d1d', fontSize: '16px' }}>
            {error}
          </div>
        )}
        {e && (
          <section style={{ marginTop: '16px', background: '#fff', borderRadius: '14px', border: '1px solid #e2e8f0', overflow: 'hidden' }}>
            <div style={{ display: 'flex', gap: '12px', alignItems: 'center', padding: '16px', background: e.genuine ? '#f0fdf4' : '#fef2f2', color: e.genuine ? '#14532d' : '#7f1d1d' }}>
              {e.genuine ? <ShieldCheck size={36} /> : <ShieldAlert size={36} />}
              <div>
                <strong style={{ fontSize: '19px' }}>{e.genuine ? 'Genuine record' : 'This record does NOT pass the check'}</strong>
                <div style={{ fontSize: '13px' }}>
                  Content {e.checks.content ? 'unchanged' : 'changed'} · signature {e.checks.signature === 'valid' ? 'valid' : 'not valid'} · record chain {e.checks.chain ? 'intact' : 'broken'}
                </div>
              </div>
            </div>
            <div style={{ padding: '16px' }}>
              <div style={{ fontSize: '30px', fontWeight: 800, color: COLOR[e.decision], letterSpacing: '0.04em' }}>{e.decision}</div>
              {e.laterDecision && (
                <p style={{ margin: '4px 0 10px', fontSize: '15px', fontWeight: 600 }}>
                  This waitlist was later decided: {e.laterDecision.decision} on {new Date(e.laterDecision.at).toLocaleString()}.
                </p>
              )}
              <dl style={{ display: 'grid', gridTemplateColumns: 'max-content 1fr', gap: '6px 14px', margin: '10px 0 0', fontSize: '15px' }}>
                {(
                  [
                    ['Company', `${e.organization} – ${e.site}`],
                    ['Reference', e.reference],
                    ['Direction', e.direction === 'INWARD' ? 'Coming in' : 'Going out'],
                    ['Supplier', e.supplierName],
                    ['PO', e.poNumber],
                    ['Invoice', e.invoiceNumber],
                    ['Vehicle', e.vehicleRegistration],
                    ['Reason', e.reason],
                    ['Decided by', e.decidedByName],
                    ['When', new Date(e.decidedAt).toLocaleString()],
                    ['Fingerprint', e.recordFingerprint],
                  ] as Array<[string, string | null]>
                )
                  .filter(([, v]) => v)
                  .map(([k, v]) => (
                    <React.Fragment key={k}>
                      <dt style={{ color: '#64748b' }}>{k}</dt>
                      <dd style={{ margin: 0, fontWeight: 600, wordBreak: 'break-word' }}>{v}</dd>
                    </React.Fragment>
                  ))}
              </dl>
              <p style={{ fontSize: '13px', color: '#64748b', marginBottom: 0 }}>Compare these details with the paper or PDF you have. If anything differs, the copy has been altered.</p>
            </div>
          </section>
        )}
        <p style={{ marginTop: '24px', fontSize: '13px' }}>
          <a href="#/" style={{ color: '#1d4ed8' }}>
            Go to sign-in
          </a>
        </p>
      </div>
    </main>
  );
};
