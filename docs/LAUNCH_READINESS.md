# Launch Readiness

Status as of 2026-10-26, branch `claude/clever-babbage-pg96lc`. This page lists what was reviewed and fixed, how it was
verified, and what is still open. Passing these checks shows the application behaves as tested; it is not a security
certification or a compliance attestation.

## What was reviewed

1. A full code review of the API, database and web console (15 findings, all fixed; see below).
2. A UI audit of every screen in demo and live mode, for 5 roles, at 400, 1024 and 1440 px (about 430 screenshots).
3. A second pass on sign-in and access control (none existed beyond fixed seed accounts) and a design critique of
   the console, followed by a redesign (see "Sign-in and access control" and "Design").

## Sign-in and access control

| Before | Now |
|---|---|
| Users and passwords could only be created with a command-line script | **Administration → Users**: add users, edit roles and site access, reset passwords, unlock, sign out everywhere, suspend, deactivate, reactivate |
| No way to change a password | Account menu → Change password; temporary passwords must be replaced before anything else works (enforced by the API) |
| No password history | Last 5 passwords cannot be reused (migration 010, `user_password_history`, append-only for the app role) |
| Nothing stopped an administrator granting more than they hold | Escalation guard shared by API and demo (`canAssignRole`): site admins grant only roles within their own permissions and sites; nobody changes their own access; the last super admin stays |
| Access changes were not explained | Every change needs a reason, stored with before/after values in the audit log |
| The dashboard returned every count to every role | Counts a role may not read come back empty; the Overview hides them |
| The audit ledger showed raw codes and IDs | Plain-language actions, the person's name, filters by action, record type, time and person |
| The demo had a role switcher and no sign-in | Demo accounts sign in with a password and see only their role's screens; Users, Roles, Sign-in security, Overview and the audit log behave as in production with sample data kept in the browser |
| A stolen password was enough to sign in | Two-step verification with authenticator apps (TOTP, RFC 6238): QR setup, single-use codes, 10 recovery codes, secrets encrypted at rest (AES-256-GCM), wrong codes count towards the lockout (migration 011) |
| No way to insist on a second factor | Organization policy "require two-step verification for administrators"; affected administrators must set it up before anything else works and cannot turn it off |
| A lost phone meant a locked-out user | Administrators reset a user's two-step verification with a reason; the user's sessions end |
| Users could not see where they were signed in | Account menu → Signed-in devices: browser, address and last use per device; sign out one or all others |

## Design

* **Shell**: navy sidebar with collapsible groups, preview modules folded away, an account menu (change password, sign
  out), a slim top bar with breadcrumb, site switcher and search; drawer navigation on phones.
* **Sign-in**: split layout with the product promise on the left, show/hide password, Caps Lock hint, policy checklist
  when choosing a password.
* **Overview** replaces the sample analytics of the old executive dashboard: greeting, the figures the role may see,
  "needs your attention" (visit, request and work-order approvals, work awaiting acceptance, open exceptions, failed
  sign-ins in the last 24 hours), latest visits and recent activity.
* **Consistency**: one KPI card style, sentence-case table headers and status pills with a dot, calmer radius and
  shadows, no "LIVE DATA" badges on every page, visible keyboard focus, reduced-motion support.
* **Sample data** uses fictional organizations only; a test fails if a real company name returns.

## Fixed: security and data correctness

