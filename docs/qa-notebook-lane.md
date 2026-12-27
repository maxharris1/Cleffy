# Notebook-only QA lane

An opt-in mode of the [QA lane](qa-lane.md) for checking the document workflow:
library, viewer, markup and Notes on the seeded score. It starts Supabase, the
edge-functions server and Vite. It needs no Stripe CLI and no payment, email or
AI settings. The standard lane stays the default and does not change.

## Mode selection

`CLEFFY_QA_MODE` alone picks the mode:

| Value               | Boot and recovery            | Doctor                        |
| ------------------- | ---------------------------- | ----------------------------- |
| Unset or `standard` | Standard lane                | Standard checks               |
| `notebook`          | Notebook-only lane           | Notebook checks               |
| Empty               | Refused before any lane step | Standard checks               |
| Anything else       | Refused before any lane step | Refused before any lane check |

Set `CLEFFY_QA_MODE=notebook` only when the person or brief that assigned the
run names it. Neither an absent setting nor an agent instruction may select it:
a missing `ANTHROPIC_API_KEY`, `STRIPE_SECRET_KEY_TEST` or `stripe` is a failed
standard lane, to be reported as one. No script falls back to notebook mode.

Keep the same mode from boot through recovery by setting it on every command.
A bare command takes whatever `CLEFFY_QA_MODE` the shell exports, so a standard
run sets `CLEFFY_QA_MODE=standard` explicitly. The lane records its mode and
worktree in `lane.mode`, but only to detect a mismatch. On a notebook lane, a
doctor in standard mode fails, and a recovery in standard mode stops the lane
and then tries a standard boot.

## Preparation

