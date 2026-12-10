import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import reactHooks from 'eslint-plugin-react-hooks';
import tseslint from 'typescript-eslint';

export default tseslint.config(
    // src/test-helpers/mattermost-marked.cjs is vendored byte-exact from mattermost/marked.
    {
        ignores: [
            'dist',
            'node_modules',
            'example',
            '.svelte-kit',
            'coverage',
            'src/test-helpers/mattermost-marked.cjs',
        ],
    },
    js.configs.recommended,
    ...tseslint.configs.recommended,
    // The release scripts in _dev_ run on Node.
    {
        files: ['_dev_/**/*.mjs'],
        languageOptions: { globals: { process: 'readonly', console: 'readonly' } },
    },
    {
        files: ['src/**/*.{ts,tsx}'],
        plugins: { 'react-hooks': reactHooks },
        rules: {
            ...reactHooks.configs.recommended.rules,
        },
    },
    prettier
);
