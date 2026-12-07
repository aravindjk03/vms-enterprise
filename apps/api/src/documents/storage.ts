/**
 * Encrypted document storage.
 *
 * Every file is encrypted with AES-256-GCM before it leaves the API process. The key is
 * DOCUMENT_ENCRYPTION_KEY (32 bytes, base64 or hex); without it a key is derived from JWT_SECRET (a
 * warning is logged, and rotating JWT_SECRET would make stored files unreadable, so production should
 * set its own key). Each stored object is: "VMSD1" | 12-byte IV | 16-byte tag | ciphertext, and the
 * tenant id and storage key are bound in as additional authenticated data, so a file copied into
 * another tenant's record does not decrypt.
 *
 * Backends (DOCUMENT_STORAGE):
 *   - database (default): ciphertext in document_blobs, under row-level security.
 *   - filesystem: ciphertext under DOCUMENT_STORAGE_DIR (a mounted volume shared by all API instances).
 */
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Tx } from '../db.js';

const MAGIC = Buffer.from('VMSD1');
export const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;

/** File types accepted, recognized by their first bytes (the declared type and name are not trusted). */
const SIGNATURES: Array<{ mime: string; ext: string; test: (b: Buffer) => boolean }> = [
  { mime: 'application/pdf', ext: 'pdf', test: b => b.subarray(0, 5).toString('latin1') === '%PDF-' },
  { mime: 'image/png', ext: 'png', test: b => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { mime: 'image/jpeg', ext: 'jpg', test: b => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { mime: 'image/webp', ext: 'webp', test: b => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' },
];

export function sniffType(content: Buffer): { mime: string; ext: string } | null {
  const hit = SIGNATURES.find(s => content.length > 12 && s.test(content));
  return hit ? { mime: hit.mime, ext: hit.ext } : null;
}

/** A file name safe to show and to put in a Content-Disposition header. */
export function cleanFileName(name: string, ext: string): string {
  const base = name
    .replace(/[\\/]/g, '_')
    .replace(/[^\p{L}\p{N} ._()-]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\.[A-Za-z0-9]{1,5}$/, '')
    .slice(0, 120);
  return `${base || 'document'}.${ext}`;
}

let warned = false;
function keyFrom(env: NodeJS.ProcessEnv, fallbackSecret: string): Buffer {
  const raw = env['DOCUMENT_ENCRYPTION_KEY']?.trim();
  if (raw) {
    const k = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
    if (k.length !== 32) throw new Error('DOCUMENT_ENCRYPTION_KEY must be 32 bytes (64 hex characters or base64).');
    return k;
  }
  if (!warned && env['NODE_ENV'] !== 'test') {
    warned = true;
    console.warn('[documents] DOCUMENT_ENCRYPTION_KEY is not set; deriving the document key from JWT_SECRET. Set it before storing real documents.');
  }
  return Buffer.from(hkdfSync('sha256', fallbackSecret, 'vms-documents', 'document-encryption-v1', 32));
}

export interface StoredObject {
  storageKey: string;
  sha256: string;
  size: number;
}

export class DocumentStore {
  private readonly key: Buffer;
  readonly backend: 'database' | 'filesystem';
  private readonly dir: string;

  constructor(jwtSecret: string, env: NodeJS.ProcessEnv = process.env) {
    this.key = keyFrom(env, jwtSecret);
    this.backend = env['DOCUMENT_STORAGE'] === 'filesystem' ? 'filesystem' : 'database';
    this.dir = path.resolve(env['DOCUMENT_STORAGE_DIR'] || 'data/documents');
  }

  private seal(plain: Buffer, aad: string): Buffer {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.key, iv);
    c.setAAD(Buffer.from(aad));
    const body = Buffer.concat([c.update(plain), c.final()]);
    return Buffer.concat([MAGIC, iv, c.getAuthTag(), body]);
  }

  private open(sealed: Buffer, aad: string): Buffer {
    if (!sealed.subarray(0, 5).equals(MAGIC)) throw new Error('not a stored document');
    const iv = sealed.subarray(5, 17);
    const tag = sealed.subarray(17, 33);
    const d = createDecipheriv('aes-256-gcm', this.key, iv);
    d.setAAD(Buffer.from(aad));
    d.setAuthTag(tag);
    return Buffer.concat([d.update(sealed.subarray(33)), d.final()]);
  }

  /** Path for a storage key; keys are generated here, but are checked anyway so nothing escapes the folder. */
  private fsPath(storageKey: string): string {
    if (!/^[0-9a-f-]{36}\/[0-9a-f]{32}$/.test(storageKey)) throw new Error('bad storage key');
    return path.join(this.dir, storageKey);
  }

  async put(tx: Tx, tenantId: string, content: Buffer): Promise<StoredObject> {
    const storageKey = `${tenantId}/${randomBytes(16).toString('hex')}`;
    const sealed = this.seal(content, `${tenantId}:${storageKey}`);
    if (this.backend === 'filesystem') {
      const file = this.fsPath(storageKey);
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.tmp`;
      await writeFile(tmp, sealed, { mode: 0o600 });
      await rename(tmp, file);
    } else {
      await tx.query('INSERT INTO document_blobs (storage_key, tenant_id, ciphertext) VALUES ($1, $2, $3)', [storageKey, tenantId, sealed]);
    }
    return { storageKey, sha256: createHash('sha256').update(content).digest('hex'), size: content.length };
  }

  async get(tx: Tx, tenantId: string, storageKey: string): Promise<Buffer> {
    let sealed: Buffer;
    if (this.backend === 'filesystem') {
      // Files stored before the switch to the filesystem backend are still in the database.
      try {
        sealed = await readFile(this.fsPath(storageKey));
      } catch {
        sealed = await this.fromDb(tx, storageKey);
      }
    } else {
      sealed = await this.fromDb(tx, storageKey);
    }
    return this.open(sealed, `${tenantId}:${storageKey}`);
  }

  private async fromDb(tx: Tx, storageKey: string): Promise<Buffer> {
    const { rows } = await tx.query<{ ciphertext: Buffer }>('SELECT ciphertext FROM document_blobs WHERE storage_key = $1', [storageKey]);
    if (!rows[0]) throw new Error('stored file not found');
    return rows[0].ciphertext;
  }
}
