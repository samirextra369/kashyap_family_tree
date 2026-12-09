// ESLint 9 flat config for the API (E0-4b). Recommended rules only, NOT type-aware:
// type-aware linting of the whole API is too heavy for the 5.6 GB dev laptop.
import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist/**', 'coverage/**', 'node_modules/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { globals: { ...globals.node, ...globals.jest } },
    rules: {
      // OFF on purpose: the Jest `any` ratchet (test/architecture/ratchets.spec.ts)
      // already enforces the `any` budget per file; two enforcers would disagree.
      '@typescript-eslint/no-explicit-any': 'off',
      // Pre-existing findings (baseline at E0-4b). Kept as warnings so they are visible
      // but do not block; fix opportunistically, then promote to 'error'.
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }], // ~100 unused imports/vars
      '@typescript-eslint/no-require-imports': 'warn', // legacy require() in tests/scripts
      '@typescript-eslint/no-unsafe-function-type': 'warn', // `Function` type in a few places
      'no-empty': 'warn', // empty catch blocks; changing them is a behaviour decision
      'no-control-regex': 'warn', // intentional control chars in sanitizers
      'no-useless-escape': 'warn',
      'no-extra-boolean-cast': 'warn',
    },
  },
);
