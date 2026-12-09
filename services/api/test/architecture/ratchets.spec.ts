import { existsSync, readFileSync, writeFileSync } from 'fs';
import { join, relative, sep } from 'path';
import { anyCount, codeOnly, crossModuleEdges, SRC, sourceFiles } from './scan';

// E0-4 (review A-4, A-8). Ratchets: existing debt may shrink, never grow.
// After reducing debt, refresh the baselines:  UPDATE_ARCH_BASELINE=1 npx jest test/architecture
const ANY_BASELINE = join(__dirname, 'any-baseline.json');
const EDGE_BASELINE = join(__dirname, 'module-edges-baseline.json');
const update = process.env.UPDATE_ARCH_BASELINE === '1';
const rel = (f: string) => relative(SRC, f).split(sep).join('/');
const read = <T>(p: string, fallback: T): T => (existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : fallback);

describe('Architecture ratchets (E0-4)', () => {
  it('ignores `any` inside comments and strings', () => {
    expect(codeOnly("const a = 'any'; // any\n/* any */ let b: any;").match(/(?<![\w$.])any(?![\w$])/g)).toHaveLength(1);
  });

  it('never increases the number of `any` in a file; new files have none', () => {
    const current: Record<string, number> = {};
    for (const f of sourceFiles()) { const n = anyCount(f); if (n) current[rel(f)] = n; }
    if (update) { writeFileSync(ANY_BASELINE, JSON.stringify(current, null, 1) + '\n'); return; }
    const baseline = read<Record<string, number>>(ANY_BASELINE, {});
    const grew = Object.entries(current).filter(([f, n]) => n > (baseline[f] ?? 0)).map(([f, n]) => `${f}: ${baseline[f] ?? 0} -> ${n}`);
    expect(grew).toEqual([]);
    const shrank = Object.entries(baseline).filter(([f, n]) => (current[f] ?? 0) < n);
    if (shrank.length) console.info(`any-baseline can shrink for ${shrank.length} file(s): run UPDATE_ARCH_BASELINE=1`);
  });

  it('adds no new import into another module\'s internals (use its index.ts or *.module.ts)', () => {
    const current = crossModuleEdges();
    if (update) { writeFileSync(EDGE_BASELINE, JSON.stringify(current, null, 1) + '\n'); return; }
    const baseline = new Set(read<string[]>(EDGE_BASELINE, []));
    expect(current.filter(e => !baseline.has(e))).toEqual([]);
  });
});

describe('Module public surfaces (E0-4)', () => {
  it('lets other modules import auth through its index without adding a boundary edge', () => {
    const { crossModuleEdges: edges } = require('./scan');
    const probe = join(SRC, 'modules', 'calendar', '__probe__.ts');
    const fs = require('fs');
    fs.writeFileSync(probe, "import { JwtAuthGuard, CurrentUser } from '../auth';\nimport { member } from '../auth/membership.policy';\n");
    try {
      const mine = edges([probe]);
      expect(mine).toEqual(['modules/calendar/__probe__.ts -> modules/auth/membership.policy']);
    } finally { fs.unlinkSync(probe); }
  });

  it('auth index exports the guards, decorators and policies other modules need', () => {
    const auth = require('../../src/modules/auth');
    for (const name of ['JwtAuthGuard', 'OptionalJwtAuthGuard', 'RolesGuard', 'Roles', 'CurrentUser', 'member', 'branchAccess', 'canModerate'])
      expect(auth[name]).toBeDefined();
  });
});
