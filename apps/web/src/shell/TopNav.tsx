import React, { useLayoutEffect, useRef, useState } from 'react';
import { ArrowRight, LayoutGrid } from 'lucide-react';
import {
  NavigationMenu,
  NavigationMenuContent,
  NavigationMenuItem,
  NavigationMenuLink,
  NavigationMenuList,
  NavigationMenuTrigger,
  navigationMenuTriggerStyle,
} from '@/components/ui/navigation-menu';
import { cn } from '@/lib/utils';
import type { ShellNavGroup, ShellNavItem } from './AppShell.js';

/**
 * Horizontal module bar for wide screens, built on the shadcn NavigationMenu.
 *
 * Each module is a trigger whose panel lists its screens (live screens with a one-line description,
 * sample-data screens as a compact list). A module with a single screen is a plain link. Modules
 * that do not fit the bar's width, and the sample-data "preview" modules, move into a "More" panel,
 * so the bar never wraps or scrolls.
 */

/** What each module is for, shown in the panel's lead tile. */
const MODULE_HINTS: Record<string, string> = {
  dashboard: 'Site activity, trends and what needs your attention.',
  tasks: 'Approvals and decisions waiting for you.',
  visitors: 'Pre-registration, approvals and every gate movement of a visit.',
  customers: 'Customer accounts, representatives and their site visits.',
  contractors: 'Companies, workers, work orders and contractor attendance.',
  services: 'Service requests, work orders, acceptance and exceptions.',
  gate: 'Record entries and exits and review the gate log.',
  emergency: 'Who is on site right now, for muster and evacuation.',
  esg: 'Activity data and emissions for the GHG inventory.',
  admin: 'Users, roles, sign-in security and the audit trail.',
};

/** One-line descriptions of live screens. Screens without one show only their name. */
const SCREEN_HINTS: Record<string, string> = {
  '/dashboard': 'Live figures, trends and alerts',
  '/tasks': 'Everything waiting for your decision',
  '/visitors': 'Every visit, filtered by status',
  '/visitors/new': 'Pre-register a visitor for a host',
  '/visitors/approvals': 'Visits waiting for a decision',
  '/visitors/expected': 'Approved visits due to arrive',
  '/visitors/inside': 'Checked in and not yet out',
  '/visitors/completed': 'Visits that have checked out',
  '/visitors/cancelled': 'Cancelled and rejected visits',
  '/customers/accounts': 'Accounts, tiers and NDA status',
  '/customers/representatives': 'People who visit for a customer',
  '/contractors/companies': 'Contractor firms and insurance',
  '/contractors/workers': 'Workers and their inductions',
  '/contractors/work-orders': 'Who may work where, and when',
  '/contractors/attendance': 'Check contractors in and out',
  '/contractors/inside': 'Contractors on site right now',
  '/services': 'Requests waiting or in progress',
  '/services/new': 'Raise a new service request',
  '/services/work-orders': 'Approve, track and accept jobs',
  '/services/exceptions': 'Problems raised on jobs',
  '/gate/check-in': 'Let people in and out: tap, then one button',
  '/gate': 'Who is inside and today\'s gate movements',
  '/gate/activity': 'Every gate event, searchable',
  '/emergency': 'Headcount by site for muster',
  '/esg': 'Activity data behind GHG figures',
  '/admin/users': 'Accounts, roles and site access',
  '/admin/roles': 'What each role may do',
  '/admin/security': 'Two-step verification policy',
  '/admin/audit': 'Who did what, and when',
};

interface TopNavProps {
  groups: ShellNavGroup[];
  activeRoute: string;
  onNavigate: (route: string) => void;
}

const GAP = 4;
/** Room kept for the "More" trigger when some modules do not fit. */
const MORE_WIDTH = 96;

