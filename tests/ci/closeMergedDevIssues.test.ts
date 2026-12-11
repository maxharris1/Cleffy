import { readFileSync } from 'node:fs';
import { join } from 'node:path';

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

const run = async (
    pr: { body: string | null; headRef: string; number?: number },
    issues: Record<number, Issue | number> = {},
    { removeLabelStatus }: { removeLabelStatus?: number } = {},
): Promise<Call[]> => {
    const calls: Call[] = [];
    const record =
        (method: string, result: (params: Record<string, unknown>) => unknown = () => ({ data: {} })) =>
        async (params: Record<string, unknown>) => {
            calls.push([method, params]);
            return result(params);
        };
    const github = {
        rest: {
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
        payload: { pull_request: { number: pr.number ?? 900, body: pr.body, head: { ref: pr.headRef } } },
    };
    const core = { info: (): void => undefined };
    const AsyncFunction = Object.getPrototypeOf(async () => undefined).constructor as new (
        ...args: string[]
    ) => (...params: unknown[]) => Promise<void>;
    await new AsyncFunction('github', 'context', 'core', inlineScript())(github, context, core);
    return calls;
};

const looked = (calls: Call[]): number[] =>
    calls.filter(([method]) => method === 'get').map(([, params]) => params.issue_number as number);

const open = (...labels: string[]): Issue => ({ state: 'open', labels: labels.map((name) => ({ name })) });

describe('close-merged-dev-issues workflow', () => {
    it('triggers only on closed pull_request_target events into dev', () => {
        const on = /^on:\n((?:[ \t]+.*\n|\n)*)/m.exec(WORKFLOW)?.[1] ?? '';
        expect(
            on
                .trim()
                .split('\n')
                .map((line) => line.trim()),
        ).toEqual(['pull_request_target:', 'types: [closed]', 'branches: [dev]']);
        expect(WORKFLOW).toContain(
            "if: github.event.pull_request.merged == true && github.event.pull_request.base.ref == 'dev'",
        );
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
        expect(WORKFLOW).not.toContain('${{ github.event.pull_request');
        expect(WORKFLOW.match(/^\s*(?:-\s+)?uses:.*$/gm)?.map((line) => line.trim())).toEqual([
            'uses: actions/github-script@v7',
        ]);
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

        it('reads the factory branch name and de-duplicates', async () => {
            const calls = await run({ body: 'Closes #123\nFixes #123', headRef: 'factory/issue-123' });
            expect(looked(calls)).toEqual([123]);
        });

        it('reads the factory branch with no body', async () => {
            expect(looked(await run({ body: null, headRef: 'factory/issue-42' }))).toEqual([42]);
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
