# Lesson calls

Check **Lesson call** on a Teacher-plan owner’s score and its absence for Free owners and members. Check that a member sees no invitation while the teacher is not calling.

## Sub-features

- `LessonCallProvider` in `src/app/App.tsx` owns one call engine and one `CallWindow` across routes. The window docks in the score’s right margin and floats 24 px from the bottom and right edges on other pages.
- `src/features/viewer` registers the score pane with `callSurface`. Its header button and student notice use `useLessonCallEntry` to read the provider. Teacher and Academy owners can call the student whose copy is open. That student sees **Join call** while the teacher is calling.
- Everything is behind the `lessonCall` build flag (`VITE_FEATURE_LESSON_CALL`). With it off the header has no call button and no call channel opens.

## How to get to it (user POV)

A teacher on the Teacher or Academy plan opens a score they own. **Lesson call**, with a video icon, sits in the score header's action row beside **Full screen**. Pressing it opens the **Lesson call** sheet, which offers **Call <student>** on a student's copy. Only the student being called sees **Join call** in the header and a notice such as **Ana started a lesson call** over the score. Both disappear when the student joins or the teacher ends the call. Free and Personal owners, other members and link guests see no call button.

## Driving it with verify-cleffy

### Preconditions

The lane builds with lesson calls off, and Vite reads the flag only from its environment. Turn it on from the repo root with this block. It saves your `.env.development.local` (git ignores the file) in the lane folder first, and is safe to repeat:

```bash
(
  set -eu
  STATE="${CLEFFY_QA_LANE_DIR:-/tmp/cleffy-qa-lane}/lesson-call-flag"
  ENV_FILE=.env.development.local
  if [ ! -e "$STATE/checkout" ]; then
    rm -rf "$STATE"
    mkdir -p -m 700 "$STATE"
    if [ -e "$ENV_FILE" ]; then cp "$ENV_FILE" "$STATE/original"; fi
    pwd -P >"$STATE/checkout"
  elif [ "$(cat "$STATE/checkout")" != "$(pwd -P)" ]; then
    echo "clean up the lesson-call flag in $(cat "$STATE/checkout") first" >&2
    exit 1
  fi
  {
    if [ -e "$STATE/original" ]; then cat "$STATE/original"; fi
    printf '\nVITE_FEATURE_LESSON_CALL=1\n'
  } >"$ENV_FILE"
)
```

Then run `npm run qa:recover`, which stops and restarts Vite. Do not rely on `npm run qa:boot` here: on a healthy lane it prints `READY` and keeps the old Vite. Wait for `READY` and for all `OK` lines from `npm run qa:doctor`.

Run this probe from the repo root before step 1 and again after step 4. It prints the live Vite pid, the flag that Vite serves and whether it serves this checkout. Save the two lines as `build.start` and `build.end`. The file on disk is no proof of the running build.

```bash
node --input-type=module -e '
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";

const config = `${process.env.CLEFFY_QA_LANE_DIR || "/tmp/cleffy-qa-lane"}/vite.config.mjs`;
const attempt = async (read) => { try { return await read(); } catch { return null; } };
const pid = await attempt(() => {
  const saved = readFileSync(config.replace("vite.config.mjs", "vite.pid"), "utf8").trim();
  const args = execFileSync("ps", ["-ww", "-o", "args=", "-p", saved], { encoding: "utf8" });
  return args.includes(`--config ${config}`) ? saved : null;
});
const root = JSON.stringify(realpathSync(process.cwd()));
const sameCheckout = pid !== null && (await attempt(() => readFileSync(config, "utf8").includes(root))) === true;
const flag = await attempt(async () => {
  const url = `http://127.0.0.1:${process.env.CLEFFY_QA_APP_PORT || 5173}/src/lib/features.ts`;
  const source = await (await fetch(url)).text();
  return /"VITE_FEATURE_LESSON_CALL":\s*"([^"]*)"/.exec(source)?.[1] ?? null;
});
console.log(JSON.stringify({ pid, flag, sameCheckout }));
'
```

Both lines must read `"flag":"1"` and `"sameCheckout":true` with the same pid. Otherwise the run is BLOCKED.

Use the [skill’s sign-in steps](../SKILL.md#drive) at `http://127.0.0.1:5173` with the seed password from **Seeded states** in `docs/qa-lane.md`, in a fresh desktop Chromium context (1280 × 800) per account. Give each context its own `contextId`, such as `teacher-1`. `qa-gift@cleffy.test` has Teacher access; `qa-new@cleffy.test` is on the Free plan. After each sign-in, open `Account menu (<email>)` on `/library` and record the plan name on its badge.

### Playwright steps

