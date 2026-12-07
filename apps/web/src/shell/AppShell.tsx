import React, { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, ChevronRight, KeyRound, LogOut, Menu, MonitorSmartphone, Search, Shield, ShieldCheck, X, BellRing, Fingerprint } from 'lucide-react';
import { colors, radius, shadows, typography } from '@vms/ui/tokens';
import { TopNav } from './TopNav.js';

/**
 * Application frame. On wide screens: a two-row header with brand, breadcrumb, site, search and the
 * account menu, then the module bar (TopNav, a shadcn NavigationMenu). On small screens: a top bar
 * with a menu button that opens the navy navigation drawer. Pages render inside `children`.
 */

export interface ShellNavItem {
  route: string;
  label: string;
  /** Screen still shows sample data (live consoles only). */
  sample?: boolean;
}

export interface ShellNavGroup {
  id: string;
  label: string;
  icon: React.ReactNode;
  items: ShellNavItem[];
  /** Module that has no live screen yet; listed under "Preview". */
  preview?: boolean;
}

export interface ShellUser {
  name: string;
  roleLabel: string;
  detail?: string;
}

export interface ShellMenuAction {
  label: string;
  icon: React.ReactNode;
  onSelect: () => void;
  tone?: 'danger';
}

export interface AppShellProps {
  groups: ShellNavGroup[];
  activeRoute: string;
  onNavigate: (route: string) => void;
  breadcrumbs: string[];
  organizationName: string;
  user: ShellUser;
  userActions: ShellMenuAction[];
  onSearch: () => void;
  /** Site picker and any extra controls for the top bar. */
  topbarRight?: React.ReactNode;
  /** Shown above everything (e.g. an emergency banner). */
  banner?: React.ReactNode;
  children: React.ReactNode;
}

const NAV = colors.navy;

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => typeof window !== 'undefined' && window.matchMedia(query).matches);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const update = () => setMatches(mq.matches);
    update();
    mq.addEventListener('change', update);
    return () => mq.removeEventListener('change', update);
  }, [query]);
  return matches;
}

function readFlag(key: string, fallback: boolean): boolean {
  try {
    const v = window.localStorage.getItem(key);
    return v === null ? fallback : v === '1';
  } catch {
    return fallback;
  }
}

function writeFlag(key: string, value: boolean): void {
  try {
    window.localStorage.setItem(key, value ? '1' : '0');
  } catch {
    /* storage unavailable: keep the in-memory value */
  }
}

export const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map(p => p[0]!.toUpperCase())
    .join('') || '?';

