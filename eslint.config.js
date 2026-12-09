import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import reactHooks from 'eslint-plugin-react-hooks';
import reactRefresh from 'eslint-plugin-react-refresh';
import tseslint from 'typescript-eslint';

export default tseslint.config(
    // supabase/.temp is CLI-generated whenever the local stack runs.
    { ignores: ['dist', 'dev-dist', 'coverage', 'node_modules', 'services/omr-service/dist', 'supabase/.temp'] },
    {
        files: ['**/*.{ts,tsx}'],
        extends: [
            js.configs.recommended,
            ...tseslint.configs.recommended,
            reactHooks.configs.flat['recommended-latest'],
            reactRefresh.configs.vite,
        ],
        languageOptions: {
            ecmaVersion: 2022,
        },
        rules: {
            '@typescript-eslint/no-explicit-any': 'error',
            '@typescript-eslint/no-unused-vars': [
                'error',
                { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
            ],
            '@typescript-eslint/consistent-type-imports': ['error', { prefer: 'type-imports' }],
        },
    },
    {
        // zod must be configured jitless before any schema parses, or the
        // production CSP reports an eval violation — see src/lib/zod.ts.
        files: ['src/**/*.{ts,tsx}'],
        ignores: ['src/lib/zod.ts'],
        rules: {
            'no-restricted-imports': [
                'error',
                {
                    paths: [{ name: 'zod', message: "Import { z } from '@/lib/zod' (jitless, CSP-safe)." }],
                    patterns: [{ group: ['zod/*'], message: "Import { z } from '@/lib/zod' (jitless, CSP-safe)." }],
                },
            ],
        },
    },
    {
        files: ['src/**/*.{ts,tsx}'],
        ignores: ['src/**/*.test.{ts,tsx}', 'src/test/**'],
        rules: {
            'no-console': ['error', { allow: ['warn', 'error', 'table'] }],
            'no-restricted-syntax': [
                'error',
                {
                    selector:
                        "CallExpression[callee.property.name='delete'][callee.object.type='CallExpression'][callee.object.callee.property.name='from'][callee.object.arguments.0.value='annotations']",
                    message:
                        'Never hard-delete rows from annotations; write a soft-delete tombstone (deleted_at) instead.',
                },
            ],
        },
    },
    {
        files: ['src/**/*.test.{ts,tsx}', 'tests/**/*.test.{ts,tsx}'],
        rules: {
            'no-restricted-syntax': [
                'error',
                {
                    selector:
                        "AssignmentExpression[left.type='MemberExpression'][left.object.type='Identifier'][left.object.name=/^(window|globalThis)$/]",
                    message: 'Use vi.stubGlobal(...) instead of assigning directly to window or globalThis in tests.',
                },
                {
                    selector:
                        "AssignmentExpression[left.type='MemberExpression'][left.object.type='MemberExpression'][left.object.object.name='process'][left.object.property.name='env']",
                    message: 'Use vi.stubEnv(...) instead of mutating process.env directly in tests.',
                },
                {
                    selector:
                        "UnaryExpression[operator='delete'][argument.type='MemberExpression'][argument.object.type='MemberExpression'][argument.object.object.name='process'][argument.object.property.name='env']",
                    message: 'Use vi.stubEnv(...) instead of deleting from process.env directly in tests.',
                },
                {
                    selector:
                        'CallExpression:matches([callee.name=/^(describe|it|test)$/], ' +
                        '[callee.object.name=/^(describe|it|test)$/], [callee.callee.object.name=/^(describe|it|test)$/])' +
                        ' > ObjectExpression.arguments > Property:matches([key.name="retry"], [key.value="retry"]):not([value.value=0])',
                    message: 'Fix the failing test instead of retrying it.',
                },
                {
                    selector:
                        "CallExpression[callee.type='MemberExpression'][callee.object.type='Identifier'][callee.object.name=/^(describe|it|test)$/][callee.property.name='skip']",
                    message:
                        'Never use .skip in tests; fix leaks or gate environment-specific suites with .skipIf(...).',
                },
            ],
        },
    },
    {
        files: ['**/*.js', '**/*.mjs'],
        extends: [js.configs.recommended],
        languageOptions: {
            globals: {
                Buffer: 'readonly',
                console: 'readonly',
                process: 'readonly',
                URL: 'readonly',
                crypto: 'readonly',
                fetch: 'readonly',
                setTimeout: 'readonly',
                clearTimeout: 'readonly',
                // Browser globals: E2E scripts embed page-context closures
                // (addInitScript / evaluate) that run inside Chromium.
                window: 'readonly',
                document: 'readonly',
                localStorage: 'readonly',
                Blob: 'readonly',
                WebSocket: 'readonly',
                navigator: 'readonly',
                performance: 'readonly',
            },
        },
    },
    prettier,
);
