/* eslint-env node */
require('@rushstack/eslint-patch/modern-module-resolution')

module.exports = {
  root: true,
  extends: [
    'plugin:vue/vue3-essential',
    'eslint:recommended',
    '@vue/eslint-config-typescript',
    '@vue/eslint-config-prettier/skip-formatting'
  ],
  parserOptions: {
    ecmaVersion: 'latest'
  },
  ignorePatterns: [
    'server/',
    'coverage/',
    'dist/',
    'dist-electron/',
    'release/',
    'node_modules/',
    'steam/',
    'scripts/',
    'website/',
    'resources/browser-bridge/'
  ],
  rules: {
    'vue/multi-word-component-names': 'off',
    '@typescript-eslint/no-unused-vars': ['warn', {
      argsIgnorePattern: '^_',
      varsIgnorePattern: '^_',
      destructuredArrayIgnorePattern: '^_',
      caughtErrorsIgnorePattern: '^_'
    }]
  },
  overrides: [
    {
      files: ['services/**/*.mjs'],
      env: {
        node: true
      }
    }
  ]
}