export const AppShell: React.FC<AppShellProps> = ({
  groups,
  activeRoute,
  onNavigate,
  breadcrumbs,
  organizationName,
  user,
  userActions,
  onSearch,
  topbarRight,
  banner,
  children,
}) => {
  const compact = useMediaQuery('(max-width: 960px)');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(() => readFlag('vms.nav.preview', false));
  const activeGroup = groups.find(g => g.items.some(i => i.route === activeRoute))?.id ?? null;
  const [expanded, setExpanded] = useState<string | null>(activeGroup);

  useEffect(() => {
    if (activeGroup) setExpanded(activeGroup);
    if (activeGroup && groups.find(g => g.id === activeGroup)?.preview) setPreviewOpen(true);
  }, [activeGroup, groups]);
  useEffect(() => {
    if (!compact) setDrawerOpen(false);
  }, [compact]);

  const go = (route: string) => {
    onNavigate(route);
    if (compact) setDrawerOpen(false);
  };
  const live = groups.filter(g => !g.preview);
  const preview = groups.filter(g => g.preview);

  const sidebar = (
    <nav
      aria-label="Main navigation"
      style={{
        width: 'min(300px, 86vw)',
        flexShrink: 0,
        backgroundColor: NAV[900],
        color: NAV[400],
        display: 'flex',
        flexDirection: 'column',
        height: '100vh',
        position: 'fixed',
        top: 0,
        left: 0,
        zIndex: 120,
        boxShadow: shadows.modal,
        transition: 'width 160ms ease',
      }}
    >
      {/* Brand */}
      <div style={{ display: 'flex', alignItems: 'center', gap: '10px', padding: '18px 18px 14px' }}>
        <Brand organizationName={organizationName} tone="dark" />
        <button type="button" aria-label="Close navigation menu" onClick={() => setDrawerOpen(false)} style={iconButton(NAV[400], { marginLeft: 'auto' })}>
          <X size={18} />
        </button>
      </div>

      {/* Groups (scrolls inside the fixed-height frame) */}
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain', padding: '6px 12px 12px' }}>
        {live.map(g => (
          <NavGroup key={g.id} group={g} activeRoute={activeRoute} expanded={expanded === g.id} onToggle={() => setExpanded(expanded === g.id ? null : g.id)} onNavigate={go} />
        ))}
        {preview.length > 0 && (
          <div style={{ marginTop: '14px', paddingTop: '12px', borderTop: `1px solid ${NAV[800]}` }}>
            <button
              type="button"
              aria-expanded={previewOpen}
              onClick={() => {
                setPreviewOpen(!previewOpen);
                writeFlag('vms.nav.preview', !previewOpen);
              }}
              className="vms-nav-row"
              title="Modules that show sample data until they are connected"
              style={{ ...rowButton, color: NAV[500], fontSize: '12px', fontWeight: 600, padding: '6px 10px', whiteSpace: 'nowrap' }}
            >
              {previewOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              <span style={{ flex: 1 }}>Preview modules</span>
              <span style={{ fontSize: '11px', fontWeight: 500, color: NAV[500], border: `1px solid ${NAV[700]}`, borderRadius: radius.full, padding: '0 7px' }}>sample</span>
            </button>
            {previewOpen &&
              preview.map(g => (
                <NavGroup key={g.id} group={g} activeRoute={activeRoute} expanded={expanded === g.id} onToggle={() => setExpanded(expanded === g.id ? null : g.id)} onNavigate={go} />
              ))}
          </div>
        )}
      </div>

      {/* Account */}
      <div style={{ borderTop: `1px solid ${NAV[800]}`, padding: '10px 12px', display: 'grid', gap: '6px' }}>
        <UserCard user={user} actions={userActions} />
      </div>
    </nav>
  );

  const breadcrumb = (
    <nav aria-label="Breadcrumb" style={{ minWidth: 0, flex: 1 }}>
      <ol style={{ display: 'flex', alignItems: 'center', gap: '6px', listStyle: 'none', margin: 0, padding: 0, fontSize: '13px', color: colors.slate[500], minWidth: 0 }}>
        {breadcrumbs.map((b, i) => {
          const last = i === breadcrumbs.length - 1;
          return (
            <li key={`${b}-${i}`} style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0, ...(compact && !last ? { display: 'none' } : {}) }}>
              <span
                aria-current={last ? 'page' : undefined}
                style={{ color: last ? colors.slate[900] : colors.slate[500], fontWeight: last ? 600 : 400, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
              >
                {b}
              </span>
              {!last && <ChevronRight size={14} color={colors.slate[400]} />}
            </li>
          );
        })}
      </ol>
    </nav>
  );

  const searchButton = (
    <button
      type="button"
      onClick={onSearch}
      aria-label="Search"
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        height: '36px',
        padding: compact ? '0 9px' : '0 10px 0 12px',
        border: `1px solid ${colors.slate[200]}`,
        borderRadius: radius.lg,
        backgroundColor: '#ffffff',
        color: colors.slate[500],
        fontSize: '13px',
        cursor: 'pointer',
      }}
    >
      <Search size={16} />
      {!compact && (
        <>
          <span style={{ marginRight: '18px' }}>Search</span>
          <kbd style={{ fontFamily: typography.fontFamily.mono, fontSize: '11px', color: colors.slate[500], border: `1px solid ${colors.slate[200]}`, borderRadius: radius.sm, padding: '1px 5px', backgroundColor: colors.slate[50] }}>
            Ctrl K
          </kbd>
        </>
      )}
    </button>
  );

  // One element tree for both layouts: only the header contents and the drawer
  // change at the breakpoint, so the page in <main> is never unmounted (and its
  // data never re-fetched) when the window is resized across 960px.
  return (
    <div style={{ display: 'flex', minHeight: '100vh', backgroundColor: colors.slate[50] }}>
      {compact && drawerOpen && sidebar}
      {compact && drawerOpen && <div aria-hidden="true" onClick={() => setDrawerOpen(false)} style={{ position: 'fixed', inset: 0, backgroundColor: 'rgba(7, 16, 28, 0.5)', zIndex: 110 }} />}

      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
        {banner}
        <header
          className="vms-topbar"
          style={{
            position: 'sticky',
            top: 0,
            zIndex: 100,
            backgroundColor: 'rgba(255, 255, 255, 0.94)',
            backdropFilter: 'saturate(180%) blur(8px)',
            borderBottom: `1px solid ${colors.slate[200]}`,
            minWidth: 0,
          }}
        >
          {compact ? (
            <div style={{ height: '60px', display: 'flex', alignItems: 'center', gap: '12px', padding: '0 12px', minWidth: 0 }}>
              <button type="button" aria-label="Open navigation menu" onClick={() => setDrawerOpen(true)} style={iconButton(colors.slate[700])}>
                <Menu size={20} />
              </button>
              {breadcrumb}
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
                {topbarRight}
                {searchButton}
              </div>
            </div>
          ) : (
            <>
              <div style={{ height: '58px', display: 'flex', alignItems: 'center', gap: '16px', padding: '0 24px', minWidth: 0 }}>
                <Brand organizationName={organizationName} tone="light" />
                <span aria-hidden="true" style={{ width: '1px', height: '24px', backgroundColor: colors.slate[200], flexShrink: 0 }} />
                {breadcrumb}
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
                  {topbarRight}
                  {searchButton}
                  <UserCard user={user} actions={userActions} placement="header" />
                </div>
              </div>
              <div style={{ height: '46px', display: 'flex', alignItems: 'center', padding: '0 16px', borderTop: `1px solid ${colors.slate[100]}` }}>
                <TopNav groups={groups} activeRoute={activeRoute} onNavigate={onNavigate} />
              </div>
            </>
          )}
        </header>

        <main style={{ flex: 1, minWidth: 0, width: '100%', maxWidth: '1520px', margin: '0 auto', padding: compact ? '18px 16px 40px' : '28px 32px 48px', boxSizing: 'border-box' }}>{children}</main>
      </div>
    </div>
  );
};

