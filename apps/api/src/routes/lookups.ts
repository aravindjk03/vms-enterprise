/**
 * Suggestions for "type or pick" fields: GET /api/v1/lookups/:kind?q=...&limit=...
 *
 * Every field with known values (supplier, PO, vehicle, driver, host, company, site, gate, ...) offers a
 * dropdown of matches while still accepting a new typed value. Each kind needs the permission of the
 * screen that uses it, and reads only the caller's organization (row-level security).
 * Items: { value, label, detail?, id? } — `value` is what goes into the field, `id` a record to link to.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { RouteContext } from '../app.js';
import { can } from '../context.js';
import { siteScope } from './service/common.js';
import { HttpError } from '../errors.js';
import { listValues } from './registry.js';

interface Kind {
  /** Any one of these permissions. */
  anyOf: string[];
  /** $1 = search text ('' for "show me the usual ones"), $2 = limit, $3 = site ids the user may see (NULL = all). */
  sql: string;
}

const like = `('%' || $1 || '%')`;

export const LOOKUPS: Record<string, Kind> = {
  suppliers: {
    anyOf: ['material.read', 'material.gate_entry', 'material.create'],
    sql: `SELECT value, max(seen) AS seen, NULL::uuid AS id, NULL AS detail, value AS label FROM (
            SELECT supplier_name AS value, created_at AS seen FROM material_gate_entries WHERE supplier_name ILIKE ${like}
            UNION ALL SELECT supplier_name, created_at FROM material_expected_deliveries WHERE supplier_name ILIKE ${like}
          ) s WHERE value <> '' GROUP BY value ORDER BY max(seen) DESC LIMIT $2`,
  },
  'po-numbers': {
    anyOf: ['material.read', 'material.gate_entry', 'material.create'],
    sql: `SELECT value, NULL::uuid AS id, max(detail) AS detail, value AS label FROM (
            SELECT po_number AS value, NULL AS detail FROM purchase_orders WHERE po_number ILIKE ${like} AND status <> 'CLOSED'
            UNION ALL SELECT po_number, supplier_name FROM material_expected_deliveries WHERE po_number ILIKE ${like} AND po_number IS NOT NULL
            UNION ALL SELECT po_number, supplier_name FROM material_gate_entries WHERE po_number ILIKE ${like} AND po_number IS NOT NULL
          ) s GROUP BY value ORDER BY value DESC LIMIT $2`,
  },
  vehicles: {
    anyOf: ['material.read', 'material.gate_entry', 'material.create', 'VEHICLE_READ', 'vehicle.read', 'GATE_VIEW'],
    sql: `SELECT value, max(id::text)::uuid AS id, max(detail) AS detail, value AS label FROM (
            SELECT registration_plate AS value, vehicle_id AS id, concat_ws(' ', make, model) AS detail FROM vehicles WHERE registration_plate ILIKE ${like}
            UNION ALL SELECT vehicle_registration, NULL, supplier_name FROM material_gate_entries WHERE vehicle_registration ILIKE ${like}
            UNION ALL SELECT vehicle_registration, NULL, supplier_name FROM material_expected_deliveries WHERE vehicle_registration ILIKE ${like}
          ) s WHERE value <> '' GROUP BY value ORDER BY value LIMIT $2`,
  },
  /** Vehicles in the register only (records that documents can be attached to). */
  'vehicle-records': {
    anyOf: ['VEHICLE_READ', 'vehicle.read', 'document.upload'],
    sql: `SELECT registration_plate AS value, vehicle_id AS id, concat_ws(' ', make, model) AS detail, registration_plate AS label FROM vehicles
           WHERE registration_plate ILIKE ${like} ORDER BY registration_plate LIMIT $2`,
  },
  drivers: {
    anyOf: ['material.read', 'material.gate_entry'],
    sql: `SELECT payload->>'driverName' AS value, NULL::uuid AS id, max(supplier_name) AS detail, payload->>'driverName' AS label
            FROM material_gate_entries WHERE coalesce(payload->>'driverName', '') <> '' AND payload->>'driverName' ILIKE ${like}
           GROUP BY payload->>'driverName' ORDER BY max(created_at) DESC LIMIT $2`,
  },
  hosts: {
    anyOf: ['VISITOR_WRITE', 'material.create', 'SERVICE_REQUEST_CREATE', 'USER_MANAGE'],
    sql: `SELECT full_name AS value, user_id AS id, email::text AS detail, full_name AS label FROM users
           WHERE is_active AND status = 'ACTIVE' AND (full_name ILIKE ${like} OR email::text ILIKE ${like} OR username::text ILIKE ${like})
           ORDER BY full_name LIMIT $2`,
  },
  'visitor-companies': {
    anyOf: ['VISITOR_WRITE', 'VISITOR_READ'],
    sql: `SELECT metadata->>'companyName' AS value, NULL::uuid AS id, NULL AS detail, metadata->>'companyName' AS label FROM visitor_transactions
           WHERE coalesce(metadata->>'companyName', '') <> '' AND metadata->>'companyName' ILIKE ${like}
           GROUP BY metadata->>'companyName' ORDER BY count(*) DESC LIMIT $2`,
  },
  persons: {
    anyOf: ['VISITOR_READ', 'document.upload'],
    sql: `SELECT coalesce(display_name, first_name || ' ' || last_name) AS value, person_id AS id, NULL AS detail,
                 coalesce(display_name, first_name || ' ' || last_name) AS label
            FROM persons WHERE coalesce(display_name, first_name || ' ' || last_name) ILIKE ${like} ORDER BY updated_at DESC LIMIT $2`,
  },
  visits: {
    anyOf: ['VISITOR_READ', 'document.upload'],
    sql: `SELECT v.reference_number AS value, v.transaction_id AS id, coalesce(p.display_name, p.first_name || ' ' || p.last_name) AS detail,
                 v.reference_number AS label
            FROM visitor_transactions v LEFT JOIN persons p ON p.person_id = v.person_id
           WHERE ($3::uuid[] IS NULL OR v.site_id = ANY($3))
             AND (v.reference_number ILIKE ${like} OR coalesce(p.display_name, p.first_name || ' ' || p.last_name) ILIKE ${like})
           ORDER BY v.created_at DESC LIMIT $2`,
  },
  companies: {
    anyOf: ['contractor.read', 'CONTRACTOR_READ', 'document.upload', 'SERVICE_REQUEST_CREATE'],
    sql: `SELECT trade_name AS value, company_id AS id, status AS detail, trade_name AS label FROM contractor_companies
           WHERE trade_name ILIKE ${like} ORDER BY trade_name LIMIT $2`,
  },
  workers: {
    anyOf: ['contractor.read', 'CONTRACTOR_READ', 'document.upload'],
    sql: `SELECT w.full_name AS value, w.contractor_worker_id AS id, c.trade_name AS detail, w.full_name AS label
            FROM contractor_workers w LEFT JOIN contractor_companies c ON c.company_id = w.company_id
           WHERE w.full_name ILIKE ${like} OR w.badge_number ILIKE ${like} ORDER BY w.full_name LIMIT $2`,
  },
  customers: {
    anyOf: ['customer.read', 'CUSTOMER_READ', 'document.upload'],
    sql: `SELECT account_name AS value, customer_account_id AS id, NULL AS detail, account_name AS label FROM customer_accounts
           WHERE account_name ILIKE ${like} ORDER BY account_name LIMIT $2`,
  },
  'customer-visits': {
    anyOf: ['customer.read', 'CUSTOMER_READ', 'document.upload'],
    sql: `SELECT reference_number AS value, transaction_id AS id, NULL AS detail, reference_number AS label FROM customer_visit_transactions
           WHERE reference_number ILIKE ${like} ORDER BY created_at DESC LIMIT $2`,
  },
  'material-entries': {
    anyOf: ['material.read', 'material.gate_entry', 'document.upload'],
    sql: `SELECT reference_number AS value, entry_id AS id, supplier_name AS detail, reference_number AS label FROM material_gate_entries
           WHERE ($3::uuid[] IS NULL OR site_id = ANY($3)) AND (reference_number ILIKE ${like} OR supplier_name ILIKE ${like})
           ORDER BY created_at DESC LIMIT $2`,
  },
  'service-requests': {
    anyOf: ['service.read', 'SERVICE_READ', 'document.upload'],
    sql: `SELECT reference_number AS value, request_id AS id, title AS detail, reference_number AS label FROM service_requests
           WHERE ($3::uuid[] IS NULL OR site_id = ANY($3)) AND (reference_number ILIKE ${like} OR title ILIKE ${like})
           ORDER BY created_at DESC LIMIT $2`,
  },
  sites: {
    anyOf: [],
    sql: `SELECT name AS value, site_id AS id, code AS detail, name AS label FROM sites
           WHERE status = 'ACTIVE' AND ($3::uuid[] IS NULL OR site_id = ANY($3)) AND (name ILIKE ${like} OR code ILIKE ${like}) ORDER BY name LIMIT $2`,
  },
  gates: {
    anyOf: ['GATE_VIEW', 'material.gate_entry', 'gate.read'],
    sql: `SELECT g.name AS value, g.gate_id AS id, s.name AS detail, g.name AS label FROM gates g JOIN sites s ON s.site_id = g.site_id
           WHERE g.is_active AND ($3::uuid[] IS NULL OR g.site_id = ANY($3)) AND (g.name ILIKE ${like} OR g.code ILIKE ${like}) ORDER BY s.name, g.name LIMIT $2`,
  },
};

