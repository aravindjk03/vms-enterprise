/**
 * Material gate: the guard's screen for trucks and deliveries.
 *
 * One page, top to bottom, in plain words: pick the expected truck (or start a new one), check the papers
 * (the server checks the PO and invoice as you type), tick the checklist the administrator set, optionally
 * take a photo, then press APPROVE, WAITLIST or REJECT. The server decides whether APPROVE is allowed (every
 * required checklist item Yes, PO open, invoice not used before, amount within the PO) and issues the
 * stamped, signed soft copy. Trucks on the waitlist and returnable material due back have their own lists.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Camera, Check, CircleAlert, Clock, DoorOpen, FileText, PackageCheck, Plus, RotateCcw, Truck, X } from 'lucide-react';
import { ApiError, apiRequest, newIdempotencyKey, type SessionUser } from '../../../api/client.js';
import { describeError, useApi, useDebounced } from '../LiveViews.js';
import { SuggestInput } from '../common/SuggestInput.js';
import {
  DECISION_STYLE,
  StampBadge,
  openDocument,
  shrinkPhoto,
  todayLocal,
  waitedFor,
  type Answer,
  type Decision,
  type ExpectedDelivery,
  type MaterialEntry,
  type MaterialEntryDetail,
  type MaterialSetup,
  type PaperCheck,
} from './shared.js';

interface Gate {
  gateId: string;
  siteId: string;
  name: string;
  isActive: boolean;
}

const INK = '#0f172a';
const MUTED = '#475569';
const LINE = '#e2e8f0';
const BLUE = '#1d4ed8';

const gateKey = (userId: string) => `vms.material.gate.${userId}`;

const bigButton = (bg: string, disabled = false): React.CSSProperties => ({
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: '10px',
  minHeight: '64px',
  padding: '12px 18px',
  borderRadius: '14px',
  border: 'none',
  background: disabled ? '#cbd5e1' : bg,
  color: '#fff',
  fontSize: '20px',
  fontWeight: 800,
  cursor: disabled ? 'not-allowed' : 'pointer',
  width: '100%',
});
const plainButton: React.CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: '8px',
  minHeight: '48px',
  padding: '10px 16px',
  borderRadius: '12px',
  border: `1.5px solid ${LINE}`,
  background: '#fff',
  color: INK,
  fontSize: '17px',
  fontWeight: 600,
  cursor: 'pointer',
};
const input: React.CSSProperties = {
  width: '100%',
  boxSizing: 'border-box',
  minHeight: '52px',
  padding: '10px 14px',
  fontSize: '18px',
  border: `1.5px solid #94a3b8`,
  borderRadius: '10px',
  color: INK,
  background: '#fff',
};
const panel: React.CSSProperties = { background: '#fff', border: `1px solid ${LINE}`, borderRadius: '16px', padding: '18px', marginBottom: '16px' };
const h2: React.CSSProperties = { fontSize: '20px', fontWeight: 800, margin: '0 0 12px', color: INK, display: 'flex', alignItems: 'center', gap: '10px' };
const stepNo = (n: number) => (
  <span style={{ display: 'inline-grid', placeItems: 'center', width: '30px', height: '30px', borderRadius: '50%', background: INK, color: '#fff', fontSize: '16px' }}>{n}</span>
);

const Label: React.FC<{ text: string; required?: boolean; children: React.ReactNode; hint?: string }> = ({ text, required, children, hint }) => (
  <label style={{ display: 'block' }}>
    <span style={{ display: 'block', fontSize: '15px', fontWeight: 700, color: INK, marginBottom: '6px' }}>
      {text} {required && <span style={{ color: '#dc2626' }}>*</span>}
    </span>
    {children}
    {hint && <span style={{ display: 'block', fontSize: '13px', color: MUTED, marginTop: '4px' }}>{hint}</span>}
  </label>
);

interface Form {
  expectedId: string | null;
  direction: 'INWARD' | 'OUTWARD';
  supplierName: string;
  poNumber: string;
  invoiceNumber: string;
  invoiceAmount: string;
  invoiceDate: string;
  challanNumber: string;
  vehicleRegistration: string;
  driverName: string;
  itemsDescription: string;
  isReturnable: boolean;
  returnDueDate: string;
}

const emptyForm = (): Form => ({
  expectedId: null,
  direction: 'INWARD',
  supplierName: '',
  poNumber: '',
  invoiceNumber: '',
  invoiceAmount: '',
  invoiceDate: '',
  challanNumber: '',
  vehicleRegistration: '',
  driverName: '',
  itemsDescription: '',
  isReturnable: false,
  returnDueDate: '',
});

const fromExpected = (x: ExpectedDelivery): Form => ({
  ...emptyForm(),
  expectedId: x.id,
  direction: x.direction,
  supplierName: x.supplierName,
  poNumber: x.poNumber ?? '',
  invoiceNumber: x.invoiceNumber ?? '',
  vehicleRegistration: x.vehicleRegistration ?? '',
  itemsDescription: x.itemsDescription,
  isReturnable: x.isReturnable,
  returnDueDate: x.returnDueDate ?? '',
});

type Screen = { kind: 'home' } | { kind: 'form'; form: Form } | { kind: 'decide'; entryId: string } | { kind: 'done'; entry: MaterialEntry };

export const MaterialGateView: React.FC<{ user: SessionUser }> = ({ user }) => {
  const gates = useApi<{ items: Gate[] }>('/api/v1/gates');
  const sites = useApi<{ items: Array<{ siteId: string; name: string }> }>('/api/v1/sites');
  const siteName = (id: string) => sites.data?.items.find(x => x.siteId === id)?.name;
  const activeGates = useMemo(() => (gates.data?.items ?? []).filter(g => g.isActive && (user.siteIds.length === 0 || user.siteIds.includes(g.siteId))), [gates.data, user.siteIds]);
  const [gateId, setGateId] = useState<string | null>(() => {
    try {
      return localStorage.getItem(gateKey(user.userId));
    } catch {
      return null;
    }
  });
  const [choosingGate, setChoosingGate] = useState(false);
  useEffect(() => {
    if (!gates.data) return;
    if (gateId && activeGates.some(g => g.gateId === gateId)) return;
    const pick = activeGates.length === 1 ? activeGates[0] : null;
    setGateId(pick?.gateId ?? null);
    if (!pick) setChoosingGate(activeGates.length > 0);
  }, [gates.data, activeGates, gateId]);
  const chooseGate = (id: string) => {
    setGateId(id);
    setChoosingGate(false);
    try {
      localStorage.setItem(gateKey(user.userId), id);
    } catch {
      /* private mode */
    }
  };
  const gate = activeGates.find(g => g.gateId === gateId) ?? null;
  const [screen, setScreen] = useState<Screen>({ kind: 'home' });

  if (gates.data && activeGates.length === 0) {
    return <Shell><Big tone="red" title="No gate for your site" lines={['Ask your supervisor to set up a gate for your site.']} /></Shell>;
  }
  if (!gate || choosingGate) {
    return (
      <Shell>
        <h1 style={{ fontSize: '28px', margin: '0 0 6px', color: INK }}>Where are you working?</h1>
        <p style={{ fontSize: '18px', margin: '0 0 20px', color: MUTED }}>Tap your gate.</p>
        {!gates.data && <p style={{ fontSize: '18px', color: MUTED }}>Loading…</p>}
        <div style={{ display: 'grid', gap: '12px', gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))' }}>
          {activeGates.map(g => (
            <button key={g.gateId} type="button" onClick={() => chooseGate(g.gateId)} style={{ ...plainButton, minHeight: '80px', justifyContent: 'flex-start', fontSize: '19px' }}>
              <DoorOpen size={30} color={BLUE} />
              <span style={{ display: 'grid', textAlign: 'left' }}>
                {g.name}
                {new Set(activeGates.map(x => x.siteId)).size > 1 && siteName(g.siteId) && <span style={{ fontSize: '14px', color: MUTED, fontWeight: 400 }}>{siteName(g.siteId)}</span>}
              </span>
            </button>
          ))}
        </div>
      </Shell>
    );
  }

  return (
    <Shell>
      {screen.kind === 'home' && <Home user={user} gate={gate} onChangeGate={() => setChoosingGate(true)} onStart={form => setScreen({ kind: 'form', form })} onDecide={entryId => setScreen({ kind: 'decide', entryId })} />}
      {screen.kind === 'form' && <EntryForm gate={gate} initial={screen.form} onCancel={() => setScreen({ kind: 'home' })} onDone={entry => setScreen({ kind: 'done', entry })} />}
      {screen.kind === 'decide' && <DecideWaitlist entryId={screen.entryId} onCancel={() => setScreen({ kind: 'home' })} onDone={entry => setScreen({ kind: 'done', entry })} />}
      {screen.kind === 'done' && <Done entry={screen.entry} onNext={() => setScreen({ kind: 'home' })} />}
    </Shell>
  );
};

