# QA lane

A QA lane is a fresh cloud machine where an agent boots Cleffy at a pull
request's commit and drives the real UI. Everything in a lane runs as a plain
process: no Docker. Supabase runs on the CLI's native runtime.

## Scripts

| Script                      | npm          | What it does                                                                                                                                                  |
| --------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scripts/qa/cloud-setup.sh` |              | Runs once when the lane image is built: `npm ci`, Playwright's Chromium, Supabase CLI 3.2.0, Deno 2.7.14, Stripe CLI 1.56.0 (SHA256-checked). Starts nothing. |
| `scripts/qa/boot-lane.sh`   | `qa:boot`    | Boots Supabase, the edge functions and Vite. Prints `READY <app url> <api url>`.                                                                              |
| `scripts/qa/doctor.sh`      | `qa:doctor`  | One `OK` or `FAIL` line per check. Exits 0 only if every check passes.                                                                                        |
| `scripts/qa/recover.sh`     | `qa:recover` | Stops what `boot-lane.sh` started and boots again.                                                                                                            |

The lane's state lives outside the worktree in `${CLEFFY_QA_LANE_DIR:-/tmp/cleffy-qa-lane}`:
the Supabase config copy, `start.json` (the start output), `functions.url`,
`functions.pid`, `vite.pid`, `stripe-listen.pid`, `logs/stripe-listen.log` and one
log per step under `logs/`. `boot-lane.sh` writes `STRIPE_WEBHOOK_SECRET_TEST`
from `stripe listen --print-secret` into `supabase/functions/.env` before starting
edge functions and runs a detached `stripe listen` that redacts Stripe secrets
before writing `logs/stripe-listen.log`.

## Seeded states

`supabase/seed.sql` creates these accounts on every local start or reset. A
scenario names its starting state by the account's email and signs in through
the app's login form with the shared local-only password `cleffy-local-test`.
The `cleffy.test` domain is reserved for testing, so no address is a real
person's. The rows exist only in the local database: the subscriptions are
seeded rows in Stripe's `test` mode with made-up ids, and nothing calls Stripe.

| Account                     | State                                                                                                     | Use it for                                    |
| --------------------------- | --------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| `qa-new@cleffy.test`        | Free plan. No scores, no subscription.                                                                    | First-run flows: empty library, first upload. |
| `qa-one-score@cleffy.test`  | Free plan. One score, "Satie — Gymnopédie No. 1 (seed)", 3 pages, active (not archived). No subscription. | Library and score flows on a known score.     |
| `qa-subscribed@cleffy.test` | Personal plan from an active subscription that runs to 2099. No scores.                                   | Paid-plan limits and the billing page.        |
| `qa-lapsed@cleffy.test`     | Free plan. Its Personal subscription was canceled and ended on 2026-02-01. No scores.                     | Lapsed-plan prompts and resubscribe flows.    |

A seeded score has a database row but no PDF in Storage, because SQL cannot
write Storage objects. A scenario that needs the PDF itself uploads one.

Seeding is idempotent: a second run inserts and rewrites no row.
`tests/sql/qa_seed_states.sql` proves each state and the reseed,
`tests/qa/qaSeedStatesLocal.test.ts` signs in as each account through the API,
and `tests/qa/qaSeedStatesLogin.test.ts` signs in as each through the login form
in a browser and checks the library and the plan it lands on.

## Edge functions

The lane does not use the CLI's functions service. On CLI 3.2.0's native stack it
answered `404 Function not found` for every function on a Linux lane (see
[Upstream notes](#upstream-notes)). Instead `boot-lane.sh` starts
`scripts/qa/functions-server.ts` under Deno. It:

- serves `supabase/functions/<name>/index.ts` at `/functions/v1/<name>`, loading
  each function on its first request and capturing the handler it passes to
  `Deno.serve`;
- proxies every other path, websockets included, to the stack's `API_URL`;
- listens on a free port on `127.0.0.1` and writes its address to `functions.url`.

The functions get `SUPABASE_URL`, `SUPABASE_ANON_KEY` and
`SUPABASE_SERVICE_ROLE_KEY` from `start.json`, plus the settings below and
`APP_URL`. Vite gets the server's address as
`VITE_SUPABASE_URL`, so the app reaches the API and the functions through one URL.
The server does not verify JWTs, the same as `functions serve --no-verify-jwt`.
When `NODE_EXTRA_CA_CERTS` or `SSL_CERT_FILE` names a file, Deno gets it as
`DENO_CERT`.

`boot-lane.sh` and `doctor.sh` pass the functions check only when
`OPTIONS /functions/v1/imslp-search` answers 2xx; any other answer, such as
`500 BOOT_ERROR` from a function that fails to import, fails with the status and
response body. When the doctor check fails, a boot stops the previous functions
server and Vite before starting new ones, so Vite always gets the current
`functions.url`.

## Outside-service settings

`scripts/qa/required-settings.txt` lists the environment variables the lane
passes to edge functions. `doctor.sh` reports the name of each missing variable
and exits with a failure. Lanes that set `CLEFFY_QA_SETTINGS_DOC=docs/qa-lane.md`
read the same names from this block.

```qa-lane-settings
ANTHROPIC_API_KEY
STRIPE_SECRET_KEY_TEST
RESEND_API_KEY
TURNSTILE_SECRET_KEY
STRIPE_PRICE_PERSONAL_MONTHLY
STRIPE_PRICE_PERSONAL_ANNUAL
STRIPE_PRICE_TEACHER_MONTHLY
STRIPE_PRICE_TEACHER_ANNUAL
STRIPE_PRICE_ACADEMY_MONTHLY
STRIPE_PRICE_ACADEMY_ANNUAL
STRIPE_PRICE_FOUNDING_ANNUAL
VITE_TURNSTILE_SITE_KEY
VITE_STRIPE_TEST_PRICE_PERSONAL_MONTHLY
VITE_STRIPE_TEST_PRICE_PERSONAL_ANNUAL
VITE_STRIPE_TEST_PRICE_TEACHER_MONTHLY
VITE_STRIPE_TEST_PRICE_TEACHER_ANNUAL
VITE_STRIPE_TEST_PRICE_ACADEMY_MONTHLY
VITE_STRIPE_TEST_PRICE_ACADEMY_ANNUAL
VITE_STRIPE_TEST_PRICE_FOUNDING_ANNUAL
```

Stripe, Resend and Turnstile are left out, so a lane never charges a card or
sends mail.

## Score scanning

Scan requests do not complete in a lane. The lane runs no score-scanning service
and keeps every `OMR_*` setting out of the edge functions, both the generated
`.env` and the inherited environment, so `score-analyze` answers
`502 service_unreachable` and marks the analysis failed. The deployed dev service
cannot serve a lane: it accepts only PDF URLs from its own Supabase project, and
it cannot reach a lane's loopback API or write into the lane's database. QA
score-scan changes on `dev.cleffy.io`.

## The config copy

`boot-lane.sh` never edits the committed `supabase/config.toml`. It copies
`supabase/` into the lane dir and changes only the copy:

- It drops the fixed `port` of `[api]`, `[db]`, `[studio]` and `[local_smtp]`,
  `shadow_port`, and `inspector_port`, so the native engine picks free ports.
  Nothing in a lane assumes a fixed port; the scripts read them from `start.json`.
- It drops every `[remotes.*]` section. They describe hosted projects, and the
  native validator rejects them in a copy.

The native start writes `supabase/supabase.lock` into its workdir, which is the
other reason it runs from the copy.

Postgres's `initdb` refuses a locale the machine lacks, such as `C.UTF-8` on
macOS. Both scripts set `LANG` and `LC_ALL` to an installed UTF-8 locale before
any `supabase` command. This matters for every command, not only `start`: the
CLI's stack host is a long-lived process that keeps the environment of the
command that first started it.

The stack keeps its database in `~/.supabase/stacks/<id>`. A second boot on the
same machine reuses it and applies no migrations; a fresh lane machine applies
all of them.

## Running as root

The native runtime refuses root. When `boot-lane.sh` starts as root it creates a
`cleffy-qa` user, gives it the worktree and the lane dir, and re-runs itself as
that user with only `PATH`, `HOME`, the settings above and the proxy variables.
The worktree's parent folders stay as they are, so a folder that other users
cannot enter, such as `/root` or a `0750` home, would block that user. The boot
adds the others-execute bit to each such folder and prints
`[boot-lane] let cleffy-qa enter <folder>`. That bit lets a user pass through
the folder. It does not let a user list it.

`scripts/qa/prove-root-boot.sh` proves the drop. It must run as root. It sets a
placeholder value for each unset setting, then requires a `READY` line from
the boot and exit 0 from `doctor.sh`. Then it prints every Postgres, PostgREST,
Auth, Supabase, Deno and Vite process from `ps`. It fails unless a Postgres
process is running and every listed process runs as `cleffy-qa`. The
`QA lane root boot` workflow (`.github/workflows/qa-lane-root.yml`) runs it
under `sudo` on a fresh GitHub runner for each pull request that changes
`scripts/qa/` or `supabase/config.toml`.

## Upstream notes

Two problems in Supabase CLI 3.2.0's experimental native stack. The lane works
around both and does not wait on a fix.

- **Function routing 404.** With `supabase start --runtime native` and
  `supabase functions serve`, every `/functions/v1/<name>` request returned
  `404 Function not found`, including a one-line `Deno.serve` function, on a
  Linux machine. The 404 comes from `resolveFunctionConfig` in the CLI's bundled
  main service. On macOS the same route answered, so the lane's own server
  avoids the difference.
- **Second-start database timeout.** On the same Linux machine, after one
  successful start and `supabase stop`, every later start in a fresh workdir
  failed after about 2m50s with `Database readiness timed out` and wrote no
  database log. On macOS stop-then-start worked. If a lane hits it,
  `recover.sh` will fail the same way; deleting `~/.supabase/stacks/<id>` and
  booting again is the next thing to try (untested on Linux).

## Running a lane by hand

```bash
bash scripts/qa/cloud-setup.sh
export ANTHROPIC_API_KEY=...
npm run qa:boot
npm run qa:doctor
```
