import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Loader2, Plus, RefreshCw, X } from 'lucide-react';
import { HorizontalScroll, Pagination } from '@vms/ui';
import { permissionsOfRoles } from '@vms/permissions';
import { colors, radius, shadows } from '@vms/ui/tokens';
import { ApiError, apiRequest, type SessionUser } from '../../api/client.js';
import { ReasonDialog } from './admin/common.js';
import { SuggestInput } from './common/SuggestInput.js';
import { defaultSiteId } from './siteContext.js';

// ---------------------------------------------------------------------------
// Shared primitives
// ---------------------------------------------------------------------------

export const card: React.CSSProperties = {
  backgroundColor: '#ffffff',
  border: `1px solid ${colors.slate[200]}`,
  borderRadius: radius.lg,
  boxShadow: shadows.card,
};

export const th: React.CSSProperties = {
  textAlign: 'left',
  fontSize: '12px',
  fontWeight: 600,
  color: colors.slate[500],
  padding: '10px 14px',
  backgroundColor: colors.slate[50],
  borderBottom: `1px solid ${colors.slate[200]}`,
  whiteSpace: 'nowrap',
};

export const td: React.CSSProperties = {
  fontSize: '13px',
  color: colors.slate[800],
  padding: '11px 14px',
  borderBottom: `1px solid ${colors.slate[100]}`,
  verticalAlign: 'middle',
};

export function buttonStyle(variant: 'primary' | 'secondary' | 'danger' = 'secondary'): React.CSSProperties {
  const palette = {
    primary: { bg: colors.primary[600], fg: '#ffffff', border: colors.primary[600] },
    secondary: { bg: '#ffffff', fg: colors.slate[700], border: colors.slate[300] },
    danger: { bg: '#ffffff', fg: colors.status.danger.fg, border: colors.status.danger.border },
  }[variant];
  return {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: '6px',
    minHeight: '34px',
    padding: '0 12px',
    fontSize: '13px',
    fontWeight: 600,
    color: palette.fg,
    backgroundColor: palette.bg,
    border: `1px solid ${palette.border}`,
    borderRadius: radius.md,
    cursor: 'pointer',
    whiteSpace: 'nowrap',
  };
}

const STATUS_TONE: Record<string, keyof typeof colors.status> = {
  PENDING: 'pending',
  APPROVED: 'approved',
  ON_PREMISES: 'active',
  COMPLETED: 'neutral',
  REJECTED: 'rejected',
  CANCELLED: 'inactive',
  ACTIVE: 'active',
  // Service / work management
  SUBMITTED: 'pending',
  PENDING_APPROVAL: 'pending',
  WORK_ORDERED: 'active',
  FULFILLED: 'neutral',
  SCHEDULED: 'info',
  IN_PROGRESS: 'active',
  ON_HOLD: 'warning',
  COMPLETION_SUBMITTED: 'pending',
  CLOSED: 'neutral',
  DRAFT: 'draft',
  PAUSED: 'warning',
  ENDED: 'inactive',
  GENERATED: 'info',
  MISSED: 'overdue',
  OPEN: 'warning',
  RESOLVED: 'approved',
  SUSPENDED: 'warning',
  BLOCKED: 'blocked',
  INACTIVE: 'inactive',
  ASSIGNED: 'info',
  // Activity capture
  QUEUED: 'pending',
  CAPTURED: 'approved',
  FAILED: 'rejected',
  SUPERSEDED: 'inactive',
  NEEDS_DATA: 'warning',
  PENDING_CALCULATION: 'info',
  COMPLETE: 'approved',
  PARTIAL: 'warning',
  INSUFFICIENT: 'overdue',
  VERIFIED: 'approved',
  PRIMARY: 'info',
  NOT_VERIFIED: 'rejected',
  UNAVAILABLE: 'draft',
  // Contractors, customers, gate and ESG
  CHECKED_IN: 'active',
  CHECKED_OUT: 'neutral',
  RESTRICTED: 'blocked',
  TERMINATED: 'inactive',
  ARCHIVED: 'inactive',
  REVOKED: 'rejected',
  EXPIRED: 'overdue',
  OVERDUE: 'overdue',
  GRANTED: 'approved',
  DENIED: 'rejected',
  CALCULATED: 'approved',
  UNVERIFIED: 'draft',
  // Priority / severity
  LOW: 'neutral',
  STANDARD: 'info',
  MEDIUM: 'info',
  HIGH: 'warning',
  CRITICAL: 'danger',
};

