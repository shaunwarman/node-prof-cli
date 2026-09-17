import globals from 'globals';
import js from '@eslint/js';
import prettier from 'eslint-config-prettier';

export default [
  {
    ignores: ['**/node_modules/**', '**/output/**'],
  },
  {
    files: ['**/*.{js,mjs,cjs}'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'module',
      globals: {
        ...globals.node,
        // Global WebSocket landed in Node 22; the CLI requires Node >= 22.
        WebSocket: 'readonly',
      },
    },
    rules: {
      ...js.configs.recommended.rules,
      ...prettier.rules,
      // Underscore-prefixed unused vars are the convention for intentionally unused params.
      'no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    },
  },
];