const Shell: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div style={{ maxWidth: '900px', margin: '0 auto', padding: '8px 4px 40px', color: INK }}>{children}</div>
);

const Big: React.FC<{ tone: 'red' | 'green'; title: string; lines: string[] }> = ({ tone, title, lines }) => (
  <div style={{ textAlign: 'center', padding: '40px 20px', borderRadius: '20px', background: tone === 'red' ? '#fef2f2' : '#f0fdf4', border: `2px solid ${tone === 'red' ? '#fca5a5' : '#86efac'}` }}>
    <CircleAlert size={56} color={tone === 'red' ? '#dc2626' : '#15803d'} />
    <h1 style={{ fontSize: '28px', margin: '10px 0' }}>{title}</h1>
    {lines.map(l => (
      <p key={l} style={{ fontSize: '18px', margin: '4px 0' }}>{l}</p>
    ))}
  </div>
);

// ---------------------------------------------------------------------------------------------------------
// Home: expected trucks, waitlist, returnables
// ---------------------------------------------------------------------------------------------------------

const Home: React.FC<{ user: SessionUser; gate: Gate; onChangeGate: () => void; onStart: (f: Form) => void; onDecide: (entryId: string) => void }> = ({ user, gate, onChangeGate, onStart, onDecide }) => {
  const [tab, setTab] = useState<'expected' | 'waiting' | 'returnables'>('expected');
  const expected = useApi<{ items: ExpectedDelivery[] }>(`/api/v1/material/expected?siteId=${gate.siteId}`);
  const waiting = useApi<{ items: MaterialEntry[]; total: number }>(`/api/v1/material/entries?siteId=${gate.siteId}&view=waitlist&limit=100`);
  const returnables = useApi<{ items: MaterialEntry[]; total: number }>(`/api/v1/material/entries?siteId=${gate.siteId}&view=returnables&limit=100`);
  const reloadAll = useCallback(() => {
    void expected.reload();
    void waiting.reload();
    void returnables.reload();
  }, [expected, waiting, returnables]);
  useEffect(() => {
    const t = setInterval(() => document.visibilityState === 'visible' && reloadAll(), 30_000);
    return () => clearInterval(t);
  }, [reloadAll]);
  const today = todayLocal();
  const overdue = (returnables.data?.items ?? []).filter(r => r.returnDueDate && r.returnDueDate < today).length;
  const canDecide = user.permissions.includes('material.gate_entry') || user.permissions.includes('material.approve');
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  const markReturned = async (e: MaterialEntry) => {
    setBusy(e.id);
    setMsg(null);
    try {
      await apiRequest(`/api/v1/material/entries/${e.id}/returned`, { method: 'POST', body: { note: `Came back through ${gate.name}` } });
      setMsg(`${e.supplierName}: return recorded.`);
      void returnables.reload();
    } catch (err) {
      setMsg(describeError(err));
    } finally {
      setBusy(null);
    }
  };

  const tabs: Array<[typeof tab, string, number, string?]> = [
    ['expected', 'Expected today', expected.data?.items.length ?? 0],
    ['waiting', 'Waiting outside', waiting.data?.total ?? 0, (waiting.data?.total ?? 0) > 0 ? '#d97706' : undefined],
    ['returnables', 'Must come back', returnables.data?.total ?? 0, overdue > 0 ? '#dc2626' : undefined],
  ];

  return (
    <>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap', marginBottom: '14px' }}>
        <div>
          <h1 style={{ fontSize: '26px', margin: 0 }}>Material gate</h1>
          <div style={{ fontSize: '16px', color: MUTED }}>{gate.name}</div>
        </div>
        <button type="button" style={plainButton} onClick={onChangeGate}>
          <DoorOpen size={20} /> Change gate
        </button>
      </div>
      <button type="button" style={{ ...bigButton(BLUE), marginBottom: '18px' }} onClick={() => onStart(emptyForm())}>
        <Plus size={26} /> New truck (not on the list)
      </button>
      <div role="tablist" style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: '8px', marginBottom: '14px' }}>
        {tabs.map(([id, label, count, alert]) => (
          <button
            key={id}
            role="tab"
            aria-selected={tab === id}
            type="button"
            onClick={() => setTab(id)}
            style={{
              ...plainButton,
              flexDirection: 'column',
              gap: '2px',
              minHeight: '76px',
              justifyContent: 'center',
              borderColor: tab === id ? INK : LINE,
              borderWidth: tab === id ? '2.5px' : '1.5px',
              fontSize: '15px',
            }}
          >
            <span style={{ fontSize: '28px', fontWeight: 800, color: alert ?? INK }}>{count}</span>
            {label}
          </button>
        ))}
      </div>
      {msg && <div style={{ ...panel, background: '#f8fafc', fontSize: '17px' }}>{msg}</div>}

      {tab === 'expected' && (
        <List empty="No trucks announced for today. Use “New truck” when one arrives." loading={!expected.data} error={expected.error}>
          {(expected.data?.items ?? []).map(x => (
            <button key={x.id} type="button" onClick={() => onStart(fromExpected(x))} style={card}>
              <Truck size={34} color={BLUE} />
              <span style={{ flex: 1, textAlign: 'left' }}>
                <strong style={{ fontSize: '19px', display: 'block' }}>{x.supplierName}</strong>
                <span style={{ fontSize: '15px', color: MUTED }}>
                  {[x.vehicleRegistration, x.poNumber && `PO ${x.poNumber}`, x.expectedDate !== todayLocal() && `due ${x.expectedDate}`].filter(Boolean).join(' · ')}
                </span>
                <span style={{ display: 'block', fontSize: '15px', color: INK }}>{x.itemsDescription}</span>
              </span>
              <span style={{ fontSize: '16px', fontWeight: 800, color: BLUE }}>CHECK ›</span>
            </button>
          ))}
        </List>
      )}

      {tab === 'waiting' && (
        <List empty="Nobody is waiting." loading={!waiting.data} error={waiting.error}>
          {(waiting.data?.items ?? []).map(e => (
            <button key={e.id} type="button" disabled={!canDecide} onClick={() => onDecide(e.id)} style={card}>
              <Clock size={34} color="#d97706" />
              <span style={{ flex: 1, textAlign: 'left' }}>
                <strong style={{ fontSize: '19px', display: 'block' }}>{e.supplierName}</strong>
                <span style={{ fontSize: '15px', color: MUTED }}>{[e.vehicleRegistration, `waiting ${waitedFor(e.decidedAt)}`].filter(Boolean).join(' · ')}</span>
                <span style={{ display: 'block', fontSize: '15px', color: '#78350f' }}>Why: {e.reason}</span>
              </span>
              {canDecide && <span style={{ fontSize: '16px', fontWeight: 800, color: '#d97706' }}>DECIDE ›</span>}
            </button>
          ))}
        </List>
      )}

      {tab === 'returnables' && (
        <List empty="No returnable material is out." loading={!returnables.data} error={returnables.error}>
          {(returnables.data?.items ?? []).map(e => {
            const late = !!e.returnDueDate && e.returnDueDate < today;
            return (
              <div key={e.id} style={{ ...card, cursor: 'default' }}>
                <RotateCcw size={32} color={late ? '#dc2626' : MUTED} />
                <span style={{ flex: 1 }}>
                  <strong style={{ fontSize: '18px', display: 'block' }}>{e.itemsDescription}</strong>
                  <span style={{ fontSize: '15px', color: MUTED }}>
                    {e.supplierName} · {e.direction === 'OUTWARD' ? 'went out' : 'came in'} {new Date(e.decidedAt).toLocaleDateString()}
                  </span>
                  <span style={{ display: 'block', fontSize: '15px', fontWeight: 700, color: late ? '#dc2626' : INK }}>
                    {late ? `LATE: was due ${e.returnDueDate}` : `Due back ${e.returnDueDate}`}
                  </span>
                </span>
                {canDecide && (
                  <button type="button" disabled={busy === e.id} onClick={() => void markReturned(e)} style={{ ...plainButton, borderColor: '#15803d', color: '#15803d' }}>
                    <Check size={20} /> Came back
                  </button>
                )}
              </div>
            );
          })}
        </List>
      )}
    </>
  );
};

