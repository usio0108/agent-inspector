import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default [
  { ignores: ['dist/**', 'node_modules/**', '.*/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended.map(config => ({ ...config, files: ['**/*.ts'] })),
  { languageOptions: { globals: globals.node } },
  { files: ['media/sidebar.js'], languageOptions: { globals: { ...globals.browser, acquireVsCodeApi: 'readonly' } } }
];
