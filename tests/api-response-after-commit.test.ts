/**
 * Inside `ctx.asUser(...)` a handler must return its body (after `reply.code(n)`) rather than call
 * `reply.send()`: send() writes the response before the transaction commits, so a client acting on it at
 * once could read uncommitted state (a duplicate check passing, a revoked session still usable).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

function files(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : path.endsWith('.ts') ? [path] : [];
  });
}

describe('API responses are sent after the transaction commits', () => {
  it('no route handler sends a reply from inside a transaction', () => {
    const offenders: string[] = [];
    for (const file of files('apps/api/src/routes')) {
      const source = readFileSync(file, 'utf8');
      // Walk each asUser / transaction callback and look for reply.send inside it.
      for (const match of source.matchAll(/(?:ctx\.(?:asUser|withTransaction|asTenant)|withTenant)\(/g)) {
        let depth = 0;
        let end = match.index! + match[0].length - 1;
        for (; end < source.length; end++) {
          if (source[end] === '(') depth++;
          else if (source[end] === ')' && --depth === 0) break;
        }
        const body = source.slice(match.index, end);
        if (/reply\s*\.(code\(\d+\)\s*\.)?send\(/.test(body)) {
          offenders.push(`${file}:${source.slice(0, match.index).split('\n').length}`);
        }
      }
    }
    assert.deepEqual(offenders, [], `reply.send() inside a transaction: ${offenders.join(', ')}`);
  });
});