const card: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: '14px',
  width: '100%',
  padding: '14px 16px',
  borderRadius: '14px',
  border: `1.5px solid ${LINE}`,
  background: '#fff',
  cursor: 'pointer',
  color: INK,
  marginBottom: '10px',
};

const List: React.FC<{ children: React.ReactNode; empty: string; loading: boolean; error: string | null }> = ({ children, empty, loading, error }) => {
  const items = React.Children.toArray(children);
  if (error) return <p style={{ fontSize: '17px', color: '#b91c1c' }}>{error}</p>;
  if (loading) return <p style={{ fontSize: '17px', color: MUTED }}>Loading…</p>;
  if (!items.length) return <p style={{ fontSize: '17px', color: MUTED, padding: '20px 4px' }}>{empty}</p>;
  return <div>{items}</div>;
};

// ---------------------------------------------------------------------------------------------------------
// The entry form
// ---------------------------------------------------------------------------------------------------------

const EntryForm: React.FC<{ gate: Gate; initial: Form; onCancel: () => void; onDone: (e: MaterialEntry) => void }> = ({ gate, initial, onCancel, onDone }) => {
  const setup = useApi<MaterialSetup>(`/api/v1/material/setup?siteId=${gate.siteId}`);
  const [f, setF] = useState<Form>(initial);
  const set = <K extends keyof Form>(k: K, v: Form[K]) => setF(prev => ({ ...prev, [k]: v }));
  const [answers, setAnswers] = useState<Record<string, Answer>>({});
  const [photo, setPhoto] = useState<string | null>(null);
  const [decision, setDecision] = useState<Decision | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const idem = useRef(newIdempotencyKey());
  const top = useRef<HTMLDivElement>(null);

  // Live paper check, as the guard types.
  const checkKey = useDebounced(JSON.stringify([f.direction, f.supplierName, f.poNumber, f.invoiceNumber, f.challanNumber, f.invoiceAmount]), 600);
  const [check, setCheck] = useState<PaperCheck | null>(null);
  useEffect(() => {
    const [direction, supplierName, poNumber, invoiceNumber, challanNumber, invoiceAmount] = JSON.parse(checkKey) as string[];
    if (!poNumber && !invoiceNumber && !challanNumber) {
      setCheck(null);
      return;
    }
    const q = new URLSearchParams({ direction, supplierName });
    if (poNumber) q.set('poNumber', poNumber);
    if (invoiceNumber) q.set('invoiceNumber', invoiceNumber);
    if (challanNumber) q.set('challanNumber', challanNumber);
    if (invoiceAmount && !Number.isNaN(Number(invoiceAmount))) q.set('invoiceAmount', invoiceAmount);
    let live = true;
    apiRequest<PaperCheck>(`/api/v1/material/check-papers?${q}`)
      .then(r => live && setCheck(r))
      .catch(() => live && setCheck(null));
    return () => {
      live = false;
    };
  }, [checkKey]);

  const items = setup.data?.checklist?.items ?? [];
  const failedRequired = items.filter(i => i.required && answers[i.id] !== 'YES');
  const unanswered = items.filter(i => !answers[i.id]);
  const papersMissing = f.direction === 'INWARD' && !f.poNumber && !f.invoiceNumber && !f.challanNumber;
  const approveBlocks = [
    ...(papersMissing ? ['No PO, invoice or challan entered.'] : []),
    ...(check?.problems ?? []),
    ...failedRequired.filter(i => answers[i.id] === 'NO').map(i => `Checklist: “${i.text}” is No.`),
  ];
  const basicsMissing = !f.supplierName.trim() || !f.itemsDescription.trim() || (f.isReturnable && !f.returnDueDate);

  const submit = async () => {
    if (!setup.data?.checklist || !decision) return;
    setBusy(true);
    setError(null);
    try {
      const entry = await apiRequest<MaterialEntry>('/api/v1/material/entries', {
        method: 'POST',
        idempotencyKey: idem.current,
        body: {
          siteId: gate.siteId,
          gateId: gate.gateId,
          expectedId: f.expectedId,
          direction: f.direction,
          supplierName: f.supplierName.trim(),
          poNumber: f.poNumber.trim() || null,
          invoiceNumber: f.invoiceNumber.trim() || null,
          invoiceAmount: f.invoiceAmount ? Number(f.invoiceAmount) : null,
          invoiceDate: f.invoiceDate || null,
          challanNumber: f.challanNumber.trim() || null,
          vehicleRegistration: f.vehicleRegistration.trim() || null,
          driverName: f.driverName.trim() || null,
          itemsDescription: f.itemsDescription.trim(),
          isReturnable: f.isReturnable,
          returnDueDate: f.isReturnable ? f.returnDueDate : null,
          checklistId: setup.data.checklist.id,
          answers,
          decision,
          reason: decision === 'APPROVED' ? null : reason.trim(),
          photo,
        },
      });
      onDone(entry);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'CHECKLIST_CHANGED') {
        await setup.reload();
        setAnswers({});
      }
      setError(describeError(err));
      idem.current = newIdempotencyKey();
      top.current?.scrollIntoView({ behavior: 'smooth' });
    } finally {
      setBusy(false);
    }
  };

  const onPhoto = async (file: File | undefined) => {
    if (!file) return;
    try {
      setPhoto(await shrinkPhoto(file));
    } catch (err) {
      setError(err instanceof Error && !(err instanceof ApiError) ? err.message : describeError(err));
    }
  };

  return (
    <div ref={top}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '12px', marginBottom: '14px' }}>
        <button type="button" onClick={onCancel} style={plainButton} aria-label="Back to the list">
          <ArrowLeft size={20} /> Back
        </button>
        <h1 style={{ fontSize: '24px', margin: 0 }}>{f.expectedId ? 'Check expected truck' : 'New truck'}</h1>
      </div>
      {error && (
        <div role="alert" style={{ ...panel, background: '#fef2f2', borderColor: '#fca5a5', color: '#7f1d1d', fontSize: '17px', fontWeight: 600 }}>
          {error}
        </div>
      )}

      <section style={panel}>
        <h2 style={h2}>{stepNo(1)} Papers</h2>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '8px', marginBottom: '14px' }}>
          {(['INWARD', 'OUTWARD'] as const).map(d => (
            <button
              key={d}
              type="button"
              aria-pressed={f.direction === d}
              onClick={() => set('direction', d)}
              style={{ ...plainButton, justifyContent: 'center', borderColor: f.direction === d ? BLUE : LINE, borderWidth: f.direction === d ? '2.5px' : '1.5px', background: f.direction === d ? '#eff6ff' : '#fff' }}
            >
              {d === 'INWARD' ? 'Coming in' : 'Going out'}
            </button>
          ))}
        </div>
        <div style={{ display: 'grid', gap: '14px', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))' }}>
          <Label text="Supplier / company" required>
            <SuggestInput source="suppliers" style={input} value={f.supplierName} onChange={v => set('supplierName', v)} />
          </Label>
          <Label text="Vehicle number">
            <SuggestInput source="vehicles" uppercase style={input} value={f.vehicleRegistration} onChange={v => set('vehicleRegistration', v)} />
          </Label>
          <Label text="PO number" hint="Printed on the invoice as “PO” or “Order no.”">
            <SuggestInput source="po-numbers" style={input} value={f.poNumber} onChange={v => set('poNumber', v)} />
          </Label>
          <Label text="Invoice number">
            <input style={input} value={f.invoiceNumber} onChange={e => set('invoiceNumber', e.target.value)} autoComplete="off" />
          </Label>
          <Label text="Invoice amount" hint="Total on the invoice">
            <input style={input} inputMode="decimal" value={f.invoiceAmount} onChange={e => set('invoiceAmount', e.target.value.replace(/[^0-9.]/g, ''))} autoComplete="off" />
          </Label>
          <Label text="Invoice date">
            <input style={input} type="date" value={f.invoiceDate} onChange={e => set('invoiceDate', e.target.value)} />
          </Label>
          <Label text="Delivery challan number">
            <input style={input} value={f.challanNumber} onChange={e => set('challanNumber', e.target.value)} autoComplete="off" />
          </Label>
          <Label text="Driver name">
            <input style={input} value={f.driverName} onChange={e => set('driverName', e.target.value)} autoComplete="off" />
          </Label>
        </div>
        <div style={{ marginTop: '14px' }}>
          <Label text="What material?" required>
            <textarea style={{ ...input, minHeight: '72px' }} value={f.itemsDescription} onChange={e => set('itemsDescription', e.target.value)} />
          </Label>
        </div>
        <label style={{ display: 'flex', alignItems: 'center', gap: '12px', marginTop: '14px', fontSize: '17px', fontWeight: 600 }}>
          <input type="checkbox" checked={f.isReturnable} onChange={e => set('isReturnable', e.target.checked)} style={{ width: '26px', height: '26px' }} />
          This material must come back (returnable)
        </label>
        {f.isReturnable && (
          <div style={{ marginTop: '10px', maxWidth: '280px' }}>
            <Label text="Due back on" required>
              <input style={input} type="date" min={todayLocal()} value={f.returnDueDate} onChange={e => set('returnDueDate', e.target.value)} />
            </Label>
          </div>
        )}
      </section>

      {(check || papersMissing) && (
        <section style={{ ...panel, borderColor: approveBlocks.length ? '#fca5a5' : '#86efac' }} aria-live="polite">
          <h2 style={h2}>
            <FileText size={22} /> PO and invoice check
          </h2>
          {papersMissing && <CheckLine tone="bad" text="Enter the PO, invoice or challan number." />}
          {check?.passed.map(t => <CheckLine key={t} tone="ok" text={t} />)}
          {check?.warnings.map(t => <CheckLine key={t} tone="note" text={t} />)}
          {check?.problems.map(t => <CheckLine key={t} tone="bad" text={t} />)}
        </section>
      )}

      <section style={panel}>
        <h2 style={h2}>{stepNo(2)} Checklist</h2>
        {!setup.data && <p style={{ fontSize: '17px', color: MUTED }}>Loading…</p>}
        {setup.data?.checklist && (
          <p style={{ fontSize: '14px', color: MUTED, margin: '-6px 0 12px' }}>
            Set by your administrator (version {setup.data.checklist.version}). Answer every line.
          </p>
        )}
        {items.map(i => (
          <div key={i.id} style={{ display: 'flex', alignItems: 'center', gap: '10px', padding: '10px 0', borderTop: `1px solid ${LINE}`, flexWrap: 'wrap' }}>
            <span style={{ flex: '1 1 260px', fontSize: '18px' }}>
              {i.text} {i.required ? <span style={{ color: '#dc2626', fontWeight: 700 }}>*</span> : <span style={{ color: MUTED, fontSize: '14px' }}>(if it applies)</span>}
            </span>
            <span style={{ display: 'flex', gap: '8px' }}>
              {(['YES', 'NO', ...(i.required ? [] : ['NA'])] as Answer[]).map(a => {
                const on = answers[i.id] === a;
                const color = a === 'YES' ? '#15803d' : a === 'NO' ? '#dc2626' : '#475569';
                return (
                  <button
                    key={a}
                    type="button"
                    aria-pressed={on}
                    onClick={() => setAnswers(prev => ({ ...prev, [i.id]: a }))}
                    style={{ minWidth: '76px', minHeight: '52px', borderRadius: '12px', border: `2px solid ${on ? color : LINE}`, background: on ? color : '#fff', color: on ? '#fff' : color, fontSize: '18px', fontWeight: 800, cursor: 'pointer' }}
                  >
                    {a === 'NA' ? 'N/A' : a === 'YES' ? 'Yes' : 'No'}
                  </button>
                );
              })}
            </span>
          </div>
        ))}
      </section>

      <section style={panel}>
        <h2 style={h2}>{stepNo(3)} Photo of the load (optional)</h2>
        <div style={{ display: 'flex', alignItems: 'center', gap: '14px', flexWrap: 'wrap' }}>
          <label style={{ ...plainButton, cursor: 'pointer' }}>
            <Camera size={22} /> {photo ? 'Take again' : 'Take photo'}
            <input type="file" accept="image/*" capture="environment" style={{ display: 'none' }} onChange={e => void onPhoto(e.target.files?.[0])} />
          </label>
          {photo && (
            <>
              <img src={photo} alt="Load" style={{ maxHeight: '110px', borderRadius: '10px', border: `1px solid ${LINE}` }} />
              <button type="button" style={plainButton} onClick={() => setPhoto(null)}>
                <X size={18} /> Remove
              </button>
            </>
          )}
        </div>
      </section>

      <section style={panel}>
        <h2 style={h2}>{stepNo(4)} Your decision</h2>
        {basicsMissing && <p style={{ fontSize: '16px', color: '#b91c1c', marginTop: 0 }}>Fill in the supplier and the material{f.isReturnable ? ', and the due-back date' : ''} first.</p>}
        {unanswered.length > 0 && <p style={{ fontSize: '16px', color: '#b91c1c', marginTop: 0 }}>Answer every checklist line first ({unanswered.length} left).</p>}
        <div style={{ display: 'grid', gap: '10px', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))' }}>
          {(['APPROVED', 'WAITLIST', 'REJECTED'] as Decision[]).map(d => {
            const s = DECISION_STYLE[d];
            const blocked = d === 'APPROVED' && approveBlocks.length > 0;
            const on = decision === d;
            return (
              <button
                key={d}
                type="button"
                disabled={blocked}
                aria-pressed={on}
                onClick={() => setDecision(d)}
                style={{
                  minHeight: '84px',
                  borderRadius: '14px',
                  border: `3px solid ${blocked ? '#cbd5e1' : s.solid}`,
                  background: on ? s.solid : blocked ? '#f1f5f9' : s.bg,
                  color: on ? '#fff' : blocked ? '#94a3b8' : s.fg,
                  fontSize: '22px',
                  fontWeight: 800,
                  cursor: blocked ? 'not-allowed' : 'pointer',
                }}
              >
                {d === 'APPROVED' ? 'APPROVE' : d === 'WAITLIST' ? 'WAITLIST' : 'REJECT'}
                <span style={{ display: 'block', fontSize: '14px', fontWeight: 600 }}>{s.verb}</span>
              </button>
            );
          })}
        </div>
        {approveBlocks.length > 0 && (
          <div style={{ marginTop: '12px', padding: '12px', borderRadius: '12px', background: '#fef2f2', color: '#7f1d1d', fontSize: '16px' }}>
            <strong>You cannot approve because:</strong>
            <ul style={{ margin: '6px 0 0', paddingLeft: '20px' }}>
              {approveBlocks.map(b => (
                <li key={b}>{b}</li>
              ))}
            </ul>
            Choose WAITLIST (hold outside until fixed) or REJECT (send back).
          </div>
        )}
        {decision && decision !== 'APPROVED' && (
          <div style={{ marginTop: '14px' }}>
            <Label text={decision === 'WAITLIST' ? 'What is missing? (the truck waits until this is fixed)' : 'Why is it rejected?'} required>
              <textarea style={{ ...input, minHeight: '72px' }} value={reason} onChange={e => setReason(e.target.value)} />
            </Label>
          </div>
        )}
        <button
          type="button"
          style={{ ...bigButton(decision ? DECISION_STYLE[decision].solid : INK, !decision || busy || basicsMissing || unanswered.length > 0 || (decision !== 'APPROVED' && reason.trim().length < 3)), marginTop: '16px' }}
          disabled={!decision || busy || basicsMissing || unanswered.length > 0 || (decision !== 'APPROVED' && reason.trim().length < 3)}
          onClick={() => void submit()}
        >
          <PackageCheck size={26} /> {busy ? 'Saving…' : decision ? `Stamp ${DECISION_STYLE[decision].word} and save` : 'Choose a decision'}
        </button>
      </section>
    </div>
  );
};