/** 'ON_PREMISES' -> 'On premises'. */
export const sentence = (value: string | null | undefined) => {
  if (!value) return '—';
  const words = value.replace(/_/g, ' ').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

export const StatusPill: React.FC<{ status: string | null | undefined }> = ({ status }) => {
  const tone = colors.status[STATUS_TONE[status ?? ''] ?? 'neutral'];
  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: '6px',
        fontSize: '12px',
        fontWeight: 600,
        lineHeight: '18px',
        padding: '1px 9px 1px 7px',
        borderRadius: radius.full,
        color: tone.fg,
        backgroundColor: tone.bg,
        border: `1px solid ${tone.border}`,
        whiteSpace: 'nowrap',
      }}
    >
      <span aria-hidden="true" style={{ width: '6px', height: '6px', borderRadius: '50%', backgroundColor: 'currentColor', opacity: 0.8 }} />
      {sentence(status)}
    </span>
  );
};

export const ErrorNote: React.FC<{ error: string | null }> = ({ error }) =>
  error ? (
    <div
      role="alert"
      style={{
        fontSize: '13px',
        padding: '10px 12px',
        borderRadius: radius.md,
        color: colors.status.danger.fg,
        backgroundColor: colors.status.danger.bg,
        border: `1px solid ${colors.status.danger.border}`,
      }}
    >
      {error}
    </div>
  ) : null;

export function describeError(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.reasons?.length) return `${err.message} ${err.reasons.join(' ')}`;
    const detail = err.details?.map(d => `${d.path}: ${d.message}`).join('; ');
    return detail ? `${err.message} (${detail})` : err.message;
  }
  return 'Request failed. Please try again.';
}

/** Returns `value` once it has stopped changing for `ms` (search boxes fire on every keystroke). */
export function useDebounced<T>(value: T, ms = 300): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

/** Loads `path`; only the response to the latest request is applied, so slow earlier replies never win. */
export function useApi<T>(path: string | null) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const latest = useRef(0);
  const load = useCallback(async () => {
    if (!path) return;
    const seq = ++latest.current;
    setLoading(true);
    setError(null);
    try {
      const result = await apiRequest<T>(path);
      if (seq === latest.current) setData(result);
    } catch (err) {
      if (seq === latest.current) setError(describeError(err));
    } finally {
      if (seq === latest.current) setLoading(false);
    }
  }, [path]);
  useEffect(() => {
    void load();
  }, [load]);
  return { data, error, loading, reload: load };
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** Formats an instant in the viewer's time zone; a calendar date ('YYYY-MM-DD') is shown as that same date. */
export const fmt = (value: string | null | undefined) => {
  if (!value) return '—';
  if (DATE_ONLY.test(value)) return fmtDate(value);
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  // Nearby days read as words ("Today, 3:32 PM"); others keep the full date.
  const days = Math.round((startOfDay(date) - startOfDay(new Date())) / 86_400_000);
  const near = days === 0 ? 'Today' : days === -1 ? 'Yesterday' : days === 1 ? 'Tomorrow' : null;
  if (near) return `${near}, ${date.toLocaleTimeString(undefined, { timeStyle: 'short' })}`;
  return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
};
const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

/** Formats a calendar date without converting it through UTC (which can shift it by a day). */
export const fmtDate = (value: string | null | undefined) => {
  if (!value) return '—';
  const [y, m, d] = value.slice(0, 10).split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { dateStyle: 'medium' });
};

/** Today's date in the viewer's time zone as 'YYYY-MM-DD' (toISOString() would give the UTC date). */
export const localDateString = (date: Date = new Date()) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;

