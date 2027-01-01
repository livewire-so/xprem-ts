import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import tseslint from 'typescript-eslint'

export default tseslint.config(
  { ignores: ['dist'] },
  {
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      ecmaVersion: 2020,
      globals: globals.browser,
    },
    plugins: {
      'react-hooks': reactHooks,
      'react-refresh': reactRefresh,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      'react-refresh/only-export-components': [
        'warn',
        { allowConstantExport: true },
      ],
      // Underscore-prefixed parameters are deliberate signature
      // preservation: clean-room stub components keep the props type
      // of the surface they replace and name the unused parameter
      // _props. Renaming them away would churn 41 stub files to say
      // less. Variables (not parameters) stay fully checked.
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_' },
      ],
    },
  },
  {
    // Context modules export their provider component together with
    // the consumer hook, and the ui primitives export their variant
    // helpers beside the component (shadcn shape). Splitting either
    // would churn every import site for a dev-only fast-refresh
    // nicety; the rule stays on everywhere else.
    files: ['src/components/ui/**/*.{ts,tsx}', 'src/**/*Context.tsx'],
    rules: {
      'react-refresh/only-export-components': 'off',
    },
  },
)
