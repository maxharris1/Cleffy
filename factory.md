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
    enabled: true
    gate: report
    visual_hold: true
    runners: [cursor-cloud, claude-cloud]
    claude_cloud:
        environment: qa-cleffy
    cursor_cloud:
        environment: qa-cleffy
    profile: full-stack
    verify: verify-cleffy
    paths:
        - src/**
        - supabase/functions/**
        - public/**
        - index.html
    lanes: 1
    setup: bash scripts/qa/cloud-setup.sh
    lane:
        boot: CLEFFY_QA_MODE=standard npm run qa:boot
        doctor:
            - CLEFFY_QA_MODE=standard npm run qa:doctor
        recover: CLEFFY_QA_MODE=standard npm run qa:recover
        base_url: http://127.0.0.1:5173
        prerequisites:
            executables: [supabase, deno, stripe]
            boot_files: [scripts/qa/boot-lane.sh]
    lane_profiles:
        non-ai:
            journeys:
                - app-shell
                - landing-and-demo
                - auth-and-account
                - library-and-imslp
                - viewer-and-markup
                - sharing-and-moderation
                - billing-and-subscriptions
                - classroom-and-students
                - free-access
                - lesson-calls
            lane:
                boot: CLEFFY_QA_MODE=non-ai npm run qa:boot
                doctor:
                    - CLEFFY_QA_MODE=non-ai npm run qa:doctor
                recover: CLEFFY_QA_MODE=non-ai npm run qa:recover
                base_url: http://127.0.0.1:5173
                prerequisites:
                    executables: [supabase, deno, stripe]
                    boot_files: [scripts/qa/boot-lane.sh]
---

## QA

Factory selects `non-ai` only for trusted checks covered entirely by the list above.
Keep score analysis, mixed scopes that include it, and unknown journeys on the
standard lane. Audit new journeys for model calls before adding them to the list.

Live App QA runs in `report` mode on the `claude-cloud` and `cursor-cloud` runners (`qa-cleffy` allowlist-only environments) for diffs touching `qa.paths`, using `scripts/qa/` (`npm run qa:boot`, `npm run qa:doctor`, `npm run qa:recover`) and `.claude/skills/verify-cleffy/`. `profile: full-stack` only labels the result comment's `env=` field; `npm run qa:boot` starts local Supabase, the Deno edge functions server, and Vite at `http://127.0.0.1:5173`. `gate: report` posts results and never blocks ship; promotion to `gate: block` requires 1 real-lane proof + 3 consecutive clean runs (`maxharris1/factory#1038`). `visual_hold: true` holds a passing UI-changing PR with screenshots or video in `awaiting-ok` until an approver posts `/ok <sha>`.

## Context

Run migrations and SQL proofs on local Supabase only. Never apply migrations or change configuration on hosted Supabase from an agent session.
Use public-domain repertoire on the landing page, demo and ads pages.
