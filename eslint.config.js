import antfu from '@antfu/eslint-config'
import parserTs from '@typescript-eslint/parser'

export default antfu(
  {
    typescript: true,
    ignores: [
      'dist',
      'src/protect/schemas.ts',
      'spec',
      '.github/instructions',
      '.remember',
      'docs',
    ],
  },
  {
    // Fail the build on any Homebridge, HAP-NodeJS, Node or library API that its
    // own types mark @deprecated, so removals never arrive as surprises. Only
    // this rule is type-aware; the rest of the preset stays syntactic.
    files: ['src/**/*.ts', 'test/**/*.ts'],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.test.json'],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      'ts/no-deprecated': 'error',
    },
  },
  {
    // Extend the same @deprecated gate to the plain-ESM custom UI server and
    // browser modules so Node.js and @homebridge/plugin-ui-utils deprecations
    // cannot slip into homebridge-ui/.
    files: ['homebridge-ui/**/*.js'],
    languageOptions: {
      parser: parserTs,
      parserOptions: {
        project: ['./tsconfig.ui.json'],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      'ts/no-deprecated': 'error',
    },
  },
)
