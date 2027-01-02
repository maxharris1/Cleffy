import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const WORKFLOW = readFileSync(join(process.cwd(), '.github/workflows/close-merged-dev-issues.yml'), 'utf8');
const LINES = WORKFLOW.split('\n');

const indentOf = (line: string): number => line.length - line.trimStart().length;

const scriptOf = (id: string): string => {
    const idAt = LINES.findIndex((line) => line.trim() === `id: ${id}`);
    const scriptAt = LINES.findIndex((line, index) => index > idAt && line.trim() === 'script: |');
    const scriptIndent = indentOf(LINES[scriptAt] ?? '');
    const block: string[] = [];
    for (const line of LINES.slice(scriptAt + 1)) {
        if (line.trim() !== '' && indentOf(line) <= scriptIndent) break;
        block.push(line);
    }
    const dedent = Math.min(...block.filter((line) => line.trim() !== '').map(indentOf));
    return block.map((line) => line.slice(dedent)).join('\n');
};

type Script = (...args: unknown[]) => Promise<unknown>;
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (...args: string[]) => Script;
const run = new AsyncFunction('context', 'core', scriptOf('refs'));
const close = new AsyncFunction('github', 'context', 'core', 'process', scriptOf('close'));

const extract = async (body: string | null, ref = 'some-branch'): Promise<{ result: unknown; logs: string[] }> => {
    const logs: string[] = [];
    const core = { info: (message: string) => logs.push(message) };
    const result = await run({ payload: { pull_request: { body, head: { ref } } } }, core);
    return { result, logs };
};

type Method = 'get' | 'removeLabel' | 'createComment' | 'update';
type Fixture = { state?: 'open' | 'closed'; pull_request?: { url: string }; fail?: Partial<Record<Method, number>> };
type Call = [Method, Record<string, unknown>];

const closeIssues = (issues: string, fixtures: Record<number, Fixture> = {}) => {
    const calls: Call[] = [];
    const logs: string[] = [];
    const answer =
        (method: Method) =>
        async (args: { issue_number: number }): Promise<{ data: Record<string, unknown> }> => {
            calls.push([method, args]);
            const fixture = fixtures[args.issue_number] ?? {};
            const status = fixture.fail?.[method];
            if (status !== undefined) throw Object.assign(new Error(`HTTP ${status}`), { status });
            return {
                data: method === 'get' ? { state: fixture.state ?? 'open', pull_request: fixture.pull_request } : {},
            };
        };
    const github = {
        rest: {
            issues: {
                get: answer('get'),
                removeLabel: answer('removeLabel'),
                createComment: answer('createComment'),
                update: answer('update'),
            },
        },
    };
    const context = { repo: { owner: 'o', repo: 'r' }, payload: { pull_request: { number: 900 } } };
    const core = { info: (message: string) => logs.push(message) };
    const done = close(github, context, core, { env: { ISSUES: issues } });
    return { calls, logs, done };
};

const target = (issue_number: number) => ({ owner: 'o', repo: 'r', issue_number });
const closedCalls = (issue_number: number): Call[] => [
    ['removeLabel', { ...target(issue_number), name: 'factory:ready' }],
    ['createComment', { ...target(issue_number), body: 'Closed by #900, which merged into `dev`.' }],
    ['update', { ...target(issue_number), state: 'closed', state_reason: 'completed' }],
];

const stepBlock = (key: string): string[] => {
    const at = LINES.findIndex((line) => line.trim() === `${key}:`);
    const block: string[] = [];
    for (const line of LINES.slice(at + 1)) {
        if (line.trim() !== '' && indentOf(line) <= indentOf(LINES[at] ?? '')) break;
        if (line.trim() !== '') block.push(line.trim());
    }
    return block;
};

const blockUnder = (key: string): string[] => {
    const at = LINES.findIndex((line) => line === `${key}:`);
    const block: string[] = [];
    for (const line of LINES.slice(at + 1)) {
        if (line.trim() !== '' && indentOf(line) === 0) break;
        if (line.trim() !== '') block.push(line.trim());
    }
    return block;
};