| Area | Problem | Fix |
|---|---|---|
| Visitor approvals | A receptionist (or guard, service manager) who also held the HOST role could approve any visit at the site, because the host-only rule checked only the primary role | The rule applies whenever the approval right comes only from HOST, whichever role is primary |
| Provider management | A site-scoped manager could block a provider tenant-wide and remove its authorizations at other sites; unknown owner ids caused 500s | Site-scoped managers change authorizations at their own sites only; provider-wide fields need a tenant-wide admin when the provider serves other sites; owners validated |
| GHG ledger | Two quick journey corrections could leave the original GHG record active next to the latest one (double counting) | Supersession walks the whole correction chain |
| Sessions | Two tabs refreshing at once was treated as token theft and signed the user out everywhere | Short grace window answers "retry" for a just-rotated token; theft detection unchanged after it |
| Rate limits | Behind a reverse proxy all users shared one budget (10 sign-ins/min for the whole company) | Per-user limit for signed-in traffic, per-account and per-address sign-in limits, warning when `TRUST_PROXY` is off behind a proxy |
| Roles | Only 6 of 19 roles existed per tenant, so HOST, RECEPTIONIST, SECURITY_MANAGER, AUDITOR, … could not be assigned | Migration 009 adds the full catalog to every tenant and seeds it for new tenants |
| Service requests | Schedules accepted any request id (500 on unknown ids) and never moved the request on; a request whose work orders were all rejected was stuck | Linked requests validated and advanced; such requests can be cancelled; "fulfilled" requires completed work |
| Evidence | Evidence could not be corrected after a reviewer returned a completion | Replaceable while work is open (never during review); earlier evidence kept in the progress log and audit trail |
| Dates | Calendar dates were serialized as UTC instants and could show the previous day | DATE columns are returned and displayed as plain dates |
| Child-table isolation | `service_work_locations` had no row-level security (migration 008, earlier) | Parent-scoped policy |

## Fixed: web console

* **Role-based menus** are built from the permissions the server grants across all of a user's roles. Screens backed by
  live data come first; screens that still show sample data are tagged "sample" or grouped under **Preview**.
* **Demo mode** is used only by demo builds or a host with no API. If the server is briefly unreachable, the console
  shows a retry screen; it never falls back to sample data.
* **Responsive layout**: the menu becomes a drawer below 900 px, the menu list scrolls, and every screen fits without
  horizontal page scrolling at 400, 1024 and 1440 px.
* **Styling**: the Visitor, Customer, Kiosk and Gate screens were written with Tailwind classes, but Tailwind was never
  installed, so they rendered unstyled. Tailwind 4 utilities are now built in, scoped so the rest of the UI is unchanged.
* **Navigation**: menu groups list one entry per distinct screen (previously up to 10 entries opened the same screen);
  Visitor items and Task Center tabs follow the selected menu item; "New Transaction" no longer opens the visitor form.
* **Honest controls**: no developer state switcher, no `alert()` placeholders (toasts instead), Export CSV downloads a
  file, AI Copilot states it is not connected, the live header no longer shows a simulated emergency siren, sample
  notifications or sync states.
* **Live data screens**: visitor register pages through all visits and lets the operator pick the gate (active gates
  only, own site first); audit tables page with totals; service lists keep Status visible.
* **Contractor, customer and operations modules** replace their sample screens (see below). Screens load on first use,
  so the sign-in page and everyday console download about a third of the former script (main 378 kB plus cached
  React and vendor chunks, previously one 1,066 kB file).

## Fixed: second review pass (seeded data, three roles, 390 and 1440 px)

