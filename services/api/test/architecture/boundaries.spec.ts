import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative, resolve, sep } from 'path';

// Architecture review 13 §8 (A-7, E0-1): shared helpers live in common/ or a module's public
// policy file, never inside an unrelated feature module.
const SRC = resolve(__dirname, '../../src');
const MODULES = join(SRC, 'modules');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sourceFiles(path) : path.endsWith('.ts') ? [path] : [];
  });
}

function imports(file: string): string[] {
  const text = readFileSync(file, 'utf8');
  return [...text.matchAll(/from\s+'(\.[^']+)'/g)].map(m => resolve(join(file, '..'), m[1]));
}

const owningModule = (path: string): string | undefined => {
  const rel = relative(MODULES, path);
  return rel.startsWith('..') ? undefined : rel.split(sep)[0];
};

describe('Backend module boundaries', () => {
  const files = sourceFiles(SRC);

  it('does not resurrect community-policy as a shared helper bucket', () => {
    const offenders = files.filter(f => /community-policy/.test(readFileSync(f, 'utf8')));
    expect(offenders.map(f => relative(SRC, f))).toEqual([]);
  });

  it('keeps generic request validation in common/ free of feature-module imports', () => {
    const validation = files.filter(f => f.includes(`${sep}common${sep}validation${sep}`));
    expect(validation.length).toBeGreaterThan(0);
    for (const file of validation) {
      expect(imports(file).filter(target => owningModule(target))).toEqual([]);
    }
  });

  it('only reaches into the community module through its allowed public files', () => {
    const allowed = new Set(['community-notice-eligibility', 'community.module']);
    const violations: string[] = [];
    for (const file of files) {
      if (owningModule(file) === 'community') continue;
      for (const target of imports(file)) {
        if (owningModule(target) !== 'community') continue;
        const base = target.split(sep).pop()!;
        if (!allowed.has(base)) violations.push(`${relative(SRC, file)} -> ${relative(SRC, target)}`);
      }
    }
    expect(violations).toEqual([]);
  });
});
