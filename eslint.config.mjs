import tsPlugin from '@typescript-eslint/eslint-plugin';
import prettierConfig from 'eslint-config-prettier';

export default [
  { ignores: ['dist/**', 'node_modules/**', 'coverage/**', '.sim-deploy/**', 'simulator/reports/**'] },
  ...tsPlugin.configs['flat/recommended'].map((c) => ({ ...c, files: ['**/*.ts'] })),
  {
    files: ['**/*.ts'],
    rules: {
      ...prettierConfig.rules,
      '@typescript-eslint/no-explicit-any': 'warn',
      // Existing code breaks these; warnings until cleaned up, so lint can gate deploys now.
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/no-empty-object-type': 'warn',
      '@typescript-eslint/no-namespace': 'warn',
      '@typescript-eslint/no-require-imports': 'warn',
      'prefer-const': 'warn',
    },
  },
];
