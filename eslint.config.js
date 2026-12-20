import js from '@eslint/js'
import typescript from '@typescript-eslint/eslint-plugin'
import typescriptParser from '@typescript-eslint/parser'
import globals from 'globals'

export default [
  js.configs.recommended,
  {
    files: ['**/*.ts', '**/*.tsx'],
    languageOptions: {
      parser: typescriptParser,
      parserOptions: {
        ecmaVersion: 2020,
        sourceType: 'module',
      },
      globals: {
        ...globals.browser,
        ...globals.node,
      },
    },
    plugins: {
      '@typescript-eslint': typescript,
    },
    rules: {
      ...typescript.configs.recommended.rules,
      // Relax some strict rules for this project
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unused-vars': [
        'warn',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
        },
      ],
      '@typescript-eslint/no-unsafe-function-type': 'warn',
      'no-undef': 'error',
      'no-case-declarations': 'warn',
      'no-irregular-whitespace': 'error',
      'no-async-promise-executor': 'warn',
    },
  },
  {
    // The transfer engine moves files without knowing what they hold: it
    // imports its own modules and npm packages, never the DICOM code beside
    // it (#340). Tests may still use the shared test utilities.
    files: ['src/engine/**/*.ts'],
    ignores: ['src/engine/**/*.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['../*'],
              message:
                'The transfer engine imports only modules in src/engine. Pass what it needs from the DICOM code in through a binding.',
            },
            {
              // dicom-curate resolves to src/index.ts through tsconfig paths.
              group: ['dcmjs', 'dcmjs/*', 'dicom-curate', 'dicom-curate/*'],
              message: 'The transfer engine must not depend on DICOM.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['cli/**/*.js'],
    languageOptions: {
      globals: {
        ...globals.node,
      },
    },
  },
  {
    files: ['**/*.test.ts', '**/*.spec.ts'],
    languageOptions: {
      globals: {
        ...globals.vitest,
      },
    },
  },
]
