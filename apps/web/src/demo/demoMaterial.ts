/**
 * Material gate sample data for the demo build: the live material screens (gate, register, expected
 * deliveries, record check) answered in the browser. Records are stamped like the real ones but carry a
 * demo fingerprint; settings changes need the VMS server.
 */
import { ApiError } from '../api/client.js';

type Decision = 'APPROVED' | 'REJECTED' | 'WAITLIST';
type Direction = 'INWARD' | 'OUTWARD';

export interface DemoMaterialEntry {
  id: string;
  reference: string;
  siteId: string;
  siteName: string;
  gateName: string | null;
  direction: Direction;
  decision: Decision;
  reason: string | null;
  supplierName: string;
  poNumber: string | null;
  invoiceNumber: string | null;
  vehicleRegistration: string | null;
  driverName: string | null;
  itemsDescription: string;
  isReturnable: boolean;
  returnDueDate: string | null;
  returned: { at: string; by: string; note: string | null } | null;
  decidedByName: string;
  decidedAt: string;
  supersedes: string | null;
  chainSeq: number;
  answers: Record<string, string>;
}

export interface DemoExpected {
  id: string;
  reference: string;
  siteId: string;
  direction: Direction;
  poNumber: string | null;
  supplierName: string;
  invoiceNumber: string | null;
  expectedDate: string;
  vehicleRegistration: string | null;
  itemsDescription: string;
  isReturnable: boolean;
  returnDueDate: string | null;
  notes: string | null;
  status: 'EXPECTED' | 'ARRIVED' | 'CANCELLED';
}

export interface DemoMaterialState {
  entries: DemoMaterialEntry[];
  expected: DemoExpected[];
  seq: number;
}

const CHECKLIST = {
  id: 'demo-checklist',
  version: 1,
  scope: 'ORGANIZATION' as const,
  items: [
    { id: 'c1', text: 'Invoice or delivery challan is with the driver', required: true },
    { id: 'c2', text: 'Seal on the truck is intact', required: true },
    { id: 'c3', text: 'Driver has a valid licence', required: true },
    { id: 'c4', text: 'Load matches the paperwork', required: false },
  ],
  changedBy: 'Demo administrator',
  changedAt: new Date(Date.now() - 20 * 86400_000).toISOString(),
  changeNote: 'Initial checklist',
};

const day = (offset: number) => new Date(Date.now() + offset * 86400_000).toISOString().slice(0, 10);
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const ref = (prefix: string, n: number) => `${prefix}-${new Date().getFullYear()}-D${String(n).padStart(5, '0')}`;

export function seedMaterialState(sites: Array<{ siteId: string; name: string }>): DemoMaterialState {
  const st: DemoMaterialState = { entries: [], expected: [], seq: 100 };
  const samples: Array<Partial<DemoMaterialEntry> & { supplierName: string; itemsDescription: string; decision: Decision; minutes: number }> = [
    { supplierName: 'Bharat Steel Coils', poNumber: 'PO-44120', vehicleRegistration: 'TN 09 BX 4411', itemsDescription: 'Cold-rolled steel coils, 12 t', decision: 'APPROVED', minutes: 35 },
    { supplierName: 'Apex Fasteners', poNumber: 'PO-44131', vehicleRegistration: 'TN 22 AC 1902', itemsDescription: 'M8 / M10 bolts, 40 boxes', decision: 'WAITLIST', reason: 'Invoice amount differs from the PO; purchasing to confirm', minutes: 70 },
    { supplierName: 'Kaveri Packaging', vehicleRegistration: 'KA 05 MN 7710', itemsDescription: 'Corrugated boxes, 6 pallets', decision: 'REJECTED', reason: 'No invoice or challan with the driver', minutes: 140 },
    { supplierName: 'Vantor Drives Service', direction: 'OUTWARD', vehicleRegistration: 'TN 07 CQ 3321', itemsDescription: 'Servo drive sent for repair', decision: 'APPROVED', isReturnable: true, returnDueDate: day(5), minutes: 260 },
    { supplierName: 'Bharat Steel Coils', poNumber: 'PO-44098', vehicleRegistration: 'TN 09 BX 4411', itemsDescription: 'Hot-rolled sheets, 9 t', decision: 'APPROVED', minutes: 60 * 26 },
  ];
  for (const site of sites) {
    for (const s of samples) {
      const n = st.seq++;
      st.entries.push({
        id: `demo-me-${n}`,
        reference: ref('MAT', n),
        siteId: site.siteId,
        siteName: site.name,
        gateName: `${site.name.split(' ')[0]} Gate 2`,
        direction: s.direction ?? 'INWARD',
        decision: s.decision,
        reason: s.reason ?? null,
        supplierName: s.supplierName,
        poNumber: s.poNumber ?? null,
        invoiceNumber: s.poNumber ? `INV-${n}` : null,
        vehicleRegistration: s.vehicleRegistration ?? null,
        driverName: 'R. Kumar',
        itemsDescription: s.itemsDescription,
        isReturnable: !!s.isReturnable,
        returnDueDate: s.returnDueDate ?? null,
        returned: null,
        decidedByName: 'Demo guard',
        decidedAt: ago(s.minutes),
        supersedes: null,
        chainSeq: n,
        answers: { c1: s.decision === 'REJECTED' ? 'NO' : 'YES', c2: 'YES', c3: 'YES', c4: 'YES' },
      });
    }
    const n = st.seq++;
    st.expected.push({
      id: `demo-ex-${n}`, reference: ref('EXP', n), siteId: site.siteId, direction: 'INWARD', poNumber: 'PO-44150', supplierName: 'Apex Fasteners',
      invoiceNumber: null, expectedDate: day(0), vehicleRegistration: 'TN 22 AC 1902', itemsDescription: 'Washers and spring pins, 12 boxes',
      isReturnable: false, returnDueDate: null, notes: null, status: 'EXPECTED',
    });
  }
  return st;
}