/** Product mark with the organization name; navy text on light backgrounds, white on the drawer. */
const Brand: React.FC<{ organizationName: string; tone: 'light' | 'dark' }> = ({ organizationName, tone }) => (
  <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0, flexShrink: 0 }}>
    <span aria-hidden="true" style={{ width: '32px', height: '32px', borderRadius: radius.lg, display: 'grid', placeItems: 'center', background: `linear-gradient(135deg, ${colors.primary[500]}, ${colors.primary[700]})`, flexShrink: 0 }}>
      <Shield size={17} color="#ffffff" />
    </span>
    <span style={{ display: 'grid', minWidth: 0 }}>
      <strong style={{ color: tone === 'light' ? colors.slate[900] : '#ffffff', fontSize: '15px', letterSpacing: '0.01em', whiteSpace: 'nowrap' }}>VMS Enterprise</strong>
      <span style={{ fontSize: '12px', color: tone === 'light' ? colors.slate[500] : NAV[500], whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: '220px' }}>{organizationName}</span>
    </span>
  </div>
);

const rowButton: React.CSSProperties = {
  width: '100%',
  display: 'flex',
  alignItems: 'center',
  gap: '10px',
  border: 'none',
  background: 'none',
  cursor: 'pointer',
  borderRadius: radius.lg,
  textAlign: 'left',
};

function iconButton(color: string, extra: React.CSSProperties = {}): React.CSSProperties {
  return { display: 'grid', placeItems: 'center', width: '36px', height: '36px', border: 'none', background: 'none', color, cursor: 'pointer', borderRadius: radius.lg, ...extra };
}

