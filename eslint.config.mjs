// ESLint flat config — minimal on purpose (hygiene session 6, 2026-09-06).
// Recommended rules plus the two classes the 2026-09-05 review caught by hand:
// an undefined identifier (no-undef) and a shadowed variable (no-shadow).
// Three environments: CommonJS main + tools (node), ESM shared (node, pure),
// and the React renderer (browser). `npm run lint`.
import js from '@eslint/js';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';

const common = {
  'no-shadow': 'warn',
  'no-unused-vars': ['warn', { args: 'none', caughtErrors: 'none' }],
  // Empty catch blocks are deliberate here (best-effort cleanup in the gates).
  'no-empty': ['error', { allowEmptyCatch: true }],
  // New in ESLint 10's recommended set: `throw` inside a catch without
  // { cause }. Worth knowing about, not worth failing the lint over.
  'preserve-caught-error': 'warn',
};

export default [
  { ignores: ['node_modules/**', 'out/**', 'dist/**', 'build/**'] },
  js.configs.recommended,
  {
    // Main process and the tools: CommonJS under Node/Electron.
    files: ['src/main/**/*.js', 'tools/**/*.js'],
    ignores: ['src/main/shared/**'],
    languageOptions: { ecmaVersion: 2024, sourceType: 'commonjs', globals: { ...globals.node } },
    rules: common,
  },
  {
    // Shared: ESM, pure, consumed by both targets.
    files: ['src/main/shared/**/*.js', 'electron.vite.config.mjs', 'eslint.config.mjs'],
    languageOptions: { ecmaVersion: 2024, sourceType: 'module', globals: { ...globals.node } },
    rules: common,
  },
  {
    // Renderer: React function components under Vite.
    files: ['src/renderer/**/*.{js,jsx}'],
    plugins: { 'react-hooks': reactHooks },
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'module',
      parserOptions: { ecmaFeatures: { jsx: true } },
      // __SINDRI_VERSION__: package.json's version, written in by the build
      // (electron.vite.config.mjs `define`).
      globals: { ...globals.browser, __SINDRI_VERSION__: 'readonly' },
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      ...common,
      'no-unused-vars': ['warn', { args: 'none', caughtErrors: 'none', varsIgnorePattern: '^React$' }],
      // "Load on mount, then setState" is how every page here fetches from the
      // bridge. The rule exists for React Compiler readiness, not correctness;
      // it fired 12 times on day one, all that one shape.
      'react-hooks/set-state-in-effect': 'off',
      'react-hooks/exhaustive-deps': 'warn',
      'react-hooks/immutability': 'warn',
    },
  },
];