const forbidden = () => new ApiError(403, 'FORBIDDEN', 'You do not have permission to perform this action.');
const notFound = () => new ApiError(404, 'NOT_FOUND', 'Material entry not found.');
const str = (b: Record<string, unknown> | undefined, k: string) => (typeof b?.[k] === 'string' && (b[k] as string).trim() ? (b[k] as string).trim() : null);

function view(e: DemoMaterialEntry, st: DemoMaterialState) {
  const next = st.entries.find(x => x.supersedes === e.id);
  return {
    id: e.id, reference: e.reference, siteId: e.siteId, siteName: e.siteName, gateName: e.gateName, direction: e.direction, decision: e.decision,
    reason: e.reason, supplierName: e.supplierName, poNumber: e.poNumber, invoiceNumber: e.invoiceNumber, vehicleRegistration: e.vehicleRegistration,
    itemsDescription: e.itemsDescription, isReturnable: e.isReturnable, returnDueDate: e.returnDueDate, returnedAt: e.returned?.at ?? null, hasPhoto: false,
    decidedByName: e.decidedByName, decidedAt: e.decidedAt, supersedes: e.supersedes, supersededBy: next?.id ?? null,
    verificationCode: `DEMO${e.chainSeq}`, chainSeq: e.chainSeq,
  };
}