const Query = z.object({ q: z.string().max(100).default(''), limit: z.coerce.number().int().min(1).max(50).default(12) });

export async function registerLookupRoutes(app: FastifyInstance, ctx: RouteContext): Promise<void> {
  app.get('/api/v1/lookups/:kind', async request =>
    ctx.asUser(request, async (tx, user) => {
      const name = (request.params as { kind: string }).kind;
      // Value lists kept under Administration → Master data ("list:DEPARTMENT", ...): readable by any signed-in user.
      if (/^list:[A-Z0-9_]{2,64}$/.test(name)) {
        const q = Query.parse(request.query);
        const rows = await listValues(tx, name.slice(5), q.q.trim(), q.limit);
        return { items: rows.map(r => ({ value: r.value, label: r.label, detail: r.detail ?? undefined, id: r.id ?? undefined })) };
      }
      const kind = LOOKUPS[name];
      if (!kind) throw new HttpError(404, 'NOT_FOUND', 'Unknown list.');
      if (kind.anyOf.length && !kind.anyOf.some(p => can(user, p as never))) throw new HttpError(403, 'FORBIDDEN', 'You do not have permission to see this list.');
      const q = Query.parse(request.query);
      // Escape LIKE wildcards so a typed % or _ is matched literally.
      const text = q.q.trim().replace(/[\\%_]/g, m => `\\${m}`);
      const { rows } = await tx.query<{ value: string; label: string; detail: string | null; id: string | null }>(kind.sql, kind.sql.includes('$3') ? [text, q.limit, siteScope(user)] : [text, q.limit]);
      return { items: rows.map(r => ({ value: r.value, label: r.label, detail: r.detail ?? undefined, id: r.id ?? undefined })) };
    })
  );
}
