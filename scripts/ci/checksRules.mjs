/**
 * The `checks` job's verdict over `toJSON(needs)`. GitHub counts a skipped
 * job as passing, so every job that must run is named here and has to
 * succeed: a skip of one of them fails `checks` instead of slipping through.
 */

const ALWAYS = ['plan', 'fast-checks', 'test', 'ui-chrome-tests', 'omr-service'];

const GATED = { 'db-proofs': 'run_db', 'stack-tests': 'run_stack', 'edge-functions-deno': 'run_deno' };

export function checksProblems(needs, { forkPr }) {
    const problems = Object.entries(needs)
        .filter(([, job]) => job.result !== 'success' && job.result !== 'skipped')
        .map(([name, job]) => `${name} was ${job.result}`);
    const outputs = needs.plan?.outputs ?? {};
    const required = [
        ...ALWAYS,
        ...(forkPr ? [] : ['supabase-drift']),
        ...Object.entries(GATED)
            .filter(([, output]) => outputs[output] === 'true')
            .map(([name]) => name),
    ];
    for (const name of required) {
        const result = needs[name]?.result ?? 'missing';
        if (result === 'skipped' || result === 'missing') problems.push(`${name} was ${result} (expected success)`);
    }
    return problems;
}