describe('workflow shape', () => {
    it('triggers only on closed pull requests into dev', () => {
        expect(blockUnder('on')).toEqual(['pull_request:', 'types: [closed]', 'branches: [dev]']);
        for (const trigger of ['push', 'pull_request_target', 'workflow_run', 'schedule', 'workflow_dispatch']) {
            expect(WORKFLOW).not.toMatch(new RegExp(`^\\s*${trigger}:`, 'm'));
        }
    });

    it('runs the job only for merged same-repo pull requests', () => {
        const condition = LINES.find((line) => /^\s+if:/.test(line)) ?? '';
        expect(condition).toContain('github.event.pull_request.merged == true');
        expect(condition).toContain('github.event.pull_request.head.repo.full_name == github.repository');
    });

    it('grants exactly issues: write and pull-requests: read', () => {
        expect(blockUnder('permissions')).toEqual(['issues: write', 'pull-requests: read']);
        expect(WORKFLOW.match(/^\s*permissions:/gm)).toHaveLength(1);
    });

    it('never checks out or runs pull request code', () => {
        expect(WORKFLOW).not.toContain('actions/checkout');
        expect(WORKFLOW).not.toMatch(/^\s*(?:- )?run:/m);
        const uses = LINES.flatMap((line) => /^\s*(?:- )?uses:\s*(\S+)/.exec(line)?.[1] ?? []);
        expect(uses).toEqual(['actions/github-script@v9', 'actions/github-script@v9']);
        const ids = LINES.flatMap((line) => /^\s*id:\s*(\S+)/.exec(line)?.[1] ?? []);
        expect(ids).toEqual(['refs', 'close']);
    });

    it('passes only the reference numbers to the close step', () => {
        expect(WORKFLOW.match(/^\s*env:/gm)).toHaveLength(1);
        const envAt = LINES.findIndex((line) => line.trim() === 'env:');
        const closeAt = LINES.findIndex((line) => line.trim() === 'id: close');
        expect(envAt).toBeGreaterThan(closeAt);
        expect(stepBlock('env')).toEqual(['ISSUES: ${{ steps.refs.outputs.result }}']);
        expect(WORKFLOW.match(/\$\{\{/g)).toEqual(['${{']);
    });

    it('keeps the reference step free of any client', () => {
        for (const client of ['github.', 'octokit', 'getOctokit']) {
            expect(scriptOf('refs')).not.toContain(client);
        }
    });

    it('closes through the issues REST client only and reads no pull request text', () => {
        const script = scriptOf('close');
        expect(new Set(script.match(/\bgithub\.[\w.]+/g))).toEqual(
            new Set([
                'github.rest.issues.get',
                'github.rest.issues.removeLabel',
                'github.rest.issues.createComment',
                'github.rest.issues.update',
            ]),
        );
        expect(script).not.toMatch(/octokit/i);
        expect(script).toContain('process.env.ISSUES');
        expect(script.match(/context\.payload[\w.]*/g)).toEqual(['context.payload.pull_request.number']);
    });
});

describe('closing issues', () => {
    it('removes the label, comments naming the merged pull request, then closes an open issue', async () => {
        const { calls, logs, done } = closeIssues('[5]');
        await expect(done).resolves.toBeUndefined();
        expect(calls).toEqual([['get', target(5)], ...closedCalls(5)]);
        expect(logs).toEqual(['Closed #5']);
    });

    it('still comments and closes when the label is absent', async () => {
        const { calls, done } = closeIssues('[5]', { 5: { fail: { removeLabel: 404 } } });
        await expect(done).resolves.toBeUndefined();
        expect(calls).toEqual([['get', target(5)], ...closedCalls(5)]);
    });

    it('fails without closing when removing the label errors otherwise', async () => {
        const { calls, done } = closeIssues('[5]', { 5: { fail: { removeLabel: 500 } } });
        await expect(done).rejects.toMatchObject({ status: 500 });
        expect(calls).toEqual([
            ['get', target(5)],
            ['removeLabel', { ...target(5), name: 'factory:ready' }],
        ]);
    });

    it('skips an already closed issue', async () => {
        const { calls, logs, done } = closeIssues('[5]', { 5: { state: 'closed' } });
        await expect(done).resolves.toBeUndefined();
        expect(calls).toEqual([['get', target(5)]]);
        expect(logs).toEqual(['Skipped #5: already closed']);
    });

    it('skips a pull request', async () => {
        const { calls, logs, done } = closeIssues('[5]', { 5: { pull_request: { url: 'https://x' } } });
        await expect(done).resolves.toBeUndefined();
        expect(calls).toEqual([['get', target(5)]]);
        expect(logs).toEqual(['Skipped #5: pull request']);
    });

    it.each([404, 410])('skips a missing issue (%i)', async (status) => {
        const { calls, logs, done } = closeIssues('[5]', { 5: { fail: { get: status } } });
        await expect(done).resolves.toBeUndefined();
        expect(calls).toEqual([['get', target(5)]]);
        expect(logs).toEqual(['Skipped #5: not found']);
    });

    it('fails when reading an issue errors otherwise', async () => {
        const { calls, done } = closeIssues('[5]', { 5: { fail: { get: 500 } } });
        await expect(done).rejects.toMatchObject({ status: 500 });
        expect(calls).toEqual([['get', target(5)]]);
    });

    it('closes only the open issue in a mixed list', async () => {
        const { calls, done } = closeIssues('[3,4,5,6]', {
            3: { fail: { get: 404 } },
            4: { state: 'closed' },
            5: { pull_request: { url: 'https://x' } },
        });
        await expect(done).resolves.toBeUndefined();
        expect(calls).toEqual([
            ['get', target(3)],
            ['get', target(4)],
            ['get', target(5)],
            ['get', target(6)],
            ...closedCalls(6),
        ]);
    });

    it('makes no call for an empty list', async () => {
        const { calls, done } = closeIssues('[]');
        await expect(done).resolves.toBeUndefined();
        expect(calls).toEqual([]);
    });

    it.each(['{"a":1}', '["5"]', '[0]', '[1.5]'])('rejects %s before any call', async (issues) => {
        const { calls, done } = closeIssues(issues);
        await expect(done).rejects.toThrow('ISSUES is not a list of issue numbers');
        expect(calls).toEqual([]);
    });
});

describe('closing references', () => {
    it.each<[string, string | null, string, number[]]>([
        ['closes', 'Closes #1', 'x', [1]],
        ['lowercase fixes', 'fixes #2', 'x', [2]],
        ['uppercase resolves', 'RESOLVES #3', 'x', [3]],
        ['three leading spaces', '   Fixes #4', 'x', [4]],
        ['trailing spaces and tab', 'Fixes #5  \t', 'x', [5]],
        ['a CRLF body', 'Summary\r\n\r\nFixes #6\r\nmore', 'x', [6]],
        ['a factory head ref with an empty body', '', 'factory/issue-7', [7]],
        ['the same number in body and head ref', 'Fixes #7', 'factory/issue-7', [7]],
        ['repeated and unsorted lines', 'Fixes #12\nCloses #3\nFixes #12', 'x', [3, 12]],
        ['a line after a closed fence', '```\nFixes #1\n```\nFixes #8', 'x', [8]],
        ['a line after a comment', '<!-- hidden -->\nFixes #9', 'x', [9]],
        ['a line after a multi-line comment', '<!--\nhidden\n-->\nFixes #9', 'x', [9]],
        ['a line after a list item comment', '- <!--\n  hidden\n  -->\n\nFixes #9', 'x', [9]],
        ['a line after a tilde fence holding a comment opener', '~~~html\n<!--\n~~~\n\nFixes #17', 'x', [17]],
        ['a line after a backtick fence holding a comment opener', '```html\n<!--\n```\nFixes #17', 'x', [17]],
        ['a line after a comment opener in a code span', 'Use `<!--` to start a comment\nFixes #23', 'x', [23]],
        ['a line after indented code holding a comment opener', 'text\n\n    <!--\n\nFixes #24', 'x', [24]],
        ['a line after a list item fence', '- ~~~text\n  Fixes #19\n  ~~~\n\nFixes #20', 'x', [20]],
        [
            'a line after a list item fence closed three columns into the item',
            '- ~~~text\n  Fixes #19\n     ~~~\n\nFixes #20',
            'x',
            [20],
        ],
        ['a line that ends a list item and its fence', '- ~~~text\n Fixes #19\n ~~~\n\nFixes #20', 'x', [19]],
        ['a line after a code span spanning lines', 'Use `<!--\ncomment text` in the example.\n\nFixes #23', 'x', [23]],
        ['a line after a code span with a longer run spanning lines', 'Use ``a ` <!--\nb`` here\nFixes #23', 'x', [23]],
        ['a line after an unclosed comment opener in a paragraph', 'a <!--\nFixes #3', 'x', [3]],
        ['a line after an escaped backtick', 'a \\`b\nFixes #3\nc`', 'x', [3]],
        [
            'a line that ends a list item fence whose closer is indented as content',
            '- ~~~\n      ~~~\nFixes #3',
            'x',
            [3],
        ],
        ['a line after an empty list item ended by a blank line', '- \n\n    ~~~\n  Fixes #4', 'x', [4]],
        ['a lazy line after a list item paragraph', '- a\nFixes #3', 'x', [3]],
        ['a line after a quote fence', '> ~~~\n> b\nFixes #3', 'x', [3]],
        ['a line after an ordered list item fence', '1. ```\n   Fixes #19\n   ```\nFixes #20', 'x', [20]],
    ])('accepts %s', async (_name, body, ref, expected) => {
        expect((await extract(body, ref)).result).toEqual(expected);
    });

    it.each<[string, string | null, string]>([
        ['an inline mention', 'see #22', 'x'],
        ['a keyword list', 'Fixes #21 and #22', 'x'],
        [
            'a link then a bare reference line',
            'Fixes [x](https://github.com/other/repo/issues/21)\n#22 is related',
            'x',
        ],
        ['a cross-repo reference', 'Fixes other/repo#3', 'x'],
        ['a backtick fence', '```\nFixes #3\n```', 'x'],
        ['a tilde fence', '~~~md\nFixes #3\n~~~', 'x'],
        ['four-space indented code', '    Fixes #3', 'x'],
        ['tab-indented code', '\tFixes #3', 'x'],
        ['a longer fence around a shorter one', '````\n```\nFixes #3\n```\n````', 'x'],
        ['an unclosed fence', 'text\n```js\nFixes #3', 'x'],
        ['a backtick info string with a backtick', '``` a`b\nnot a fence\n```\nFixes #3\n```', 'x'],
        ['a one-line HTML comment', '<!-- Fixes #3 -->', 'x'],
        ['a multi-line HTML comment', '<!--\nFixes #3\n-->', 'x'],
        ['an unterminated HTML comment', 'text\n<!--\nFixes #3', 'x'],
        ['a comment splitting a reference across lines', 'Fixes<!-- draft\n-->#18', 'unrelated'],
        ['a comment ending mid-line before a reference', '<!--\n-->Fixes #18', 'x'],
        ['a comment on the reference line', 'Fixes #3 <!-- note -->', 'x'],
        ['a comment reopened on the line it closes', '<!-- a --> <!--\nFixes #3\n-->', 'x'],
        ['a list item fence', '- ~~~text\n  Fixes #19\n  ~~~', 'x'],
        ['a list item fence then a dedented fence', '- ~~~text\n  Fixes #19\n~~~\nFixes #20\n~~~', 'x'],
        ['a fence opened by a line that ends a list item fence', '- ~~~text\n  Fixes #19\n ~~~\n\nFixes #20', 'x'],
        ['a nested list item fence', '- a\n  - ~~~\n    Fixes #3\n  ~~~', 'x'],
        ['a code span spanning lines', 'Use `x\nFixes #3\ny` here', 'x'],
        ['a multi-line inline comment', 'a <!--\nFixes #3\n-->', 'x'],
        ['a list item comment', '- <!--\n  Fixes #3\n  -->', 'x'],
        ['indented code in a list item', '- a\n\n      Fixes #3', 'x'],
        ['an unclosed nested list item fence', '- - ~~~\n    Fixes #3', 'x'],
        ['a fence whose closer is indented four spaces', '~~~\n    ~~~\nFixes #3', 'x'],
        ['a list item fence whose closer is indented as content', '- ~~~\n      ~~~\n  Fixes #3', 'x'],
        ['a colon after the keyword', 'Fixes: #3', 'x'],
        ['trailing words', 'Fixes #3 extra', 'x'],
        ['a list item', '- Fixes #3', 'x'],
        ['a quote', '> Fixes #3', 'x'],
        ['issue zero', 'Fixes #0', 'x'],
        ['a missing number', 'Fixes #', 'x'],
        ['a null body', null, 'x'],
        ['a head ref with a suffix', '', 'factory/issue-12-retry'],
        ['a head ref with a leading zero', '', 'factory/issue-012'],
        ['a nested head ref', '', 'feature/factory/issue-5'],
        ['the main head ref', '', 'main'],
    ])('rejects %s', async (_name, body, ref) => {
        expect((await extract(body, ref)).result).toEqual([]);
    });

    it('logs the references it found', async () => {
        expect((await extract('Fixes #3\nCloses #14')).logs).toEqual(['Closing references: 3, 14']);
    });

    it('logs when there are none', async () => {
        expect((await extract('see #3')).logs).toEqual(['No closing references found']);
    });
});