/** Answers a material request, or returns undefined when the path is not a material one. */
export function handleMaterial(
  method: string,
  path: string,
  params: URLSearchParams,
  body: Record<string, unknown> | undefined,
  ctx: { st: DemoMaterialState; sites: Array<{ siteId: string; name: string }>; can: (p: string) => boolean; actorName: string; organizationName: string }
): unknown {
  const { st, sites, can, actorName } = ctx;
  const allowed = new Set(sites.map(s => s.siteId));
  const reads = can('material.read') || can('material.gate_entry');

  if (method === 'GET' && path.startsWith('/api/v1/lookups/')) {
    const kind = path.slice('/api/v1/lookups/'.length);
    const q = (params.get('q') ?? '').toLowerCase();
    const pick = (values: Array<string | null>) =>
      [...new Set(values.filter((v): v is string => !!v && v.toLowerCase().includes(q)))].slice(0, 12).map(v => ({ value: v, label: v }));
    if (kind === 'suppliers') return { items: pick(st.entries.map(e => e.supplierName)) };
    if (kind === 'vehicles') return { items: pick(st.entries.map(e => e.vehicleRegistration)) };
    if (kind === 'po-numbers') return { items: pick(st.entries.map(e => e.poNumber)) };
    if (kind === 'drivers') return { items: pick(st.entries.map(e => e.driverName)) };
    return { items: [] };
  }

  if (!path.startsWith('/api/v1/material/')) return undefined;
  if (!reads && !can('material.create')) throw forbidden();
  const sub = path.slice('/api/v1/material/'.length);

  if (method === 'GET' && sub === 'setup') {
    return {
      checklist: CHECKLIST,
      seals: { company: { label: ctx.organizationName, version: 1, hasImage: false, image: null }, security: { label: 'Security', version: 1, hasImage: false, image: null } },
      organizationName: ctx.organizationName,
      can: {
        enter: can('material.gate_entry'),
        decideWaitlist: can('material.gate_entry') || can('material.approve'),
        announce: can('material.create'),
        configure: can('material.configure'),
        configureSeals: false,
        configureOrganization: false,
      },
    };
  }
  if (method === 'GET' && sub === 'checklist/history') return { items: [{ ...CHECKLIST }] };
  if (method !== 'GET' && (sub === 'checklist' || sub.startsWith('seals'))) {
    throw new ApiError(409, 'DEMO', 'Changing the checklist and seals needs the VMS server; the demo keeps the sample checklist.');
  }
  if (method === 'GET' && sub === 'check-papers') {
    const po = params.get('poNumber');
    const known = po ? st.entries.find(e => e.poNumber === po) : null;
    return {
      problems: [],
      warnings: po && !known ? [`PO ${po} is not in the sample purchase orders.`] : [],
      passed: [params.get('supplierName') ? 'Supplier named' : null, known ? `PO ${po} is open for ${known.supplierName}` : null].filter(Boolean),
      po: known ? { number: po, supplier: known.supplierName, status: 'OPEN', total: null, currency: 'INR', alreadyReceived: 0 } : null,
    };
  }
  if (method === 'GET' && sub === 'chain/verify') {
    return { records: st.entries.filter(e => allowed.has(e.siteId)).length, intact: true, problems: [], keyId: 'demo-signing-key' };
  }

  if (sub === 'expected' && method === 'GET') {
    const siteId = params.get('siteId') ?? '';
    if (!allowed.has(siteId)) throw forbidden();
    const all = params.get('status') === 'ALL';
    return { items: st.expected.filter(x => x.siteId === siteId && (all || x.status === 'EXPECTED')).map(({ siteId: _s, ...x }) => x) };
  }
  if (sub === 'expected' && method === 'POST') {
    if (!can('material.create')) throw forbidden();
    const siteId = str(body, 'siteId') ?? '';
    if (!allowed.has(siteId)) throw forbidden();
    const n = st.seq++;
    const x: DemoExpected = {
      id: `demo-ex-${n}`, reference: ref('EXP', n), siteId, direction: body?.['direction'] === 'OUTWARD' ? 'OUTWARD' : 'INWARD', poNumber: str(body, 'poNumber'),
      supplierName: str(body, 'supplierName') ?? 'Supplier', invoiceNumber: str(body, 'invoiceNumber'), expectedDate: str(body, 'expectedDate') ?? day(0),
      vehicleRegistration: str(body, 'vehicleRegistration')?.toUpperCase() ?? null, itemsDescription: str(body, 'itemsDescription') ?? '',
      isReturnable: body?.['isReturnable'] === true, returnDueDate: str(body, 'returnDueDate'), notes: str(body, 'notes'), status: 'EXPECTED',
    };
    st.expected.unshift(x);
    return { id: x.id, reference: x.reference };
  }
  const cancel = sub.match(/^expected\/([^/]+)\/cancel$/);
  if (cancel && method === 'POST') {
    if (!can('material.create')) throw forbidden();
    const x = st.expected.find(e => e.id === cancel[1] && allowed.has(e.siteId));
    if (!x) throw notFound();
    if (x.status !== 'EXPECTED') throw new ApiError(409, 'INVALID_STATE', 'Only an expected delivery can be cancelled.');
    x.status = 'CANCELLED';
    return { ok: true };
  }

  if (sub === 'entries' && method === 'GET') {
    if (!reads) throw forbidden();
    const siteId = params.get('siteId');
    const v = params.get('view') ?? 'all';
    const decision = params.get('decision');
    const q = (params.get('q') ?? '').toLowerCase();
    const superseded = new Set(st.entries.map(e => e.supersedes).filter(Boolean));
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    let rows = st.entries.filter(
      e =>
        allowed.has(e.siteId) &&
        (!siteId || e.siteId === siteId) &&
        (!decision || e.decision === decision) &&
        (!q || [e.reference, e.supplierName, e.poNumber, e.invoiceNumber, e.vehicleRegistration].some(x => x?.toLowerCase().includes(q))) &&
        (v !== 'waitlist' || (e.decision === 'WAITLIST' && !superseded.has(e.id))) &&
        (v !== 'returnables' || (e.decision === 'APPROVED' && e.isReturnable && !superseded.has(e.id) && !e.returned)) &&
        (v !== 'today' || Date.parse(e.decidedAt) >= start.getTime())
    );
    rows = rows.sort((a, b) => (v === 'waitlist' ? a.decidedAt.localeCompare(b.decidedAt) : b.decidedAt.localeCompare(a.decidedAt)));
    const limit = Number(params.get('limit') ?? 25) || 25;
    const offset = Number(params.get('offset') ?? 0) || 0;
    return { items: rows.slice(offset, offset + limit).map(e => view(e, st)), total: rows.length, limit, offset };
  }

  const record = (id: string) => {
    const e = st.entries.find(x => x.id === id && allowed.has(x.siteId));
    if (!e) throw notFound();
    return e;
  };
  const stamp = (from: Partial<DemoMaterialEntry> & Pick<DemoMaterialEntry, 'siteId' | 'supplierName' | 'itemsDescription' | 'decision'>) => {
    const n = st.seq++;
    const site = sites.find(s => s.siteId === from.siteId);
    const e: DemoMaterialEntry = {
      id: `demo-me-${n}`, reference: ref('MAT', n), siteName: site?.name ?? '', gateName: null, direction: 'INWARD', reason: null, poNumber: null, invoiceNumber: null,
      vehicleRegistration: null, driverName: null, isReturnable: false, returnDueDate: null, returned: null, decidedByName: actorName,
      decidedAt: new Date().toISOString(), supersedes: null, chainSeq: n, answers: {}, ...from,
    };
    st.entries.unshift(e);
    return view(e, st);
  };

  if (sub === 'entries' && method === 'POST') {
    if (!can('material.gate_entry')) throw forbidden();
    const siteId = str(body, 'siteId') ?? '';
    if (!allowed.has(siteId)) throw forbidden();
    const decision = (['APPROVED', 'REJECTED', 'WAITLIST'] as const).find(d => d === body?.['decision']);
    if (!decision) throw new ApiError(400, 'VALIDATION_ERROR', 'Choose let in, hold outside or send back.');
    if (decision !== 'APPROVED' && (str(body, 'reason')?.length ?? 0) < 3) throw new ApiError(400, 'VALIDATION_ERROR', 'Say why the truck is held or sent back.');
    const expectedId = str(body, 'expectedId');
    const exp = expectedId ? st.expected.find(x => x.id === expectedId) : null;
    if (exp) exp.status = 'ARRIVED';
    return stamp({
      siteId, decision, reason: decision === 'APPROVED' ? null : str(body, 'reason'), direction: body?.['direction'] === 'OUTWARD' ? 'OUTWARD' : 'INWARD',
      supplierName: str(body, 'supplierName') ?? 'Supplier', poNumber: str(body, 'poNumber'), invoiceNumber: str(body, 'invoiceNumber'),
      vehicleRegistration: str(body, 'vehicleRegistration')?.toUpperCase() ?? null, driverName: str(body, 'driverName'),
      itemsDescription: str(body, 'itemsDescription') ?? '', isReturnable: body?.['isReturnable'] === true, returnDueDate: str(body, 'returnDueDate'),
      gateName: `${sites.find(s => s.siteId === siteId)?.name.split(' ')[0] ?? ''} Gate 2`,
      answers: (body?.['answers'] as Record<string, string>) ?? {},
    });
  }

  const one = sub.match(/^entries\/([^/]+)(?:\/([a-z]+))?$/);
  if (one) {
    const [, id, action] = one;
    if (method === 'GET' && !action) {
      const e = record(id);
      const history: ReturnType<typeof view>[] = [];
      for (let cur: DemoMaterialEntry | undefined = e; cur?.supersedes; ) {
        cur = st.entries.find(x => x.id === cur!.supersedes);
        if (cur) history.push(view(cur, st));
      }
      return {
        ...view(e, st),
        payload: {
          checklist: { version: 1, items: CHECKLIST.items.map(i => ({ ...i, answer: (e.answers[i.id] as 'YES' | 'NO' | 'NA' | undefined) ?? '' })) },
          checks: { problems: [], warnings: [], passed: e.poNumber ? [`PO ${e.poNumber} checked`] : [] },
          driverName: e.driverName,
        },
        recordHash: `demo-${e.chainSeq.toString(16).padStart(8, '0')}`,
        documentSha256: null,
        integrity: { hashOk: true, signature: 'valid', linkOk: true },
        history,
        returned: e.returned,
      };
    }
    if (method === 'GET' && (action === 'photo' || action === 'document')) throw new ApiError(404, 'NOT_FOUND', 'The demo has no photos.');
    if (method === 'POST' && action === 'decide') {
      if (!can('material.gate_entry') && !can('material.approve')) throw forbidden();
      const e = record(id);
      if (e.decision !== 'WAITLIST' || st.entries.some(x => x.supersedes === e.id)) throw new ApiError(409, 'INVALID_STATE', 'Only a held truck can be decided again.');
      const decision = body?.['decision'] === 'REJECTED' ? 'REJECTED' : 'APPROVED';
      return stamp({ ...e, decision, reason: decision === 'APPROVED' ? str(body, 'reason') : str(body, 'reason') ?? 'Sent back', supersedes: e.id, returned: null });
    }
    if (method === 'POST' && action === 'returned') {
      if (!can('material.gate_entry')) throw forbidden();
      const e = record(id);
      if (!e.isReturnable || e.returned) throw new ApiError(409, 'INVALID_STATE', 'This entry is not waiting for a return.');
      e.returned = { at: new Date().toISOString(), by: actorName, note: str(body, 'note') };
      return { ok: true };
    }
  }
  throw new ApiError(404, 'NOT_FOUND', 'This part of the console needs the VMS server; the demo shows sample data only.');
}
