/**
 * Registers that replace the remaining sample screens:
 *   - sites and gates (administration)
 *   - value lists (master data) that feed the "pick or type" fields
 *   - vehicle register (with block / unblock history)
 *   - contractor certificates: qualifications and training, with expiry views
 *   - safety incidents (report, investigate, close)
 * Every query runs under the caller's tenant (row-level security); site-bound records also honour site scope.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { RouteContext } from '../app.js';
import { authorize, can, type AuthenticatedUser } from '../context.js';
import type { Tx } from '../db.js';
import { HttpError, notFound } from '../errors.js';
import { audit, CategoryCode, DateOnly, likePattern, Paging, Reason, referenceNumber, requireSite, siteScope, Uuid, withTotal } from './service/common.js';

const Text = (max: number, min = 1) => z.string().trim().min(min).max(max);
const Code = z
  .string()
  .trim()
  .min(1)
  .max(50)
  .transform(v => v.toUpperCase().replace(/[^A-Z0-9-]+/g, '-').replace(/^-|-$/g, ''))
  .refine(v => v.length > 0, 'Use letters or digits.');

const uniqueViolation = (e: unknown) => (e as { code?: string }).code === '23505';

/* ------------------------------------------------------------------ value lists */

/**
 * Lists the product ships with. A tenant's own values replace these once it has saved any for the category,
 * so administrators start from sensible choices and can trim or extend them.
 */
export const DEFAULT_LISTS: Record<string, { name: string; values: string[] }> = {
  DEPARTMENT: { name: 'Departments', values: ['Quality', 'Engineering', 'Production', 'Maintenance', 'Sales', 'Purchasing', 'Logistics', 'HR', 'Finance', 'IT', 'Management', 'EHS'] },
  VISIT_PURPOSE: { name: 'Visit purposes', values: ['Meeting', 'Interview', 'Audit', 'Training', 'Delivery', 'Maintenance', 'Plant tour', 'Product launch', 'Quality review', 'Commercial meeting'] },
  ENTRY_REQUIREMENT: { name: 'Entry requirements', values: ['PPE', 'SAFETY_BRIEFING', 'ESCORT', 'LAPTOP_DECLARATION', 'PHOTO_PERMIT', 'ID_CHECK'] },
  TRADE: { name: 'Contractor trades', values: ['Electrician', 'Welder', 'Fitter', 'Plumber', 'Mason', 'Carpenter', 'Painter', 'Rigger', 'Scaffolder', 'Crane operator', 'HVAC technician', 'Housekeeping', 'Security'] },
  SERVICE_CATEGORY: { name: 'Service categories', values: ['HVAC', 'Electrical', 'Plumbing', 'Civil', 'Robotic calibration', 'Lift maintenance', 'Fire systems', 'IT', 'Cleaning', 'Pest control'] },
  INCIDENT_TYPE: { name: 'Incident types', values: ['Near miss', 'First aid', 'Injury', 'Property damage', 'Security breach', 'Unauthorised entry', 'Fire alarm', 'Spill', 'Vehicle incident'] },
  QUALIFICATION: { name: 'Qualifications', values: ['Electrical licence', 'Welding certificate', 'Working at height', 'Confined space', 'Forklift licence', 'Crane operator', 'First aid', 'Fire warden'] },
  TRAINING_TYPE: { name: 'Training types', values: ['Site safety induction', 'Fire safety', 'Hazard communication', 'Lockout / tagout', 'Environmental awareness', 'Permit-to-work'] },
  VEHICLE_MAKE: { name: 'Vehicle makes', values: ['Tata', 'Ashok Leyland', 'Mahindra', 'Eicher', 'Volvo', 'Ford', 'Toyota', 'Freightliner', 'Isuzu'] },
};

export async function listValues(tx: Tx, category: string, q: string, limit: number) {
  const { rows } = await tx.query<{ value: string; label: string; detail: string | null; id: string | null }>(
    `SELECT name AS value, name AS label, description AS detail, id FROM master_data_records
      WHERE category = $1 AND status = 'ACTIVE' AND (effective_until IS NULL OR effective_until > now()) AND name ILIKE '%' || $2 || '%'
      ORDER BY sort_order, name LIMIT $3`,
    [category, likePattern(q) ?? '', limit]
  );
  if (rows.length) return rows;
  const own = await tx.query(`SELECT 1 FROM master_data_records WHERE category = $1 LIMIT 1`, [category]);
  if (own.rowCount) return [];
  const needle = q.trim().toLowerCase();
  return (DEFAULT_LISTS[category]?.values ?? [])
    .filter(v => v.toLowerCase().includes(needle))
    .slice(0, limit)
    .map(v => ({ value: v, label: v, detail: null, id: null }));
}

const ValueInput = z.object({
  name: Text(255),
  code: Code.optional(),
  description: z.string().trim().max(1000).optional(),
  sortOrder: z.number().int().min(0).max(10_000).optional(),
  siteId: Uuid.nullable().optional(),
});

/* ------------------------------------------------------------------ helpers */

