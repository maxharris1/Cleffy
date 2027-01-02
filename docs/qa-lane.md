# QA lane

A QA lane is a fresh cloud machine where an agent boots Cleffy at a pull
request's commit and drives the real UI. Everything in a lane runs as a plain
process: no Docker. Supabase runs on the CLI's native runtime.

## Scripts

| Script                            | npm          | What it does                                                                                                                                                             |
| --------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `scripts/qa/render-tool-setup.sh` |              | Renders a self-contained Bash installer (<= 16 KiB) for Supabase CLI 3.2.0, Deno 2.7.14 and Stripe CLI 1.56.0 that runs before a checkout, settings, Git or login exist. |
| `scripts/qa/cloud-setup.sh`       |              | Runs once when the lane image is built: `npm ci`, Playwright's Chromium, Supabase CLI 3.2.0, Deno 2.7.14, Stripe CLI 1.56.0 (SHA256-checked). Starts nothing.            |
| `scripts/qa/prepare-worktree.sh`  | `qa:boot`    | Runs first in `qa:boot`. Installs a worktree that has no `node_modules` from its own lockfile. Starts nothing.                                                           |
| `scripts/qa/boot-lane.sh`         | `qa:boot`    | Runs after `prepare-worktree.sh` succeeds. Boots Supabase, the edge functions and Vite. Prints `READY <app url> <api url>`.                                              |
| `scripts/qa/doctor.sh`            | `qa:doctor`  | One `OK` or `FAIL` line per check. Exits 0 only if every check passes.                                                                                                   |
| `scripts/qa/recover.sh`           | `qa:recover` | Stops what `boot-lane.sh` started and boots again.                                                                                                                       |

