---
base_branch: dev
tickets: github
builder:
  harness: claude
reviewer:
  harness: codex
routing:
  budget: medium
review:
  rounds:
    low: 1
    high: 3
  verify: none
  block_on: user-impact
  stop_on: convergence
  pre_ready:
    command: npm ci --no-audit --no-fund && npm run lint:check && npm run typecheck && npm run test
    timeout_seconds: 600
ship: merge
hold:
  approver: maxharris1
  paths:
    - supabase/**
    - .github/**
    - factory.md
    - src/features/auth/**
    - src/lib/supabase.ts
    - src/features/student/StudentLoginPage.tsx
    - src/features/student/StudentClaimPage.tsx
    - src/features/student/studentApi.ts
    - src/features/student/endedSignIn.ts
    - src/features/share/linkSession.ts
    - src/features/billing/**
    - scripts/stripe/**
    - tests/billing/**
skills: []
qa:
  enabled: false
  gate: report
  visual_hold: true
  runners: [local-docker]
  local_docker:
    environment: qa-local
  profile: full-stack
  setup: bash scripts/qa/cloud-setup.sh
  lane:
    boot: npm run qa:boot
    doctor:
      - npm run qa:doctor
    recover: npm run qa:recover
    base_url: http://127.0.0.1:5173
---

## Review
One reviewer from a different model family than the builder gives the final verdict. `review.verify` is `none`. The `ui-check` skill stays available for UI changes. `review.block_on: user-impact`: a REVISE blocks only on an unmet acceptance criterion, a failed gate (a test, check or build that fails on the reviewed head), a bug a user or the factory would hit in normal operation on a path the PR changed, or a shipped doc this PR made wrong. A problem the base already has does not block unless the PR copies it or newly reaches it. From round 1 every other finding, and every variant of a rule an earlier round already raised, is `[follow-up]` and goes to a follow-up issue. `review.stop_on: convergence`: `review.rounds` (low 1, high 3) is the soft cap. A round that cuts the open blocking findings to a new low goes on past it without Max, even when it carries a blocker from the round before, and so does a first flat round (no new low). Review stops and waits for him on a flat round that carries a blocking finding from the round before, or on a second flat round in a row. `review.pre_ready` runs `npm ci --no-audit --no-fund && npm run lint:check && npm run typecheck && npm run test` at the builder's head (600 s timeout) before a ready counts. CI still runs the full set, `npm run build` included.

## Ship
`ship: merge` with a blast-radius hold (maxharris1/factory#86; narrowed from the UI globs in #394). On APPROVE of the covered head with green CI the factory merges into `dev`, except a PR that carries the `factory:hold` label or whose diff touches a `hold.paths` glob (`supabase/`, `.github/`, the auth and session modules, which include the student sign-in files and the share-link session, and billing and Stripe): it waits in `orch:state/awaiting-ok` for maxharris1's `kind=ok head=<sha>` at the current head. A `factory.md` diff holds only when it changes the trust sections of the front matter (`hold`, `ship`, `finish_line`, `builder`, `reviewer`, `ci`, `qa`, `rule_engine`, `human_reviewers`, `routing`). An edit to the prose or the `review` settings alone merges without an `/ok`. Routine UI changes (`.tsx`, `.css`, `public/`, `index.html`) outside those paths merge without an `/ok`. `dev` → `main` is Max's merge. Never push to `dev` or `main` directly.

## QA
The QA lane runs on the `local-docker` runner using the scripts in `scripts/qa/` (`docs/qa-lane.md`). `qa-local` uses the runner's default Playwright image unless replaced with a prepared image name (containing `:` or `/`). `profile: full-stack` only labels the result comment's `env=` field: the factory starts no service for any profile; `npm run qa:boot` starts local Supabase, the Deno edge functions server, and Vite at `http://127.0.0.1:5173`. `gate: report` posts the result and never gates a ship. `visual_hold: true` holds a passing UI-changing PR with screenshots or video in `awaiting-ok` until an approver posts `/ok <sha>`. To turn QA on, add `projects[maxharris1/Cleffy].qa_storage` in `orch.local.yml`, then flip `qa.enabled` to `true`.

## Context
- Risky areas: migrations, RLS, Edge Functions under `supabase/`, and billing/Stripe. Never apply migrations or change config on a hosted Supabase project from an agent session.
- Privacy policy forbids tracking pixels. Never add analytics pixels or third-party trackers.
- Marketing surfaces (landing, demo, ads landing pages) use public-domain repertoire only. Never surface play-along, the fingering tool, AI-generated marks or the Founding offer. On the landing page the filled button is "Try it now" (the `/try` demo), in the hero and the closing band; "Start free" is the secondary action everywhere on that page (the outline button beside it, and the nav's button).
- PRs target `dev` (`dev.cleffy.io`, Supabase branch `qdbnlrgylelelvwbkvnm`). `main` is production (`cleffy.io`). The Supabase GitHub integration deploys migrations on merge to `main`.
- Branches: work on a GitHub issue goes on a `factory/issue-<n>` branch off the base branch (`dev`), where `<n>` is the issue number.
- UI changes: check them with the `ui-check` skill (`scripts/ui/uifuzz.mjs`, desktop, iPad and phone viewports). Backend changes: read `supabase-ops` first.
- Before pushing, run what CI's `checks` job runs: `npm run lint:check`, `npm run typecheck`, `npm run test` and `npm run build`. CI also runs `supabase-local`, `omr-service`, `supabase-drift` and `edge-functions-deno`.