Step 1 is the gate. The header looks the same with the flag off, on the Free plan, for an idle member and before the plan loads, so a missing button in steps 2–4 is BLOCKED unless step 1 opened the dialog on the same build. A forbidden control that does show is a FAIL whatever the flag reads.

1. Sign in as `qa-gift@cleffy.test` and wait for `/library`. Check that the account menu shows the **Teacher** plan. Call `page.locator('input[type=file]').first().setInputFiles('e2e-fixtures/test-score.pdf')` and wait for `/doc/<id>`. Wait for **Share** in the header, then check `page.getByRole('button', { name: 'Lesson call' })` is visible. Press it: the **Lesson call** dialog opens and reads **Open a student’s copy of this score to call them.** Press Escape and the dialog closes. If the button or dialog is missing while the plan, score and build are good, repeat this step once in a new context and record both attempts. Save this score’s URL. Without starting a call, follow the [sharing and moderation](sharing-and-moderation.md#playwright-steps) invite steps. Click **Share**, then **Create link & copy** in **Share this score**. Save the teacher’s `/join/<token>` link from the dialog.
2. In a new context, sign in as `qa-new@cleffy.test`, upload `e2e-fixtures/test-score.pdf` the same way and wait for **Share**. Give the header 5 seconds to settle. Check the header has no button named `Lesson call`, and count `Join call` buttons and `started a lesson call` texts too. Click **Share**, then **Create link & copy** in **Share this score**, and read the link from the dialog.
3. In the `qa-gift` context, open the link from step 2. A signed-in account joins without a name; wait for `/doc/<id>` and the score title in the header. Check the header has no button named `Lesson call` and none named `Join call`. Add either one that shows to `productFailures`.
4. In the signed-in `qa-new` context, open the teacher’s link from step 1. Wait for the teacher’s exact `/doc/<id>` URL, the score title and **Sharing** in the header to confirm membership. With no call running, give the header 5 seconds to settle. Check that `page.getByRole('button', { name: 'Join call' })` and `page.getByText(/started a lesson call/)` both have a count of zero. Count `Lesson call` buttons as well.

### Proof

Use the [skill’s evidence convention](../SKILL.md#evidence). Settle the header before each screenshot: capture `before.png` after step 2's upload (`qa-new`, no button) and `after.png` after step 1 (`qa-gift`, **Lesson call** showing). Record the document URLs and `Lesson call` visibility for steps 1–3 in `result.json` (expected `true`, `false`, `false`). For step 4, save the settled member view as `member.png` and record `memberScoreUrl`, `joinCallCount` and `callStartedNoticeCount`. The URL must match step 1 and both counts must be zero. Save step 1's open dialog as `teacher-dialog.png`.

Also record the run in `result.json` as `trace`. Record only what you read off the page, and leave out a count you did not take:

- `build`: `start` and `end`, the two probe lines. `doctor`: `true` when every doctor line was `OK`.
- `teacher.attempts[]`, one per try at step 1: `contextId`, `docUrl`, `plan`, `scoreLoaded`, `owner`, `buttonVisible`, `dialogOpened`.
- `freeOwner` (step 2): `contextId`, `docUrl`, `plan`, `owner`, `scoreLoaded`, `lessonCallCount`, `joinCallCount`, `callStartedNoticeCount`.
- `member` (step 4): `contextId`, `docUrl`, `owner`, `membershipConfirmed`, `scoreLoaded` and the same three counts.
- `productFailures`: a list of any other product errors seen.

Copy this function into the scenario script and save `lessonVerdict(trace)` as `verdict` in `result.json`. Report its statuses as they are:

```js
function lessonVerdict(trace) {
  const { build, doctor, teacher, freeOwner, member, productFailures = [] } = trace;
  const outcome = (status, reason) => ({ status, reason });

  const buildOk =
    doctor === true &&
    [build?.start, build?.end].every((probe) => probe?.pid && probe.flag === '1' && probe.sameCheckout === true) &&
    String(build.start.pid) === String(build.end.pid);

  const eligible = (teacher?.attempts ?? []).filter(
    (attempt) =>
      attempt.scoreLoaded === true &&
      attempt.owner === true &&
      ['Teacher', 'Academy'].includes(attempt.plan) &&
      attempt.contextId &&
      /\/doc\/[^/?#]+$/.test(attempt.docUrl),
  );
  const opened = eligible.find((attempt) => attempt.buttonVisible === true && attempt.dialogOpened === true);
  const missedContexts = new Set(eligible.map((attempt) => attempt.contextId)).size;

  const judgeEntry = () => {
    if (!buildOk) return outcome('BLOCKED', 'unverified-build-or-flag');
    if (opened) return outcome('PASS', 'teacher-dialog-opened');
    if (missedContexts >= 2) return outcome('FAIL', 'repeated-owner-miss');
    if (missedContexts === 1) return outcome('BLOCKED', 'single-owner-miss');
    return outcome('BLOCKED', 'missing-teacher-prerequisite');
  };
  const entry = judgeEntry();

  const judgeAbsence = (check, isRole, prerequisitesMet) => {
    const counts = [check?.lessonCallCount, check?.joinCallCount, check?.callStartedNoticeCount];
    const onScore = isRole && check.scoreLoaded === true;
    if (onScore && counts.some((count) => count > 0)) return outcome('FAIL', 'forbidden-control-visible');
    if (entry.status !== 'PASS') return outcome('BLOCKED', 'teacher-entry-not-proven');
    const separateContext = check?.contextId && check.contextId !== opened.contextId;
    return onScore && separateContext && prerequisitesMet && counts.every((count) => count === 0)
      ? outcome('PASS', 'verified-absence')
      : outcome('BLOCKED', 'missing-prerequisite');
  };
  const outcomes = {
    entry,
    freeOwner: judgeAbsence(freeOwner, freeOwner?.owner === true && freeOwner.plan === 'Free', true),
    member: judgeAbsence(
      member,
      member?.owner === false,
      member?.membershipConfirmed === true && member.docUrl === opened?.docUrl,
    ),
  };

  const statuses = Object.values(outcomes).map(({ status }) => status);
  const failed = statuses.includes('FAIL') || productFailures.length > 0;
  const overall = failed ? 'FAIL' : statuses.includes('BLOCKED') ? 'BLOCKED' : 'PASS';
  return { overall, ...outcomes, callOnly: 'needs-human-check', productFailures };
}
```

## Gotchas

Without the build flag no account sees **Lesson call**, so a missing button on step 1 first means reading the probe's `flag` and rerunning the setup block and `npm run qa:recover`. `qa-new` holds 3 cloud scores at most; if its upload is refused with **You have reached your 3 free cloud scores**, open one of its scores instead.

**Needs an actual invitation or active call.** The seed has no provisioned student, so report each of these as "needs a human check" on a build with lesson calls on and `LESSON_CALL_ENABLED=1` for the Edge Functions. An idle screen never counts as proof of an invitation or a call, and `lessonVerdict` always returns `needs-human-check` for them:

- **Call <student>** in the sheet on a student's copy.
- **Join call** showing for the invited student.
- The notice `<Name> started a lesson call` or `Your teacher started a lesson call`.
- The student joining, with remote video on both sides.
- The connected call, `In call · 2`.
- **Call settings** in the connected call's window, in Chromium with `--use-fake-device-for-media-stream` and `--use-fake-ui-for-media-stream`. The **Call settings** dialog shows **Camera**, **Microphone**, a **Music sound** switch that is on, **I'm wearing headphones** and `Cleffy doesn't record calls.` Its last lines include `Your browser applied: echo control on, noise trimming off, volume levelling off.` Turn **Music sound** off and that line changes to `echo control on, noise trimming on, volume levelling on.` Turn it on again and the first line returns.
- **Leave**, then **End call for both**, closing the teacher's window. The student's `Lesson call` window then reads `<Name> ended the call.` with **Close** as its only button.
- A second, non-invited student seeing no **Join call** during the call.

**Blocked camera.** This also needs a student's copy, so without a linked student it needs a human check, but it needs no running call. Use a full Chromium build (`channel: 'chromium'`) with `--use-fake-device-for-media-stream` and without `--use-fake-ui-for-media-stream`. The headless shell has no permission prompt and reports a different error, and with no camera at all the sheet reads **No camera or microphone found.** Set `camera` and `microphone` to `denied` with CDP `Browser.setPermission`, open the student's copy as `qa-gift` and press **Lesson call**. The **Call <student>** sheet opens reading **Your browser is blocking the camera. Allow it in the site settings, then try again.** with **Try again**. Its **Call <student>** button stays disabled.

When done, passed or not, restore `.env.development.local` from the same repo root. Do it before you delete the lane folder:

```bash
(
  set -eu
  STATE="${CLEFFY_QA_LANE_DIR:-/tmp/cleffy-qa-lane}/lesson-call-flag"
  ENV_FILE=.env.development.local
  if [ ! -e "$STATE/checkout" ]; then exit 0; fi
  if [ "$(cat "$STATE/checkout")" != "$(pwd -P)" ]; then
    echo "run this in $(cat "$STATE/checkout")" >&2
    exit 1
  fi
  if [ -e "$STATE/original" ]; then cat "$STATE/original" >"$ENV_FILE"; else rm -f "$ENV_FILE"; fi
  rm -rf "$STATE"
)
```

Then follow the skill's [cleanup](../SKILL.md#cleanup). If the lane stays up, run `npm run qa:recover` so Vite drops the flag.
