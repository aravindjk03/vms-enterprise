/**
 * Signing of gate records (material gate entries): canonical JSON, SHA-256 chaining and Ed25519 signatures.
 *
 * The key pair is derived from MATERIAL_SIGNING_SECRET (falling back to EPASS_SIGNING_SECRET), so every API
 * instance with the same secret signs with the same key and a restart does not invalidate old documents.
 * Rotating the secret starts a new key; list the old public keys in MATERIAL_SIGNING_PREVIOUS_PUBLIC_KEYS
 * (comma-separated base64) so documents signed before the rotation still verify.
 *
 * Only the server holds the private key: someone who edits a database row, or a PDF, cannot produce a
 * matching signature, and the chain (each row includes the previous row's hash) shows a removed row.
 */
import { createHash, createPrivateKey, createPublicKey, hkdfSync, randomBytes, sign, verify, type KeyObject } from 'node:crypto';
import { SecretManager } from '@vms/config';

export const GENESIS_HASH = '0'.repeat(64);

/** JSON with object keys sorted at every level, so the same content always gives the same bytes. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export const sha256Hex = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');

/** The hash of one chain link: the previous link's hash followed by this record's canonical content. */
export function chainHash(prevHash: string, record: unknown): string {
  return sha256Hex(`${prevHash}\n${canonicalJson(record)}`);
}

interface SigningKey {
  id: string;
  privateKey: KeyObject;
  publicKey: KeyObject;
  publicKeyBase64: string;
}

const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

let current: SigningKey | null = null;
let previous: Map<string, KeyObject> | null = null;

function keyIdOf(rawPublic: Buffer): string {
  return sha256Hex(rawPublic).slice(0, 16);
}

function signingSecret(): string {
  const own = process.env['MATERIAL_SIGNING_SECRET'];
  return own && own.length >= 32 ? own : SecretManager.getSecret('EPASS_SIGNING_SECRET');
}

export function signingKey(): SigningKey {
  if (current) return current;
  const seed = Buffer.from(hkdfSync('sha256', signingSecret(), 'vms-record-signing', 'material-gate-entry/ed25519', 32));
  const privateKey = createPrivateKey({ key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]), format: 'der', type: 'pkcs8' });
  const publicKey = createPublicKey(privateKey);
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(ED25519_SPKI_PREFIX.length);
  current = { id: keyIdOf(raw), privateKey, publicKey, publicKeyBase64: raw.toString('base64') };
  return current;
}

function previousKeys(): Map<string, KeyObject> {
  if (previous) return previous;
  previous = new Map();
  for (const b64 of (process.env['MATERIAL_SIGNING_PREVIOUS_PUBLIC_KEYS'] ?? '').split(',').map(s => s.trim()).filter(Boolean)) {
    const raw = Buffer.from(b64, 'base64');
    if (raw.length !== 32) continue;
    previous.set(keyIdOf(raw), createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: 'der', type: 'spki' }));
  }
  return previous;
}

/** Signs a record hash; returns the base64 signature and the key id that verifies it. */
export function signHash(hash: string): { signature: string; keyId: string } {
  const key = signingKey();
  return { signature: sign(null, Buffer.from(hash, 'hex'), key.privateKey).toString('base64'), keyId: key.id };
}

/** 'valid' | 'invalid' | 'unknown-key' (signed with a key this server does not know, e.g. before a rotation). */
export function verifyHash(hash: string, signature: string, keyId: string): 'valid' | 'invalid' | 'unknown-key' {
  const key = signingKey();
  const publicKey = keyId === key.id ? key.publicKey : previousKeys().get(keyId);
  if (!publicKey) return 'unknown-key';
  try {
    return verify(null, Buffer.from(hash, 'hex'), publicKey, Buffer.from(signature, 'base64')) ? 'valid' : 'invalid';
  } catch {
    return 'invalid';
  }
}

/** A code for the printed document: 12 characters, no look-alikes (0/O, 1/I), about 60 bits of entropy. */
export function verificationCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = randomBytes(12);
  let out = '';
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return out;
}