export const PageHeader: React.FC<{ title: string; subtitle: string; actions?: React.ReactNode; meta?: React.ReactNode }> = ({ title, subtitle, actions, meta }) => (
  <header style={{ display: 'flex', flexWrap: 'wrap', gap: '16px', alignItems: 'flex-end', justifyContent: 'space-between', marginBottom: '20px' }}>
    <div style={{ minWidth: 0, flex: '1 1 320px' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
        <h1 style={{ margin: 0, fontSize: '22px', lineHeight: '30px', fontWeight: 700, letterSpacing: '-0.01em', color: colors.slate[900] }}>{title}</h1>
        {meta}
      </div>
      <p style={{ margin: '4px 0 0', fontSize: '14px', lineHeight: '20px', color: colors.slate[500], maxWidth: '760px' }}>{subtitle}</p>
    </div>
    {actions && <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>{actions}</div>}
  </header>
);

// ---------------------------------------------------------------------------
// Visitor register (live)
// ---------------------------------------------------------------------------

interface VisitorItem {
  id: string;
  referenceNumber: string;
  status: string;
  visitorName: string;
  companyName: string | null;
  siteId: string;
  siteName: string;
  hostName: string | null;
  scheduledStart: string;
  scheduledEnd: string;
  actualEntry: string | null;
  actualExit: string | null;
  createdBy: string | null;
  hostUserId: string | null;
}

interface Option {
  id: string;
  label: string;
}

const STATUS_FILTERS = ['', 'PENDING', 'APPROVED', 'ON_PREMISES', 'COMPLETED', 'REJECTED', 'CANCELLED'];
/** Each menu entry of the visitor register is a filtered view with its own title. */
const STATUS_VIEW: Record<string, { title: string; subtitle: string; filter: string }> = {
  '': { title: 'Visitor register', subtitle: 'Every visit: pre-registrations, approvals and gate movements.', filter: 'All statuses' },
  PENDING: { title: 'Pending approvals', subtitle: 'Visits waiting for a decision by the host or site management.', filter: 'Pending approval' },
  APPROVED: { title: 'Expected visitors', subtitle: 'Approved visits that have not arrived yet. Check them in at the gate.', filter: 'Approved (expected)' },
  ON_PREMISES: { title: 'Visitors on site', subtitle: 'Visitors checked in at a gate and not yet checked out.', filter: 'On site' },
  COMPLETED: { title: 'Completed visits', subtitle: 'Visits that ended with a gate check-out.', filter: 'Completed' },
  REJECTED: { title: 'Rejected visits', subtitle: 'Visits that were refused, with the reason in the audit log.', filter: 'Rejected' },
  CANCELLED: { title: 'Cancelled visits', subtitle: 'Visits cancelled before they took place.', filter: 'Cancelled' },
};
const VISITOR_PAGE_SIZE = 50;

interface GateOption {
  gateId: string;
  siteId: string;
  siteName?: string;
  name: string;
  gateType: string;
  isActive: boolean;
}

export const LiveVisitorsView: React.FC<{ user: SessionUser; initialStatus?: string; openRegister?: boolean }> = ({
  user,
  initialStatus = '',
  openRegister = false,
}) => {
  const [status, setStatus] = useState(initialStatus);
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [showForm, setShowForm] = useState(openRegister);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [gates, setGates] = useState<GateOption[]>([]);
  const [gateId, setGateId] = useState('');
  const [page, setPage] = useState(1);

  useEffect(() => setStatus(initialStatus), [initialStatus]);
  useEffect(() => setShowForm(openRegister), [openRegister]);
  useEffect(() => setPage(1), [status, query]);

  const path = useMemo(() => {
    const params = new URLSearchParams({ limit: String(VISITOR_PAGE_SIZE), offset: String((page - 1) * VISITOR_PAGE_SIZE) });
    if (status) params.set('status', status);
    if (query) params.set('search', query);
    return `/api/v1/visitors?${params.toString()}`;
  }, [status, query, page]);
  const { data, error, loading, reload } = useApi<{ items: VisitorItem[]; total: number }>(path);

  const can = (perm: string) => user.permissions.includes(perm);
  const canGate = can('visitor.checkin');
  // Mirrors the server: nobody decides on a visit they registered, and someone who approves only as a host
  // decides only on the visits they host.
  const approvesOnlyAsHost = useMemo(
    () => can('VISITOR_APPROVE') && !permissionsOfRoles([user.role, ...user.roles].filter(r => r !== 'HOST')).includes('VISITOR_APPROVE'),
    [user]
  );
  const decision = (v: VisitorItem): 'yes' | 'own' | 'no' =>
    !can('VISITOR_APPROVE') || (approvesOnlyAsHost && v.hostUserId !== user.userId) ? 'no' : v.createdBy === user.userId ? 'own' : 'yes';
  const [confirming, setConfirming] = useState<{ visit: VisitorItem; action: 'reject' | 'cancel' } | null>(null);

  useEffect(() => {
    if (!canGate) return;
    Promise.all([
      apiRequest<{ items: GateOption[] }>('/api/v1/gates'),
      apiRequest<{ items: Array<{ siteId: string; name: string }> }>('/api/v1/sites').catch(() => ({ items: [] })),
    ])
      .then(([g, sites]) => {
        const siteName = new Map(sites.items.map(site => [site.siteId, site.name]));
        // Only active gates can record movements. The user's default site comes first, then
        // pedestrian gates, as most visitors walk in.
        const home = user.defaultSiteId;
        const active = g.items
          .filter(gate => gate.isActive)
          .map(gate => ({ ...gate, siteName: siteName.get(gate.siteId) }))
          .sort(
            (a, b) =>
              Number(b.siteId === home) - Number(a.siteId === home) ||
              (a.siteName ?? '').localeCompare(b.siteName ?? '') ||
              Number(b.gateType === 'PEDESTRIAN') - Number(a.gateType === 'PEDESTRIAN')
          );
        setGates(active);
        setGateId(current => current || active[0]?.gateId || '');
      })
      .catch(() => setGates([]));
  }, [canGate, user.defaultSiteId]);

  const act = async (visit: VisitorItem, action: 'approve' | 'reject' | 'cancel' | 'check-in' | 'check-out', remarks?: string): Promise<boolean> => {
    setActionError(null);
    let body: Record<string, unknown> = remarks ? { remarks } : {};
    if (action === 'check-in' || action === 'check-out') {
      // The operator's chosen gate when it is at the visit's site; otherwise the site's only active gate.
      const atSite = gates.filter(g => g.siteId === visit.siteId);
      const chosen = atSite.find(g => g.gateId === gateId) ?? (atSite.length === 1 ? atSite[0] : undefined);
      if (!chosen) {
        setActionError(
          atSite.length === 0
            ? `No active gate is configured for ${visit.siteName}.`
            : `Choose the gate you are working at for ${visit.siteName} in "Recording at gate" above.`
        );
        return false;
      }
      body = { gateId: chosen.gateId };
    }
    setBusyId(visit.id);
    try {
      await apiRequest(`/api/v1/visitors/${visit.id}/${action}`, { method: 'POST', body });
      await reload();
      return true;
    } catch (err) {
      setActionError(describeError(err));
      return false;
    } finally {
      setBusyId(null);
    }
  };
  const view = STATUS_VIEW[status] ?? STATUS_VIEW[''];

  const actionsFor = (v: VisitorItem) => {
    const decide = v.status === 'PENDING' ? decision(v) : 'no';
    return (
      <div style={{ display: 'inline-flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: '6px', alignItems: 'center', opacity: busyId === v.id ? 0.5 : 1 }}>
        {decide === 'own' && (
          <span title="You registered this visit, so another approver decides it." style={{ fontSize: '12px', color: colors.slate[500], whiteSpace: 'normal', maxWidth: '150px', textAlign: 'right' }}>
            Awaiting another approver
          </span>
        )}
        {decide === 'yes' && (
          <>
            <button type="button" style={buttonStyle('primary')} disabled={busyId === v.id} onClick={() => void act(v, 'approve')}>
              Approve
            </button>
            <button type="button" style={buttonStyle('danger')} disabled={busyId === v.id} onClick={() => setConfirming({ visit: v, action: 'reject' })}>
              Reject
            </button>
          </>
        )}
        {v.status === 'APPROVED' && canGate && (
          <button type="button" style={buttonStyle('primary')} disabled={busyId === v.id} onClick={() => void act(v, 'check-in')}>
            Check in
          </button>
        )}
        {v.status === 'ON_PREMISES' && canGate && (
          <button type="button" style={buttonStyle('primary')} disabled={busyId === v.id} onClick={() => void act(v, 'check-out')}>
            Check out
          </button>
        )}
        {(v.status === 'PENDING' || v.status === 'APPROVED') && can('VISITOR_WRITE') && (
          <button type="button" style={buttonStyle()} disabled={busyId === v.id} onClick={() => setConfirming({ visit: v, action: 'cancel' })}>
            Cancel
          </button>
        )}
      </div>
    );
  };

  return (
    <div>
      <PageHeader
        title={view.title}
        subtitle={view.subtitle}
        actions={
          <>
            <button type="button" style={buttonStyle()} onClick={() => void reload()}>
              <RefreshCw size={14} /> Refresh
            </button>
            {can('VISITOR_WRITE') && (
              <button type="button" style={buttonStyle('primary')} onClick={() => setShowForm(true)}>
                <Plus size={14} /> Register visitor
              </button>
            )}
          </>
        }
      />

      {showForm && (
        <RegisterVisitorForm
          user={user}
          onClose={() => setShowForm(false)}
          onCreated={() => {
            setShowForm(false);
            void reload();
          }}
        />
      )}

      <div style={{ ...card, padding: '12px', marginBottom: '12px', display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' }}>
        <select aria-label="Filter by status" value={status} onChange={e => setStatus(e.target.value)} style={{ ...buttonStyle(), padding: '7px 10px' }}>
          {STATUS_FILTERS.map(s => (
            <option key={s} value={s}>
              {STATUS_VIEW[s]?.filter ?? s}
            </option>
          ))}
        </select>
        <form
          onSubmit={e => {
            e.preventDefault();
            setQuery(search.trim());
          }}
          style={{ display: 'flex', gap: '8px', flex: '1 1 240px' }}
        >
          <input
            aria-label="Search visitors"
            placeholder="Search name or reference"
            value={search}
            onChange={e => setSearch(e.target.value)}
            style={{ flex: 1, padding: '7px 10px', fontSize: '13px', border: `1px solid ${colors.slate[300]}`, borderRadius: radius.md }}
          />
          <button type="submit" style={buttonStyle()}>
            Search
          </button>
        </form>
        {canGate && gates.length > 0 && (
          <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px', color: colors.slate[600], flex: '1 1 260px', minWidth: 0 }}>
            <span style={{ whiteSpace: 'nowrap' }}>Recording at gate</span>
            <select value={gateId} onChange={e => setGateId(e.target.value)} style={{ ...buttonStyle(), padding: '7px 10px', flex: 1, minWidth: 0, maxWidth: '100%' }}>
              {gates.map(g => (
                <option key={g.gateId} value={g.gateId}>
                  {g.siteName ? `${g.siteName} · ` : ''}
                  {g.name} ({g.gateType === 'PEDESTRIAN' ? 'pedestrian' : g.gateType.toLowerCase().replace(/_/g, ' ')})
                </option>
              ))}
            </select>
          </label>
        )}
        <span style={{ fontSize: '12px', color: colors.slate[500] }}>{data ? `${data.total} ${data.total === 1 ? 'visit' : 'visits'}` : ''}</span>
      </div>

      <ErrorNote error={error || actionError} />
      {confirming && (
        <ReasonDialog
          title={confirming.action === 'reject' ? `Reject the visit by ${confirming.visit.visitorName}?` : `Cancel the visit by ${confirming.visit.visitorName}?`}
          description={
            confirming.action === 'reject'
              ? 'The visitor will not be let in. The reason is kept in the audit log.'
              : 'The visit is withdrawn and cannot be checked in. The reason is kept in the audit log.'
          }
          confirmLabel={confirming.action === 'reject' ? 'Reject visit' : 'Cancel visit'}
          danger
          busy={busyId === confirming.visit.id}
          error={actionError}
          onClose={() => setConfirming(null)}
          onConfirm={async reason => {
            if (await act(confirming.visit, confirming.action, reason)) setConfirming(null);
          }}
        />
      )}

      <div className="vms-visit-cards" style={{ marginTop: '12px' }}>
        {loading && !data && <div style={{ ...card, padding: '16px', color: colors.slate[500] }}>Loading…</div>}
        {data && data.items.length === 0 && <div style={{ ...card, padding: '16px', color: colors.slate[500] }}>No visitors match this view.</div>}
        {data?.items.map(v => (
          <div key={v.id} style={{ ...card, padding: '12px 14px', marginBottom: '10px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', alignItems: 'flex-start' }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontWeight: 600, color: colors.slate[900] }}>{v.visitorName}</div>
                <div style={{ fontSize: '12px', color: colors.slate[500] }}>
                  {v.companyName && <>{v.companyName} · </>}
                  <span style={{ fontFamily: 'JetBrains Mono, monospace', fontSize: '11px' }}>{v.referenceNumber}</span>
                </div>
              </div>
              <StatusPill status={v.status} />
            </div>
            <div style={{ fontSize: '13px', color: colors.slate[700], marginTop: '8px' }}>
              {fmt(v.scheduledStart)} · {v.hostName ?? 'No host'}
              <div style={{ fontSize: '12px', color: colors.slate[500] }}>{v.siteName}</div>
            </div>
            <div style={{ marginTop: '10px', display: 'flex', justifyContent: 'flex-end' }}>{actionsFor(v)}</div>
          </div>
        ))}
      </div>

      <div className="vms-visit-table" style={{ ...card, overflow: 'hidden', marginTop: '12px' }}>
        <HorizontalScroll>
        <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: '760px' }}>
          <thead>
            <tr>
              {['Visitor', 'Host and site', 'When', 'Status', ''].map((h, i) => (
                <th key={i} scope="col" style={th}>
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {loading && !data && (
              <tr>
                <td style={{ ...td, textAlign: 'center', color: colors.slate[500] }} colSpan={5}>
                  <Loader2 size={16} style={{ animation: 'spin 1s linear infinite' }} /> Loading…
                </td>
              </tr>
            )}
            {data && data.items.length === 0 && (
              <tr>
                <td style={{ ...td, textAlign: 'left', color: colors.slate[500], padding: '28px 16px' }} colSpan={5}>
                  <span style={{ position: 'sticky', left: '16px' }}>No visitors match this view.</span>
                </td>
              </tr>
            )}
            {data?.items.map(v => {
              return (
                <tr key={v.id}>
                  <td style={{ ...td, minWidth: '190px' }}>
                    <div style={{ fontWeight: 600, color: colors.slate[900] }}>{v.visitorName}</div>
                    <div style={{ fontSize: '12px', color: colors.slate[500] }}>
                      {v.companyName && <>{v.companyName} · </>}
                      <span style={{ fontFamily: 'JetBrains Mono, monospace', fontSize: '11px', whiteSpace: 'nowrap' }}>{v.referenceNumber}</span>
                    </div>
                  </td>
                  <td style={{ ...td, minWidth: '170px' }}>
                    <div>{v.hostName ?? '—'}</div>
                    <div style={{ fontSize: '12px', color: colors.slate[500] }}>{v.siteName}</div>
                  </td>
                  <td style={{ ...td, whiteSpace: 'nowrap' }}>
                    <div>{fmt(v.scheduledStart)}</div>
                    {(v.actualEntry || v.actualExit) && (
                      <div style={{ fontSize: '12px', color: colors.slate[500] }}>
                        {v.actualEntry && `In ${fmt(v.actualEntry).replace(/^Today, /, '')}`}
                        {v.actualExit && ` · Out ${fmt(v.actualExit).replace(/^Today, /, '')}`}
                      </div>
                    )}
                  </td>
                  <td style={td}>
                    <StatusPill status={v.status} />
                  </td>
                  <td style={{ ...td, textAlign: 'right', whiteSpace: 'nowrap' }}>{actionsFor(v)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        </HorizontalScroll>
        {data && data.total > VISITOR_PAGE_SIZE && (
          <div style={{ borderTop: `1px solid ${colors.slate[100]}`, padding: '8px 12px' }}>
            <Pagination currentPage={page} totalRecords={data.total} pageSize={VISITOR_PAGE_SIZE} onPageChange={setPage} />
          </div>
        )}
      </div>
    </div>
  );
};

export const inputStyle: React.CSSProperties = {
  width: '100%',
  padding: '8px 10px',
  fontSize: '13px',
  border: `1px solid ${colors.slate[300]}`,
  borderRadius: radius.md,
  backgroundColor: '#ffffff',
};

export const Field: React.FC<{ label: string; required?: boolean; children: React.ReactNode }> = ({ label, required, children }) => (
  <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px', fontWeight: 600, color: colors.slate[700] }}>
    <span>
      {label}
      {required && (
        <span aria-hidden="true" style={{ color: colors.status.danger.fg, marginLeft: '3px' }}>
          *
        </span>
      )}
    </span>
    {children}
  </label>
);

export function toLocalInput(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

const RegisterVisitorForm: React.FC<{ user: SessionUser; onClose: () => void; onCreated: () => void }> = ({ user, onClose, onCreated }) => {
  const [sites, setSites] = useState<Option[]>([]);
  const [hosts, setHosts] = useState<Option[]>([]);
  const nextHour = new Date(Math.ceil(Date.now() / 3_600_000) * 3_600_000);
  const [form, setForm] = useState({
    firstName: '',
    lastName: '',
    companyName: '',
    email: '',
    phone: '',
    siteId: user.defaultSiteId ?? '',
    hostUserId: '',
    scheduledStart: toLocalInput(nextHour),
    scheduledEnd: toLocalInput(new Date(nextHour.getTime() + 2 * 3_600_000)),
  });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    apiRequest<{ items: Array<{ siteId: string; name: string }> }>('/api/v1/sites')
      .then(r => {
        setSites(r.items.map(s => ({ id: s.siteId, label: s.name })));
        setForm(f => ({ ...f, siteId: f.siteId || defaultSiteId(r.items) }));
      })
      .catch(err => setError(describeError(err)));
    apiRequest<{ items: Array<{ userId: string; fullName: string }> }>('/api/v1/hosts')
      .then(r => setHosts(r.items.map(h => ({ id: h.userId, label: h.fullName }))))
      .catch(err => setError(describeError(err)));
  }, []);

  const set = (key: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    setForm(f => ({ ...f, [key]: e.target.value }));

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await apiRequest('/api/v1/visitors', {
        method: 'POST',
        body: {
          ...form,
          companyName: form.companyName || undefined,
          email: form.email.trim() || undefined,
          phone: form.phone.trim() || undefined,
          scheduledStart: new Date(form.scheduledStart).toISOString(),
          scheduledEnd: new Date(form.scheduledEnd).toISOString(),
        },
      });
      onCreated();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} style={{ ...card, padding: '16px', marginBottom: '12px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <strong style={{ fontSize: '14px', color: colors.slate[900] }}>Register a visitor</strong>
        <button type="button" style={{ ...buttonStyle(), padding: '4px' }} onClick={onClose} aria-label="Close form">
          <X size={14} />
        </button>
      </div>
      <ErrorNote error={error} />
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(200px, 100%), 1fr))', gap: '12px' }}>
        <Field label="First name">
          <input style={inputStyle} value={form.firstName} onChange={set('firstName')} required maxLength={100} />
        </Field>
        <Field label="Last name">
          <input style={inputStyle} value={form.lastName} onChange={set('lastName')} required maxLength={100} />
        </Field>
        <Field label="Company">
          <SuggestInput source="visitor-companies" value={form.companyName} onChange={v => setForm(f => ({ ...f, companyName: v }))} maxLength={255} placeholder="Pick or type" />
        </Field>
        <Field label="E-mail (gets the confirmation)">
          <input type="email" style={inputStyle} value={form.email} onChange={set('email')} maxLength={255} autoComplete="off" placeholder="optional" />
        </Field>
        <Field label="Mobile (with country code)">
          <input type="tel" style={inputStyle} value={form.phone} onChange={set('phone')} maxLength={32} autoComplete="off" placeholder="optional, e.g. +1 313 555 0100" />
        </Field>
        <Field label="Site">
          <select style={inputStyle} value={form.siteId} onChange={set('siteId')} required>
            <option value="" disabled>
              Select a site
            </option>
            {sites.map(s => (
              <option key={s.id} value={s.id}>
                {s.label}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Host">
          <select style={inputStyle} value={form.hostUserId} onChange={set('hostUserId')} required>
            <option value="" disabled>
              Select the host employee
            </option>
            {hosts.map(h => (
              <option key={h.id} value={h.id}>
                {h.label}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Arrives">
          <input type="datetime-local" style={inputStyle} value={form.scheduledStart} onChange={set('scheduledStart')} required />
        </Field>
        <Field label="Departs">
          <input type="datetime-local" style={inputStyle} value={form.scheduledEnd} onChange={set('scheduledEnd')} required />
        </Field>
      </div>
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
        <button type="button" style={buttonStyle()} onClick={onClose}>
          Cancel
        </button>
        <button type="submit" style={buttonStyle('primary')} disabled={busy}>
          {busy ? 'Saving…' : 'Submit for approval'}
        </button>
      </div>
    </form>
  );
};
