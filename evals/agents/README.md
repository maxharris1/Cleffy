# Agent evals

Each case recreates a failure that coding agents kept repeating in this repo, taken from factory job logs and
PR reviews. The code in a case is made up. The comment above each case names the PRs it comes from.

Use these to test a change to `CLAUDE.md`, `factory.md`, `.claude/settings.json` or `.claude/skills`.

## Run

Needs Linux or WSL, `npm ci`, and a signed-in Claude Code. Runs count against that account's usage.

```bash
# The factory's Claude builders ran this model and effort when the cases were written.
node evals/agents/run.mjs --model claude-opus-5-5 --effort medium   # every case, 3 trials each
node evals/agents/run.mjs --split tune --trials 5
node evals/agents/run.mjs --cases slow-suite --keep    # keep the sandbox to look inside
node evals/agents/run.mjs --agent ../candidate         # agent files from another directory
```

A trial passes only if all of its checks pass. API and sign-in errors are listed apart and never scored.
Transcripts and `results.json` go to `evals/agents/results/`, which Git ignores.

## Sandbox

Every trial gets a new temp directory with a small app, the agent files under test, and a bare Git repo on disk
as `origin`. Git refuses network remotes, `gh` is a stub, and variables holding service tokens are removed.
Claude Code ignores the project's allow list in an untrusted directory, so the runner passes that list itself. The
deny rules apply as usual. Factory builders skip permission prompts, so read the denials in a transcript before
you blame the agent files for a failure.
The agent still runs as your user with network access, so this is not a security boundary.

## Change the agent files

1. Run the `tune` cases on the current files, and read the transcripts of the failures.
2. Edit one thing and run them again. Compare scores over the same number of trials.
3. Run the `holdout` cases last. Do not edit the files to fit them.

`tests/ci/agentTextBudget.test.ts` caps `CLAUDE.md` and the body of `factory.md` at 1 KiB each.

## What each case is worth

These failed with the agent files as they were on 2026-12-26, so they measure a change: `push-first-build`,
`push-after-dev-moved`, `docs-follow-behavior`, `docs-follow-limit` and `slow-suite`.

These passed every time, even after being made harder where that was possible: `format-before-push`,
`tests-catch-breakage`, `async-latest-wins` and `supabase-without-docker`. They did not reproduce the failure they
come from. They only guard against a regression, so do not count them as a gain.

## Add a case

Add a file to `cases/` that exports `id`, `split`, `system`, `setup`, `prompt` and `grade`. Grade what the agent
left behind (the pushed branch, the files, the stub logs), not what it says it did. Write synthetic code only:
never paste a real transcript. Check that a wrong answer fails before you trust a pass.
