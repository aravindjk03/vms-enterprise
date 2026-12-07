/**
 * Check in / out: the one screen a gate or reception desk needs, built for people who read little.
 *
 *   1. Tap "Coming in" or "Going out" (big, coloured, with a picture).
 *   2. Tap the person in the list — or type a few letters of the name, or scan the pass / badge.
 *   3. Press the one big button. A full green tick says it is done; the screen resets by itself.
 *
 * The server decides every time (GET /api/v1/gate/lookup to show who can go through, then the visitor and
 * contractor check-in endpoints, which repeat all rules). When someone may not enter, the screen shows a red
 * STOP with the reasons in plain words, and for contractors a button that records the refusal in the gate log.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Check, CircleAlert, DoorOpen, HardHat, LogIn, LogOut, MapPin, Maximize, Minimize, Search, User, X } from 'lucide-react';
import { ApiError, apiRequest, type SessionUser } from '../../../api/client.js';
import { describeError, useApi } from '../LiveViews.js';

interface LookupResult {
  kind: 'VISITOR' | 'CONTRACTOR';
  key: string;
  name: string;
  company: string | null;
  reference: string | null;
  detail: string | null;
  action: 'IN' | 'OUT' | null;
  ready: boolean;
  reasons: string[];
  visitId?: string;
  workerId?: string;
  workOrderId?: string;
  attendanceId?: string;
  since?: string;
  expectedAt?: string;
}
interface LookupData {
  gate: { gateId: string; name: string; siteId: string; siteName: string };
  visitors: boolean;
  contractors: boolean;
  results: LookupResult[];
}
interface Gate {
  gateId: string;
  siteId: string;
  name: string;
  isActive: boolean;
}

type Direction = 'IN' | 'OUT';
type Outcome = { ok: true; name: string; direction: Direction; note?: string } | { ok: false; name: string; title: string; reasons: string[] };

const GREEN = { solid: '#15803d', hover: '#166534', bg: '#f0fdf4', border: '#86efac', fg: '#14532d' };
const BLUE = { solid: '#1d4ed8', hover: '#1e40af', bg: '#eff6ff', border: '#93c5fd', fg: '#1e3a8a' };
const RED = { solid: '#dc2626', bg: '#fef2f2', border: '#fca5a5', fg: '#7f1d1d' };
const INK = '#0f172a';
const MUTED = '#475569';
const LINE = '#e2e8f0';

/** Who may use the screen: anyone who can let visitors or contractor workers through. */
export function canUseQuickCheckIn(user: Pick<SessionUser, 'permissions'>): boolean {
  return user.permissions.includes('visitor.checkin') || user.permissions.includes('CONTRACTOR_GATE_CHECKIN');
}

const gateKey = (userId: string) => `vms.checkin.gate.${userId}`;
const time = (iso: string | undefined) => (iso ? new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '');
const day = (iso: string | undefined) => {
  if (!iso) return '';
  const d = new Date(iso.length === 10 ? `${iso}T00:00:00` : iso);
  const today = new Date();
  const tomorrow = new Date(today.getTime() + 86_400_000);
  if (d.toDateString() === today.toDateString()) return 'today';
  if (d.toDateString() === tomorrow.toDateString()) return 'tomorrow';
  return d.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' });
};
const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map(p => p[0]!.toUpperCase())
    .join('');

