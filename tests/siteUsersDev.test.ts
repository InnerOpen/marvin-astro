import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseDevVars, pickRoute, routesIn } from '../src/siteUsersDev.js';

describe('the local functions server', () => {
  it('maps function files to addresses, exact ones before catch-alls, skipping helpers', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fn-'));
    for (const f of ['auth/password.ts', 'auth/sign-out.ts', 'api/me.ts', 'api/me/[[path]].ts', '_lib/site.ts', 'api/_helper.ts']) {
      mkdirSync(join(dir, f, '..'), { recursive: true });
      writeFileSync(join(dir, f), '');
    }
    const table = routesIn(dir);
    expect(table.map((r) => r.pattern)).toEqual(['/api/me', '/auth/password', '/auth/sign-out', '/api/me']);
    expect(table.map((r) => r.catchAll)).toEqual([false, false, false, true]);
    expect(pickRoute(table, '/api/me')?.catchAll).toBe(false);
    expect(pickRoute(table, '/api/me/my/projects')?.catchAll).toBe(true);
    expect(pickRoute(table, '/api/mex')).toBeUndefined();
    expect(pickRoute(table, '/auth/password')?.file.endsWith('password.ts')).toBe(true);
    expect(routesIn(join(dir, 'nothing'))).toEqual([]);
  });

  it('reads .dev.vars', () => {
    expect(parseDevVars('# c\nA=1\n B = "two" \nC=\n\nbad line')).toEqual({ A: '1', B: 'two', C: '' });
  });
});