The lane needs `node`, `npm`, `curl`, `supabase` and `deno` on `PATH`, at the
versions in [Lane tools](qa-lane.md#lane-tools). Driving the UI also needs
Playwright's Chromium.

`qa:boot` first runs this script, which you can also run on its own:

```bash
bash scripts/qa/prepare-worktree.sh
```

It installs the worktree's own `node_modules` when there is none, and refuses
one that is a link or has no Vite of its own. It checks no other package, so a
partial install that has Vite passes and a later step fails, such as
`seeded-score` without `pdf-lib`. [Unattended boot](qa-lane.md#unattended-boot)
has the full rules.

Start from a shell that sets no provider settings, real or substitute. Leave none
in an untracked `.env` file in the worktree either, because Vite reads it. The
lane does not enforce this. It covers only these names, plus every name in
`scripts/qa/required-settings.txt`:

| Step                   | Names                                             | Where                                                         |
| ---------------------- | ------------------------------------------------- | ------------------------------------------------------------- |
| Boot drops             | `ANTHROPIC_*`, `STRIPE_*`, `RESEND_*` and `OMR_*` | The environment of Supabase, the functions server and Vite    |
| Doctor `functions env` | `ANTHROPIC_*`, `STRIPE_*` and `RESEND_*`          | The functions `.env` file, not the environment of any process |

Any other provider name in the shell, such as `GEMINI_API_KEY` or
`VITE_STRIPE_PRICE_PERSONAL_MONTHLY`, reaches the functions server and Vite, and
the doctor still passes. Only a boot as root starts the lane from a short list of
allowed names, which leaves these out.

## Boot

```bash
CLEFFY_QA_MODE=notebook npm run qa:boot
```

A cold start runs these steps: `config`, `supabase`, `env`, `functions-start`,
`functions`, `seeded-score`, `vite-start` and `vite`. It differs from a standard
boot in three ways:

- `env` writes only `APP_URL` to the functions `.env`, plus `DENO_CERT` when the
  machine sets a CA file.
- It starts no Stripe listener, and stops one that this lane left running.
- `seeded-score` uploads the synthetic three-page PDF for
  `qa-one-score@cleffy.test` and checks it, as
  [Seeded Satie QA fixture](qa-seeded-score.md) describes. Only this mode does so
  during boot.

After every step passes, the boot writes `lane.mode` and prints
`READY http://127.0.0.1:5173 <api url>`. A boot that fails in one of
those steps leaves no `lane.mode`.

Booting again reuses a running lane only if it passes the notebook doctor, which
includes a matching mode and worktree. Otherwise it is a cold start. The boot
refuses to start Vite while a process it does not own answers on the app port.

## Doctor

```bash
CLEFFY_QA_MODE=notebook npm run qa:doctor
```

A healthy lane exits 0 with exactly these checks:

```
OK lane mode
OK tools
OK app
OK api
OK function
OK functions env
OK seeded score
```

There are no Stripe or `setting <NAME>` lines. Any `FAIL` line exits 1:

| Check           | Fails when                                                                   |
| --------------- | ---------------------------------------------------------------------------- |
| `lane mode`     | `lane.mode` is missing, or records another mode or worktree.                 |
| `tools`         | `node`, `curl`, `supabase` or `deno` is missing or not executable.           |
| `app`           | Vite does not answer `GET /` with 200.                                       |
| `api`           | The local Supabase API does not answer with 200.                             |
| `function`      | `OPTIONS /functions/v1/imslp-search` does not answer with a 2xx.             |
| `functions env` | The functions `.env` is missing or holds a name [it rejects](#preparation).  |
| `seeded score`  | The score PDF is missing, unreadable or not the fixture, or its row differs. |

## Recovery

On a `FAIL` line, recover in the same mode, then run the doctor again:

```bash
CLEFFY_QA_MODE=notebook npm run qa:recover
CLEFFY_QA_MODE=notebook npm run qa:doctor
```

Recovery checks the mode before it stops anything. It then stops this lane's
Vite, functions server, any Stripe listener and Supabase, removes `start.json`
and `lane.mode`, and boots again in notebook mode. If the doctor still fails,
report the lane as BLOCKED. Do not switch modes to get a pass.

## Live proof

One opt-in test runs the whole mode on real services:

```bash
CLEFFY_REQUIRE_LOCAL_DB=1 npx vitest run tests/qa/notebookLane.test.ts -t "live notebook lane"
```

It boots its own lane in a temporary folder on a free app port, with `stripe`
absent from `PATH` and a short list of allowed environment names that holds no
provider setting. Then it:

1. passes the doctor;
2. signs in as `qa-one-score@cleffy.test`, opens the prepared score and saves a
   note;
3. finds that note in a new browser that signs in again;
4. recovers the lane, passes the doctor again and finds the note once more.

At the end it stops the lane and destroys its Supabase stack. Without
`CLEFFY_REQUIRE_LOCAL_DB=1` the test is skipped, as it is in CI.

Run it as a normal user, with no other lane running: the Supabase ports are
fixed, so a machine holds one lane at a time. It refuses to run while the
worktree has an untracked `.env` file that Vite would read. Set
`CLEFFY_UI_CHROMIUM` to use a Chromium other than Playwright's own.

The test's browser blocks every request that leaves this machine or calls an
edge function, and the test fails if the app tries one. The single exception is
the Vercel Analytics debug script, which is blocked but allowed to fail. The
browser guard does not see requests made by the lane's own servers. To rule
those out too, run the test on Linux with no network but loopback, once the
Supabase and Deno downloads are cached:

```bash
CLEFFY_REQUIRE_LOCAL_DB=1 unshare --map-current-user --net --mount --keep-caps bash -c '
    ip link set lo up && mount -t tmpfs tmpfs /tmp &&
        npx vitest run tests/qa/notebookLane.test.ts -t "live notebook lane"'
```

## Proof boundaries

A notebook result covers the local app, database, Auth and Storage, and the
document workflow on the seeded score. The only function check is that the
functions server answers one unkeyed `OPTIONS` request. The [live
proof](#live-proof) adds none, because saving and reading a note calls no edge
function.

A notebook result does not prove:

- **AI.** Boot drops the Anthropic key, and no check runs an AI feature or
  function.
- **Payment.** Boot drops the Stripe key and webhook secret and starts no
  listener. Checkout, the customer portal, webhooks and plan changes are
  untested.
- **Email.** Boot drops the Resend key, and no check sends a message.
- **Keyed functions.** Any edge function that needs a provider key or a name in
  `scripts/qa/required-settings.txt`, including Turnstile checks, is untested.
  So is score scanning, which needs the OMR service.

Nor does an `OK functions env` line show that no provider setting reached the
lane. See [Preparation](#preparation).

Report such a criterion as unproven, whatever the doctor says. A standard lane
that is missing one of these settings is still a failed standard lane.