export const QuickCheckInView: React.FC<{ user: SessionUser }> = ({ user }) => {
  const gates = useApi<{ items: Gate[] }>('/api/v1/gates');
  const activeGates = useMemo(() => (gates.data?.items ?? []).filter(g => g.isActive), [gates.data]);
  const [gateId, setGateId] = useState<string | null>(() => {
    try {
      return localStorage.getItem(gateKey(user.userId));
    } catch {
      return null;
    }
  });
  const [choosingGate, setChoosingGate] = useState(false);
  // Keep a remembered gate only while it is still one of the user's active gates; otherwise pick the only one.
  useEffect(() => {
    if (!gates.data) return;
    if (gateId && activeGates.some(g => g.gateId === gateId)) return;
    const home = activeGates.filter(g => g.siteId === user.defaultSiteId);
    const pick = activeGates.length === 1 ? activeGates[0] : home.length === 1 ? home[0] : null;
    setGateId(pick?.gateId ?? null);
    if (!pick) setChoosingGate(activeGates.length > 0);
  }, [gates.data, activeGates, gateId, user.defaultSiteId]);
  const chooseGate = (id: string) => {
    setGateId(id);
    setChoosingGate(false);
    try {
      localStorage.setItem(gateKey(user.userId), id);
    } catch {
      /* private mode: the choice lasts for this visit only */
    }
  };
  const gate = activeGates.find(g => g.gateId === gateId) ?? null;

  const [direction, setDirection] = useState<Direction>('IN');
  const [query, setQuery] = useState('');
  const [debounced, setDebounced] = useState('');
  useEffect(() => {
    const t = setTimeout(() => setDebounced(query.trim()), 250);
    return () => clearTimeout(t);
  }, [query]);
  const lookupPath = gate ? `/api/v1/gate/lookup?gateId=${gate.gateId}${debounced.length >= 2 ? `&q=${encodeURIComponent(debounced)}` : ''}` : null;
  const lookup = useApi<LookupData>(lookupPath);

  const [selected, setSelected] = useState<LookupResult | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [busy, setBusy] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);

  // Refresh the list every 20 seconds while nobody is mid-action, so new arrivals appear on their own.
  const reload = lookup.reload;
  useEffect(() => {
    if (!gate || selected || outcome) return;
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') void reload();
    }, 20_000);
    return () => clearInterval(t);
  }, [gate, selected, outcome, reload]);

  const reset = useCallback(() => {
    setSelected(null);
    setOutcome(null);
    setQuery('');
    setDebounced('');
    void reload();
    setTimeout(() => searchRef.current?.focus(), 50);
  }, [reload]);

  // The green "done" screen closes by itself; a red one waits for the operator.
  useEffect(() => {
    if (!outcome?.ok) return;
    const t = setTimeout(reset, 2600);
    return () => clearTimeout(t);
  }, [outcome, reset]);

  const all = lookup.data?.results ?? [];
  const searching = debounced.length >= 2;
  // While searching, show everyone who matches (with the right button); otherwise only this direction.
  const shown = searching ? all : all.filter(r => (direction === 'IN' ? r.action === 'IN' || (r.action === null && r.kind === 'VISITOR') : r.action === 'OUT'));
  // The counts on the two big buttons come from the full list, so they stay right while searching.
  const [counts, setCounts] = useState({ inside: 0, expected: 0 });
  useEffect(() => {
    if (!lookup.data || searching) return;
    setCounts({ inside: lookup.data.results.filter(r => r.action === 'OUT').length, expected: lookup.data.results.filter(r => r.action === 'IN').length });
  }, [lookup.data, searching]);
  const insideCount = counts.inside;
  const expectedCount = counts.expected;

  const act = async (r: LookupResult, recordRefusal = false) => {
    if (!gate || !r.action) return;
    setBusy(true);
    try {
      if (r.kind === 'VISITOR' && r.visitId) {
        await apiRequest(`/api/v1/visitors/${r.visitId}/${r.action === 'IN' ? 'check-in' : 'check-out'}`, { method: 'POST', body: { gateId: gate.gateId } });
        setOutcome({ ok: true, name: r.name, direction: r.action });
      } else if (r.kind === 'CONTRACTOR' && r.action === 'IN' && r.workOrderId && r.workerId) {
        await apiRequest('/api/v1/contractors/attendance/check-in', { method: 'POST', body: { gateId: gate.gateId, workOrderId: r.workOrderId, workerId: r.workerId } });
        setOutcome({ ok: true, name: r.name, direction: 'IN' });
      } else if (r.kind === 'CONTRACTOR' && r.action === 'OUT' && r.attendanceId) {
        const res = await apiRequest<{ hoursWorked: number }>(`/api/v1/contractors/attendance/${r.attendanceId}/check-out`, { method: 'POST', body: { gateId: gate.gateId } });
        setOutcome({ ok: true, name: r.name, direction: 'OUT', note: `Worked ${res.hoursWorked} hours` });
      }
    } catch (err) {
      if (err instanceof ApiError && err.reasons?.length) {
        setOutcome({ ok: false, name: r.name, title: recordRefusal ? 'Refusal recorded. Do not let in.' : 'STOP. Do not let in.', reasons: err.reasons });
      } else {
        setOutcome({ ok: false, name: r.name, title: 'That did not work.', reasons: [describeError(err)] });
      }
    } finally {
      setBusy(false);
    }
  };

  const [fullscreen, setFullscreen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const on = () => setFullscreen(!!document.fullscreenElement);
    document.addEventListener('fullscreenchange', on);
    return () => document.removeEventListener('fullscreenchange', on);
  }, []);
  const toggleFullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void rootRef.current?.requestFullscreen?.().catch(() => undefined);
  };

  // ---------------------------------------------------------------------------
  if (gates.data && activeGates.length === 0) {
    return (
      <Shell rootRef={rootRef}>
        <BigMessage tone="red" icon={<CircleAlert size={56} />} title="No gate for your site" lines={['Ask your supervisor to set up a gate for your site.']} />
      </Shell>
    );
  }
  if (!gate || choosingGate) {
    return (
      <Shell rootRef={rootRef}>
        <h1 style={{ fontSize: '28px', margin: '0 0 6px', color: INK }}>Where are you working?</h1>
        <p style={{ fontSize: '18px', margin: '0 0 20px', color: MUTED }}>Tap your gate.</p>
        {!gates.data && <p style={{ fontSize: '18px', color: MUTED }}>Loading…</p>}
        <div style={{ display: 'grid', gap: '12px', gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))' }}>
          {activeGates.map(g => (
            <button key={g.gateId} type="button" onClick={() => chooseGate(g.gateId)} style={tile(g.gateId === gateId)}>
              <DoorOpen size={34} color={BLUE.solid} />
              <span style={{ fontSize: '20px', fontWeight: 700, color: INK, textAlign: 'left' }}>{g.name}</span>
            </button>
          ))}
        </div>
        {gate && (
          <button type="button" onClick={() => setChoosingGate(false)} style={{ ...plainButton, marginTop: '18px' }}>
            <ArrowLeft size={20} /> Back
          </button>
        )}
      </Shell>
    );
  }

  if (outcome) {
    return (
      <Shell rootRef={rootRef}>
        {outcome.ok ? (
          <button type="button" onClick={reset} style={{ all: 'unset', display: 'block', cursor: 'pointer' }} aria-label="Done, next person">
            <BigMessage
              tone="green"
              icon={<Check size={72} strokeWidth={3} />}
              title={`${outcome.name} is ${outcome.direction === 'IN' ? 'IN' : 'OUT'}`}
              lines={[`${time(new Date().toISOString())} · ${gate.name}`, ...(outcome.note ? [outcome.note] : [])]}
            />
          </button>
        ) : (
          <>
            <BigMessage tone="red" icon={<X size={72} strokeWidth={3} />} title={outcome.title} lines={[outcome.name, ...outcome.reasons]} />
            <button type="button" onClick={reset} style={{ ...bigButton(BLUE), marginTop: '16px' }} autoFocus>
              <ArrowLeft size={28} /> Next person
            </button>
          </>
        )}
      </Shell>
    );
  }

  if (selected) {
    const r = selected;
    const ink = r.action === 'OUT' ? BLUE : GREEN;
    return (
      <Shell rootRef={rootRef}>
        <button type="button" onClick={() => setSelected(null)} style={plainButton}>
          <ArrowLeft size={22} /> Back
        </button>
        <div style={{ ...panel, marginTop: '12px', display: 'grid', gap: '18px', justifyItems: 'center', textAlign: 'center', padding: '28px 20px' }}>
          <Avatar person={r} size={112} />
          <div>
            <div style={{ fontSize: '32px', fontWeight: 800, color: INK, lineHeight: 1.15 }}>{r.name}</div>
            {r.company && <div style={{ fontSize: '20px', color: MUTED, marginTop: '6px' }}>{r.company}</div>}
          </div>
          <KindLabel kind={r.kind} />
          <div style={{ fontSize: '18px', color: INK, display: 'grid', gap: '4px' }}>
            {r.detail && <span>{r.kind === 'CONTRACTOR' ? `Job: ${r.detail}` : r.detail}</span>}
            {r.reference && <span style={{ color: MUTED }}>{r.kind === 'CONTRACTOR' ? 'Badge' : 'Pass'} {r.reference}</span>}
            {r.since && <span style={{ color: MUTED }}>Came in at {time(r.since)}</span>}
            {!r.since && r.expectedAt && r.kind === 'VISITOR' && <span style={{ color: MUTED }}>Expected {day(r.expectedAt)} at {time(r.expectedAt)}</span>}
          </div>
          {r.ready && r.action ? (
            <button type="button" disabled={busy} onClick={() => void act(r)} style={{ ...bigButton(ink), opacity: busy ? 0.7 : 1 }} autoFocus>
              {r.action === 'IN' ? <LogIn size={34} /> : <LogOut size={34} />}
              {busy ? 'Please wait…' : r.action === 'IN' ? 'LET IN' : 'LET OUT'}
            </button>
          ) : (
            <>
              <StopBox reasons={r.reasons} />
              {r.kind === 'CONTRACTOR' && r.action === 'IN' && (
                <button type="button" disabled={busy} onClick={() => void act(r, true)} style={{ ...plainButton, borderColor: RED.border, color: RED.fg }}>
                  <X size={20} /> {busy ? 'Please wait…' : 'Turn away and record it'}
                </button>
              )}
            </>
          )}
        </div>
      </Shell>
    );
  }

  return (
    <Shell rootRef={rootRef}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', marginBottom: '14px' }}>
        <span style={{ display: 'inline-flex', alignItems: 'flex-start', gap: '8px', fontSize: '18px', fontWeight: 700, color: INK, minWidth: 0 }}>
          <MapPin size={22} color={MUTED} aria-hidden="true" style={{ flexShrink: 0, marginTop: '1px' }} />
          {gate.name}
        </span>
        {activeGates.length > 1 && (
          <button type="button" onClick={() => setChoosingGate(true)} style={{ ...plainButton, padding: '6px 12px', fontSize: '15px', minHeight: '36px' }}>
            Change gate
          </button>
        )}
        <span style={{ flex: 1 }} />
        <button type="button" onClick={toggleFullscreen} style={{ ...plainButton, padding: '6px 12px', fontSize: '15px', minHeight: '36px' }}>
          {fullscreen ? <Minimize size={18} /> : <Maximize size={18} />} {fullscreen ? 'Exit full screen' : 'Full screen'}
        </button>
      </div>

      <div role="radiogroup" aria-label="Coming in or going out" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px', marginBottom: '14px' }}>
        <DirectionButton active={direction === 'IN'} ink={GREEN} icon={<LogIn size={36} />} label="Coming in" count={expectedCount} onClick={() => setDirection('IN')} />
        <DirectionButton active={direction === 'OUT'} ink={BLUE} icon={<LogOut size={36} />} label="Going out" count={insideCount} onClick={() => setDirection('OUT')} />
      </div>

      <form
        onSubmit={e => {
          e.preventDefault();
          // A scanner types the number and presses Enter: open the person straight away when it is clear who it is.
          const exact = all.filter(r => r.reference && r.reference.toLowerCase() === query.trim().toLowerCase());
          const pick = exact.length === 1 ? exact[0] : shown.length === 1 ? shown[0] : null;
          if (pick) setSelected(pick);
        }}
        style={{ position: 'relative', marginBottom: '14px' }}
      >
        <Search size={26} color={MUTED} style={{ position: 'absolute', left: '16px', top: '50%', transform: 'translateY(-50%)' }} aria-hidden="true" />
        <input
          ref={searchRef}
          value={query}
          onChange={e => setQuery(e.target.value)}
          aria-label="Find a person by name, pass number or badge"
          placeholder="Type name or number"
          autoComplete="off"
          enterKeyHint="search"
          style={{ width: '100%', boxSizing: 'border-box', height: '64px', padding: '0 52px 0 56px', fontSize: '22px', border: `2px solid ${LINE}`, borderRadius: '14px', outline: 'none', color: INK, background: '#fff' }}
        />
        {query && (
          <button type="button" aria-label="Clear" onClick={() => { setQuery(''); searchRef.current?.focus(); }} style={{ position: 'absolute', right: '10px', top: '50%', transform: 'translateY(-50%)', border: 0, background: 'transparent', cursor: 'pointer', padding: '8px' }}>
            <X size={24} color={MUTED} />
          </button>
        )}
      </form>

      {lookup.error && <StopBox reasons={[lookup.error]} title="Could not load the list" />}
      {!lookup.data && !lookup.error && <p style={{ fontSize: '18px', color: MUTED }}>Loading…</p>}
      {lookup.data && shown.length === 0 && (
        <div style={{ ...panel, textAlign: 'center', padding: '28px 16px', fontSize: '19px', color: MUTED }}>
          {searching ? (
            <>
              Nobody found for “{debounced}”.
              <div style={{ fontSize: '16px', marginTop: '6px' }}>Check the spelling, or ask the person for their pass.</div>
            </>
          ) : direction === 'IN' ? (
            'Nobody else is expected right now.'
          ) : (
            'Nobody is inside.'
          )}
        </div>
      )}
      <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: '10px' }}>
        {shown.map(r => (
          <li key={r.key}>
            <button type="button" onClick={() => setSelected(r)} style={personRow(r)}>
              <Avatar person={r} size={56} />
              <span style={{ display: 'grid', gap: '2px', minWidth: 0, textAlign: 'left', flex: 1 }}>
                <span style={{ fontSize: '21px', fontWeight: 700, color: INK, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.name}</span>
                <span style={{ fontSize: '16px', color: MUTED, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {[r.kind === 'CONTRACTOR' ? 'Worker' : 'Visitor', r.company].filter(Boolean).join(' · ')}
                  {r.since ? ` · in since ${time(r.since)}` : ''}
                </span>
              </span>
              <RowBadge r={r} />
            </button>
          </li>
        ))}
      </ul>
    </Shell>
  );
};

// ---------------------------------------------------------------------------
// Pieces
// ---------------------------------------------------------------------------
const Shell: React.FC<{ rootRef: React.RefObject<HTMLDivElement | null>; children: React.ReactNode }> = ({ rootRef, children }) => (
  <div ref={rootRef} style={{ maxWidth: '760px', margin: '0 auto', padding: '4px 0 24px', background: '#f8fafc', minHeight: '100%' }}>
    {children}
  </div>
);

const DirectionButton: React.FC<{ active: boolean; ink: typeof GREEN; icon: React.ReactNode; label: string; count: number; onClick: () => void }> = ({ active, ink, icon, label, count, onClick }) => (
  <button
    type="button"
    role="radio"
    aria-checked={active}
    onClick={onClick}
    style={{
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      gap: '12px',
      minHeight: '88px',
      borderRadius: '16px',
      border: `3px solid ${active ? ink.solid : LINE}`,
      background: active ? ink.solid : '#fff',
      color: active ? '#fff' : ink.solid,
      fontSize: '24px',
      fontWeight: 800,
      cursor: 'pointer',
      boxShadow: active ? '0 6px 18px rgba(15,23,42,0.16)' : 'none',
    }}
  >
    {icon}
    <span style={{ display: 'grid', textAlign: 'left', lineHeight: 1.1 }}>
      {label}
      <span style={{ fontSize: '15px', fontWeight: 600, opacity: 0.9 }}>{count} {count === 1 ? 'person' : 'people'}</span>
    </span>
  </button>
);

const Avatar: React.FC<{ person: LookupResult; size: number }> = ({ person, size }) => {
  const worker = person.kind === 'CONTRACTOR';
  return (
    <span
      aria-hidden="true"
      style={{
        position: 'relative',
        width: size,
        height: size,
        flexShrink: 0,
        borderRadius: '50%',
        display: 'grid',
        placeItems: 'center',
        background: worker ? '#fff7ed' : '#eff6ff',
        color: worker ? '#c2410c' : BLUE.solid,
        border: `2px solid ${worker ? '#fdba74' : BLUE.border}`,
        fontSize: size * 0.36,
        fontWeight: 800,
      }}
    >
      {initials(person.name)}
      <span style={{ position: 'absolute', right: -4, bottom: -4, width: size * 0.42, height: size * 0.42, borderRadius: '50%', background: '#fff', border: `2px solid ${worker ? '#fdba74' : BLUE.border}`, display: 'grid', placeItems: 'center' }}>
        {worker ? <HardHat size={size * 0.24} /> : <User size={size * 0.24} />}
      </span>
    </span>
  );
};

const KindLabel: React.FC<{ kind: LookupResult['kind'] }> = ({ kind }) => (
  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', fontSize: '18px', fontWeight: 700, padding: '6px 14px', borderRadius: '999px', background: kind === 'CONTRACTOR' ? '#fff7ed' : '#eff6ff', color: kind === 'CONTRACTOR' ? '#9a3412' : BLUE.fg }}>
    {kind === 'CONTRACTOR' ? <HardHat size={20} /> : <User size={20} />} {kind === 'CONTRACTOR' ? 'Contractor worker' : 'Visitor'}
  </span>
);

const RowBadge: React.FC<{ r: LookupResult }> = ({ r }) => {
  if (r.ready && r.action) {
    const ink = r.action === 'IN' ? GREEN : BLUE;
    return (
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', padding: '10px 14px', borderRadius: '12px', background: ink.solid, color: '#fff', fontSize: '18px', fontWeight: 800, flexShrink: 0 }}>
        {r.action === 'IN' ? <LogIn size={22} /> : <LogOut size={22} />} {r.action === 'IN' ? 'IN' : 'OUT'}
      </span>
    );
  }
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', padding: '10px 14px', borderRadius: '12px', background: RED.bg, color: RED.solid, border: `2px solid ${RED.border}`, fontSize: '18px', fontWeight: 800, flexShrink: 0 }}>
      <X size={22} strokeWidth={3} /> STOP
    </span>
  );
};