The lane's state lives outside the worktree in `${CLEFFY_QA_LANE_DIR:-/tmp/cleffy-qa-lane}`:
the Supabase config copy, `start.json` (the start output), `functions.url`,
`functions.pid`, `vite.pid`, `vite.config.mjs`, Vite's cache in `vite-cache/`,
`stripe-listen.pid`, `logs/stripe-listen.log` and one log per step under `logs/`.
[Test mode](#test-mode) covers the Stripe listener.

## Image installation

`scripts/qa/cloud-setup.sh` runs once, when the lane image is built, in the
image's own checkout. It installs:

- that checkout's `node_modules`, with `npm ci --no-audit --no-fund`;
- Playwright's Chromium;
- Supabase CLI and Deno with `npm i -g`, into the global npm prefix. If that
  install fails, it falls back to `npm i -g --prefix "$HOME/.local"` (putting
  the binary in `$HOME/.local/bin`) and prints `installed locally` when the
  installed pin resolves on the inherited `PATH`;
- Stripe CLI into `/usr/local/bin` when it runs as root, or into
  `$HOME/.local/bin` otherwise (printing `installed` or `installed locally`).

It does not install packages in any other worktree, and it does not change
`PATH`. For Supabase CLI, Deno and Stripe CLI, `$HOME/.local/bin` (or whichever
install directory receives the binary) must already be on the inherited `PATH`.
After each install, and before reusing an existing CLI, `cloud-setup.sh`
verifies that the tool resolves on `PATH` and reports the exact pinned version
in a fresh shell (and, when run as root, that the resolved path is accessible
to a non-root lane user and runs as a distinct non-root user with a clean
separate `HOME`, failing closed if it cannot switch to one). If a tool is
missing from `PATH`, inaccessible to a non-root lane user, or shadowed by a
different version, `cloud-setup.sh` exits 1 with a bounded
`[cloud-setup] FAILED <tool>: ...` diagnostic.

When a hosted setup field prepares a disposable image before a repository
checkout or application settings exist, render only the checkout-independent
tool installer from a trusted checkout with `bash scripts/qa/render-tool-setup.sh`.
It sources `cloud-setup.sh`, emits the same pinned versions and verification
functions (ending with `install_tools`), and fails closed with
`[render-tool-setup] FAILED <reason>` if its output exceeds 16 KiB or contains
build paths, credential-shaped strings, project dependencies or service
commands.

## Image preparation stages

Each stage below has a distinct input boundary and proves a different first
failure:

| Stage                          | Command                                                                                                                                                                                               | Needs                                                                                                                                             | First failure it can prove                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Image tools                 | Render in a trusted checkout: `bash scripts/qa/render-tool-setup.sh > qa-tools.sh`. Run in the empty image: `bash qa-tools.sh`                                                                        | `bash`, `npm`, `curl`, `tar`, `sha256sum`, `install` (and `setpriv` as root). No checkout, Git, or app settings (`HOME` only for local fallback). | Render: `[render-tool-setup] FAILED <reason>`. Run: `[cloud-setup] FAILED <tool>: <reason>` (`not found on PATH`, `not accessible to a non-root lane user`, `pinned version ... not resolved on PATH`, `HOME is unset`, `install failed`, `download failed`, `checksum mismatch`, `unsupported platform ...`, `could not create temporary directory`, `could not create probe home`, `could not drop root privileges for probe`, `could not prepare probe home`). |
| 2. Browser                     | After `npm ci --no-audit --no-fund` in a checkout: `npx playwright install --with-deps chromium` (root) or `npx playwright install chromium` (non-root); also run by `bash scripts/qa/cloud-setup.sh` | A checkout with lockfile-installed `playwright` in `node_modules`; root for `--with-deps` (or base-image OS libraries if non-root).               | Non-zero exit from `npx playwright install [--with-deps] chromium` (e.g., blocked download host or OS package failure), or a `chromium.launch` failure when driving the UI (`node scripts/qa/drive-example.mjs`), since `doctor.sh` does not launch Chromium.                                                                                                                                                                                                     |
| 3. Exact-worktree dependencies | `bash scripts/qa/prepare-worktree.sh` (runs first inside `npm run qa:boot`)                                                                                                                           | Target PR worktree with regular `package.json` and `package-lock.json`, `node` and `npm`. No lane secrets.                                        | `FAILED worktree-prepare: <reason>` (with up to 20 redacted, 240-char log lines) from `prepare-worktree.sh`, or `FAILED worktree-deps: <worktree>/node_modules has no vite of its own; run npm ci --no-audit --no-fund in <worktree>` if `boot-lane.sh` is run directly.                                                                                                                                                                                          |
| 4. Boot                        | `npm run qa:boot` (or `bash scripts/qa/boot-lane.sh` once prepared)                                                                                                                                   | Prepared worktree, lane tools on `PATH`, and outside-service settings (starting with `STRIPE_SECRET_KEY_TEST=sk_test_...`).                       | Stops at the first failure in `boot-lane.sh` order: `FAILED stripe-key:`, `FAILED settings:`, `FAILED lane-access:` (root only), `FAILED lane-tools:`, `FAILED worktree-deps:`, `FAILED stripe-secret:`, `FAILED stripe-listen:`, `FAILED vite-start:`, or `FAILED <step> (log: <log>)` for `config`, `supabase`, `env`, `functions-start`, `functions` and `vite`.                                                                                               |
| 5. Doctor                      | `npm run qa:doctor` (`scripts/qa/doctor.sh`)                                                                                                                                                          | Booted lane and outside-service settings in the environment.                                                                                      | Prints every check without stopping early (`OK <check>` or `FAIL <check>: <reason>`) in order: `app`, `api`, `function`, `stripe listener`, `webhook secret`, `functions env`, `setting <NAME>`, `stripe key`. Exits 1 if any check fails.                                                                                                                                                                                                                        |

### Where Chromium and system dependencies are prepared

Chromium and its OS system dependencies are pinned to the **checkout-dependent
browser stage** (Stage 2), not the standalone image-tool installer (Stage 1):

- `scripts/qa/render-tool-setup.sh` explicitly forbids `npx`, `playwright` and
  app package installs so the standalone installer stays independent of
  per-revision lockfiles and never lets a cached image browser drift from the
  revision's Playwright version.
- Chromium and its OS system libraries are installed from the checkout's own
  lockfile-installed Playwright after `npm ci --no-audit --no-fund`:
  `npx playwright install --with-deps chromium` when run as root (the path
  `scripts/qa/cloud-setup.sh` runs in repository setup), or
  `npx playwright install chromium` as non-root when the base image already
  supplies the OS libraries.
- When Chromium is installed as root for a later non-root lane, the browser
  cache (or `PLAYWRIGHT_BROWSERS_PATH`) must be readable by the lane user, or
  the lane must set `CLEFFY_UI_CHROMIUM` to a readable Chromium binary.
- Claude's hosted containers preinstall Chromium at
  `$PLAYWRIGHT_BROWSERS_PATH/chromium` (`/opt/pw-browsers/chromium`). The
  browser tests and `drive-example.mjs` use it when this checkout's own
  Playwright build is absent (`scripts/qa/chromium.mjs`). `CLEFFY_UI_CHROMIUM`
  still overrides everything.

### No-secrets preflight for a subsequent independent lane

Before injecting any outside-service settings or secrets, a subsequent
independent lane can prove that all five lane tools (`node`, `curl`,
`supabase`, `deno`, `stripe`) are executable and resolve the exact pinned
versions in a clean shell with no app settings, without installing anything or
changing permissions.

As root (probing as `cleffy-qa`):

```bash
lane_home="$(getent passwd cleffy-qa | cut -d: -f6)"
runuser -u cleffy-qa -- env -i "PATH=$PATH" "HOME=$lane_home" \
    STRIPE_NO_AUTO_UPDATE=1 STRIPE_CLI_TELEMETRY_OPTOUT=1 \
    bash --noprofile --norc -c '
        set -euo pipefail
        for t in node curl supabase deno stripe; do
            p="$(type -P "$t" || true)"
            [ -x "$p" ] || { echo "cannot run $t" >&2; exit 1; }
        done
        [ "$(supabase --version | awk "NR == 1 { sub(/\r$/, \"\"); print }")" = "3.2.0" ] || { echo "supabase pin mismatch" >&2; exit 1; }
        deno --version | awk "NR == 1 { sub(/\r$/, \"\"); ok = (\$1 == \"deno\" && \$2 == \"2.7.14\") } END { exit(ok ? 0 : 1) }" || { echo "deno pin mismatch" >&2; exit 1; }
        [ "$(stripe --version | awk "NR == 1 { sub(/\r$/, \"\"); print }")" = "stripe version 1.56.0" ] || { echo "stripe pin mismatch" >&2; exit 1; }
        echo "OK lane-preflight"
    '
```

If the lane already runs as a non-root user, run the
`env -i "PATH=$PATH" "HOME=$HOME" ...` command directly without
`runuser -u cleffy-qa --`.

Two additional checks also require no lane secrets once a worktree is checked
out:

- `bash scripts/qa/prepare-worktree.sh` verifies or installs the worktree's own
  `node_modules` with a scrubbed environment (`PATH`, `HOME`, `USER`, `TMPDIR`,
  locale, npm cache, CA and proxy vars only).
- Once Playwright's Chromium is installed in that checkout, a headless launch
  probe confirms the browser and its OS libraries start cleanly:

    ```bash
    node -e "import('playwright').then(async ({ chromium }) => { const b = await chromium.launch(process.env.CLEFFY_UI_CHROMIUM ? { executablePath: process.env.CLEFFY_UI_CHROMIUM } : {}); await b.close(); console.log('OK browser'); })"
    ```

Re-running the rendered `bash qa-tools.sh` on an already-prepared image also
requires no secrets and prints `[cloud-setup] <tool> <version> already installed`
for all three pins without calling `npm` or `curl`, though unlike the read-only
preflight above it will attempt to install a missing or mismatched pin.
`npm run qa:boot` and `npm run qa:doctor` are not no-secrets checks because
they require the outside-service settings (starting with
`STRIPE_SECRET_KEY_TEST=sk_test_...`).

### Observations requiring host verification

Local offline tests (`tests/qa/standaloneToolSetup.test.ts` and
`tests/qa/cloudSetup.test.ts`) exercise the real rendered installer against
disposable tool doubles and stubbed `id`/`setpriv` on macOS (plus
`unshare --map-root-user` on Linux CI). The following observations still
require verification on the real hosted `qa-cleffy` runner image:

- **Hosted setup-field caching before session variables exist:** confirming the
  hosted setup field persists installed binaries (for example under
  `/usr/local/bin` or the global npm prefix) into subsequent lane sessions
  before per-session environment variables are injected.
- **Allowlist reachability from the hosted image:** confirming real downloads
  succeed through the `qa-cleffy` allowlist from `registry.npmjs.org`
  (`supabase@3.2.0`, `deno@2.7.14`), `github.com` and
  `release-assets.githubusercontent.com` (Stripe CLI tarball and Supabase
  native services), and `cdn.playwright.dev` / `storage.googleapis.com` /
  `playwright.download.prss.microsoft.com` (Chromium and ffmpeg).
- **Real `setpriv` / `cleffy-qa` UID switching and `npm i -g` file modes:**
  confirming real privilege dropping, `cleffy-qa` execution, and world-executable
  permissions on globally installed CLIs under the hosted image's actual
  `umask`, `PATH`, and npm global prefix (local tests model executable modes
  explicitly while retaining the private `0700` refusal).
- **Chromium OS system dependencies on the real base image:** confirming
  `npx playwright install --with-deps chromium` succeeds on the hosted Linux
  base image (or that a non-root `npx playwright install chromium` run has all
  required shared libraries) and launches headless Chromium cleanly.

## Unattended boot

A QA agent boots a pull request without any manual install:

1. The lane image runs `cloud-setup.sh` once, in its own checkout. It installs
   that checkout's `node_modules` and no other worktree's.
2. Factory adds a detached `git worktree` at the pull request's commit.
3. Factory runs `npm run qa:boot` in that worktree. It runs
   `prepare-worktree.sh`, then `boot-lane.sh` only if preparation exits 0.
4. `npm run qa:doctor` checks the lane, and `npm run qa:recover` restarts it
   when a check fails.

`prepare-worktree.sh` runs as the caller, before the boot's
[root re-exec](#running-as-root):

- It checks that `package.json` and `package-lock.json` are regular files
  inside the worktree.
- A worktree whose `node_modules` already holds its own Vite is left as it is,
  so a second `qa:boot` reinstalls nothing.
- It refuses a `node_modules` that is a link, or that has no Vite of its own,
  such as one linked into another checkout or a developer's partial install. It
  never uses, replaces or deletes one.
- Otherwise it runs `npm ci --no-audit --no-fund --ignore-scripts` from the
  worktree's own lockfile, with no lifecycle scripts and an environment reduced
  to `PATH`, `HOME`, `USER`, `TMPDIR`, the locale, the npm cache, the CA and
  proxy settings. No lane setting reaches it. As root, it installs as the
  worktree's owner.
- The install stops after `CLEFFY_QA_PREPARE_TIMEOUT` seconds (default 600),
  along with every process it started. A failed, timed-out or interrupted
  install leaves no `node_modules` behind, so the next `qa:boot` starts clean.
- On failure it prints `FAILED worktree-prepare: <reason>`, then at most the
  last 20 lines of the install log, redacted and cut to 240 characters each.

Because preparation runs first, a lane with a missing tool installs its
dependencies and then stops at `lane-tools`. Nothing starts, and the install
stays inside the worktree.

`boot-lane.sh` runs the Vite installed in the worktree it boots,
`node_modules/.bin/vite`, and never `npx` or a `vite` on `PATH`. Run on its
own, it does not install anything. Before it starts anything, it checks that
`node_modules/.bin/vite` and Vite's entry point are files inside that
worktree's own `node_modules`, not links into another checkout. Otherwise it
prints `FAILED worktree-deps: ... run npm ci --no-audit --no-fund in <worktree>`
and exits 1.

Vite loads the worktree's `vite.config.ts` through the lane's
`vite.config.mjs`, which keeps Vite's cache in the lane directory, so the boot
writes nothing into the worktree and works on a read-only one. The app listens
on `127.0.0.1:5173`. Tests that boot a second lane beside a running one set
`CLEFFY_QA_APP_PORT`; `doctor.sh` checks the app on that port, so a boot
reuses a lane only when the selected port answers.

## Lane tools

The boot needs five commands on `PATH`: `node`, `curl`, `supabase`, `deno` and
`stripe`. It checks them as the user that runs the lane, after any
[root re-exec](#running-as-root) and before it starts anything. A command
counts as missing when it is not on `PATH` or that user cannot execute it. If
any are missing, the boot prints one line and exits 1:

```text
FAILED lane-tools: cleffy-qa cannot run supabase stripe from PATH; install them as described in docs/qa-lane.md#lane-tools
```

The line names the user and the missing commands, in the order above. It never
prints `PATH`, a folder or a setting value.

When the boot starts as root, it passes the caller's `PATH` unchanged to
`cleffy-qa`. Each of the five commands must be in a folder on that `PATH` that
`cleffy-qa` can enter and execute from. A CLI that `cloud-setup.sh` put in
`/root/.local/bin` does not work, because `cleffy-qa` cannot enter `/root`. The
boot never widens permissions on `PATH` folders. Install the CLI into a shared
folder such as `/usr/local/bin`, or into the global npm prefix, then check it
as the lane user:

```sh
runuser -u cleffy-qa -- env "PATH=$PATH" bash -c 'rc=0; for t in node curl supabase deno stripe; do p="$(type -P "$t")"; [ -x "$p" ] || { echo "cannot run $t"; rc=1; }; done; exit $rc'
```

This matches the boot's check: it prints each command the lane user cannot
run and exits 1 if there is any. A bare `type -P` is not enough, because it also
finds files the user cannot execute.

`npm run qa:boot` checks in this order and stops at the first failure:

0. `worktree-prepare`, from `prepare-worktree.sh`.
1. `stripe-key`, then `settings` (a line break in a setting, or a bad
   `CLEFFY_QA_APP_PORT`).
2. As root only: `lane-access`, then the re-exec as `cleffy-qa`.
3. `lane-tools`.
4. `worktree-deps`.
5. The services: the config copy, Supabase, the functions `.env`, the webhook
   secret, the functions server, the Stripe listener and Vite. A boot whose
   doctor passes reuses the running lane instead.

## Names-only diagnostics

The setup checks name settings and commands. They never print a setting's
value or `PATH`. These are the `stripe-key`, `settings`, `lane-access`,
`lane-tools` and `worktree-deps` lines, and the doctor's `setting` and Stripe
key lines. Other output is not redacted. A failed service step prints the last
30 lines of its log, and a failed doctor check can include the service's error
response. Either can contain whatever the service printed, including a setting
value. Read that output before you share it.

The boot stops with one of these prefixes:

| Prefix                     | Meaning                                                                                       |
| -------------------------- | --------------------------------------------------------------------------------------------- |
| `FAILED worktree-prepare:` | The worktree could not be prepared. Nothing started. See [Unattended boot](#unattended-boot). |
| `FAILED stripe-key:`       | `STRIPE_SECRET_KEY_TEST` is unset, not `sk_test_`, or has a line break.                       |
| `FAILED settings:`         | A setting has a line break, or `CLEFFY_QA_APP_PORT` is not a port number.                     |
| `FAILED lane-access:`      | As root: `cleffy-qa` cannot read `scripts/qa/boot-lane.sh`.                                   |
| `FAILED lane-tools:`       | The lane user cannot run one of the [lane tools](#lane-tools) from `PATH`.                    |
| `FAILED worktree-deps:`    | The worktree has no Vite of its own. Boot it with `npm run qa:boot`, which prepares it first. |
| `FAILED stripe-secret:`    | `stripe listen --print-secret` did not print a `whsec_` secret.                               |
| `FAILED stripe-listen:`    | The forwarding listener did not print `Ready!`, or exited after it.                           |
| `FAILED <step>`            | A service step failed. The line names the step's log under `logs/`.                           |

The doctor prints `OK <check>` or `FAIL <check>: <reason>`, and names a setting
as `setting <NAME>`. [Test mode](#test-mode) lists the setting and Stripe key
lines.

## Seeded states

`supabase/seed.sql` creates these accounts on every local start or reset. A
scenario names its starting state by the account's email and signs in through
the app's login form with the shared local-only password `cleffy-local-test`.
The `cleffy.test` domain is reserved for testing, so no address is a real
person's. The rows exist only in the local database: the subscriptions are
seeded rows in Stripe's `test` mode with made-up ids, and nothing calls Stripe.

| Account                       | State                                                                                                     | Use it for                                    |
| ----------------------------- | --------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| `qa-new@cleffy.test`          | Free plan. No scores, no subscription.                                                                    | First-run flows: empty library, first upload. |
| `qa-one-score@cleffy.test`    | Free plan. One score, "Satie — Gymnopédie No. 1 (seed)", 3 pages, active (not archived). No subscription. | Library and score flows on a known score.     |
| `qa-subscribed@cleffy.test`   | Personal plan from an active subscription that runs to 2099. No scores.                                   | Paid-plan limits and the billing page.        |
| `qa-lapsed@cleffy.test`       | Free plan. Its Personal subscription was canceled and ended on 2026-02-01. No scores.                     | Lapsed-plan prompts and resubscribe flows.    |
| `qa-gift@cleffy.test`         | Free Teacher access from a grant with about six months left. No card or subscription.                     | Teacher badge and limits.                     |
| `qa-gift-ending@cleffy.test`  | Free Teacher access from a grant ending in 10 days. No card or subscription.                              | The 14-day ending-soon window.                |
| `qa-trial-near@cleffy.test`   | Teacher 14-day trial, monthly, about 48 hours left. Recorded in the trial ledger. Not canceling.          | Trial-ending banner and trial status.         |
| `qa-trial-later@cleffy.test`  | Teacher 14-day trial, annual, about 7 days left. Recorded in the trial ledger. Not canceling.             | A trial outside the ending-soon window.       |
| `qa-trial-ending@cleffy.test` | Teacher 14-day trial, monthly, about 48 hours left, set to cancel at period end. Recorded in the ledger.  | A trial set to end without converting.        |
| `qa-trial-gbp@cleffy.test`    | Teacher 14-day trial, annual, about 48 hours left, agreed at £150 a year with VAT included. Recorded.     | A stored quote no catalog price matches.      |

The seed also creates an unopened 180-day Teacher invite for
`qa-gift-invite@cleffy.test`, which has no account. The raw token is
`qa-free-access-invite`. Once the gift page ships, open
`/gift#qa-free-access-invite` to preview it.

Each trial account has a customer, a `trialing` Teacher subscription and a
`billing_trials` ledger row in `test` mode, as the webhook records a real trial.
The trial started 14 days before it ends. The subscriptions use made-up price
aliases that nothing sends to Stripe: `price_qa_teacher_monthly` and
`price_qa_teacher_annual`. To have the Account page show the trial as Monthly or
Annual, set `VITE_STRIPE_TEST_PRICE_TEACHER_MONTHLY=price_qa_teacher_monthly` and
`VITE_STRIPE_TEST_PRICE_TEACHER_ANNUAL=price_qa_teacher_annual`.

Grant dates, trial windows and the invite's 30-day expiry are relative to the
local reset. Reset again to restore those windows; a trial's "about 48 hours"
holds for a day after a reset. Rerunning the seed leaves the dates alone.

A seeded score has a database row but no PDF in Storage, because SQL cannot
write Storage objects. A scenario that needs the PDF itself uploads one.

The seed rows above are the database before anyone opens the library. The
first time an account with no scores opens `/library`, Cleffy adds one score
they own: Für Elise, the public-domain Wier edition already at
`public/demo/fur-elise.pdf`. That uses one cloud-score slot. Deleting it
leaves the library empty, and the score is not added again. `qa-one-score`
already has a score, so its library stays that one score.

Seeding is idempotent: a second run inserts and rewrites no row.
`tests/sql/qa_seed_states.sql` proves each state and the reseed.
`tests/qa/qaSeedStatesLocal.test.ts` checks API sign-in for the first four
accounts and the three trial accounts, each reading its own entitlements and
subscription. For the first four accounts, `tests/qa/qaSeedStatesLogin.test.ts`
checks browser sign-in, the library and the plan badge.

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
`DENO_CERT`. A lane booted as root may get a [copy](#running-as-root) of it.

`boot-lane.sh` and `doctor.sh` pass the functions check only when
`OPTIONS /functions/v1/imslp-search` answers 2xx; any other answer, such as
`500 BOOT_ERROR` from a function that fails to import, fails with the status and
response body. When the doctor check fails, a boot stops the previous functions
server and Vite before starting new ones, so Vite always gets the current
`functions.url`.

## Outside-service settings

Standard mode requires all 19 settings. The trusted Factory `non-ai` profile sets
`CLEFFY_QA_MODE=non-ai` on boot, doctor and recovery for journeys listed in
`factory.md`. It drops `ANTHROPIC_API_KEY` at boot and checks the other 18 settings.
The doctor also checks the recorded mode and worktree. Do not set a global override
or use this as a fallback after a failed health check. Score analysis and unbound
work still require the full contract. Notebook-only mode remains a separate assignment.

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

`write_functions_env` writes each name that does not start with `VITE_` to the
functions `.env`, except `STRIPE_MODES` and any `STRIPE_*LIVE*` name, which it
never copies. `VITE_*` names stay in the environment that starts Vite, and
the root re-exec keeps them. `STRIPE_WEBHOOK_SECRET_TEST` is not a setting: the
boot makes it. Every name holds a test or dev value, never a live one.

## Test mode

A lane runs Stripe, Resend and Turnstile against their test accounts.

`boot-lane.sh` checks `STRIPE_SECRET_KEY_TEST` first, and again before each
Stripe step. It stops with one of these lines:

```text
FAILED stripe-key: STRIPE_SECRET_KEY_TEST unset
FAILED stripe-key: STRIPE_SECRET_KEY_TEST does not start with sk_test_
FAILED stripe-key: STRIPE_SECRET_KEY_TEST contains a line break
FAILED settings: <NAME> contains a line break
```

A value with a CR or LF in it would add extra lines, such as
`STRIPE_SECRET_KEY_LIVE=...`, to the functions `.env`, so the boot refuses it
before it writes the file. It names the setting and never prints the value.

`doctor.sh` makes the same checks and prints
`FAIL stripe key: STRIPE_SECRET_KEY_TEST does not start with sk_test_` (or
`... unset`, or `... contains a line break`), and
`FAIL setting <NAME>: contains a line break` (or `... unset`), and
`FAIL setting <NAME>: is not Cloudflare's always-pass test key` for a
`TURNSTILE_SECRET_KEY` or `VITE_TURNSTILE_SITE_KEY` that is not the test key.

The boot writes `STRIPE_MODES=test` to the functions `.env` and also sets it in
the Deno process's environment. `servedModes` in
`supabase/functions/_shared/stripeMode.ts` then serves only `test`, so a caller
from a live-mode origin such as `https://cleffy.io` gets no Stripe mode and is
refused.

The doctor's `functions env` check reads the functions `.env` and fails unless
it has exactly one `STRIPE_MODES=test` line and no `STRIPE_*LIVE*` name. The
boot takes its fast path to `READY` only when the doctor passes, so a stale
`.env`, such as one with `STRIPE_MODES=live`, goes through a full rewrite
before `READY`.

`drop_lane_unsafe_settings` unsets `OMR_*`, `STRIPE_*LIVE*`,
`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_WEBHOOK_SECRET_TEST` and
`RESEND_WEBHOOK_SECRET` before `supabase start`, `stripe listen
--print-secret`, the functions server and the forwarding listener.

Before the functions start, the boot runs `stripe listen --print-secret` with
the test key. The output must match `^whsec_[A-Za-z0-9]+$`, or the boot fails
with `FAILED stripe-secret: stripe listen --print-secret did not print a whsec_
secret`. It rewrites the `.env` through a mode-600 temp file and a rename,
replacing any old `STRIPE_WEBHOOK_SECRET_TEST` line, and prints only
`wrote STRIPE_WEBHOOK_SECRET_TEST (whsec_[redacted])`. Once the functions
answer, it starts a detached `stripe listen` that forwards events to
`/functions/v1/stripe-webhook` and waits for `Ready!`. The listener's output
goes to `logs/stripe-listen.log` with every `whsec_`, `sk_test_`, `sk_live_`,
`rk_test_` and `rk_live_` value redacted. The doctor's `stripe listener` check
needs a live process in `stripe-listen.pid`, and its `webhook secret` check
needs a `whsec_` value in the `.env`. `bash scripts/qa/prove-test-mode.sh
webhook` runs `stripe trigger customer.created` and prints
`OK webhook: listener Ready! (secret redacted), stripe-webhook [200]`.

The boot sets `RESEND_ALLOWED_DOMAINS=resend.dev` in the same two places.
`sendViaResend` in `supabase/functions/_shared/resendDelivery.ts` then checks
every `to`, `cc` and `bcc` recipient before any network call. It allows only
Resend's test inboxes: `delivered@`, `bounced@` and `complained@resend.dev`,
each with an optional `+label`, and `suppressed@resend.dev` with no label. Any
other recipient returns `rejected` with `recipient_not_allowed`. Auth mail
never reaches Resend: `supabase/config.toml` leaves `[auth.email.smtp]` off and
`[local_smtp]` on, so sign-up and reset mail stays in the local stack's mail
catcher.

The lane must use Cloudflare's always-pass Turnstile test keys,
`TURNSTILE_SECRET_KEY=1x0000000000000000000000000000000AA` and
`VITE_TURNSTILE_SITE_KEY=1x00000000000000000000AA`. A real site key fails every
challenge on `127.0.0.1`. `scripts/qa/lane-lib.sh` holds both keys, and the
doctor prints
`FAIL setting <NAME>: is not Cloudflare's always-pass test key` for any other
value. `scripts/qa/prove-root-boot.sh` defaults both settings to these keys.

`bash scripts/qa/prove-test-mode.sh checkout` signs in as `qa-new@cleffy.test`,
asks `stripe-checkout` for a Personal monthly session and prints
`OK checkout: host=checkout.stripe.com session=cs_test_`. It fails on any other
host or a `cs_live_` session.

## Network allowlist

The `qa-cleffy` environments on `claude-cloud` and `cursor-cloud` allow only
listed hosts. This repo does not record their existing 15 hosts, so the base
rows below are the hosts the lane provably calls, not a copy of the live list.
`stripe-cli.stripe.com`, `stripecli-ws-nw.stripe.com` and
`storage.googleapis.com` are additions to the existing 15.

| Host                                     | Why                                                                                                        |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `api.stripe.com`                         | Stripe API: checkout, `stripe listen`, `stripe trigger`.                                                   |
| `stripe-cli.stripe.com`                  | New. The websocket `stripe listen` receives events on.                                                     |
| `stripecli-ws-nw.stripe.com`             | New. The regional websocket Stripe sends `stripe listen` to; blocked, the listener never connects.         |
| `api.resend.com`                         | Outgoing mail and `resend-inbound`.                                                                        |
| `challenges.cloudflare.com`              | Turnstile widget and token check.                                                                          |
| `api.anthropic.com`                      | `analyze-notes` and `analyze-annotations`.                                                                 |
| `github.com`                             | Stripe CLI and the Supabase CLI's native services, from GitHub Releases.                                   |
| `release-assets.githubusercontent.com`   | Both GitHub release downloads, after GitHub's redirect.                                                    |
| `api.github.com`                         | Supabase CLI update notice.                                                                                |
| `eu.i.posthog.com`                       | Supabase CLI telemetry, on unless consent is refused.                                                      |
| `registry.npmjs.org`                     | `npm ci` in `cloud-setup.sh` and `qa:boot`, the Supabase CLI and Deno installs, and Deno's `npm:` imports. |
| `cdn.playwright.dev`                     | Chromium, headless shell and ffmpeg downloads.                                                             |
| `storage.googleapis.com`                 | New. Chromium and headless shell, after `cdn.playwright.dev`'s redirect.                                   |
| `playwright.download.prss.microsoft.com` | ffmpeg, after `cdn.playwright.dev`'s redirect.                                                             |
| `imslp.org`                              | IMSLP search and download.                                                                                 |

`checkout.stripe.com` and `js.stripe.com` are needed only when a journey drives
hosted Checkout in the browser. `cli.stripe.com` and `r.stripe.com` are not
needed: `cloud-setup.sh` installs the Stripe CLI from GitHub Releases.
`supabase-cli-artifacts.s3.us-east-1.amazonaws.com` is not needed either: the
Supabase CLI falls back to it only when GitHub Releases are blocked.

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
`cleffy-qa` user, gives it the lane dir (the worktree keeps its owner and
modes), and re-runs itself as that user with only the caller's `PATH`, `HOME`,
the settings above, `LESSON_CALL_ENABLED` and the proxy variables. The [lane tools](#lane-tools) check
runs in that re-run, as `cleffy-qa`, so a CLI only root can reach fails there
with `FAILED lane-tools` before any service starts. The worktree's parent folders stay as they are,
so a folder that other users cannot enter, such as `/root` or a `0750` home,
would block that user. The boot adds the others-execute bit to each unique
blocked parent folder and prints `[boot-lane] let cleffy-qa enter <folder>`.
That bit lets a user pass through the folder. It does not let a user list it. If
`cleffy-qa` still cannot read `scripts/qa/boot-lane.sh`, the boot fails closed
with `FAILED lane-access` without widening permissions inside the worktree.

`NODE_EXTRA_CA_CERTS` or `SSL_CERT_FILE` can name a CA bundle only root can read,
such as a cloud sandbox's proxy CA under `/root`. When `cleffy-qa` cannot read
it, the boot copies its certificates, and nothing else in the file, to
`certs/<name>.pem` in the lane dir and passes that path instead. The original
file and its folders keep their modes, and TLS verification stays on. A file
with no PEM certificate, or a failed copy, stops the boot with `FAILED lane-ca`.

`scripts/qa/prove-root-boot.sh` proves the drop across both a first boot and a
second-boot reuse. It must run as root. It first runs the real `stripe` with the
listener's arguments against a dead API base, and fails unless the CLI accepts
them and asks for `v1/stripecli/sessions`, then records the caller's `HEAD` SHA
and baseline ownership and permissions on the worktree, `.git`, common gitdir
and `node_modules`. Then it puts a stub `stripe` on `PATH` that prints a fixed
`whsec_` secret and `Ready!`. It sets a placeholder value for each unset
setting, then requires a `READY` line from the first boot and a second reuse
boot (without restarting Supabase and keeping the same Vite PID) plus exit 0
from `doctor.sh`. After each boot it verifies that caller Git (with global and
system config ignored and no local `safe.directory`) still reads `HEAD` and
clean tracked state, ownership and permissions on the worktree paths are
unchanged, zero `cleffy-qa`-owned files exist in the worktree,
`$LANE_DIR/vite-cache` is owned by `cleffy-qa`, Postgres and Stripe processes
are running and every listed process runs as `cleffy-qa`, each `VITE_*` setting
is in Vite's environment, `STRIPE_MODES=test`, `RESEND_ALLOWED_DOMAINS=resend.dev`
and a `whsec_` secret are in `.env`, `logs/stripe-listen.log` is redacted, and
Deno's CA bundle is the lane's copy of a root-only original that did not change.
On exit it stops the lane's pidfile processes. The `QA lane root boot` workflow
(`.github/workflows/qa-lane-root.yml`) runs it under `sudo` on a fresh GitHub
runner for each pull request that changes `scripts/qa/` or
`supabase/config.toml`.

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

Repository setup (when a checkout already exists):

```bash
bash scripts/qa/cloud-setup.sh
export ANTHROPIC_API_KEY=...
export STRIPE_SECRET_KEY_TEST=sk_test_...
export RESEND_API_KEY=...
export TURNSTILE_SECRET_KEY=1x0000000000000000000000000000000AA
export VITE_TURNSTILE_SITE_KEY=1x00000000000000000000AA
npm run qa:boot
npm run qa:doctor
bash scripts/qa/prove-test-mode.sh checkout
```

Split standalone-image flow (when preparing a disposable image before a
checkout or settings exist):

```bash
# 1. In a trusted checkout, render the standalone tool installer:
bash scripts/qa/render-tool-setup.sh > qa-tools.sh

# 2. In the empty image (no checkout, Git, or app settings):
bash qa-tools.sh

# 3. After checking out the target revision, install exact-worktree deps and Chromium:
bash scripts/qa/prepare-worktree.sh
npx playwright install --with-deps chromium   # or `npx playwright install chromium` as non-root

# 4. Run the no-secrets preflight (see "No-secrets preflight for a subsequent independent lane"),
#    then export every name in the settings block and boot:
npm run qa:boot
npm run qa:doctor
bash scripts/qa/prove-test-mode.sh checkout
```

Set every name in the settings block, not only these. `doctor.sh` names each
one that is missing.
