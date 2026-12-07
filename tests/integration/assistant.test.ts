/**
 * Operations assistant against a stand-in Messages API: the tool loop, tools running with the
 * asking user's own permissions, contact details removed before data leaves the server, thinking
 * blocks passed back unchanged, refusal fallback requested, refusals and API errors handled,
 * switched off without a key. Requires INTEGRATION_DATABASE_URL. Skipped when unset.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ADMIN_URL, addUser, createTestEnv, type Session, type TestEnv } from './helpers.js';
import { compactForModel } from '../../apps/api/src/routes/assistant.js';

const T = '00000000-0000-0000-0000-000000000001';
const ORG = '00000000-0000-0000-0000-000000000010';
const DETROIT = '00000000-0000-0000-0000-000000000101';
const PW = 'Assistant#Test2026!x';

type Body = { model: string; messages: Array<{ role: string; content: unknown }>; tools: Array<{ name: string }>; fallbacks?: unknown; output_config?: unknown };
interface Seen {
  body: Body;
  headers: Record<string, string | string[] | undefined>;
}

describe('Operations assistant (API + PostgreSQL + stand-in Claude API)', { skip: !ADMIN_URL && 'INTEGRATION_DATABASE_URL not set' }, () => {
  let env: TestEnv;
  let admin: Session;
  let guard: Session;
  let fake: Server;
  const seen: Seen[] = [];
  /** What the stand-in does: the script maps the request number within a question to a reply. */
  let script: (body: Body, n: number) => { status?: number; json: unknown };
  let n = 0;

  const message = (content: unknown[], stop: string) => ({
    id: `msg_${Math.random().toString(36).slice(2)}`, type: 'message', role: 'assistant', model: 'claude-opus-5-5', content,
    stop_reason: stop, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 20 },
  });

  before(async () => {
    fake = createServer((req, res) => {
      let raw = '';
      req.on('data', c => (raw += c));
      req.on('end', () => {
        const body = JSON.parse(raw) as Body;
        seen.push({ body, headers: req.headers });
        const r = script(body, n++);
        res.writeHead(r.status ?? 200, { 'content-type': 'application/json' }).end(JSON.stringify(r.json));
      });
    });
    await new Promise<void>(r => fake.listen(0, '127.0.0.1', r));
    process.env['ANTHROPIC_API_KEY'] = 'sk-ant-test-placeholder';
    process.env['ANTHROPIC_BASE_URL'] = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
    env = await createTestEnv();
    await addUser(env.owner, { tenantId: T, orgId: ORG, tenantCode: 'GLOBAL-MFG', username: 'ai.admin', role: 'SUPER_ADMIN', siteIds: [DETROIT], password: PW });
    await addUser(env.owner, { tenantId: T, orgId: ORG, tenantCode: 'GLOBAL-MFG', username: 'ai.guard', role: 'SECURITY_GUARD', siteIds: [DETROIT], password: PW });
    [admin, guard] = await Promise.all([env.login('GLOBAL-MFG', 'ai.admin', PW), env.login('GLOBAL-MFG', 'ai.guard', PW)]);
  });
  after(async () => {
    await env?.close();
    fake?.closeAllConnections();
    fake?.close();
  });

  it('removes contact details and secrets and shortens lists before data goes to the model', () => {
    const out = compactForModel({ items: Array.from({ length: 40 }, (_, i) => ({ name: `P${i}`, email: 'x@y.z', mobilePhone: '+1', company: 'Acme', note: 'a'.repeat(500) })), passwordHash: 'h' }) as {
      items: unknown[];
    };
    assert.equal(out.items.length, 26);
    assert.match(String(out.items[25]), /15 more not shown/);
    const first = out.items[0] as Record<string, string>;
    assert.equal(first['email'], undefined);
    assert.equal(first['mobilePhone'], undefined);
    assert.equal(first['company'], 'Acme');
    assert.ok(first['note'].length <= 301);
    assert.ok(!JSON.stringify(out).includes('passwordHash'));
  });

  it('answers with live data fetched as the asking user, passing thinking back unchanged', async () => {
    n = 0;
    seen.length = 0;
    script = (body, i) =>
      i === 0
        ? {
            json: message(
              [
                { type: 'thinking', thinking: '', signature: 'sig-abc' },
                { type: 'tool_use', id: 'tu_1', name: 'operations_overview', input: {} },
                { type: 'tool_use', id: 'tu_2', name: 'list_visits', input: { status: 'PENDING', bogus: 'x' } },
              ],
              'tool_use'
            ),
          }
        : { json: message([{ type: 'text', text: 'There are 3 visits waiting.' }], 'end_turn') };
    const res = await admin.post('/api/v1/assistant/ask', { question: 'How many visits are waiting for approval?' });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().answer, 'There are 3 visits waiting.');
    assert.deepEqual(res.json().sources.map((s: { tool: string }) => s.tool), ['operations_overview', 'list_visits']);
    assert.equal(seen.length, 2);
    const first = seen[0];
    assert.equal(first.body.model, 'claude-opus-5-5');
    assert.equal(first.body.fallbacks, 'default', 'refusal fallback requested');
    assert.match(String(first.headers['anthropic-beta']), /server-side-fallback-2026-07-01/);
    assert.ok(first.body.tools.some(t => t.name === 'people_on_site'));
    const second = seen[1].body.messages;
    assert.deepEqual((second[1].content as Array<{ type: string; signature?: string }>)[0], { type: 'thinking', thinking: '', signature: 'sig-abc' });
    const results = second[2].content as Array<{ type: string; tool_use_id: string; content: string; is_error: boolean }>;
    assert.deepEqual(results.map(r => [r.tool_use_id, r.is_error]), [['tu_1', false], ['tu_2', false]]);
    assert.ok(!/@/.test(results[1].content), 'no e-mail addresses leave the server');
    const audit = await env.owner.query(`SELECT after_snapshot FROM audit_logs WHERE action = 'AI_QUESTION_ASKED' ORDER BY "timestamp" DESC LIMIT 1`);
    assert.deepEqual(audit.rows[0].after_snapshot.tools, ['operations_overview', 'list_visits']);
  });

  it('tools run with the asking user’s permissions: a guard cannot reach what the guard cannot open', async () => {
    n = 0;
    seen.length = 0;
    script = (_b, i) =>
      i === 0
        ? { json: message([{ type: 'tool_use', id: 'tu_a', name: 'emissions_summary', input: {} }, { type: 'tool_use', id: 'tu_b', name: 'nope', input: {} }], 'tool_use') }
        : { json: message([{ type: 'text', text: 'You cannot see that.' }], 'end_turn') };
    const res = await guard.post('/api/v1/assistant/ask', { question: 'What were our emissions?' });
    assert.equal(res.statusCode, 200, res.body);
    const results = seen[1].body.messages[2].content as Array<{ content: string; is_error: boolean }>;
    assert.equal(results[0].is_error, true);
    assert.match(results[0].content, /not allowed/);
    assert.match(results[1].content, /Unknown tool/);
  });

  it('handles refusals, API errors, bad input and the switch', async () => {
    n = 0;
    script = () => ({ json: message([], 'refusal') });
    assert.match((await admin.post('/api/v1/assistant/ask', { question: 'Something refused' })).json().answer, /can’t help/);
    n = 0;
    script = () => ({ status: 401, json: { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } } });
    const denied = await admin.post('/api/v1/assistant/ask', { question: 'Key refused?' });
    assert.equal(denied.statusCode, 503);
    assert.ok(!denied.body.includes('x-api-key'), 'upstream error text is not passed on');
    assert.equal((await admin.post('/api/v1/assistant/ask', { question: 'x' })).statusCode, 400);
    assert.equal((await admin.get('/api/v1/assistant')).json().enabled, true);
    process.env['AI_ASSISTANT_ENABLED'] = 'false';
    try {
      assert.equal((await admin.get('/api/v1/assistant')).json().enabled, false);
      assert.equal((await admin.post('/api/v1/assistant/ask', { question: 'Are you there?' })).statusCode, 503);
    } finally {
      delete process.env['AI_ASSISTANT_ENABLED'];
    }
  });
});