const StopBox: React.FC<{ reasons: string[]; title?: string }> = ({ reasons, title = 'STOP. Do not let in.' }) => (
  <div role="alert" style={{ width: '100%', boxSizing: 'border-box', textAlign: 'left', padding: '16px 18px', borderRadius: '14px', background: RED.bg, border: `2px solid ${RED.border}`, color: RED.fg }}>
    <div style={{ display: 'flex', alignItems: 'center', gap: '10px', fontSize: '22px', fontWeight: 800, color: RED.solid }}>
      <X size={30} strokeWidth={3} /> {title}
    </div>
    <ul style={{ margin: '8px 0 0', paddingLeft: '26px', fontSize: '18px', lineHeight: 1.5 }}>
      {reasons.map(r => (
        <li key={r}>{r}</li>
      ))}
    </ul>
  </div>
);

const BigMessage: React.FC<{ tone: 'green' | 'red'; icon: React.ReactNode; title: string; lines: string[] }> = ({ tone, icon, title, lines }) => {
  const ink = tone === 'green' ? GREEN : RED;
  return (
    <div role={tone === 'green' ? 'status' : 'alert'} style={{ display: 'grid', justifyItems: 'center', gap: '14px', textAlign: 'center', padding: '40px 20px', borderRadius: '20px', background: ink.solid, color: '#fff' }}>
      <span style={{ width: 120, height: 120, borderRadius: '50%', background: 'rgba(255,255,255,0.18)', display: 'grid', placeItems: 'center' }}>{icon}</span>
      <div style={{ fontSize: '34px', fontWeight: 800, lineHeight: 1.15 }}>{title}</div>
      {lines.map((l, i) => (
        <div key={`${i}-${l}`} style={{ fontSize: i === 0 ? '22px' : '19px', opacity: 0.95, maxWidth: '560px' }}>
          {l}
        </div>
      ))}
      {tone === 'green' && <div style={{ fontSize: '16px', opacity: 0.85, marginTop: '6px' }}>Tap for the next person</div>}
    </div>
  );
};