export const TopNav: React.FC<TopNavProps> = ({ groups, activeRoute, onNavigate }) => {
  const live = groups.filter(g => !g.preview);
  const preview = groups.filter(g => g.preview);
  const barRef = useRef<HTMLDivElement>(null);
  const measureRef = useRef<HTMLDivElement>(null);
  // Before the first measurement every module is shown (also what server rendering produces).
  const [fit, setFit] = useState(live.length);

  useLayoutEffect(() => {
    const bar = barRef.current;
    const measure = measureRef.current;
    if (!bar || !measure) return;
    const compute = () => {
      const widths = Array.from(measure.children).map(c => (c as HTMLElement).offsetWidth);
      const available = bar.clientWidth;
      const total = widths.reduce((t, w) => t + w + GAP, 0);
      if (total <= available && preview.length === 0) return setFit(widths.length);
      let used = MORE_WIDTH;
      let n = 0;
      for (const w of widths) {
        if (used + w + GAP > available) break;
        used += w + GAP;
        n++;
      }
      setFit(n);
    };
    compute();
    const ro = new ResizeObserver(compute);
    ro.observe(bar);
    return () => ro.disconnect();
  }, [live.length, preview.length, groups]);

  const shown = live.slice(0, fit);
  const overflow = live.slice(fit);
  const moreGroups = [...overflow, ...preview];
  const moreActive = moreGroups.some(g => g.items.some(i => i.route === activeRoute));

  return (
    <div ref={barRef} className="tw relative min-w-0 flex-1">
      {/* Off-screen copy of the triggers, used only to measure their widths. */}
      <div aria-hidden="true" className="pointer-events-none invisible absolute inset-0 overflow-hidden">
        <div ref={measureRef} className="absolute top-0 left-0 flex whitespace-nowrap" style={{ gap: GAP }}>
        {live.map(g => (
          <span key={g.id} className={cn(navigationMenuTriggerStyle(), 'px-3')}>
            {g.label}
            {g.items.length > 1 && <span className="ms-1 inline-block w-3.5" />}
          </span>
        ))}
        </div>
      </div>

      <NavigationMenu viewport={false} aria-label="Main navigation" className="max-w-none justify-start">
        <NavigationMenuList className="justify-start" style={{ gap: GAP }}>
          {shown.map((g, i) => (
            <ModuleItem key={g.id} group={g} activeRoute={activeRoute} onNavigate={onNavigate} alignEnd={i >= shown.length - 2 && moreGroups.length === 0} />
          ))}
          {moreGroups.length > 0 && (
            <NavigationMenuItem>
              <NavigationMenuTrigger className="px-3" data-active={moreActive || undefined}>
                <LayoutGrid className="me-1.5 size-4 opacity-70" aria-hidden="true" />
                More
              </NavigationMenuTrigger>
              <NavigationMenuContent className="md:right-0 md:left-auto">
                <div className="grid max-h-[min(70vh,560px)] w-[min(640px,calc(100vw-48px))] gap-1 overflow-y-auto p-1 md:grid-cols-2">
                  {overflow.map(g => (
                    <GroupSection key={g.id} group={g} activeRoute={activeRoute} onNavigate={onNavigate} />
                  ))}
                  {preview.length > 0 && (
                    <div className="md:col-span-2 mt-1 border-t border-border pt-2">
                      <div className="flex items-center gap-2 px-2 pb-1 text-xs font-semibold text-muted-foreground">
                        Preview modules <SampleTag />
                      </div>
                      <div className="grid gap-1 md:grid-cols-2">
                        {preview.map(g => (
                          <GroupSection key={g.id} group={g} activeRoute={activeRoute} onNavigate={onNavigate} hideSampleTags />
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </NavigationMenuContent>
            </NavigationMenuItem>
          )}
        </NavigationMenuList>
      </NavigationMenu>
    </div>
  );
};

/** A link that navigates in-app on a plain click and still opens in a new tab with Ctrl/Cmd or middle click. */
const RouteLink = React.forwardRef<
  HTMLAnchorElement,
  React.AnchorHTMLAttributes<HTMLAnchorElement> & { route: string; onNavigate: (route: string) => void }
>(({ route, onNavigate, onClick, children, ...rest }, ref) => (
  <a
    ref={ref}
    href={`#${route}`}
    onClick={e => {
      onClick?.(e);
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      onNavigate(route);
    }}
    {...rest}
    // Radix marks an active NavigationMenuLink with data-active="" but the shadcn
    // styles match data-[active=true]; set the value they expect.
    data-active={rest['aria-current'] === 'page' ? 'true' : undefined}
  >
    {children}
  </a>
));
RouteLink.displayName = 'RouteLink';

const ModuleItem: React.FC<{ group: ShellNavGroup; activeRoute: string; onNavigate: (route: string) => void; alignEnd: boolean }> = ({
  group,
  activeRoute,
  onNavigate,
  alignEnd,
}) => {
  const active = group.items.some(i => i.route === activeRoute);
  if (group.items.length === 1) {
    const only = group.items[0];
    return (
      <NavigationMenuItem>
        <NavigationMenuLink asChild active={active} className={cn(navigationMenuTriggerStyle(), 'flex-row px-3')}>
          <RouteLink route={only.route} onNavigate={onNavigate} aria-current={active ? 'page' : undefined}>
            {group.label}
          </RouteLink>
        </NavigationMenuLink>
      </NavigationMenuItem>
    );
  }
  const liveItems = group.items.filter(i => !i.sample);
  const sampleItems = group.items.filter(i => i.sample);
  const wide = liveItems.length > 3;
  return (
    <NavigationMenuItem>
      <NavigationMenuTrigger className="px-3" data-active={active || undefined}>
        {group.label}
      </NavigationMenuTrigger>
      <NavigationMenuContent className={alignEnd ? 'md:right-0 md:left-auto' : undefined}>
        <div className={cn('grid gap-2 p-1', wide ? 'w-[min(680px,calc(100vw-48px))] md:grid-cols-[200px_1fr]' : 'w-[min(520px,calc(100vw-48px))] md:grid-cols-[180px_1fr]')}>
          <LeadTile group={group} onNavigate={onNavigate} />
          <ul className={cn('grid content-start gap-0.5', wide && 'md:grid-cols-2')}>
            {(liveItems.length ? liveItems : sampleItems).map(item => (
              <li key={item.route}>
                <ScreenLink item={item} active={item.route === activeRoute} onNavigate={onNavigate} />
              </li>
            ))}
          </ul>
          {liveItems.length > 0 && sampleItems.length > 0 && (
            <div className="md:col-span-2 border-t border-border pt-2">
              <div className="flex items-center gap-2 px-2 pb-1 text-xs font-semibold text-muted-foreground">
                More screens <SampleTag />
              </div>
              <ul className="grid gap-0.5 sm:grid-cols-2 lg:grid-cols-3">
                {sampleItems.map(item => (
                  <li key={item.route}>
                    <NavigationMenuLink asChild active={item.route === activeRoute} className="flex-row items-center px-2 py-1.5 text-[13px] text-slate-600">
                      <RouteLink route={item.route} onNavigate={onNavigate} aria-current={item.route === activeRoute ? 'page' : undefined}>
                        {item.label}
                      </RouteLink>
                    </NavigationMenuLink>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </NavigationMenuContent>
    </NavigationMenuItem>
  );
};

/** The module's lead tile: icon, name and purpose, linking to its first screen. */
const LeadTile: React.FC<{ group: ShellNavGroup; onNavigate: (route: string) => void }> = ({ group, onNavigate }) => {
  const first = group.items.find(i => !i.sample) ?? group.items[0];
  return (
    <NavigationMenuLink asChild className="h-full min-h-[132px] justify-end bg-linear-to-b from-blue-50 to-blue-100/70 p-4 no-underline select-none hover:from-blue-100/70 hover:to-blue-100 focus:shadow-md">
      <RouteLink route={first.route} onNavigate={onNavigate}>
        <span className="grid size-9 place-items-center rounded-lg bg-blue-600 text-white shadow-sm [&_svg]:size-[18px]" aria-hidden="true">
          {group.icon}
        </span>
        <span className="mt-3 text-[15px] font-semibold text-slate-900">{group.label}</span>
        <span className="text-[12.5px] leading-snug text-slate-600">{MODULE_HINTS[group.id] ?? `Screens of the ${group.label} module.`}</span>
        <span className="mt-1 inline-flex items-center gap-1 text-xs font-semibold text-blue-700">
          Open {first.label} <ArrowRight className="size-3.5" aria-hidden="true" />
        </span>
      </RouteLink>
    </NavigationMenuLink>
  );
};

const ScreenLink: React.FC<{ item: ShellNavItem; active: boolean; onNavigate: (route: string) => void }> = ({ item, active, onNavigate }) => {
  const hint = item.sample ? 'Shows sample data' : SCREEN_HINTS[item.route];
  return (
    <NavigationMenuLink asChild active={active}>
      <RouteLink route={item.route} onNavigate={onNavigate} aria-current={active ? 'page' : undefined}>
        <span className="flex items-center gap-2 text-[13.5px] leading-none font-medium text-slate-900">
          {item.label}
          {item.sample && <SampleTag />}
        </span>
        {hint && <span className="line-clamp-1 text-[12.5px] leading-snug text-muted-foreground">{hint}</span>}
      </RouteLink>
    </NavigationMenuLink>
  );
};

/** A module listed inside "More": its name, then its screens. */
const GroupSection: React.FC<{ group: ShellNavGroup; activeRoute: string; onNavigate: (route: string) => void; hideSampleTags?: boolean }> = ({
  group,
  activeRoute,
  onNavigate,
  hideSampleTags,
}) => (
  <section className="rounded-md p-1" aria-label={group.label}>
    <div className="flex items-center gap-2 px-2 pt-1 pb-0.5 text-[13px] font-semibold text-slate-900">
      <span className="text-blue-600 [&_svg]:size-4" aria-hidden="true">
        {group.icon}
      </span>
      {group.label}
    </div>
    <ul className="grid">
      {group.items.map(item => (
        <li key={item.route}>
          <NavigationMenuLink asChild active={item.route === activeRoute} className="flex-row items-center justify-between px-2 py-1.5 ps-8 text-[13px] text-slate-600">
            <RouteLink route={item.route} onNavigate={onNavigate} aria-current={item.route === activeRoute ? 'page' : undefined}>
              {item.label}
              {item.sample && !hideSampleTags && <SampleTag />}
            </RouteLink>
          </NavigationMenuLink>
        </li>
      ))}
    </ul>
  </section>
);

const SampleTag: React.FC = () => (
  <span title="Sample data, not connected yet" className="rounded-full border border-slate-200 px-1.5 text-[10px] font-medium leading-4 text-slate-500">
    sample
  </span>
);