| Area | Problem | Fix |
|---|---|---|
| API correctness | Handlers called `reply.send()` inside the database transaction, so the response left before COMMIT. A client acting on it at once could read uncommitted state: a second company with the same tax ID was accepted, and a replayed refresh token's "all sessions revoked" was not yet visible. Integration runs failed intermittently (4 of 5 runs) | Bodies are returned and sent after the commit (13 handlers); a test fails the build if `reply.send()` appears inside a transaction again. 6 of 6 consecutive integration runs pass |
| Navigation | The address never changed: reload went to the dashboard, Back left the app, links could not be shared; choosing the current menu item did not leave a detail page | Routes and open records live in the address (`#/contractors/work-orders/<id>`): reload, Back/Forward and links work, and the approvals inbox opens the record itself |
| Tables on phones | Wrapped columns could shrink to one character, breaking words letter by letter | Wrapping columns keep a readable width and the table scrolls sideways, with a shaded edge where more columns are hidden |
| Visitor register | Approve/Reject shown to people the server refuses (the registrar, a host for others' visits); reject and cancel were one click with no reason; every filter page was titled "Visitor register" | Buttons follow the server's rules; reject and cancel ask for a reason kept in the audit log; each menu view has its own title; host/site and scheduled/arrival grouped so actions fit |
| Gate check-in | A refusal was one run-on sentence; checking a worker out required choosing a work order first | Each refusal reason on its own line; check-out uses the entry gate when none is chosen |
| Wording | "1 visits", "Ehs manager", "Oem customer", raw activity codes for contractor and customer actions, full dates for today's times | Plurals, acronyms (EHS, ESG, OEM, NDA, HR, IT), plain-language activity for every new action, "Today, 3:32 PM" |
| Details | Expired insurance shown only in red; "Mark complete" offered while workers were on site; the work-order decision packed into one field; the new work-order form started without a site; the muster printout included the menu and showed "Today" | "Expired" spelled out; completion disabled with the reason; approver and decision note shown separately; the user's site preselected; print shows only the list, with the full date and time |
| Phones and work orders | On a phone the visitor register hid status and actions off-screen; at 1440 px the work-order Status column was cut off | Visitor register shows one card per visit below 640 px; work orders merge contractor and site, and assigned and on-site counts, so every column fits |

## Added: contractor, customer and operations modules (migration 012)

| Area | What works |
|---|---|
| Contractor companies & contracts | Register (duplicate tax IDs refused), edit, suspend/reactivate with a recorded reason; contracts limited to authorized sites and dates |
| Workers | Directory, badge numbers, suspension also ends the worker's active assignments |
| Work orders | Raised inside a contract's period and sites → approved or rejected by someone other than the requester → held/resumed → completed or cancelled only when nobody is on site |
| Assignments & permits | Workers of the same company, active, within dates; headcount cap enforced; permits to work issued by EHS (`PTW_APPROVE`) for a zone at the work-order site, at most 31 days, revocable |
| Gate check-in | Decided by the server with every failed condition listed (company status and insurance, contract, work order and its dates, worker status and medical fitness, assignment, permit to work, headcount, already on site); refusals are written to the gate ledger and audit log; first entry starts the work order; check-out records hours |
| Customers | Accounts (duplicate tax IDs refused), representatives with exactly one primary contact |
| My approvals | One inbox for visitor, contractor work-order, service request, service work-order and completion decisions; items you raised are left out |
| Gate desk & muster | Today's movements and refusals, people on site per site with overstay flags, CSV export (spreadsheet-formula safe) and print |
| GHG ledger | Activities and totals by source and category; unmapped activities counted as awaiting calculation, nothing estimated |

Database (migration 012): decision and audit columns on work orders, status reasons, representative contact fields,
unique partial indexes that make a double check-in or duplicate active assignment impossible even under concurrency,
and list indexes. Permissions: `CONTRACTOR_APPROVE` is now held by site administrators, organization administrators
and EHS managers, and `CONTRACTOR_GATE_CHECKIN` by security managers, guards, gate operators and site administrators
(previously only super administrators could run these duties).

API audit fixes in the same change: database constraint errors return 400/409 without SQL detail instead of 500;
`PUT` allowed by CORS; list totals stay correct past the last page; unknown visitor types are a 400; visitor check-in
refused after the visit window or more than 12 hours early; a flaky approval-engine test made deterministic.
* **Content**: no internal build-part references in the UI; the sample tenant is fictional (Northwind Tyres &
  Polymers) and sample contacts use the reserved `.example` mail domain.

## Added: top navigation bar and site activity dashboard

* **shadcn/ui structure.** `components.json`, the `@/` alias (Vite and `tsconfig.json`), `cn()` in
  `apps/web/src/lib/utils.ts`, theme variables mapped to the existing blue/slate tokens in
  `apps/web/src/styles/tailwind.css`. Dependencies: `radix-ui`, `class-variance-authority`, `clsx`, `tailwind-merge`,
  `tw-animate-css` (`lucide-react` was already used).
* **Navigation.** On screens wider than 960px the left rail is replaced by a two-row header: brand, breadcrumb, site
  switcher, search and account menu, then one `NavigationMenu` per module. Menus that don't fit the width move into
  "More" (measured, not guessed), as do preview modules. Below 960px the drawer is unchanged. The layout keeps one
  element tree at both widths, so resizing across the breakpoint no longer remounts the page and re-requests its data.
* **Site activity dashboard** (`apps/web/src/components/ui/operations-dashboard.tsx`, adapted from the supplied
  creator dashboard; `apps/web/src/views/live/SiteActivity.tsx` feeds it). Figures come from
  `GET /api/v1/dashboard/analytics?days=7|30|90|364&siteId&tz` (`apps/api/src/routes/analytics.ts`): daily series for the
  current and previous period, visit funnel, show-up rate, visit types, a weekday × hour heatmap, people on site and a
  per-site table. Sections the role can't read (visitors, contractors, gate) are omitted, every query runs under RLS and
  the user's site scope, and a site outside that scope is refused (403). Days are counted in the browser's time zone.
* The supplied `creator-dashboard.tsx` and `navigation-menu.tsx` are kept verbatim in `components/ui`; the demo files
  were not added because they import `next/link` and this is a Vite app (hash routes are used instead).

## Added: simple check-in and role-shaped menus

* **Check in / out** (`/gate/check-in`, `apps/web/src/views/live/operations/QuickCheckIn.tsx`), written for people who
  read little: two big coloured buttons (Coming in / Going out), one search box that also takes a pass or badge
  scanner, large person cards with a green IN / blue OUT or red STOP mark, one huge LET IN / LET OUT button, and a
  full green confirmation that resets by itself. The gate is chosen once and remembered. Measured in the browser:
  1.4 s from pressing "Sign in" to a visitor checked in, gate choice included.
* `GET /api/v1/gate/lookup?gateId&q` (`apps/api/src/routes/gate.ts`) lists who is expected and who is inside at the
  gate's site, each with the next step or the reasons why not. Contractor rules come from the same function the
  check-in uses (`contractorEntryReasons`), so the preview and the check-in can never disagree; the guard no longer
  picks a work order. Pressing "Turn away" on a refused worker records the refusal in the gate log.
* **Reception desks can check visitors in and out.** The receptionist role listed `visitor.checkin` but the API asked
  for gate permissions it does not hold; visitor check-in/out now require `visitor.checkin` / `visitor.checkout`,
  which every gate role and the receptionist hold. Approval is still refused to reception.
* **Role-shaped menus** (`apps/web/src/views/live/roleScope.ts`): front-line staff (guard, gate operator,
  receptionist) see only their job's screens — 13, 13 and 12 instead of 76, 42 and 51; preview screens are shown to
  tenant-wide administrators only. A user who also holds a non-front-line role keeps that role's menu.
* **ESG contact masking** now reaches the API: customer representatives' and contractor companies' phone and e-mail
  are null for ESG roles (the policy engine already defined the mask; the live routes did not apply it).
* Role sweep in the browser, one user per role (19): every menu screen opens with no "not part of your role", no
  403/500 response and no console error; 1,347 attempts to open screens outside a role's menu were all refused; the
  action buttons on visitor, contractor, customer, service, ESG and gate screens match each role's permissions.

## Added: material gate entry and duplicate-role clean-up (migration 013)

* **Duplicate roles**: GATE_OPERATOR had the same permissions as SECURITY_GUARD — holders moved to SECURITY_GUARD,
  role retired (not grantable; an old token still maps to guard permissions). HR no longer approves visitors (HR equalled
  HR_MANAGER); LEGAL_USER no longer verifies documents or reads the audit log (it equalled LEGAL). 18 roles per tenant.
* **Material gate** (`apps/api/src/routes/material/`, `apps/web/src/views/live/material/`): guard screen with expected
  deliveries, live PO / invoice checks, administrator-owned versioned checklist (`material.configure`), load photo,
  APPROVED / WAITLIST / REJECTED decided by the guard, waiting-outside queue with waiting time, returnables with due
  dates, register with integrity banner, settings (checklist, two seals, chain check), public verification page.
* **Tamper evidence**: append-only tables (trigger + SELECT/INSERT-only grants), per-tenant SHA-256 hash chain,
  Ed25519 signature (`MATERIAL_SIGNING_SECRET`), PDF stored once with its SHA-256, verification by random 12-character
  code or by file fingerprint through SECURITY DEFINER lookups. Verified: the app role cannot UPDATE/DELETE; an owner
  editing a row behind the API's back is reported by the record, the chain check and the public page.
* Browser fix found while testing: the content security policy blocked `blob:` images, so load photos never attached;
  `img-src` now allows `blob:`.

## Verification (run on Node 22.22, PostgreSQL 16.15)

| Check | Result |
|---|---|
| `npx tsc --noEmit` | 0 errors (also from a clean clone of the branch) |
| `npm test` | 344 / 344 pass |
| `npm run test:integration` | 60 / 60 pass (below; 5 material gate scenarios added) |
| Migrations | fresh database: 13 applied, 18 roles per tenant; re-run: no-op |
| `npm run build:web` | builds with no size warnings; main script 378 kB (92 kB gzip) + React 219 kB + vendor 53 kB, screens loaded on demand |
| `npm audit` and `npm audit --omit=dev --audit-level=high` | 0 vulnerabilities |
| Screen sweep | live: 281 screen visits per width for admin, service manager, EHS lead, guard and host at 390 and 1440 px; no horizontal overflow, no menu item blocked, no console or page errors. Demo: 7 demo accounts signed in, menus checked against their roles |
| Browser workflows | Two-step: set up from the account menu with the QR code → 10 recovery codes → require it for administrators → sign in with password + code (wrong code refused) → sign in with a recovery code → a site administrator without it is sent to the setup page and reaches the console only after setting it up. Access: create user → one-time password → edit roles → reset (old password refused) → forced change at first sign-in → role-limited menu → suspend (sign-in refused) → own account read-only. Service (5 roles, 19 steps) and Visitor workflows from the first pass |
| Sessions | reload keeps the session; sign-out survives reload and clears all cookies |

Integration scenarios: migrations are recorded and re-runs are no-ops; drift detection; refusal to run as a role that
bypasses RLS; RLS in the database; generic login errors and lockout; visitor lifecycle with segregation of duties
(including a receptionist who is also a host); tenant isolation; refresh rotation, parallel-tab refresh and reuse
detection, readable session hint, logout; malformed/forged requests and security headers; 5 access-administration
scenarios (temporary password and forced change, escalation guards, roles/sites/lockout/reset/deactivate with audit
and password history, tenant isolation, permission-shaped dashboard and audit log); 8 two-step verification scenarios
(encrypted setup confirmed by a code, password-only step issues no session, wrong/replayed/forged codes refused,
recovery codes single-use and replaceable, lockout from wrong codes, an unreadable secret not counted against the user,
administrator reset, organization policy for
administrators only, own devices listed and signed out); and 12 Service scenarios
(providers, request lifecycle, eligibility, conflicts, milestones, evidence correction, transport and GHG capture with
correction chains, recurrence, analytics, provider site scoping, request/schedule consistency, child-table RLS).

## Not done or not verified

Updated 2026-12-07 (branch `claude/practical-tesla-e2io1q`). Since the list below was first written, the sample
screens were replaced by live ones, e-mail/SMS delivery, single sign-on, passkeys, document upload, barrier
controllers and the assistant were built (see [`integrations/README.md`](integrations/README.md)), the Docker image
was built and run, and load and security tests were run three times
([`testing/load-and-security-test-report.md`](testing/load-and-security-test-report.md)).

* **CI on GitHub** still has not run: GitHub refuses to start Actions jobs on this account ("account is locked due to a
  billing issue"). Every step of the workflow (audit, typecheck, unit and integration tests, web and demo builds,
  Docker image) was run outside GitHub and passed. The account owner can clear this under GitHub → Settings → Billing.
* **Integrations need real accounts to be proven end to end**: SMTP, Twilio, an OpenID Connect provider and a barrier
  controller were tested against local stand-ins that check the protocol (signatures, TLS rules, OIDC state, nonce
  and PKCE), not against the live services.
* **SAML** single sign-on is not built (OpenID Connect is).
* **`PUBLIC_BASE_URL`** must be set in production: QR codes, e-mailed links, password reset and passkeys use it.
  **`MATERIAL_SIGNING_SECRET`**, **`MFA_ENCRYPTION_KEY`** and **`DOCUMENT_ENCRYPTION_KEY`** should be set and kept
  stable; without them keys are derived from `JWT_SECRET` (the server logs a warning).
* **Several API instances**: rate limits are kept in memory per instance; behind a load balancer each instance has its
  own budget.
* **Not tested**: an accessibility audit (keyboard, screen readers, contrast), browsers other than Chromium, backup and
  restore, long soak tests, and a penetration test by an independent party.
