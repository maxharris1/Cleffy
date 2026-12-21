/* global location, innerWidth, innerHeight, devicePixelRatio, getComputedStyle */
// Use with an existing connected Chrome tab. The caller supplies a reviewed
// UI action. No credentials, storage access, sign-in, deletion or browser launch.
export function mobileCapture(tab, viewport, expectedEntry) {
    const origin = 'https://dev.cleffy.io';
    const now = () => Date.now();
    async function state() {
        const [site, width, height, dpr, entry, project] = await tab.playwright.evaluate(() => [
            location.origin,
            innerWidth,
            innerHeight,
            devicePixelRatio,
            document.querySelector('script[type="module"][src]')?.getAttribute('src'),
            Boolean(document.querySelector('link[href*="qdbnlrgylelelvwbkvnm"]')),
        ]);
        if (
            site !== origin ||
            !project ||
            entry !== expectedEntry ||
            dpr !== 1 ||
            !((width === 390 && height === 844) || (width === 768 && height === 1024))
        )
            throw Error('Check dev build and viewport');
        if (!(await tab.playwright.domSnapshot()).includes('Account menu ('))
            throw Error('Verify authenticated account');
        return { width, height, dpr, entry };
    }
    async function logs() {
        return (await tab.dev.logs({ filter: 'score-trial', limit: 1000 })).flatMap(({ message }) => {
            const m = /score-trial (\w+) ([a-z0-9-]+) (\d+)/.exec(message);
            return m ? [[m[1], m[2], Number(m[3])]] : [];
        });
    }
    async function currentLogs(arm) {
        const entries = await logs();
        const start = entries.findLastIndex((r) => r[1] === 'session-known');
        if (start < 0 || entries[start][0] !== arm) throw Error('Cannot identify current trial');
        return entries.slice(start);
    }
    async function start(arm, mem, block, width, expectedLinks) {
        if (!(await tab.url()).startsWith(origin + '/')) throw Error('Check origin before navigation');
        if (
            !['control', 'page', 'bytes', 'draft', 'remote', 'cover'].includes(arm) ||
            !['regular', 'pressure', 'exhausted'].includes(mem) ||
            ![390, 768].includes(width)
        )
            throw Error('Unknown setting');
        await viewport.set({ width, height: width === 390 ? 844 : 1024 });
        const url = origin + '/library?scoreTrial=' + arm + (mem === 'regular' ? '' : '&scoreMemory=' + mem);
        if ((await tab.url()) === url) await tab.reload();
        else await tab.goto(url);
        for (const href of expectedLinks) {
            if (!/^\/doc\/[a-f0-9-]{36}$/.test(href)) throw Error('Expected a known document link');
            await tab.playwright.locator('a[href="' + href + '"]').waitFor({ state: 'attached', timeoutMs: 15000 });
        }
        const info = await state();
        const a = await logs(),
            n = a.findLastIndex((z) => z[1] === 'session-known');
        if (a[n]?.[0] !== arm || (mem !== 'regular' && a[n - 1]?.[1] !== 'memory-' + mem))
            throw Error('Missing setting markers');
        return {
            ...info,
            kind: 'start',
            arm,
            mem,
            block,
            at: new Date().toISOString(),
            m: a.slice(Math.max(0, n - 1), n + 2),
        };
    }
    const geometry = () =>
        tab.playwright.evaluate(() => {
            const canvas = document.querySelector('canvas[data-page-index="0"]');
            if (!canvas) return null;
            const box = canvas.getBoundingClientRect();
            return [
                canvas.width,
                canvas.height,
                ...[box.x, box.y, box.width, box.height].map(Math.round),
                getComputedStyle(canvas).visibility,
            ];
        });
    async function measure(block, kind, i, pass, action, recordId, reference) {
        const { arm, mem, entry, width } = block;
        await state();
        const key = kind === 'add' ? 'imslp-add-click' : 'viewer-mount';
        // A hard reload resets the clock, but Chrome can still return old logs.
        const previous = (await currentLogs(arm)).filter((x) => x[1] === key).at(-1)?.[2] ?? -1;
        const t = now();
        await action();
        const command = now() - t;
        await tab.playwright.waitForURL(/^https:\/\/dev\.cleffy\.io\/doc\/[0-9a-f-]{36}$/, { timeoutMs: 20000 });
        const id = (await tab.url()).split('/').at(-1);
        // Append the new ID to the run ledger before timing, even if rendering fails.
        await recordId({ id, kind, i });
        const read = async () => {
            const a = await currentLogs(arm),
                n = a.findLastIndex((x) => x[1] === key && x[0] === arm && x[2] > previous);
            return n < 0 ? [] : a.slice(n).map(([, k, ms]) => [k, ms]);
        };
        let marks = [];
        do {
            if (now() - t > 30000) throw Error('No confirmed page. Retain this failed row and ledger ID.');
            marks = await read();
        } while (!['viewer-confirmed', 'pdf-page1-painted'].every((k) => marks.some((x) => x[0] === k)));
        const row = {
            arm,
            mem,
            entry,
            width,
            block: block.block,
            kind,
            i,
            pass,
            id,
            at: new Date(t).toISOString(),
            action: command,
            shots: [],
        };
        for (let j = 0; j < 4; j++) {
            const g = await geometry();
            if (!g || !g[0] || g[6] !== 'visible') throw Error('Missing base canvas');
            row.geometry ??= g;
            const begin = now(),
                b = await tab.screenshot({
                    clip: {
                        x: Math.max(0, Math.round(g[2] + g[4] * 0.27)),
                        y: Math.max(0, Math.round(g[3] + g[5] * 0.32)),
                        width: Math.min(145, Math.round(g[4] * 0.45)),
                        height: 115,
                    },
                });
            reference ??= b;
            const same = b.length === reference.length && b.every((v, k) => v === reference[k]);
            row.shots.push([begin - t, now() - begin, b.length, same, g[3]]);
            if (j >= 1 && same) break;
        }
        row.marks = await read();
        row.backAt = new Date().toISOString();
        return { row, reference };
    }
    return { start, measure, reset: () => viewport.reset() };
}