const NavGroup: React.FC<{
  group: ShellNavGroup;
  activeRoute: string;
  expanded: boolean;
  onToggle: () => void;
  onNavigate: (route: string) => void;
}> = ({ group, activeRoute, expanded, onToggle, onNavigate }) => {
  const active = group.items.some(i => i.route === activeRoute);
  const single = group.items.length === 1;
  const open = expanded && !single;
  return (
    <div style={{ marginBottom: '2px' }}>
      <button
        type="button"
        aria-expanded={single ? undefined : open}
        aria-current={single && active ? 'page' : undefined}
        data-route={single ? group.items[0].route : undefined}
        onClick={() => (single ? onNavigate(group.items[0].route) : onToggle())}
        style={{
          ...rowButton,
          height: '38px',
          padding: '0 10px',
          color: active ? '#ffffff' : NAV[400],
          backgroundColor: active && single ? NAV[700] : 'transparent',
          fontSize: '14px',
          fontWeight: active ? 600 : 500,
        }}
        className="vms-nav-row"
      >
        <span style={{ display: 'grid', placeItems: 'center', color: active ? colors.primary[300] : NAV[500], flexShrink: 0 }}>{group.icon}</span>
        <span style={{ flex: 1, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{group.label}</span>
        {!single && (open ? <ChevronDown size={15} /> : <ChevronRight size={15} />)}
      </button>
      {open && (
        <div style={{ display: 'grid', gap: '1px', margin: '2px 0 6px', paddingLeft: '20px' }}>
          {group.items.map(item => {
            const current = item.route === activeRoute;
            return (
              <button
                key={item.route}
                type="button"
                aria-current={current ? 'page' : undefined}
                data-route={item.route}
                data-sample={item.sample ? 'true' : undefined}
                onClick={() => onNavigate(item.route)}
                style={{
                  ...rowButton,
                  minHeight: '34px',
                  padding: '6px 10px 6px 16px',
                  fontSize: '13px',
                  color: current ? '#ffffff' : NAV[400],
                  fontWeight: current ? 600 : 400,
                  backgroundColor: current ? NAV[700] : 'transparent',
                  boxShadow: current ? `inset 3px 0 0 ${colors.primary[500]}` : 'none',
                }}
                className="vms-nav-row"
              >
                <span style={{ flex: 1 }}>{item.label}</span>
                {item.sample && (
                  <span title="Sample data, not connected yet" style={{ fontSize: '10px', color: NAV[500], border: `1px solid ${NAV[700]}`, borderRadius: radius.full, padding: '0 6px' }}>
                    sample
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};

/** Account button and menu: in the drawer it opens upward on navy; in the header it opens downward. */
const UserCard: React.FC<{ user: ShellUser; actions: ShellMenuAction[]; placement?: 'drawer' | 'header' }> = ({ user, actions, placement = 'drawer' }) => {
  const header = placement === 'header';
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);
  return (
    <div ref={ref} style={{ position: 'relative' }}>
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Account menu for ${user.name}`}
        onClick={() => setOpen(!open)}
        style={
          header
            ? { ...rowButton, width: 'auto', gap: '8px', height: '38px', padding: '0 8px 0 4px', border: `1px solid ${open ? colors.slate[300] : 'transparent'}`, backgroundColor: open ? colors.slate[50] : 'transparent' }
            : { ...rowButton, padding: '8px 10px', backgroundColor: open ? NAV[800] : 'transparent' }
        }
        className={header ? 'vms-menu-row' : 'vms-nav-row'}
      >
        <span aria-hidden="true" style={{ width: header ? '30px' : '34px', height: header ? '30px' : '34px', borderRadius: radius.full, display: 'grid', placeItems: 'center', backgroundColor: colors.primary[600], color: '#ffffff', fontSize: '12px', fontWeight: 700, flexShrink: 0 }}>
          {initials(user.name)}
        </span>
        <span className={header ? 'vms-hide-below-xl' : undefined} style={{ display: 'grid', minWidth: 0, flex: 1, textAlign: 'left' }}>
          <span style={{ color: header ? colors.slate[900] : '#ffffff', fontSize: '13px', fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: header ? '160px' : undefined }}>{user.name}</span>
          <span style={{ color: header ? colors.slate[500] : NAV[500], fontSize: '12px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: header ? '160px' : undefined }}>{user.roleLabel}</span>
        </span>
        <ChevronDown size={15} color={header ? colors.slate[400] : NAV[500]} style={{ transform: open ? 'rotate(180deg)' : 'none', transition: 'transform 120ms', flexShrink: 0 }} />
      </button>
      {open && (
        <div
          role="menu"
          style={{
            position: 'absolute',
            ...(header ? { top: 'calc(100% + 8px)', right: 0 } : { bottom: 'calc(100% + 8px)', left: 0 }),
            width: '248px',
            backgroundColor: '#ffffff',
            borderRadius: radius.xl,
            boxShadow: shadows.modal,
            border: `1px solid ${colors.slate[200]}`,
            padding: '6px',
            zIndex: 200,
          }}
        >
          <div style={{ padding: '10px 10px 8px', borderBottom: `1px solid ${colors.slate[100]}`, marginBottom: '4px' }}>
            <div style={{ fontSize: '14px', fontWeight: 600, color: colors.slate[900] }}>{user.name}</div>
            <div style={{ fontSize: '12px', color: colors.slate[500] }}>{user.detail ?? user.roleLabel}</div>
          </div>
          {actions.map(a => (
            <button
              key={a.label}
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                a.onSelect();
              }}
              style={{ ...rowButton, padding: '9px 10px', fontSize: '13px', color: a.tone === 'danger' ? colors.status.danger.fg : colors.slate[700] }}
              className="vms-menu-row"
            >
              {a.icon}
              {a.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
};

export const menuIcons = {
  password: <KeyRound size={16} />,
  twoStep: <ShieldCheck size={16} />,
  devices: <MonitorSmartphone size={16} />,
  notifications: <BellRing size={16} />,
  passkeys: <Fingerprint size={16} />,
  signOut: <LogOut size={16} />,
  check: <Check size={16} />,
};
