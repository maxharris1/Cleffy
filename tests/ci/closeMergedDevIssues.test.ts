import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { marked } from 'marked';
import { describe, expect, it } from 'vitest';

const WORKFLOW = readFileSync(join(__dirname, '../../.github/workflows/close-merged-dev-issues.yml'), 'utf8');

const inlineScript = (): string => {
    const lines = WORKFLOW.split('\n');
    const start = lines.findIndex((line) => /^\s*script: \|\s*$/.test(line));
    const body = lines.slice(start + 1);
    const indent = /^\s*/.exec(body[0] ?? '')?.[0].length ?? 0;
    const end = body.findIndex((line) => line.trim() !== '' && /^\s*/.exec(line)![0].length < indent);
    return (end === -1 ? body : body.slice(0, end)).map((line) => line.slice(indent)).join('\n');
};

interface Issue {
    state: 'open' | 'closed';
    labels: { name: string }[];
    pull_request?: object;
}

type Call = [method: string, params: Record<string, unknown>];

const httpError = (status: number): Error => Object.assign(new Error(`HTTP ${status}`), { status });

interface PullRequest {
    number: number;
    body: string | null;
    head: { ref: string };
    merged_at: string | null;
    merge_commit_sha: string;
}

const PUSHED_SHA = 'f00dfeed';

const merged = (pr: { body: string | null; headRef: string; number?: number }): PullRequest => ({
    number: pr.number ?? 900,
    body: pr.body,
    head: { ref: pr.headRef },
    merged_at: '2026-12-11T00:00:00Z',
    merge_commit_sha: PUSHED_SHA,
});

let listed: Call[] = [];
let rendered: Call[] = [];

const run = async (
    pr: { body: string | null; headRef: string; number?: number } | PullRequest[],
    issues: Record<number, Issue | number> = {},
    { removeLabelStatus, renderStatus }: { removeLabelStatus?: number; renderStatus?: number } = {},
): Promise<Call[]> => {
    const recent = Array.isArray(pr) ? pr : [merged(pr)];
    const calls: Call[] = [];
    const record =
        (method: string, result: (params: Record<string, unknown>) => unknown = () => ({ data: {} })) =>
        async (params: Record<string, unknown>) => {
            calls.push([method, params]);
            return result(params);
        };
    const github = {
        rest: {
            pulls: { list: record('pulls.list', () => ({ data: recent })) },
            markdown: {
                render: record('markdown.render', (params) => {
                    if (renderStatus) throw httpError(renderStatus);
                    return { data: marked.parse(params.text as string, { async: false }) };
                }),
            },
            issues: {
                get: record('get', (params) => {
                    const issue = issues[params.issue_number as number] ?? 404;
                    if (typeof issue === 'number') throw httpError(issue);
                    return { data: issue };
                }),
                removeLabel: record('removeLabel', () => {
                    if (removeLabelStatus) throw httpError(removeLabelStatus);
                    return { data: [] };
                }),
                createComment: record('createComment'),
                update: record('update'),
            },
        },
    };
    const context = {
        repo: { owner: 'acme', repo: 'cleffy' },
        sha: PUSHED_SHA,
        payload: {},
    };
    const core = { info: (): void => undefined };
    const AsyncFunction = Object.getPrototypeOf(async () => undefined).constructor as new (
        ...args: string[]
    ) => (...params: unknown[]) => Promise<void>;
    await new AsyncFunction('github', 'context', 'core', inlineScript())(github, context, core);
    listed = calls.filter(([method]) => method === 'pulls.list');
    rendered = calls.filter(([method]) => method === 'markdown.render');
    return calls.filter(([method]) => method !== 'pulls.list' && method !== 'markdown.render');
};

const looked = (calls: Call[]): number[] =>
    calls.filter(([method]) => method === 'get').map(([, params]) => params.issue_number as number);

const open = (...labels: string[]): Issue => ({ state: 'open', labels: labels.map((name) => ({ name })) });

