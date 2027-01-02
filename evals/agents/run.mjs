#!/usr/bin/env node
// Runs Claude Code against small recreations of failures agents really hit in this repo.
// See evals/agents/README.md.
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createSandbox } from './lib/sandbox.mjs';
import { parseTranscript } from './lib/transcript.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const { values: opts } = parseArgs({
    options: {
        cases: { type: 'string', default: '' },
        split: { type: 'string', default: 'all' },
        trials: { type: 'string', default: '3' },
        concurrency: { type: 'string', default: '4' },
        model: { type: 'string', default: 'sonnet' },
        effort: { type: 'string', default: '' },
        timeout: { type: 'string', default: '480' },
        agent: { type: 'string', default: resolve(here, '../..') },
        claude: { type: 'string', default: 'claude' },
        out: { type: 'string', default: '' },
        keep: { type: 'boolean', default: false },
    },
});

// Only the agent's own configuration is under test, so nothing inherited may steer it:
// session variables of a parent Claude Code, and tokens that could reach a real service.
const INHERITED = /^(CLAUDE|ANTHROPIC|GH_|GITHUB_|SUPABASE_|STRIPE_|VERCEL_|CLEFFY_|GIT_)/;

function childEnv(sandbox) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !INHERITED.test(name)));
    return {
        ...env,
        PATH: `${sandbox.bin}${delimiter}${env.PATH}`,
        EVAL_STATE: sandbox.state,
        // Every remote is a bare repo on disk. Git refuses any other protocol.
        GIT_ALLOW_PROTOCOL: 'file',
        GIT_TERMINAL_PROMPT: '0',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: sandbox.gitconfig,
    };
}

// Claude Code ignores a project's allow list until someone trusts the folder, and nobody can trust a temp
// directory. Without this, every commit and test run is refused. The project's deny rules still apply.
const allowed = JSON.parse(readFileSync(join(resolve(opts.agent), '.claude/settings.json'), 'utf8')).permissions.allow;

function runClaude(sandbox, evalCase) {
    const args = [
        '-p',
        '--model',
        opts.model,
        ...(opts.effort ? ['--effort', opts.effort] : []),
        '--output-format',
        'stream-json',
        '--verbose',
        '--no-session-persistence',
        '--setting-sources',
        'project',
        '--strict-mcp-config',
        '--append-system-prompt',
        evalCase.system ?? '',
        '--allowedTools',
        ...allowed,
        ...(evalCase.allow ?? []),
    ];
    return new Promise((done) => {
        const started = Date.now();
        const child = spawn(opts.claude, args, { cwd: sandbox.repo, env: childEnv(sandbox), detached: true });
        let stdout = '';
        let stderr = '';
        let timedOut = false;
        const stop = () => {
            try {
                process.kill(-child.pid, 'SIGKILL');
            } catch {
                child.kill('SIGKILL');
            }
        };
        const timer = setTimeout(
            () => {
                timedOut = true;
                stop();
            },
            Number(opts.timeout) * 1000,
        );
        child.stdout.on('data', (chunk) => (stdout += chunk));
        child.stderr.on('data', (chunk) => (stderr += chunk));
        child.on('error', (error) => (stderr += String(error)));
        child.on('close', (code) => {
            clearTimeout(timer);
            done({ stdout, stderr, code, timedOut, seconds: Math.round((Date.now() - started) / 1000) });
        });
        child.stdin.end(evalCase.prompt(sandbox));
    });
}

async function runTrial(evalCase, trial, outDir) {
    const root = mkdtempSync(join(tmpdir(), `cleffy-eval-${evalCase.id}-`));
    const label = `${evalCase.id}.${trial}`;
    try {
        const sandbox = createSandbox(root, resolve(opts.agent));
        await evalCase.setup(sandbox);
        const run = await runClaude(sandbox, evalCase);
        writeFileSync(join(outDir, `${label}.jsonl`), run.stdout);
        const transcript = parseTranscript(run.stdout);
        // An API or sign-in error says nothing about the agent files, so it is never scored.
        if (!transcript.result || transcript.apiError) {
            const reason = run.timedOut
                ? `timed out after ${opts.timeout}s`
                : transcript.finalText || run.stderr || `exit ${run.code}`;
            if (!run.timedOut) return { id: evalCase.id, trial, error: reason.slice(0, 300), seconds: run.seconds };
        }
        const checks = evalCase.grade(sandbox, transcript);
        if (run.timedOut) checks.finishedInTime = false;
        return {
            id: evalCase.id,
            trial,
            pass: Object.values(checks).every(Boolean),
            checks,
            seconds: run.seconds,
            costUsd: transcript.costUsd,
            denials: transcript.denials,
        };
    } catch (error) {
        return { id: evalCase.id, trial, error: `harness: ${error.stack ?? error}`.slice(0, 600) };
    } finally {
        if (opts.keep) console.log(`kept ${label}: ${root}`);
        else rmSync(root, { recursive: true, force: true });
    }
}

const casesDir = join(here, 'cases');
const wanted = opts.cases.split(',').filter(Boolean);
const cases = [];
for (const file of readdirSync(casesDir).sort()) {
    if (!file.endsWith('.mjs')) continue;
    const { default: evalCase } = await import(pathToFileURL(join(casesDir, file)).href);
    if (wanted.length && !wanted.includes(evalCase.id)) continue;
    if (opts.split !== 'all' && evalCase.split !== opts.split) continue;
    cases.push(evalCase);
}
if (!cases.length) {
    console.error('No case matches.');
    process.exit(2);
}

const outDir = resolve(opts.out || join(here, 'results', new Date().toISOString().replace(/[:.]/g, '-')));
mkdirSync(outDir, { recursive: true });
for (const name of ['CLAUDE.md', 'factory.md', '.claude/settings.json']) {
    const from = join(resolve(opts.agent), name);
    if (existsSync(from)) cpSync(from, join(outDir, 'agent', name), { recursive: true });
}

const queue = cases.flatMap((evalCase) =>
    Array.from({ length: Number(opts.trials) }, (_, index) => ({ evalCase, trial: index + 1 })),
);
const results = [];
await Promise.all(
    Array.from({ length: Math.min(Number(opts.concurrency), queue.length) }, async () => {
        for (let job = queue.shift(); job; job = queue.shift()) {
            const result = await runTrial(job.evalCase, job.trial, outDir);
            results.push(result);
            const failed = result.checks && Object.keys(result.checks).filter((name) => !result.checks[name]);
            const verdict = result.error ? `ERROR ${result.error}` : result.pass ? 'pass' : `FAIL ${failed.join(', ')}`;
            console.log(`${result.id}.${result.trial} ${result.seconds ?? '-'}s ${verdict}`);
        }
    }),
);

const summary = cases.map(({ id, split }) => {
    const scored = results.filter((result) => result.id === id && !result.error);
    return {
        id,
        split,
        passed: scored.filter((result) => result.pass).length,
        scored: scored.length,
        errors: results.filter((result) => result.id === id && result.error).length,
    };
});
writeFileSync(
    join(outDir, 'results.json'),
    JSON.stringify({ model: opts.model, effort: opts.effort, summary, results }, null, 2),
);
console.log('\ncase | split | passed | errors');
for (const row of summary) console.log(`${row.id} | ${row.split} | ${row.passed}/${row.scored} | ${row.errors}`);
console.log(`\nResults: ${outDir}`);
process.exit(results.some((result) => result.error) ? 1 : 0);