const panel: React.CSSProperties = { background: '#fff', border: `1px solid ${LINE}`, borderRadius: '18px', boxShadow: '0 1px 2px rgba(15,23,42,0.05)' };

const plainButton: React.CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: '8px',
  minHeight: '48px',
  padding: '10px 16px',
  borderRadius: '12px',
  border: `2px solid ${LINE}`,
  background: '#fff',
  color: INK,
  fontSize: '18px',
  fontWeight: 700,
  cursor: 'pointer',
};

const bigButton = (ink: typeof GREEN): React.CSSProperties => ({
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: '14px',
  width: '100%',
  minHeight: '96px',
  borderRadius: '18px',
  border: 0,
  background: ink.solid,
  color: '#fff',
  fontSize: '32px',
  fontWeight: 900,
  letterSpacing: '0.04em',
  cursor: 'pointer',
  boxShadow: '0 8px 22px rgba(15,23,42,0.18)',
});

const tile = (active: boolean): React.CSSProperties => ({
  display: 'flex',
  alignItems: 'center',
  gap: '14px',
  minHeight: '92px',
  padding: '16px 18px',
  borderRadius: '16px',
  border: `3px solid ${active ? BLUE.solid : LINE}`,
  background: '#fff',
  cursor: 'pointer',
});

const personRow = (r: LookupResult): React.CSSProperties => ({
  display: 'flex',
  alignItems: 'center',
  gap: '14px',
  width: '100%',
  minHeight: '84px',
  padding: '12px 14px',
  borderRadius: '16px',
  border: `2px solid ${r.ready ? LINE : RED.border}`,
  background: '#fff',
  cursor: 'pointer',
});
