# Lesson calls

Run a whole lesson call between a teacher and one student in two browsers, while a second student sees no invitation. Before it, check **Lesson call** on a Teacher-plan owner’s score and its absence for Free owners and members.

## Sub-features

- `LessonCallProvider` in `src/app/App.tsx` owns one call engine and one `CallWindow` across routes. The window docks in the score’s right margin and floats 24 px from the bottom and right edges on other pages.
- `src/features/viewer` registers the score pane with `callSurface`. Its header button and student notice use `useLessonCallEntry` to read the provider. Teacher and Academy owners can call the student whose copy is open. That student sees **Join call** while the teacher is calling.
- `src/features/roster` shows `StudentCallButton` (**Start call**) on `/students/<id>`. `CallStartedNotice` and `FollowNotice` show the student **Join call** and **Open it** on `/assignments` and on scores.
- Everything is behind the `lessonCall` build flag (`VITE_FEATURE_LESSON_CALL`). With it off the header has no call button and no call channel opens. The `call-ice` function also needs `LESSON_CALL_ENABLED=1`. Without it no call connects.

## How to get to it (user POV)

A teacher on the Teacher or Academy plan opens a score they own. **Lesson call**, with a video icon, sits in the score header's action row beside **Full screen**. Pressing it opens the **Lesson call** sheet, which offers **Call <student>** on a student's copy. Only the student being called sees **Join call** in the header and a notice such as **Ana started a lesson call** over the score. Both disappear when the student joins or the teacher ends the call. Free and Personal owners, other members and link guests see no call button.

The same teacher can open **Students**, choose a student who has set up their account, and press **Start call**. The call stays open while either person moves between pages. When the teacher opens a score, the student sees `<Teacher> opened <title>` with **Open it**, which opens their own copy.

## Driving it with verify-cleffy

### Preconditions

Keep the mode Factory assigned for this whole journey. The two recovery blocks below set `MODE=standard`. Change it to `non-ai` in both only when Factory explicitly assigned `CLEFFY_QA_MODE=non-ai` for boot, doctor and recovery. A missing setting or a value the shell already exports is not an assignment. Each block compares `MODE` with the mode the lane booted in and stops before recovery when they differ. Then restore the flag file and report BLOCKED.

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

Then restart the lane with the server switch on and run the doctor:

```bash
(
  set -eu
  MODE=standard
  if ! grep -qx "mode=$MODE" "${CLEFFY_QA_LANE_DIR:-/tmp/cleffy-qa-lane}/lane.mode"; then
    echo "BLOCKED: the lane did not boot in $MODE mode" >&2
    exit 1
  fi
  LESSON_CALL_ENABLED=1 CLEFFY_QA_MODE="$MODE" npm run qa:recover
  CLEFFY_QA_MODE="$MODE" npm run qa:doctor
)
```

It stops and restarts Vite and the functions server. Do not rely on `npm run qa:boot` here: on a healthy lane it prints `READY` and keeps the old Vite. Wait for `READY` and for all `OK` lines from the doctor.

Check the server switch and save the printed status as `call.iceStatus`. It is `405` with the switch on and `404` with it off, which makes the call BLOCKED:

```bash
functions_url=$(cat "${CLEFFY_QA_LANE_DIR:-/tmp/cleffy-qa-lane}/functions.url")
curl -sS --max-time 10 -o /dev/null -w '%{http_code}\n' "$functions_url/functions/v1/call-ice"
```

Run this probe from the repo root before step 1 and again after the last step. It prints the live Vite pid, the flag that Vite serves and whether it serves this checkout. Save the two lines as `build.start` and `build.end`. The file on disk is no proof of the running build.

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

