#!/usr/bin/env node
/**
 * Reference barrier controller for the VMS gate relay (see docs/integrations/GATE_CONTROLLERS.md).
 * No dependencies. Environment:
 *   GATE_SECRET    the secret shown by the VMS (required)
 *   PORT           default 8443
 *   TLS_CERT, TLS_KEY  PEM files; without them it serves plain HTTP (closed plant networks only)
 *   RELAY_COMMAND  shell command that pulses the relay; without it the controller only logs
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { exec } from 'node:child_process';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';

const secret = process.env.GATE_SECRET;
if (!secret) {
  console.error('Set GATE_SECRET to the secret shown by the VMS.');
  process.exit(1);
}
const port = Number(process.env.PORT ?? 8443);
const relay = process.env.RELAY_COMMAND;
const seen = new Map(); // commandId -> expiry (ms)

function verify(ts, sig, raw) {
  const expected = Buffer.from(`v1=${createHmac('sha256', secret).update(`${ts}.${raw}`).digest('hex')}`);
  const got = Buffer.from(String(sig ?? ''));
  return got.length === expected.length && timingSafeEqual(got, expected);
}

function handle(req, res) {
  if (req.method !== 'POST') return void res.writeHead(405).end();
  const chunks = [];
  let size = 0;
  req.on('data', c => {
    size += c.length;
    if (size > 16_384) req.destroy();
    else chunks.push(c);
  });
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    const ts = String(req.headers['x-vms-timestamp'] ?? '');
    if (!verify(ts, req.headers['x-vms-signature'], raw)) return void res.writeHead(401).end('bad signature');
    if (!/^\d+$/.test(ts) || Math.abs(Date.now() / 1000 - Number(ts)) > 30) return void res.writeHead(401).end('stale');
    let cmd;
    try {
      cmd = JSON.parse(raw);
    } catch {
      return void res.writeHead(400).end();
    }
    const now = Date.now();
    if (Date.parse(cmd.expiresAt) < now) return void res.writeHead(410).end('expired');
    for (const [id, exp] of seen) if (exp < now) seen.delete(id);
    if (seen.has(cmd.commandId)) return void res.writeHead(200).end('{"duplicate":true}');
    seen.set(cmd.commandId, Date.parse(cmd.expiresAt) + 60_000);
    if (cmd.action === 'PING') return void res.writeHead(200).end('{"ok":true}');
    if (cmd.action !== 'OPEN') return void res.writeHead(400).end();
    console.log(new Date().toISOString(), `OPEN ${cmd.gate?.code} ${cmd.direction ?? ''} (${cmd.trigger}) ${cmd.reason ?? ''}`);
    if (!relay) return void res.writeHead(200).end('{"ok":true,"dryRun":true}');
    exec(relay, { timeout: 5000 }, err => {
      if (err) {
        console.error('relay command failed:', err.message);
        return void res.writeHead(500).end('relay failed');
      }
      res.writeHead(200).end('{"ok":true}');
    });
  });
}

const server = process.env.TLS_CERT
  ? https.createServer({ cert: readFileSync(process.env.TLS_CERT), key: readFileSync(process.env.TLS_KEY) }, handle)
  : http.createServer(handle);
server.listen(port, () => console.log(`barrier controller listening on ${port}${process.env.TLS_CERT ? ' (https)' : ' (http)'}`));
