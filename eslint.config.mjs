import stylistic from '@stylistic/eslint-plugin'
import typescriptEslint from '@typescript-eslint/eslint-plugin'
import unicorn from 'eslint-plugin-unicorn'
import {
  createNodeResolver,
  importX
} from 'eslint-plugin-import-x'
import {
  createTypeScriptImportResolver
} from 'eslint-import-resolver-typescript'
import globals from 'globals'
import tsParser from '@typescript-eslint/parser'
import js from '@eslint/js'

export default [
  {
    ignores: ['**/*.spec.js', 'aurora/dist/**', 'test/web-app/previews/dist/**', 'test/web-app/**/results/**', 'test/web-app/**/report/**',
      'apps/desktop/dist/**', 'apps/desktop/.generated/**', 'apps/desktop/.artifacts/**']
  },
  js.configs.recommended,
  ...typescriptEslint.configs['flat/recommended'],
  importX.flatConfigs.recommended,
  importX.flatConfigs.typescript,
  {
    plugins: {
      '@stylistic': stylistic,
      unicorn
    },
    languageOptions: {
      globals: {
        ...globals.node,
        ...globals.browser
      },
      parser: tsParser,
      ecmaVersion: 'latest',
      sourceType: 'module'
    },
    settings: {
      'import-x/resolver-next': [
        createTypeScriptImportResolver({
          project: 'tsconfig.json'
        }),
        createNodeResolver()
      ]
    },
    rules: {
      // Preserve the existing cleanup patterns until they can be reviewed
      // independently from the ESLint dependency upgrade.
      'no-useless-assignment': 'off',
      // Leon often converts infrastructure failures into domain-specific
      // errors whose public messages intentionally omit the original cause.
      'preserve-caught-error': 'off',
      '@typescript-eslint/no-non-null-assertion': ['off'],
      'no-async-promise-executor': ['off'],
      'no-underscore-dangle': [
        'error',
        {
          allowAfterThis: true
        }
      ],
      'prefer-destructuring': ['off'],
      '@stylistic/comma-dangle': ['error', 'never'],
      '@stylistic/semi': ['error', 'never'],
      '@stylistic/quotes': ['error', 'single'],
      '@stylistic/object-curly-spacing': ['error', 'always'],
      'unicorn/prefer-node-protocol': 'error',
      '@stylistic/member-delimiter-style': [
        'error',
        {
          multiline: {
            delimiter: 'none',
            requireLast: true
          },
          singleline: {
            delimiter: 'comma',
            requireLast: false
          }
        }
      ],
      '@typescript-eslint/explicit-function-return-type': 'off',
      '@typescript-eslint/consistent-type-definitions': 'error',
      'import-x/no-named-as-default': 'off',
      'import-x/no-named-as-default-member': 'off',
      'import-x/order': 'off'
    }
  },
  {
    files: ['apps/web/**/*.{ts,tsx}'],
    rules: {
      'import-x/no-unresolved': ['error', { ignore: ['^virtual:aurora-'] }]
    },
    settings: {
      'import-x/resolver-next': [
        createTypeScriptImportResolver({
          project: 'apps/web/tsconfig.json'
        }),
        createNodeResolver()
      ]
    }
  },
  {
    files: ['test/web-app/previews/**/*.{ts,tsx}'],
    settings: {
      'import-x/resolver-next': [
        createTypeScriptImportResolver({
          project: 'test/web-app/tsconfig.json'
        }),
        createNodeResolver()
      ]
    }
  },
  {
    files: ['apps/desktop/**/*.{js,mjs}'],
    rules: {
      // Packaging emits these host-only bundles; lint must also work before a build.
      'import-x/no-unresolved': ['error', { ignore: ['^\\.\\./\\.generated/'] }]
    }
  },
  {
    files: ['apps/desktop/**/*.{ts,tsx}'],
    settings: {
      'import-x/resolver-next': [
        createTypeScriptImportResolver({
          project: 'apps/desktop/tsconfig.json'
        }),
        createNodeResolver()
      ]
    }
  },
  {
    files: ['tools/computer_use/cua/src/nodejs/lib/cua/linux/gnome/extension/extension.js'],
    rules: {
      // GNOME Shell resolves introspection namespaces and its embedded modules at runtime.
      'import-x/no-unresolved': ['error', { ignore: ['^gi://', '^resource:///org/gnome/shell/'] }]
    }
  },
  {
    files: ['**/*.ts'],
    rules: {
      '@typescript-eslint/explicit-function-return-type': 'error'
    }
  },
  {
    files: ['server/src/**/*.ts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': ['error', {
        patterns: [{
          group: ['@sdk/*', '@bridge/sdk/*', '**/bridges/nodejs/src/sdk/**'],
          allowTypeImports: true,
          message: 'The server must use host services or dependency-free shared contracts, not SDK implementations.'
        }]
      }]
    }
  },
  {
    files: ['bridges/nodejs/src/sdk/**/*.ts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': ['error', {
        patterns: [{
          group: ['@/core/*', '@/helpers/*'],
          allowTypeImports: true,
          message: 'SDK implementations must use SDK facilities or dependency-free shared capabilities, not server services.'
        }]
      }]
    }
  },
  {
    files: ['bridges/runtime/**/*.ts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': ['error', {
        patterns: [{
          group: ['@/*', '@sdk/*', '@bridge/*', '**/server/src/**', '**/bridges/nodejs/**', '**/bridges/python/**'],
          message: 'Shared capabilities must not depend on a server, SDK or bridge runtime.'
        }]
      }]
    }
  }
]
