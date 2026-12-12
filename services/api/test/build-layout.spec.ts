import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * The Docker image starts `node dist/main.js`. If a file outside src/ is compiled (e.g. scripts/),
 * tsc moves output to dist/src/ and the container fails with "Cannot find module /app/dist/main.js".
 * Pinning rootDir to src makes such a build fail loudly instead.
 */
describe('production build layout', () => {
  it('compiles only src/ so dist/main.js exists', () => {
    const build = JSON.parse(readFileSync(join(__dirname, '../tsconfig.build.json'), 'utf8'));
    expect(build.compilerOptions?.rootDir).toBe('./src');
    expect(build.exclude).toEqual(expect.arrayContaining(['test', 'scripts', '**/*spec.ts']));
    expect(readFileSync(join(__dirname, '../../../infra/docker/api.Dockerfile'), 'utf8')).toMatch(/CMD \["node", "dist\/main\.js"\]/);
  });
});
