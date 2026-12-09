import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative, resolve, sep } from 'path';

export const SRC = resolve(__dirname, '../../src');
export const MODULES = join(SRC, 'modules');

export function sourceFiles(dir: string = SRC): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sourceFiles(path) : path.endsWith('.ts') ? [path] : [];
  }).sort();
}

/** Code with comments and string/template contents blanked, so `any` inside text is ignored. */
export function codeOnly(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
    .replace(/'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`/g, '""');
}

/** Number of `any` type tokens in a source file. */
export function anyCount(file: string): number {
  return (codeOnly(readFileSync(file, 'utf8')).match(/(?<![\w$.])any(?![\w$])/g) || []).length;
}

export const owningModule = (path: string): string | undefined => {
  const rel = relative(MODULES, path);
  return rel.startsWith('..') ? undefined : rel.split(sep)[0];
};

/** Relative imports of a file, resolved to absolute paths without extension. */
export function relativeImports(file: string): string[] {
  const text = readFileSync(file, 'utf8');
  return [...text.matchAll(/(?:from|import\()\s*'(\.[^']+)'/g)].map(m => resolve(join(file, '..'), m[1]).replace(/\.ts$/, ''));
}

/** A module's public surface: its index.ts or its Nest module file. */
export const isPublicSurface = (target: string): boolean => {
  const rel = relative(MODULES, target);
  if (!rel.startsWith('..') && !rel.includes(sep)) return true; // '../auth' resolves to the module folder (its index.ts)
  return /(^|[\\/])(index|[\w-]+\.module)$/.test(target);
};

/** Cross-module imports into another module's internals, as stable "from -> to" strings relative to src/. */
export function crossModuleEdges(files: string[] = sourceFiles()): string[] {
  const edges = new Set<string>();
  for (const file of files) {
    const from = owningModule(file);
    if (!from) continue;
    for (const target of relativeImports(file)) {
      const to = owningModule(target);
      if (!to || to === from || isPublicSurface(target)) continue;
      edges.add(`${relative(SRC, file).split(sep).join('/')} -> ${relative(SRC, target).split(sep).join('/')}`);
    }
  }
  return [...edges].sort();
}