describe('close-merged-dev-issues workflow', () => {
    it('triggers on pushes to dev, so the workflow runs from dev rather than the default branch', () => {
        const on = /^on:\n((?:[ \t]+.*\n|\n)*)/m.exec(WORKFLOW)?.[1] ?? '';
        expect(
            on
                .trim()
                .split('\n')
                .map((line) => line.trim()),
        ).toEqual(['push:', 'branches: [dev]']);
        expect(WORKFLOW).not.toMatch(/^\s*(?:pull_request_target|workflow_run|pull_request):/m);
    });

    it('grants only issues: write and pull-requests: read', () => {
        const block = /^permissions:\n((?:[ \t]+.*\n)*)/m.exec(WORKFLOW)?.[1] ?? '';
        expect(
            block
                .trim()
                .split('\n')
                .map((line) => line.trim()),
        ).toEqual(['issues: write', 'pull-requests: read']);
        expect(WORKFLOW.match(/^\s*permissions:/gm)).toHaveLength(1);
    });

    it('never checks out or runs PR code', () => {
        expect(WORKFLOW).not.toMatch(/actions\/checkout/);
        expect(WORKFLOW).not.toMatch(/^\s*(?:-\s+)?run:/m);
        expect(WORKFLOW).not.toContain('${{');
        expect(WORKFLOW.match(/^\s*(?:-\s+)?uses:.*$/gm)?.map((line) => line.trim())).toEqual([
            'uses: actions/github-script@v7',
        ]);
    });

    describe('merged pull request lookup', () => {
        it('looks up closed pull requests into dev', async () => {
            await run({ body: null, headRef: 'x' });
            expect(listed).toEqual([
                [
                    'pulls.list',
                    expect.objectContaining({ owner: 'acme', repo: 'cleffy', state: 'closed', base: 'dev' }),
                ],
            ]);
        });

        it('acts on the merged pull request whose merge commit is the pushed commit', async () => {
            const other = { ...merged({ body: 'Closes #1', headRef: 'x', number: 1 }), merge_commit_sha: 'abc123' };
            const unmerged = { ...merged({ body: 'Closes #2', headRef: 'x', number: 2 }), merged_at: null };
            const calls = await run([other, unmerged, merged({ body: 'Closes #3', headRef: 'x', number: 3 })], {
                3: open(),
            });
            expect(looked(calls)).toEqual([3]);
            expect(calls.at(-2)?.[1]).toMatchObject({ body: expect.stringContaining('#3') as unknown });
        });

        it('does nothing for a push that is not a pull request merge', async () => {
            const direct = { ...merged({ body: 'Closes #4', headRef: 'factory/issue-4' }), merge_commit_sha: 'abc123' };
            const calls = await run([direct], { 4: open('factory:ready') });
            expect(listed).toHaveLength(1);
            expect(calls).toEqual([]);
        });
    });

    describe('issue extraction', () => {
        it('reads Closes, Fixes and Resolves from the body', async () => {
            const calls = await run({ body: 'Resolves #789\nCloses #123\nAlso Fixes #456.', headRef: 'feature/foo' });
            expect(looked(calls)).toEqual([123, 456, 789]);
        });

        it('matches keywords case-insensitively, other tenses and the colon form', async () => {
            const calls = await run({
                body: 'closes #1, FIXES #2, Fixed #3, resolved #4, Close #5, Fixes: #6',
                headRef: 'x',
            });
            expect(looked(calls)).toEqual([1, 2, 3, 4, 5, 6]);
        });

        it('ignores closing keywords in documentation examples: code spans, code blocks and comments', async () => {
            const calls = await run({
                body: [
                    'Document the auto-close workflow. Write `Closes #1` in a PR body to close issue 1.',
                    'Double-backtick spans too: ``Fixes #5``.',
                    '```md',
                    'Resolves #3',
                    '```',
                    '~~~',
                    'Fixes #4',
                    '~~~',
                    '<!-- Closes #6 -->',
                    '',
                    'Closes #2',
                ].join('\n'),
                headRef: 'docs/auto-close',
            });
            expect(looked(calls)).toEqual([2]);
        });

        it('renders the body with GitHub Markdown and skips rendering when there is no body', async () => {
            await run({ body: 'Closes #1', headRef: 'x' }, { 1: open() });
            expect(rendered).toEqual([['markdown.render', { text: 'Closes #1', mode: 'markdown' }]]);
            await run({ body: null, headRef: 'factory/issue-2' }, { 2: open() });
            expect(rendered).toEqual([]);
        });

        it('ignores keywords in indented code blocks and still reads the prose after them', async () => {
            const calls = await run({
                body: ['Document the auto-close workflow:', '', '    Closes #1', '\tFixes #3', '', 'Closes #2'].join(
                    '\n',
                ),
                headRef: 'docs/auto-close',
            });
            expect(looked(calls)).toEqual([2]);
        });

        it('ignores code nested in list items and block quotes, and HTML code elements', async () => {
            const calls = await run({
                body: [
                    '- Example:',
                    '',
                    '        Closes #1',
                    '',
                    '> Quoted example:',
                    '>',
                    '>     Fixes #3',
                    '',
                    '<code>Resolves #4</code> and <pre>Closes #5</pre>',
                    '',
                    '<pre>',
                    'Fixes #6',
                    '</pre>',
                    '',
                    'Closes #2',
                ].join('\n'),
                headRef: 'x',
            });
            expect(looked(calls)).toEqual([2]);
        });

        it('ignores keywords in an unterminated comment or pre element at the end of the body', async () => {
            expect(looked(await run({ body: 'Closes #1\n\n<!-- Fixes #2', headRef: 'x' }))).toEqual([1]);
            expect(looked(await run({ body: 'Closes #1\n\n<pre>\nFixes #2', headRef: 'x' }))).toEqual([1]);
        });

        it('reads indented prose that is not a code block', async () => {
            const calls = await run({
                body: ['A paragraph that wraps', '    Closes #1', '', '- Item', '', '    Fixes #2'].join('\n'),
                headRef: 'x',
            });
            expect(looked(calls)).toEqual([1, 2]);
        });

        it('reads keywords next to markup and HTML entities', async () => {
            const calls = await run({ body: '**Closes #1**\n\nFixes&nbsp;#2 &amp; Resolves #3', headRef: 'x' });
            expect(looked(calls)).toEqual([1, 2, 3]);
        });

        it('fails the run without closing anything when rendering fails', async () => {
            await expect(
                run(
                    { body: 'Closes #1', headRef: 'factory/issue-1' },
                    { 1: open('factory:ready') },
                    { renderStatus: 500 },
                ),
            ).rejects.toMatchObject({ status: 500 });
        });

        it('still reads keywords after an inline code span or a closed code block', async () => {
            const calls = await run({
                body: 'Run `npm test` then Fixes #7\n```\ncode\n```\nCloses #8\r\n',
                headRef: 'x',
            });
            expect(looked(calls)).toEqual([7, 8]);
        });

        it('does not treat stray backticks in different paragraphs as one code span', async () => {
            const calls = await run({ body: 'Use a ` for code.\n\nCloses #9\n\nAnother ` here.', headRef: 'x' });
            expect(looked(calls)).toEqual([9]);
        });

        it('reads the factory branch name and de-duplicates', async () => {
            const calls = await run({ body: 'Closes #123\nFixes #123', headRef: 'factory/issue-123' });
            expect(looked(calls)).toEqual([123]);
        });

        it('reads the factory branch with no body', async () => {
            expect(looked(await run({ body: null, headRef: 'factory/issue-42' }))).toEqual([42]);
        });

        it('reads a link by its destination, so links whose text is #N close only issues in this repo', async () => {
            const calls = await run({
                body: [
                    'Closes [#21](https://example.invalid/issues/21) in the external issue tracker.',
                    '',
                    'Fixes [#23](https://github.com/other/repo/issues/23) and Resolves [#24][tracker].',
                    '',
                    'Closes <a href="https://example.invalid/issues/25">#25</a>',
                    '',
                    '[tracker]: https://example.invalid/issues/24',
                    '',
                    'Closes #22',
                    '',
                    'Fixes [#26](https://github.com/acme/cleffy/issues/26) and Resolves [the bug](https://github.com/ACME/Cleffy/issues/27#issuecomment-1).',
                ].join('\n'),
                headRef: 'x',
            });
            expect(looked(calls)).toEqual([22, 26, 27]);
        });

        it('ignores non-closing references, other repos and other branches', async () => {
            const calls = await run({
                body: 'See #12. Related to #34\n#56\nCloses other/repo#78\nfactory/issue-9\nforeclosed #10',
                headRef: 'feature/issue-11',
            });
            expect(looked(calls)).toEqual([]);
        });
    });

    describe('closing', () => {
        it('removes factory:ready, comments with the PR number and closes as completed', async () => {
            const calls = await run(
                { body: 'Closes #7', headRef: 'factory/issue-7', number: 561 },
                { 7: open('factory:ready', 'bug') },
            );
            const target = { owner: 'acme', repo: 'cleffy', issue_number: 7 };
            expect(calls).toEqual([
                ['get', target],
                ['removeLabel', { ...target, name: 'factory:ready' }],
                ['createComment', { ...target, body: expect.stringContaining('#561') as unknown }],
                ['update', { ...target, state: 'closed', state_reason: 'completed' }],
            ]);
        });

        it('closes an open issue without the label and skips removeLabel', async () => {
            const calls = await run({ body: 'Fixes #8', headRef: 'x' }, { 8: open('bug') });
            expect(calls.map(([method]) => method)).toEqual(['get', 'createComment', 'update']);
        });

        it('skips an already-closed issue without failing', async () => {
            const calls = await run(
                { body: 'Closes #1\nCloses #2', headRef: 'x' },
                { 1: { state: 'closed', labels: [{ name: 'factory:ready' }] }, 2: open() },
            );
            expect(calls.map(([method, params]) => `${method} #${params.issue_number as number}`)).toEqual([
                'get #1',
                'get #2',
                'createComment #2',
                'update #2',
            ]);
        });

        it('still closes when the label disappeared before removal (404)', async () => {
            const calls = await run(
                { body: 'Closes #3', headRef: 'x' },
                { 3: open('factory:ready') },
                { removeLabelStatus: 404 },
            );
            expect(calls.map(([method]) => method)).toEqual(['get', 'removeLabel', 'createComment', 'update']);
        });

        it('skips missing issues and pull requests, then closes the rest', async () => {
            const calls = await run(
                { body: 'Closes #4\nCloses #5\nCloses #6\nCloses #7', headRef: 'x' },
                { 4: 404, 5: 410, 6: { ...open(), pull_request: {} }, 7: open() },
            );
            expect(
                calls.filter(([method]) => method !== 'get').map(([m, p]) => `${m} #${p.issue_number as number}`),
            ).toEqual(['createComment #7', 'update #7']);
        });

        it('fails the run on any other API error', async () => {
            await expect(run({ body: 'Closes #3', headRef: 'x' }, { 3: 500 })).rejects.toMatchObject({ status: 500 });
            await expect(
                run({ body: 'Closes #3', headRef: 'x' }, { 3: open('factory:ready') }, { removeLabelStatus: 403 }),
            ).rejects.toMatchObject({ status: 403 });
        });
    });
});