async function gateOwnedSite(tx: Tx, gateId: string): Promise<string> {
  const { rows } = await tx.query<{ site_id: string }>(`SELECT site_id FROM gates WHERE gate_id = $1`, [gateId]);
  if (!rows[0]) throw notFound('Gate');
  return rows[0].site_id;
}

async function incidentType(tx: Tx, user: AuthenticatedUser, name: string, severity: string): Promise<string> {
  const code = name.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 50) || 'OTHER';
  const found = await tx.query<{ type_id: string }>(`SELECT type_id FROM incident_types WHERE code = $1 AND (tenant_id = $2 OR tenant_id IS NULL) ORDER BY tenant_id NULLS LAST LIMIT 1`, [code, user.tenantId]);
  if (found.rows[0]) return found.rows[0].type_id;
  const made = await tx.query<{ type_id: string }>(
    `INSERT INTO incident_types (type_id, tenant_id, code, name, severity, is_active) VALUES (uuid_generate_v4(), $1, $2, $3, $4, true) RETURNING type_id`,
    [user.tenantId, code, name, severity]
  );
  return made.rows[0].type_id;
}

const SEVERITY = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'] as const;
const INCIDENT_STATUS = ['OPEN', 'INVESTIGATING', 'CLOSED'] as const;
const NEXT_INCIDENT: Record<string, string[]> = { OPEN: ['INVESTIGATING', 'CLOSED'], INVESTIGATING: ['CLOSED'], CLOSED: ['OPEN'] };