Use the [skill’s sign-in steps](../SKILL.md#drive) at `http://127.0.0.1:5173` with the seed password from **Seeded states** in `docs/qa-lane.md`, in a fresh desktop Chromium context (1280 × 800) per account. Give each context its own `contextId`, such as `teacher-1`. `qa-gift@cleffy.test` has Teacher access; `qa-new@cleffy.test` is on the Free plan. After each sign-in, open `Account menu (<email>)` on `/library` and record the plan name on its badge. The badge can read **Free** until the plan loads, so wait for the plan you expect before you record it.

Launch Chromium with `args: ['--use-fake-device-for-media-stream=fps=5', '--use-fake-ui-for-media-stream']`. The first gives each context a moving test picture and a tone, at a frame rate a small machine can encode twice. The second grants the camera and microphone.

### Playwright steps

Step 1 is the gate. The header looks the same with the flag off, on the Free plan, for an idle member and before the plan loads, so a missing button in steps 2–4 is BLOCKED unless step 1 opened the dialog on the same build. A forbidden control that does show is a FAIL whatever the flag reads.

1. Sign in as `qa-gift@cleffy.test` and wait for `/library`. Check that the account menu shows the **Teacher** plan. Call `page.locator('input[type=file]').first().setInputFiles('e2e-fixtures/test-score.pdf')` and wait for `/doc/<id>`. Wait for **Share** in the header, then check `page.getByRole('button', { name: 'Lesson call' })` is visible. Press it: the **Lesson call** dialog opens and reads **Open a student’s copy of this score to call them.** Press Escape and the dialog closes. If the button or dialog is missing while the plan, score and build are good, repeat this step once in a new context and record both attempts. Save this score’s URL. Without starting a call, follow the [sharing and moderation](sharing-and-moderation.md#playwright-steps) invite steps. Click **Share**, then **Create link & copy** in **Share this score**. Save the teacher’s `/join/<token>` link from the dialog.
2. In a new context, sign in as `qa-new@cleffy.test`, upload `e2e-fixtures/test-score.pdf` the same way and wait for **Share**. Give the header 5 seconds to settle. Check the header has no button named `Lesson call`, and count `Join call` buttons and `started a lesson call` texts too. Click **Share**, then **Create link & copy** in **Share this score**, and read the link from the dialog.
3. In the `qa-gift` context, open the link from step 2. A signed-in account joins without a name; wait for `/doc/<id>` and the score title in the header. Check the header has no button named `Lesson call` and none named `Join call`. Add either one that shows to `productFailures`.
4. In the signed-in `qa-new` context, open the teacher’s link from step 1. Wait for the teacher’s exact `/doc/<id>` URL, the score title and **Sharing** in the header to confirm membership. With no call running, give the header 5 seconds to settle. Check that `page.getByRole('button', { name: 'Join call' })` and `page.getByText(/started a lesson call/)` both have a count of zero. Count `Lesson call` buttons as well.

Steps 5–12 run the call. Three contexts stay open together: A is `qa-gift`, B and C are two new students. Step 5 is the setup. From step 6 until step 11 move A and B only by clicking links in the app, because `page.goto` or a reload drops the call. The call window is `page.getByRole('region', { name: 'Lesson call', exact: true })`. It is connected while it holds an image whose name starts with `Connected`, and its first `<video>` is the other person.

5. In A, open `/students` and add two students with names unique to this run, such as `Ada <run>` and `Ben <run>`. For each, press **Add student**, fill **Student name**, choose **Setup code** and a country, tick the age box and press **Add student**. Read the code from the **Setup card** dialog and press **Done**. In B and in C, open `/student/claim`, enter one code, press **Next**, choose a username and password, and press **Create my account**. Each lands on `/assignments`. In A, open the first student’s page, press **Assign a score**, choose the score from step 1 and press **Assign**. Reload the student’s page. The score’s **Open** link is `expectedCopyUrl`, the student’s own copy. It must differ from step 1’s URL.
6. In A, on `/students/<id>` for B’s student, press **Start call**, then **Call <first name>** in the sheet once it is enabled.
7. In B, on `/assignments`, wait for the notice ending `started a lesson call`. Press **Join call**, then **Join call** again in the sheet. Wait until both windows are connected. On each side read the remote video twice, 700 ms apart. It plays when it is not paused, `readyState` is at least 2, `videoWidth` is above 0 and `currentTime` moved. Save `call-connected.png` from A.
8. In C, still on `/assignments`, wait 5 seconds and count the `Join call` buttons and the `started a lesson call` texts. Both must be zero. Then check that A and B are still connected.
9. In A, click **Library**, then the score from step 1. In B, wait for the notice `<Teacher> opened <title>` and press **Open it**. Wait for the page to render, record the URL B lands on, and check that both windows are still connected. Save `follow.png` from B.
10. In B, count the ink as `inkBefore`: the pixels with alpha above 0 on the first `canvas[data-ink-layer=committed]`. In A, press `Whose copy: Original. Switch copy` in the header and choose B’s student. A is now on the student’s copy, the page B has open. Wait for its page to render and drag one pen stroke across it. Poll B’s count for up to 10 seconds and save it as `inkAfter`. Check both windows again. Save `mark.png` from B.
11. Let `checkStudentCallEnd` end the call, and do not press **Leave** yourself. It first checks that both windows are connected and both remote videos advance. Then it presses **Leave** and **End call for both** in A and checks that A’s window goes. B’s window must show only the message ending `ended the call.` and **Close**, with no video. The helper saves `student-ended.png`, presses **Close**, checks that B’s window has gone and uses the page underneath: on the student’s copy, **Back to library** leads to the **Your pieces.** heading on `/assignments`. In a script in `scripts/qa/scratch/`, with `teacher` as A’s page, `student` as B’s page and `EVIDENCE_DIR` as the scenario folder, run this. `Your teacher` is right for `qa-gift`, which has no display name. For a teacher with one, pass the full name from step 9’s notice:

    ```js
    import { checkStudentCallEnd } from '../check-student-call-end.mjs';

    const callEnd = await checkStudentCallEnd({
        teacher,
        student,
        teacherName: 'Your teacher',
        pageControl: student.getByRole('link', { name: 'Back to library', exact: true }),
        pageResult: student.getByRole('heading', { name: 'Your pieces.', exact: true }),
        evidenceDir: EVIDENCE_DIR,
    });
    trace.call.end = callEnd.end;
    if (callEnd.status === 'FAIL') trace.productFailures.push(...callEnd.problems);
    ```

    `BLOCKED` means a side was not connected, so nothing was ended and `end` stays empty. `FAIL` means the call was ended and a check after that failed. If the helper throws, save the error and leave `end` out, which is BLOCKED. Whatever happens, call it once and never end the call by hand to fill the gap.
12. Do this whatever step 11 returned or threw. In A, open each new student’s page, press **Archive…** and confirm with **Archive**.

### Proof

Use the [skill’s evidence convention](../SKILL.md#evidence). Settle the header before each screenshot: capture `before.png` after step 2's upload (`qa-new`, no button) and `after.png` after step 1 (`qa-gift`, **Lesson call** showing). Record the document URLs and `Lesson call` visibility for steps 1–3 in `result.json` (expected `true`, `false`, `false`). For step 4, save the settled member view as `member.png` and record `memberScoreUrl`, `joinCallCount` and `callStartedNoticeCount`. The URL must match step 1 and both counts must be zero. Save step 1's open dialog as `teacher-dialog.png`. Steps 7, 9 and 10 add `call-connected.png`, `follow.png` and `mark.png`. Step 11’s helper saves `student-connected.png`, `student-ended.png` and `student-closed.png` from B, and `student-call-end.json` with both video measurements and the names of the buttons and links left in B’s window. Record video in A and B.

Also record the run in `result.json` as `trace`. Record only what you read off the page, and leave out a count you did not take:

- `build`: `start` and `end`, the two probe lines. `doctor`: `true` when every doctor line was `OK`.
- `teacher.attempts[]`, one per try at step 1: `contextId`, `docUrl`, `plan`, `scoreLoaded`, `owner`, `buttonVisible`, `dialogOpened`.
- `freeOwner` (step 2): `contextId`, `docUrl`, `plan`, `owner`, `scoreLoaded`, `lessonCallCount`, `joinCallCount`, `callStartedNoticeCount`.
- `member` (step 4): `contextId`, `docUrl`, `owner`, `membershipConfirmed`, `scoreLoaded` and the same three counts.
- `call` (steps 5–11):
  - `iceStatus`: the number the server switch check printed.
  - `teacher`: `contextId`, `plan`, `studentPageUrl`, `startClicked`.
  - `student`: `contextId`, `onAssignments`, `startedNoticeSeen`, `joinClicked`.
  - `outsider`: `contextId`, `onAssignments`, `joinCallCount`, `callStartedNoticeCount`, `checkedWhileConnected`.
  - `connected`: `teacher`, `student`.
  - `remoteVideo.teacher` and `remoteVideo.student`: `playing`, `videoWidth`, for the video that person sees.
  - `follow`: `originalUrl`, `openedNoticeSeen`, `landedUrl`, `expectedCopyUrl`, `connectedAfter`.
  - `mark`: `copyUrl` (A’s page), `inkBefore`, `inkAfter`, `connectedDuring`.
  - `end`: the `end` that step 11’s helper returned: `teacherWindowGone`, `studentEndedNotice`, `studentWindowGoneAfterClose`.
- `productFailures`: a list of any other product errors seen, with the helper’s `problems` when step 11 returned `FAIL`.

Copy this function into the scenario script and save `lessonVerdict(trace)` as `verdict` in `result.json`. Report its statuses as they are. For the call, a check you recorded as false is a FAIL and one you left out is BLOCKED:

```js
function lessonVerdict(trace) {
  const { build, doctor, teacher, freeOwner, member, productFailures = [] } = trace;
  const outcome = (status, reason) => ({ status, reason });
  const isScoreUrl = (url) => /\/doc\/[^/?#]+$/.test(url);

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
      isScoreUrl(attempt.docUrl),
  );
  const opened = eligible.find((attempt) => attempt.buttonVisible === true && attempt.dialogOpened === true);
  const missed = eligible.filter((attempt) => attempt.buttonVisible === false || attempt.dialogOpened === false);
  const missedContexts = new Set(missed.map((attempt) => attempt.contextId)).size;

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
  const judgeCall = () => {
    const { iceStatus, teacher = {}, student = {}, outsider = {}, connected = {} } = trace.call ?? {};
    const { remoteVideo = {}, follow = {}, mark = {}, end = {} } = trace.call ?? {};
    const outsiderCounts = [outsider.joinCallCount, outsider.callStartedNoticeCount];
    if (outsiderCounts.some((count) => count > 0)) return outcome('FAIL', 'uninvited-student-invited');
    if (entry.status !== 'PASS') return outcome('BLOCKED', 'teacher-entry-not-proven');
    if (!trace.call) return outcome('BLOCKED', 'call-not-run');
    if (!iceStatus || iceStatus === 404) return outcome('BLOCKED', 'call-switch-off');

    const contexts = [teacher, student, outsider].map(({ contextId }) => contextId);
    const prerequisitesMet =
      contexts.every(Boolean) &&
      new Set(contexts).size === 3 &&
      ['Teacher', 'Academy'].includes(teacher.plan) &&
      /\/students\/[^/?#]+$/.test(teacher.studentPageUrl) &&
      teacher.startClicked === true &&
      student.onAssignments === true &&
      outsider.onAssignments === true;
    if (!prerequisitesMet) return outcome('BLOCKED', 'missing-prerequisite');

    const plays = (video) => {
      if (video?.playing === false || video?.videoWidth === 0) return false;
      return (video?.playing === true && video.videoWidth > 0) || undefined;
    };
    const landed = follow.landedUrl && follow.expectedCopyUrl && follow.landedUrl === follow.expectedCopyUrl;
    const inkRecorded = [mark.inkBefore, mark.inkAfter].every(Number.isFinite);
    const checks = [
      ['student-not-invited', student.startedNoticeSeen],
      ['missing-prerequisite', student.joinClicked || undefined],
      ['not-connected', connected.teacher],
      ['not-connected', connected.student],
      ['no-remote-video', plays(remoteVideo.teacher)],
      ['no-remote-video', plays(remoteVideo.student)],
      ['missing-prerequisite', outsider.checkedWhileConnected || undefined],
      ['missing-prerequisite', outsiderCounts.every((count) => count === 0) || undefined],
      ['missing-prerequisite', (follow.originalUrl && follow.originalUrl !== follow.expectedCopyUrl) || undefined],
      ['follow-broken', follow.openedNoticeSeen],
      ['follow-broken', landed],
      ['follow-broken', follow.connectedAfter],
      ['missing-prerequisite', mark.copyUrl === follow.expectedCopyUrl || undefined],
      ['mark-not-seen', mark.connectedDuring],
      ['mark-not-seen', inkRecorded ? mark.inkAfter > mark.inkBefore : undefined],
      ['window-left-open', end.teacherWindowGone],
      ['window-left-open', end.studentEndedNotice],
      ['window-left-open', end.studentWindowGoneAfterClose],
    ];
    const broken = checks.find(([, passed]) => passed === false);
    if (broken) return outcome('FAIL', broken[0]);
    return checks.every(([, passed]) => passed === true)
      ? outcome('PASS', 'lesson-call-completed')
      : outcome('BLOCKED', 'missing-prerequisite');
  };
  const outcomes = {
    entry,
    freeOwner: judgeAbsence(
      freeOwner,
      freeOwner?.owner === true && freeOwner.plan === 'Free',
      isScoreUrl(freeOwner?.docUrl),
    ),
    member: judgeAbsence(
      member,
      member?.owner === false,
      member?.membershipConfirmed === true && member.docUrl === opened?.docUrl,
    ),
    call: judgeCall(),
  };

  const statuses = Object.values(outcomes).map(({ status }) => status);
  const failed = statuses.includes('FAIL') || productFailures.length > 0;
  const overall = failed ? 'FAIL' : statuses.includes('BLOCKED') ? 'BLOCKED' : 'PASS';
  return { overall, ...outcomes, productFailures };
}
```

## Gotchas

Without the build flag no account sees **Lesson call**, so a missing button on step 1 first means reading the probe's `flag` and rerunning the setup and recovery blocks. `qa-new` holds 3 cloud scores at most; if its upload is refused with **You have reached your 3 free cloud scores**, open one of its scores instead.

**No relay on a lane.** The lane has no `CLOUDFLARE_TURN_*` values, so `call-ice` answers with STUN-only servers. Two contexts on one machine connect to each other directly, even when the lane cannot reach Cloudflare. A pass says nothing about calls through a relay.

**First use is slow.** The local stack starts Storage and Realtime when something first asks for them and stops them again when idle. Each start can take 30 seconds. Give the first upload and the first call message 45 seconds before you call them failed.

**The student’s window needs Close.** **End call for both** removes the teacher’s window. The student’s stays up with the message and a **Close** button until they press it. That is the design, not a failure.

**Teacher name.** The **started a lesson call** notice uses the teacher’s first name. The **opened** notice and the **ended the call.** message use the full name. All three read `Your teacher` when the account has no display name, as on `qa-gift`.

**Needs a human check.** The call steps do not cover these:

- **Call <student>** from the **Lesson call** sheet on a student’s copy.
- **Call settings** in the connected call's window. The dialog shows **Camera**, **Microphone**, a **Music sound** switch that is on, **I'm wearing headphones** and `Cleffy doesn't record calls.` Its last lines include `Your browser applied: echo control on, noise trimming off, volume levelling off.` Turn **Music sound** off and that line changes to `echo control on, noise trimming on, volume levelling on.` Turn it on again and the first line returns.

**Blocked camera.** This needs a student's copy, such as the one from step 5, but no running call. Use a full Chromium build (`channel: 'chromium'`) with `--use-fake-device-for-media-stream` and without `--use-fake-ui-for-media-stream`. The headless shell has no permission prompt and reports a different error, and with no camera at all the sheet reads **No camera or microphone found.** Set `camera` and `microphone` to `denied` with CDP `Browser.setPermission`, open the student's copy as `qa-gift` and press **Lesson call**. The **Call <student>** sheet opens reading **Your browser is blocking the camera. Allow it in the site settings, then try again.** with **Try again**. Its **Call <student>** button stays disabled.

Check that the whole message can be read at two sizes, 390 × 844 and 1365 × 844. For each size:

1. Open a new context with that viewport. Set both permissions to `denied` before you open the sheet, then settle the message.
2. Import `checkCallCameraFit` from `scripts/qa/check-call-camera-fit.mjs`, save what `await checkCallCameraFit(page)` returns and take a screenshot.
3. Press **Try again** with both permissions still denied, settle the message, then measure and take a screenshot again.

Name the screenshots `camera-390-before.png`, `camera-390-after.png`, `camera-1365-before.png` and `camera-1365-after.png`. Save the four measurements in `result.json` as `cameraFit`, beside `build.start` and `build.end`. Every measurement must read `"pass":true`. It covers the message, any extra guidance, an enabled **Try again** and a disabled **Call <student>**.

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

Then follow the skill's [cleanup](../SKILL.md#cleanup). If the lane stays up, restart it in the same mode without `LESSON_CALL_ENABLED`, so Vite and the functions server drop both switches. Record the doctor's output as the cleanup result:

```bash
(
  set -eu
  MODE=standard
  if ! grep -qx "mode=$MODE" "${CLEFFY_QA_LANE_DIR:-/tmp/cleffy-qa-lane}/lane.mode"; then
    echo "BLOCKED: the lane did not boot in $MODE mode" >&2
    exit 1
  fi
  env -u LESSON_CALL_ENABLED CLEFFY_QA_MODE="$MODE" npm run qa:recover
  env -u LESSON_CALL_ENABLED CLEFFY_QA_MODE="$MODE" npm run qa:doctor
)
```
