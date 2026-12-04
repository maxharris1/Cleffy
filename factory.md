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