const CheckLine: React.FC<{ tone: 'ok' | 'note' | 'bad'; text: string }> = ({ tone, text }) => {
  const c = tone === 'ok' ? ['#15803d', 'OK'] : tone === 'note' ? ['#b45309', 'CHECK'] : ['#dc2626', 'STOP'];
  return (
    <div style={{ display: 'flex', gap: '10px', alignItems: 'baseline', fontSize: '17px', padding: '4px 0' }}>
      <span style={{ minWidth: '58px', fontWeight: 800, color: c[0] }}>{c[1]}</span>
      <span>{text}</span>
    </div>
  );
};

// ---------------------------------------------------------------------------------------------------------
// Deciding a waitlisted truck
// ---------------------------------------------------------------------------------------------------------

const DecideWaitlist: React.FC<{ entryId: string; onCancel: () => void; onDone: (e: MaterialEntry) => void }> = ({ entryId, onCancel, onDone }) => {
  const entry = useApi<MaterialEntryDetail>(`/api/v1/material/entries/${entryId}`);
  const [answers, setAnswers] = useState<Record<string, Answer>>({});
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState<Decision | null>(null);
  const [error, setError] = useState<string | null>(null);
  const e = entry.data;
  const items = e?.payload.checklist.items ?? [];
  const current = (id: string, fallback: string) => (answers[id] ?? fallback) as Answer;
  const stillNo = items.filter(i => i.required && current(i.id, i.answer) !== 'YES');

  const decide = async (decision: Decision) => {
    setBusy(decision);
    setError(null);
    try {
      const res = await apiRequest<MaterialEntry>(`/api/v1/material/entries/${entryId}/decide`, {
        method: 'POST',
        body: { decision, reason: reason.trim() || null, answers: Object.keys(answers).length ? answers : undefined },
      });
      onDone(res);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', gap: '12px', marginBottom: '14px' }}>
        <button type="button" onClick={onCancel} style={plainButton}>
          <ArrowLeft size={20} /> Back
        </button>
        <h1 style={{ fontSize: '24px', margin: 0 }}>Waiting truck</h1>
      </div>
      {entry.error && <p style={{ color: '#b91c1c', fontSize: '17px' }}>{entry.error}</p>}
      {!e && !entry.error && <p style={{ fontSize: '17px', color: MUTED }}>Loading…</p>}
      {e && (
        <>
          <section style={{ ...panel, background: '#fffbeb', borderColor: '#fcd34d' }}>
            <div style={{ fontSize: '22px', fontWeight: 800 }}>{e.supplierName}</div>
            <div style={{ fontSize: '16px', color: MUTED }}>
              {[e.vehicleRegistration, e.poNumber && `PO ${e.poNumber}`, e.invoiceNumber && `Invoice ${e.invoiceNumber}`].filter(Boolean).join(' · ')}
            </div>
            <div style={{ fontSize: '17px', marginTop: '6px' }}>{e.itemsDescription}</div>
            <div style={{ fontSize: '17px', marginTop: '10px', color: '#78350f' }}>
              <strong>Waiting {waitedFor(e.decidedAt)} because:</strong> {e.reason}
            </div>
          </section>
          {error && (
            <div role="alert" style={{ ...panel, background: '#fef2f2', borderColor: '#fca5a5', color: '#7f1d1d', fontSize: '17px', fontWeight: 600 }}>
              {error}
            </div>
          )}
          <section style={panel}>
            <h2 style={h2}>Checklist (fix what is now OK)</h2>
            {items.map(i => {
              const a = current(i.id, i.answer);
              return (
                <div key={i.id} style={{ display: 'flex', alignItems: 'center', gap: '10px', padding: '8px 0', borderTop: `1px solid ${LINE}`, flexWrap: 'wrap' }}>
                  <span style={{ flex: '1 1 240px', fontSize: '17px' }}>{i.text}</span>
                  <span style={{ display: 'flex', gap: '8px' }}>
                    {(['YES', 'NO', ...(i.required ? [] : ['NA'])] as Answer[]).map(opt => {
                      const on = a === opt;
                      const color = opt === 'YES' ? '#15803d' : opt === 'NO' ? '#dc2626' : '#475569';
                      return (
                        <button
                          key={opt}
                          type="button"
                          aria-pressed={on}
                          onClick={() => setAnswers(prev => ({ ...prev, [i.id]: opt }))}
                          style={{ minWidth: '70px', minHeight: '48px', borderRadius: '12px', border: `2px solid ${on ? color : LINE}`, background: on ? color : '#fff', color: on ? '#fff' : color, fontSize: '17px', fontWeight: 800, cursor: 'pointer' }}
                        >
                          {opt === 'NA' ? 'N/A' : opt === 'YES' ? 'Yes' : 'No'}
                        </button>
                      );
                    })}
                  </span>
                </div>
              );
            })}
          </section>
          <section style={panel}>
            <Label text="Note (required to reject)">
              <textarea style={{ ...input, minHeight: '64px' }} value={reason} onChange={ev => setReason(ev.target.value)} />
            </Label>
            <div style={{ display: 'grid', gap: '10px', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', marginTop: '14px' }}>
              <button type="button" style={bigButton(DECISION_STYLE.APPROVED.solid, !!busy || stillNo.length > 0)} disabled={!!busy || stillNo.length > 0} onClick={() => void decide('APPROVED')}>
                <Check size={26} /> APPROVE – let in
              </button>
              <button type="button" style={bigButton(DECISION_STYLE.REJECTED.solid, !!busy || reason.trim().length < 3)} disabled={!!busy || reason.trim().length < 3} onClick={() => void decide('REJECTED')}>
                <X size={26} /> REJECT – send back
              </button>
            </div>
            {stillNo.length > 0 && <p style={{ fontSize: '16px', color: '#b91c1c' }}>To approve, every required line must be Yes ({stillNo.length} not yet).</p>}
          </section>
        </>
      )}
    </div>
  );
};

// ---------------------------------------------------------------------------------------------------------
// Done
// ---------------------------------------------------------------------------------------------------------

const Done: React.FC<{ entry: MaterialEntry; onNext: () => void }> = ({ entry, onNext }) => {
  const s = DECISION_STYLE[entry.decision];
  const [error, setError] = useState<string | null>(null);
  return (
    <div style={{ textAlign: 'center', padding: '30px 16px', borderRadius: '20px', background: s.bg, border: `2px solid ${s.border}` }}>
      <StampBadge decision={entry.decision} size="lg" />
      <h1 style={{ fontSize: '28px', margin: '14px 0 4px', color: s.fg }}>
        {entry.decision === 'APPROVED' ? 'Let the truck in.' : entry.decision === 'WAITLIST' ? 'Truck waits outside.' : 'Send the truck back.'}
      </h1>
      <p style={{ fontSize: '18px', margin: '4px 0' }}>
        {entry.supplierName} {entry.vehicleRegistration ? `· ${entry.vehicleRegistration}` : ''}
      </p>
      <p style={{ fontSize: '16px', color: MUTED, margin: '4px 0 18px' }}>
        Saved as {entry.reference}. Verification code {entry.verificationCode.replace(/(.{4})(?=.)/g, '$1-')}.
      </p>
      {error && <p style={{ color: '#b91c1c' }}>{error}</p>}
      <div style={{ display: 'grid', gap: '10px', maxWidth: '520px', margin: '0 auto' }}>
        <button type="button" style={bigButton(INK)} onClick={() => void openDocument(entry.id, `${entry.reference}-${entry.decision.toLowerCase()}`).catch(err => setError(describeError(err)))}>
          <FileText size={24} /> Open the stamped copy (PDF)
        </button>
        <button type="button" style={bigButton(BLUE)} onClick={onNext}>
          <Truck size={24} /> Next truck
        </button>
      </div>
    </div>
  );
};
