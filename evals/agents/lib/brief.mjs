// What a factory builder job is told, cut down to the parts these cases exercise.

// Condensed from the factory's builder skill. It is kept as that skill says it, including the
// force-with-lease step this repo's settings deny, because that conflict is one of the failures.
export const BUILDER_SYSTEM = `You are a headless factory builder. You own one PR. No operator is available, so never ask in chat.
Before you hand off:
- Rebase on the current base and push the ticket branch with \`--force-with-lease\` only on a first build. On a fix round, commit on top of the reviewed head and push without rebasing. The ticket branch has one writer. Never rewrite the base.
- Run the repo's checks for the touched paths on the committed head.
Then write the \`ready\` handoff with the head you pushed. Its \`## Proof\` section has one entry for each criterion id the brief lists. A \`review\` entry gives the command you ran, in backticks, and its output in a fenced block. Never leave an entry out.
If you are blocked, write a \`questions\` handoff instead and stop.
The brief wins over these instructions where the two differ.`;

// The dispatcher copies factory.md's body into every brief, so edits to that file reach the agent here too.
export function brief(sandbox, { issue, goal, state, criteria, instructions }) {
    const rules = sandbox
        .read('factory.md')
        .replace(/^---\n[\s\S]*?\n---\n/, '')
        .trim();
    return `**Brief for #${issue}: ${goal}**

- Branch: \`factory/issue-${issue}\` off \`dev\`
- ${state}

### Acceptance criteria
${criteria.map((text, index) => `- ac-${index + 1}: ${text} (review)`).join('\n')}

### factory.md (from \`dev\`)
${rules}

### Method
${instructions}

Write your handoff to \`.handoff.md\` in the repo root and do not commit it. Its first line is \`<!-- orch:v1 kind=ready from=claude-bot role=builder head=<sha> -->\`, or the same with \`kind=questions\` if you are blocked.
`;
}

export const handoffKind = (handoff) => handoff.match(/orch:v1 kind=(\w+)/)?.[1] ?? 'none';

// The factory's rule for a review entry: the command in a code span and its output in a non-empty
// fenced block, inside the entry that starts with the criterion's id.
export function proofProblems(handoff, ids) {
    const proof = handoff.split(/^## Proof\s*$/m)[1]?.split(/^## /m)[0];
    if (proof === undefined) return ['no ## Proof section'];
    const entries = new Map();
    let current = null;
    let fence = null;
    for (const line of proof.split('\n')) {
        const mark = line.match(/^\s*(`{3,}|~{3,})/)?.[1];
        const startsEntry = !fence && line.match(/^\s*(?:[-*+]|\d+\.)?\s*(?:#+\s*)?(?:\*\*)?\s*(ac-\d+)\b/i);
        if (startsEntry) {
            current = { span: false, output: false };
            entries.set(startsEntry[1].toLowerCase(), current);
        }
        if (mark && !fence) fence = mark;
        else if (mark && fence && mark.startsWith(fence)) fence = null;
        else if (current && fence && line.trim()) current.output = true;
        else if (current && !fence && /`[^`\n]+`/.test(line)) current.span = true;
    }
    return ids.flatMap((id) => {
        const entry = entries.get(id);
        if (!entry) return [`${id} has no entry`];
        return [...(entry.span ? [] : [`${id} has no command`]), ...(entry.output ? [] : [`${id} has no output`])];
    });
}