export async function registerRegistryRoutes(app: FastifyInstance, ctx: RouteContext): Promise<void> {
  /* ---------------------------------------------------------------- sites & gates */

  app.get('/api/v1/admin/sites', async request =>
    ctx.asUser(request, async (tx, user) => {
      const scope = siteScope(user);
      const { rows } = await tx.query(
        `SELECT s.site_id AS "siteId", s.code, s.name, s.timezone AS "timeZone", s.status, s.latitude, s.longitude,
                o.name AS "organizationName", s.organization_id AS "organizationId",
                coalesce(json_agg(json_build_object('gateId', g.gate_id, 'code', g.code, 'name', g.name, 'gateType', g.gate_type, 'isActive', g.is_active)
                         ORDER BY g.name) FILTER (WHERE g.gate_id IS NOT NULL), '[]') AS gates
           FROM sites s LEFT JOIN organizations o ON o.organization_id = s.organization_id LEFT JOIN gates g ON g.site_id = s.site_id
          WHERE ($1::uuid[] IS NULL OR s.site_id = ANY($1))
          GROUP BY s.site_id, o.name ORDER BY s.name`,
        [scope]
      );
      const orgs = await tx.query(`SELECT organization_id AS "organizationId", name FROM organizations ORDER BY name`);
      return { items: rows, organizations: orgs.rows, canManage: can(user, 'SYSTEM_ADMIN_MANAGE'), canAddSites: can(user, 'SYSTEM_ADMIN_MANAGE') && scope === null };
    })
  );

  const SiteInput = z.object({
    code: Code,
    name: Text(255, 2),
    timeZone: Text(64).refine(tz => {
      try {
        new Intl.DateTimeFormat('en', { timeZone: tz });
        return true;
      } catch {
        return false;
      }
    }, 'Unknown time zone.'),
    organizationId: Uuid,
    latitude: z.number().min(-90).max(90).nullable().optional(),
    longitude: z.number().min(-180).max(180).nullable().optional(),
  });

  app.post('/api/v1/admin/sites', async (request, reply) =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'SYSTEM_ADMIN_MANAGE');
      if (siteScope(user) !== null) throw new HttpError(403, 'FORBIDDEN', 'Only organization-wide administrators add sites.');
      const b = SiteInput.parse(request.body);
      try {
        const { rows } = await tx.query<{ site_id: string }>(
          `INSERT INTO sites (tenant_id, organization_id, code, name, timezone, latitude, longitude, created_by, updated_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8) RETURNING site_id`,
          [user.tenantId, b.organizationId, b.code, b.name, b.timeZone, b.latitude ?? null, b.longitude ?? null, user.userId]
        );
        await audit(tx, user, request.id, 'SITE_CREATED', 'SITE', rows[0].site_id, { after: b });
        reply.code(201);
        return { siteId: rows[0].site_id };
      } catch (e) {
        if (uniqueViolation(e)) throw new HttpError(409, 'DUPLICATE', 'A site with this code already exists.');
        throw e;
      }
    })
  );

  app.patch('/api/v1/admin/sites/:id', async request =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'SYSTEM_ADMIN_MANAGE');
      const id = Uuid.parse((request.params as { id: string }).id);
      requireSite(user, id);
      const b = SiteInput.omit({ code: true, organizationId: true }).partial().extend({ status: z.enum(['ACTIVE', 'INACTIVE']).optional() }).parse(request.body);
      const before = await tx.query(`SELECT name, timezone, status FROM sites WHERE site_id = $1 FOR UPDATE`, [id]);
      if (!before.rows[0]) throw notFound('Site');
      await tx.query(
        `UPDATE sites SET name = coalesce($2, name), timezone = coalesce($3, timezone), status = coalesce($4, status),
                latitude = CASE WHEN $5::boolean THEN $6 ELSE latitude END, longitude = CASE WHEN $7::boolean THEN $8 ELSE longitude END,
                updated_at = now(), updated_by = $9 WHERE site_id = $1`,
        [id, b.name ?? null, b.timeZone ?? null, b.status ?? null, b.latitude !== undefined, b.latitude ?? null, b.longitude !== undefined, b.longitude ?? null, user.userId]
      );
      await audit(tx, user, request.id, 'SITE_UPDATED', 'SITE', id, { before: before.rows[0], after: b });
      return { ok: true };
    })
  );

  const GateInput = z.object({ siteId: Uuid, code: Code, name: Text(255, 2), gateType: Text(50).transform(v => v.toUpperCase().replace(/[^A-Z0-9]+/g, '_')) });

  app.post('/api/v1/admin/gates', async (request, reply) =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'SYSTEM_ADMIN_MANAGE');
      const b = GateInput.parse(request.body);
      requireSite(user, b.siteId);
      try {
        const { rows } = await tx.query<{ gate_id: string }>(
          `INSERT INTO gates (tenant_id, site_id, code, name, gate_type, created_by, updated_by) VALUES ($1, $2, $3, $4, $5, $6, $6) RETURNING gate_id`,
          [user.tenantId, b.siteId, b.code, b.name, b.gateType, user.userId]
        );
        await audit(tx, user, request.id, 'GATE_CREATED', 'GATE', rows[0].gate_id, { after: b });
        reply.code(201);
        return { gateId: rows[0].gate_id };
      } catch (e) {
        if (uniqueViolation(e)) throw new HttpError(409, 'DUPLICATE', 'This site already has a gate with that code.');
        if ((e as { code?: string }).code === '23503') throw notFound('Site');
        throw e;
      }
    })
  );

  app.patch('/api/v1/admin/gates/:id', async request =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'SYSTEM_ADMIN_MANAGE');
      const id = Uuid.parse((request.params as { id: string }).id);
      requireSite(user, await gateOwnedSite(tx, id));
      const b = z.object({ name: Text(255, 2).optional(), gateType: GateInput.shape.gateType.optional(), isActive: z.boolean().optional() }).parse(request.body);
      await tx.query(
        `UPDATE gates SET name = coalesce($2, name), gate_type = coalesce($3, gate_type), is_active = coalesce($4, is_active),
                status = CASE WHEN $4::boolean IS NULL THEN status WHEN $4 THEN 'ACTIVE' ELSE 'INACTIVE' END, updated_at = now(), updated_by = $5
          WHERE gate_id = $1`,
        [id, b.name ?? null, b.gateType ?? null, b.isActive ?? null, user.userId]
      );
      await audit(tx, user, request.id, b.isActive === false ? 'GATE_DEACTIVATED' : 'GATE_UPDATED', 'GATE', id, { after: b });
      return { ok: true };
    })
  );

  /* ---------------------------------------------------------------- value lists */

  app.get('/api/v1/admin/value-lists', async request =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'MASTERDATA_READ');
      const { rows } = await tx.query<{ category: string; active: number; total: number }>(
        `SELECT category, count(*) FILTER (WHERE status = 'ACTIVE')::int AS active, count(*)::int AS total FROM master_data_records GROUP BY category`
      );
      const counts = new Map(rows.map(r => [r.category, r]));
      const codes = [...new Set([...Object.keys(DEFAULT_LISTS), ...rows.map(r => r.category)])].sort();
      return {
        items: codes.map(code => ({
          code,
          name: DEFAULT_LISTS[code]?.name ?? code.replace(/_/g, ' ').toLowerCase().replace(/^./, c => c.toUpperCase()),
          active: counts.get(code)?.active ?? 0,
          total: counts.get(code)?.total ?? 0,
          usingDefaults: !counts.has(code) && !!DEFAULT_LISTS[code],
          defaults: DEFAULT_LISTS[code]?.values ?? [],
        })),
        canManage: can(user, 'MASTERDATA_MANAGE'),
      };
    })
  );

  app.get('/api/v1/admin/value-lists/:category', async request =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'MASTERDATA_READ');
      const category = CategoryCode.parse((request.params as { category: string }).category);
      const { rows } = await tx.query(
        `SELECT m.id, m.code, m.name, m.description, m.status, m.sort_order AS "sortOrder", m.site_id AS "siteId", s.name AS "siteName", m.updated_at AS "updatedAt"
           FROM master_data_records m LEFT JOIN sites s ON s.site_id = m.site_id WHERE m.category = $1 ORDER BY m.status, m.sort_order, m.name`,
        [category]
      );
      return { category, items: rows, defaults: rows.length ? [] : (DEFAULT_LISTS[category]?.values ?? []) };
    })
  );

  const addValue = async (tx: Tx, user: AuthenticatedUser, requestId: string, category: string, v: z.infer<typeof ValueInput>) => {
    if (v.siteId) requireSite(user, v.siteId);
    const code = v.code ?? (v.name.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 50) || 'VALUE');
    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO master_data_records (tenant_id, site_id, category, code, name, description, sort_order, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8) ON CONFLICT (tenant_id, category, code) DO NOTHING RETURNING id`,
      [user.tenantId, v.siteId ?? null, category, code, v.name, v.description ?? null, v.sortOrder ?? 0, user.userId]
    );
    if (rows[0]) await audit(tx, user, requestId, 'MASTER_DATA_ADDED', 'MASTER_DATA', rows[0].id, { after: { category, ...v, code } });
    return rows[0]?.id ?? null;
  };

  app.post('/api/v1/admin/value-lists/:category', async (request, reply) =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'MASTERDATA_MANAGE');
      const category = CategoryCode.parse((request.params as { category: string }).category);
      const body = z.union([ValueInput, z.object({ adoptDefaults: z.literal(true) })]).parse(request.body);
      if ('adoptDefaults' in body) {
        const values = DEFAULT_LISTS[category]?.values ?? [];
        let added = 0;
        for (const [i, name] of values.entries()) if (await addValue(tx, user, request.id, category, { name, sortOrder: i * 10 })) added++;
        return { added };
      }
      const id = await addValue(tx, user, request.id, category, body);
      if (!id) throw new HttpError(409, 'DUPLICATE', 'This list already has a value with that code.');
      reply.code(201);
      return { id };
    })
  );

  app.patch('/api/v1/admin/value-lists/:category/:id', async request =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'MASTERDATA_MANAGE');
      const { category, id } = z.object({ category: CategoryCode, id: Uuid }).parse(request.params);
      const b = ValueInput.omit({ code: true, siteId: true }).partial().extend({ status: z.enum(['ACTIVE', 'INACTIVE']).optional() }).parse(request.body);
      const before = await tx.query(`SELECT name, description, status, sort_order, site_id FROM master_data_records WHERE id = $1 AND category = $2 FOR UPDATE`, [id, category]);
      if (!before.rows[0]) throw notFound('Value');
      if (before.rows[0].site_id) requireSite(user, before.rows[0].site_id);
      await tx.query(
        `UPDATE master_data_records SET name = coalesce($2, name), description = coalesce($3, description), status = coalesce($4, status),
                sort_order = coalesce($5, sort_order), version = version + 1, updated_by = $6, updated_at = now() WHERE id = $1`,
        [id, b.name ?? null, b.description ?? null, b.status ?? null, b.sortOrder ?? null, user.userId]
      );
      await audit(tx, user, request.id, 'MASTER_DATA_UPDATED', 'MASTER_DATA', id, { before: before.rows[0], after: b });
      return { ok: true };
    })
  );

  /* ---------------------------------------------------------------- vehicles */

  const VehicleInput = z.object({
    registrationPlate: Text(32, 3).transform(v => v.toUpperCase().replace(/\s+/g, ' ')),
    typeCode: z.string().trim().max(50).optional(),
    fuelCode: z.string().trim().max(50).optional(),
    make: z.string().trim().max(100).optional(),
    model: z.string().trim().max(100).optional(),
    year: z.number().int().min(1950).max(2100).optional(),
    grossWeightKg: z.number().min(0).max(200_000).optional(),
  });

  app.get('/api/v1/vehicles/reference', async request =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'VEHICLE_READ');
      const [types, fuels] = await Promise.all([
        tx.query(`SELECT code, name FROM vehicle_types WHERE is_active ORDER BY name`),
        tx.query(`SELECT code, name FROM vehicle_fuel_types WHERE is_active ORDER BY name`),
      ]);
      return { types: types.rows, fuels: fuels.rows, canManage: can(user, 'VEHICLE_WRITE') };
    })
  );

  app.get('/api/v1/vehicles', async request =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'VEHICLE_READ');
      const q = Paging.extend({ view: z.enum(['all', 'active', 'blocked', 'seen']).default('all'), search: z.string().trim().max(100).optional() }).parse(request.query);
      const scope = siteScope(user);
      const where = `($1::text IS NULL OR v.registration_plate ILIKE '%' || $1 || '%' OR v.make ILIKE '%' || $1 || '%' OR v.model ILIKE '%' || $1 || '%')
        AND (CASE $2 WHEN 'active' THEN v.status = 'ACTIVE' WHEN 'blocked' THEN v.status = 'BLOCKED' WHEN 'seen' THEN last.seen_at > now() - interval '30 days' ELSE TRUE END)`;
      const params = [likePattern(q.search), q.view, scope];
      const lateral = `LEFT JOIN LATERAL (SELECT e.created_at AS seen_at, s.name AS site_name, e.supplier_name FROM material_gate_entries e JOIN sites s ON s.site_id = e.site_id
                          WHERE e.vehicle_registration = v.registration_plate AND ($3::uuid[] IS NULL OR e.site_id = ANY($3)) ORDER BY e.created_at DESC LIMIT 1) last ON TRUE`;
      const { rows } = await tx.query(
        `SELECT v.vehicle_id AS id, v.registration_plate AS "registrationPlate", t.name AS "typeName", t.code AS "typeCode", f.name AS "fuelName", f.code AS "fuelCode",
                v.make, v.model, v.year, v.gross_vehicle_weight_kg AS "grossWeightKg", v.status, v.updated_at AS "updatedAt",
                last.seen_at AS "lastSeenAt", last.site_name AS "lastSeenSite", last.supplier_name AS "lastSupplier", count(*) OVER()::int AS total
           FROM vehicles v LEFT JOIN vehicle_types t ON t.type_id = v.vehicle_type_id LEFT JOIN vehicle_fuel_types f ON f.fuel_type_id = v.fuel_type_id ${lateral}
          WHERE ${where} ORDER BY v.registration_plate LIMIT $4 OFFSET $5`,
        [...params, q.limit, q.offset]
      );
      return withTotal(rows, q, () => tx.query(`SELECT count(*)::int AS n FROM vehicles v ${lateral} WHERE ${where}`, params));
    })
  );

  app.get('/api/v1/vehicles/:id', async request =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'VEHICLE_READ');
      const id = Uuid.parse((request.params as { id: string }).id);
      const { rows } = await tx.query(
        `SELECT v.vehicle_id AS id, v.registration_plate AS "registrationPlate", t.code AS "typeCode", t.name AS "typeName", f.code AS "fuelCode", f.name AS "fuelName",
                v.make, v.model, v.year, v.gross_vehicle_weight_kg AS "grossWeightKg", v.status, v.created_at AS "createdAt"
           FROM vehicles v LEFT JOIN vehicle_types t ON t.type_id = v.vehicle_type_id LEFT JOIN vehicle_fuel_types f ON f.fuel_type_id = v.fuel_type_id WHERE v.vehicle_id = $1`,
        [id]
      );
      if (!rows[0]) throw notFound('Vehicle');
      const [history, visits] = await Promise.all([
        tx.query(
          `SELECT h.status, h.changed_at AS "changedAt", h.remarks, u.full_name AS "changedBy" FROM vehicle_status_history h LEFT JOIN users u ON u.user_id = h.changed_by
            WHERE h.vehicle_id = $1 ORDER BY h.changed_at DESC LIMIT 50`,
          [id]
        ),
        tx.query(
          `SELECT e.entry_id AS id, e.reference_number AS "reference", e.supplier_name AS "supplierName", e.direction, e.decision AS status, e.created_at AS "createdAt", s.name AS "siteName"
             FROM material_gate_entries e JOIN sites s ON s.site_id = e.site_id
            WHERE e.vehicle_registration = $1 AND ($2::uuid[] IS NULL OR e.site_id = ANY($2)) ORDER BY e.created_at DESC LIMIT 20`,
          [rows[0].registrationPlate, siteScope(user)]
        ),
      ]);
      return { ...rows[0], history: history.rows, visits: visits.rows, canManage: can(user, 'VEHICLE_WRITE') };
    })
  );

  const refId = async (tx: Tx, table: 'vehicle_types' | 'vehicle_fuel_types', code: string | undefined) => {
    if (!code) return null;
    const col = table === 'vehicle_types' ? 'type_id' : 'fuel_type_id';
    const { rows } = await tx.query<{ id: string }>(`SELECT ${col} AS id FROM ${table} WHERE code = $1`, [code]);
    if (!rows[0]) throw new HttpError(400, 'VALIDATION_ERROR', table === 'vehicle_types' ? 'Unknown vehicle type.' : 'Unknown fuel type.');
    return rows[0].id;
  };

  app.post('/api/v1/vehicles', async (request, reply) =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'VEHICLE_WRITE');
      const b = VehicleInput.parse(request.body);
      try {
        const { rows } = await tx.query<{ vehicle_id: string }>(
          `INSERT INTO vehicles (tenant_id, registration_plate, vehicle_type_id, fuel_type_id, make, model, year, gross_vehicle_weight_kg)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING vehicle_id`,
          [user.tenantId, b.registrationPlate, await refId(tx, 'vehicle_types', b.typeCode), await refId(tx, 'vehicle_fuel_types', b.fuelCode), b.make ?? null, b.model ?? null, b.year ?? null, b.grossWeightKg ?? null]
        );
        await tx.query(`INSERT INTO vehicle_status_history (history_id, tenant_id, vehicle_id, status, changed_at, changed_by, remarks) VALUES (uuid_generate_v4(), $1, $2, 'ACTIVE', now(), $3, 'Registered')`, [user.tenantId, rows[0].vehicle_id, user.userId]);
        await audit(tx, user, request.id, 'VEHICLE_REGISTERED', 'VEHICLE', rows[0].vehicle_id, { after: b });
        reply.code(201);
        return { id: rows[0].vehicle_id };
      } catch (e) {
        if (uniqueViolation(e)) throw new HttpError(409, 'DUPLICATE', 'This registration is already in the register.');
        throw e;
      }
    })
  );

  app.patch('/api/v1/vehicles/:id', async request =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'VEHICLE_WRITE');
      const id = Uuid.parse((request.params as { id: string }).id);
      const b = VehicleInput.omit({ registrationPlate: true }).partial().parse(request.body);
      const { rowCount } = await tx.query(
        `UPDATE vehicles SET vehicle_type_id = coalesce($2, vehicle_type_id), fuel_type_id = coalesce($3, fuel_type_id), make = coalesce($4, make), model = coalesce($5, model),
                year = coalesce($6, year), gross_vehicle_weight_kg = coalesce($7, gross_vehicle_weight_kg), updated_at = now() WHERE vehicle_id = $1`,
        [id, await refId(tx, 'vehicle_types', b.typeCode), await refId(tx, 'vehicle_fuel_types', b.fuelCode), b.make ?? null, b.model ?? null, b.year ?? null, b.grossWeightKg ?? null]
      );
      if (!rowCount) throw notFound('Vehicle');
      await audit(tx, user, request.id, 'VEHICLE_UPDATED', 'VEHICLE', id, { after: b });
      return { ok: true };
    })
  );

  for (const [path, status, action] of [
    ['block', 'BLOCKED', 'VEHICLE_BLOCKED'],
    ['unblock', 'ACTIVE', 'VEHICLE_UNBLOCKED'],
  ] as const) {
    app.post(`/api/v1/vehicles/:id/${path}`, async request =>
      ctx.asUser(request, async (tx, user) => {
        authorize(user, 'VEHICLE_WRITE');
        const id = Uuid.parse((request.params as { id: string }).id);
        const { reason } = z.object({ reason: Reason }).parse(request.body);
        const { rows } = await tx.query<{ status: string }>(`SELECT status FROM vehicles WHERE vehicle_id = $1 FOR UPDATE`, [id]);
        if (!rows[0]) throw notFound('Vehicle');
        if (rows[0].status === status) throw new HttpError(409, 'INVALID_STATE', status === 'BLOCKED' ? 'This vehicle is already blocked.' : 'This vehicle is not blocked.');
        await tx.query(`UPDATE vehicles SET status = $2, updated_at = now() WHERE vehicle_id = $1`, [id, status]);
        await tx.query(`INSERT INTO vehicle_status_history (history_id, tenant_id, vehicle_id, status, changed_at, changed_by, remarks) VALUES (uuid_generate_v4(), $1, $2, $3, now(), $4, $5)`, [user.tenantId, id, status, user.userId, reason]);
        await audit(tx, user, request.id, action, 'VEHICLE', id, { before: { status: rows[0].status }, after: { status }, reason });
        return { ok: true };
      })
    );
  }

  /* ---------------------------------------------------------------- contractor certificates */

  const certSql = `
    SELECT q.qualification_id AS id, 'QUALIFICATION' AS kind, q.qualification_name AS name, q.issuing_body AS issuer, q.issue_date AS "issuedOn",
           q.expiry_date AS "expiresOn", q.verification_status AS status, q.certificate_ref AS "certificate", q.worker_id AS "workerId"
      FROM contractor_qualifications q
    UNION ALL
    SELECT t.record_id, 'TRAINING', t.training_type, NULL, t.completed_date, t.expiry_date, 'VALID', t.certificate_number, t.contractor_worker_id
      FROM contractor_training_records t`;

  app.get('/api/v1/contractors/certificates', async request =>
    ctx.asUser(request, async (tx, user) => {
      authorize(user, 'CONTRACTOR_READ');
      const q = Paging.extend({
        view: z.enum(['expiring', 'expired', 'valid', 'all']).default('expiring'),
        kind: z.enum(['QUALIFICATION', 'TRAINING']).optional(),
        workerId: Uuid.optional(),
        search: z.string().trim().max(100).optional(),
      }).parse(request.query);
      const where = `(CASE $1 WHEN 'expiring' THEN c."expiresOn" BETWEEN current_date AND current_date + 30
                               WHEN 'expired' THEN c."expiresOn" < current_date OR c.status IN ('EXPIRED','REVOKED')
                               WHEN 'valid' THEN (c."expiresOn" IS NULL OR c."expiresOn" >= current_date) AND c.status = 'VALID' ELSE TRUE END)
        AND ($2::text IS NULL OR c.kind = $2) AND ($3::uuid IS NULL OR c."workerId" = $3)
        AND ($4::text IS NULL OR c.name ILIKE '%' || $4 || '%' OR w.full_name ILIKE '%' || $4 || '%' OR co.trade_name ILIKE '%' || $4 || '%')`;
      const params = [q.view, q.kind ?? null, q.workerId ?? null, likePattern(q.search)];
      const from = `FROM (${certSql}) c JOIN contractor_workers w ON w.contractor_worker_id = c."workerId" LEFT JOIN contractor_companies co ON co.company_id = w.company_id`;
      const { rows } = await tx.query(
        `SELECT c.*, w.full_name AS "workerName", w.badge_number AS "badge", co.trade_name AS "companyName",
                CASE WHEN c."expiresOn" IS NULL THEN NULL ELSE (c."expiresOn" - current_date) END AS "daysLeft", count(*) OVER()::int AS total
           ${from} WHERE ${where} ORDER BY c."expiresOn" NULLS LAST, w.full_name LIMIT $5 OFFSET $6`,
        [...params, q.limit, q.offset]
      );
      const out = await withTotal(rows, q, () => tx.query(`SELECT count(*)::int AS n ${from} WHERE ${where}`, params));
      return { ...out, canManage: can(user, 'contractor.manage_compliance') || can(user, 'CONTRACTOR_WRITE') };
    })
  );

  const CertInput = z
    .object({
      kind: z.enum(['QUALIFICATION', 'TRAINING']),
      workerId: Uuid,
      name: Text(255, 2),
      issuer: z.string().trim().max(255).optional(),
      issuedOn: DateOnly,
      expiresOn: DateOnly.optional(),
      certificate: z.string().trim().max(128).optional(),
    })
    .refine(c => !c.expiresOn || c.expiresOn >= c.issuedOn, { message: 'Expiry must be on or after the issue date.', path: ['expiresOn'] })
    .refine(c => c.kind === 'QUALIFICATION' || !!c.expiresOn, { message: 'Training needs an expiry date.', path: ['expiresOn'] });

  const mayManageCerts = (user: AuthenticatedUser) => {
    if (!can(user, 'contractor.manage_compliance') && !can(user, 'CONTRACTOR_WRITE')) throw new HttpError(403, 'FORBIDDEN', 'You do not have permission to perform this action.');
  };

  app.post('/api/v1/contractors/certificates', async (request, reply) =>
    ctx.asUser(request, async (tx, user) => {
      mayManageCerts(user);
      const b = CertInput.parse(request.body);
      const worker = await tx.query(`SELECT 1 FROM contractor_workers WHERE contractor_worker_id = $1`, [b.workerId]);
      if (!worker.rowCount) throw notFound('Worker');
      const { rows } =
        b.kind === 'QUALIFICATION'
          ? await tx.query<{ id: string }>(
              `INSERT INTO contractor_qualifications (tenant_id, worker_id, qualification_name, issuing_body, issue_date, expiry_date, certificate_ref, verified_by)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING qualification_id AS id`,
              [user.tenantId, b.workerId, b.name, b.issuer ?? null, b.issuedOn, b.expiresOn ?? null, b.certificate ?? null, user.userId]
            )
          : await tx.query<{ id: string }>(
              `INSERT INTO contractor_training_records (tenant_id, contractor_worker_id, training_type, completed_date, expiry_date, certificate_number, verified_by)
               VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING record_id AS id`,
              [user.tenantId, b.workerId, b.name, b.issuedOn, b.expiresOn, b.certificate ?? null, user.userId]
            );
      await audit(tx, user, request.id, 'CONTRACTOR_CERTIFICATE_ADDED', 'CONTRACTOR_WORKER', b.workerId, { after: { ...b, id: rows[0].id } });
      reply.code(201);
      return { id: rows[0].id };
    })
  );

  app.post('/api/v1/contractors/certificates/:id/revoke', async request =>
    ctx.asUser(request, async (tx, user) => {
      mayManageCerts(user);
      const id = Uuid.parse((request.params as { id: string }).id);
      const { reason } = z.object({ reason: Reason }).parse(request.body);
      const q = await tx.query<{ worker_id: string }>(`UPDATE contractor_qualifications SET verification_status = 'REVOKED' WHERE qualification_id = $1 AND verification_status <> 'REVOKED' RETURNING worker_id`, [id]);
      let workerId = q.rows[0]?.worker_id;
      if (!workerId) {
        // Training records have no status column: revoking ends them today.
        const t = await tx.query<{ worker_id: string }>(
          `UPDATE contractor_training_records SET expiry_date = least(expiry_date, current_date - 1) WHERE record_id = $1 RETURNING contractor_worker_id AS worker_id`,
          [id]
        );
        workerId = t.rows[0]?.worker_id;
      }
      if (!workerId) throw notFound('Certificate');
      await audit(tx, user, request.id, 'CONTRACTOR_CERTIFICATE_REVOKED', 'CONTRACTOR_WORKER', workerId, { after: { certificateId: id }, reason });
      return { ok: true };
    })
  );

  /* ---------------------------------------------------------------- safety incidents */

  const mayReadIncidents = (user: AuthenticatedUser) => {
    if (!['emergency.read', 'PTW_APPROVE', 'GATE_VIEW'].some(p => can(user, p as never))) throw new HttpError(403, 'FORBIDDEN', 'You do not have permission to see incidents.');
  };
  const mayManageIncidents = (user: AuthenticatedUser) => can(user, 'emergency.manage' as never) || can(user, 'PTW_APPROVE');

  app.get('/api/v1/safety/incidents', async request =>
    ctx.asUser(request, async (tx, user) => {
      mayReadIncidents(user);
      const q = Paging.extend({
        view: z.enum(['open', 'closed', 'all']).default('open'),
        severity: z.enum(SEVERITY).optional(),
        siteId: Uuid.optional(),
        search: z.string().trim().max(100).optional(),
      }).parse(request.query);
      if (q.siteId) requireSite(user, q.siteId);
      const where = `(CASE $1 WHEN 'open' THEN i.status <> 'CLOSED' WHEN 'closed' THEN i.status = 'CLOSED' ELSE TRUE END)
        AND ($2::text IS NULL OR i.severity = $2) AND ($3::uuid IS NULL OR i.site_id = $3) AND ($4::uuid[] IS NULL OR i.site_id = ANY($4))
        AND ($5::text IS NULL OR i.description ILIKE '%' || $5 || '%' OR i.reference_number ILIKE '%' || $5 || '%' OR t.name ILIKE '%' || $5 || '%')`;
      const params = [q.view, q.severity ?? null, q.siteId ?? null, siteScope(user), likePattern(q.search)];
      const from = `FROM incidents i JOIN sites s ON s.site_id = i.site_id LEFT JOIN incident_types t ON t.type_id = i.incident_type_id LEFT JOIN users u ON u.user_id = i.reported_by`;
      const { rows } = await tx.query(
        `SELECT i.incident_id AS id, i.reference_number AS "reference", t.name AS "typeName", i.severity, i.status, i.description, i.reported_at AS "reportedAt",
                s.name AS "siteName", i.site_id AS "siteId", u.full_name AS "reportedBy", i.source_domain AS "sourceDomain", count(*) OVER()::int AS total
           ${from} WHERE ${where}
          ORDER BY (i.status = 'CLOSED'), array_position(ARRAY['CRITICAL','HIGH','MEDIUM','LOW']::varchar[], i.severity), i.reported_at DESC LIMIT $6 OFFSET $7`,
        [...params, q.limit, q.offset]
      );
      const out = await withTotal(rows, q, () => tx.query(`SELECT count(*)::int AS n ${from} WHERE ${where}`, params));
      return { ...out, canManage: mayManageIncidents(user), canReport: true };
    })
  );

  app.get('/api/v1/safety/incidents/:id', async request =>
    ctx.asUser(request, async (tx, user) => {
      mayReadIncidents(user);
      const id = Uuid.parse((request.params as { id: string }).id);
      const { rows } = await tx.query(
        `SELECT i.incident_id AS id, i.reference_number AS "reference", t.name AS "typeName", i.severity, i.status, i.description, i.reported_at AS "reportedAt",
                s.name AS "siteName", i.site_id AS "siteId", u.full_name AS "reportedBy"
           FROM incidents i JOIN sites s ON s.site_id = i.site_id LEFT JOIN incident_types t ON t.type_id = i.incident_type_id LEFT JOIN users u ON u.user_id = i.reported_by
          WHERE i.incident_id = $1 AND ($2::uuid[] IS NULL OR i.site_id = ANY($2))`,
        [id, siteScope(user)]
      );
      if (!rows[0]) throw notFound('Incident');
      const log = await tx.query(
        `SELECT a.action, a."timestamp" AS at, a.reason, u.full_name AS "by", a.after_snapshot AS "after" FROM audit_logs a LEFT JOIN users u ON u.user_id::text = a.actor_id
          WHERE a.entity_type = 'INCIDENT' AND a.entity_id = $1 ORDER BY a."timestamp"`,
        [id]
      );
      const status = rows[0].status as string;
      return { ...rows[0], log: log.rows, next: mayManageIncidents(user) ? (NEXT_INCIDENT[status] ?? []) : [] };
    })
  );

  app.post('/api/v1/safety/incidents', async (request, reply) =>
    ctx.asUser(request, async (tx, user) => {
      mayReadIncidents(user);
      const b = z.object({ siteId: Uuid, type: Text(255, 2), severity: z.enum(SEVERITY).default('MEDIUM'), description: Text(4000, 5) }).parse(request.body);
      requireSite(user, b.siteId);
      const ref = referenceNumber('INC');
      const { rows } = await tx.query<{ incident_id: string }>(
        `INSERT INTO incidents (reference_number, tenant_id, site_id, incident_type_id, source_domain, source_transaction_id, reported_by, description, severity)
         VALUES ($1, $2, $3, $4, 'MANUAL', $1, $5, $6, $7) RETURNING incident_id`,
        [ref, user.tenantId, b.siteId, await incidentType(tx, user, b.type, b.severity), user.userId, b.description, b.severity]
      );
      await audit(tx, user, request.id, 'INCIDENT_REPORTED', 'INCIDENT', rows[0].incident_id, { after: { ...b, reference: ref } });
      reply.code(201);
      return { id: rows[0].incident_id, reference: ref };
    })
  );

  app.post('/api/v1/safety/incidents/:id/status', async request =>
    ctx.asUser(request, async (tx, user) => {
      if (!mayManageIncidents(user)) throw new HttpError(403, 'FORBIDDEN', 'You do not have permission to perform this action.');
      const id = Uuid.parse((request.params as { id: string }).id);
      const b = z.object({ status: z.enum(INCIDENT_STATUS), note: Reason }).parse(request.body);
      const { rows } = await tx.query<{ status: string; site_id: string }>(`SELECT status, site_id FROM incidents WHERE incident_id = $1 FOR UPDATE`, [id]);
      if (!rows[0]) throw notFound('Incident');
      requireSite(user, rows[0].site_id);
      if (!(NEXT_INCIDENT[rows[0].status] ?? []).includes(b.status)) throw new HttpError(409, 'INVALID_STATE', `An incident that is ${rows[0].status.toLowerCase()} cannot move to ${b.status.toLowerCase()}.`);
      await tx.query(`UPDATE incidents SET status = $2 WHERE incident_id = $1`, [id, b.status]);
      await audit(tx, user, request.id, `INCIDENT_${b.status}`, 'INCIDENT', id, { before: { status: rows[0].status }, after: { status: b.status }, reason: b.note });
      return { ok: true };
    })
  );
}
