/* global location, innerWidth, innerHeight, devicePixelRatio */
// Connected Chrome on macOS. The caller provides the existing app and tab
// handles, expected test account and verified dev entry, never credentials.
// Use only a dedicated "Catalog browsing comparison" tab on signed-in dev.
const era = ['Classical', 'Romantic', 'Early 20th century', 'Modern'];
const form = ['Sonata', 'Nocturne', 'Fugue', 'Waltz'];
const composer = ['Beethoven', 'Bach', 'Mozart', 'Schubert', 'Tchaikovsky', 'Debussy', 'Brahms', 'Liszt'];
export const blocks = [
    ['@Era', 'Baroque', 'Show more/Baroque page 2', 'A–Z/Baroque A–Z', 'New/Baroque New', '@Reset'],
    era.flatMap((name) => ['@Era', name, '@Reset']),
    form.flatMap((name) => ['@Form', name, '@Reset']),
    composer.flatMap((name) => [name, '@Reset']),
];

export function result(lines) {
    const first = lines.findIndex((l) => l.endsWith(' container Sort results'));
    const last = lines.findIndex((l) => l.includes('text Public-domain scores via IMSLP'));
    if (first < 0 || last < first) return;
    const titles = lines
        .slice(first, last)
        .filter((l) => /^\d+ button /.test(l) && !l.endsWith(' Show more'))
        .map((l) => l.replace(/^\d+ button /, ''));
    const summary = lines.find((l) => / text .* · [\d,]+ scores?$/.test(l));
    if (!summary || summary.includes('Popular')) return;
    const count = Number(summary.match(/([\d,]+) scores?$/)[1].replaceAll(',', ''));
    // FNV-1a over ordered, accessible labels. A comparison aid only.
    let hash = 2166136261;
    for (const c of JSON.stringify(titles)) hash = Math.imul(hash ^ c.charCodeAt(0), 16777619);
    return [count, titles.length, hash >>> 0, Number(lines.some((l) => l.endsWith(' button Show more')))];
}

export function browseCapture(app, tab, account, entry) {
    const read = async () => {
        const text = await app.getAXState({ emit: false, disableDiffing: true });
        // The Chrome tab strip may include a matching email on another tab.
        const page = text
            .split('HTML content Cleffy, URL: dev.cleffy.io/search')[1]
            ?.split('pop up button Tab search')[0];
        if (
            !account ||
            !page?.includes(account) ||
            !/tab \(selected, settable, boolean\) Cleffy - Part of group .*Catalog browsing comparison, Value: on/.test(
                text,
            )
        )
            throw Error('Check active dev tab and account');
        const lines = page.split('\n').map((l) => l.trim());
        if (!lines.some((l) => l.includes('Search scores by composer or piece, Placeholder:') && !l.includes('Value:')))
            throw Error('Expected an empty search');
        return lines;
    };
    const run = async (steps, save) => {
        const environment = await tab.playwright.evaluate(() => [
            location.origin,
            innerWidth,
            innerHeight,
            devicePixelRatio,
            document.querySelector('script[type=module][src]')?.getAttribute('src'),
            !!document.querySelector('link[href*="qdbnlrgylelelvwbkvnm"]'),
        ]);
        if (
            !entry ||
            JSON.stringify(environment) !== JSON.stringify(['https://dev.cleffy.io', 2056, 1142, 2, entry, true])
        )
            throw Error('Verify dev project, frontend bundle and viewport');
        for (const step of steps) {
            const setup = step.startsWith('@');
            const [name, tag] = step.replace(/^@/, '').split('/');
            const before = await read();
            const previous = result(before);
            const target = before.find(
                (l) => l.endsWith(' toggle button ' + name + ', Value: 0') || l.endsWith(' button ' + name),
            );
            if (!target || !/^\d+ /.test(target)) throw Error('Missing filter control ' + name);
            const t = Date.now();
            await app.click(Number.parseInt(target, 10));
            const cmd = Date.now() - t;
            let lower = 0,
                last = 0;
            for (;;) {
                const lines = await read();
                const ms = Date.now() - t;
                if (setup) {
                    if (
                        name === 'Reset'
                            ? lines.some((l) => l.includes(' · Popular · '))
                            : lines.some((l) => l.includes(' toggle button ' + name + ', Value: 1'))
                    )
                        break;
                } else {
                    const r = result(lines);
                    if (r && r[2] !== previous?.[2] && r[1] === Math.min(r[0], name === 'Show more' ? 200 : 100)) {
                        await save([tag ?? name, new Date(t).toISOString().slice(11, -1), cmd, lower, ms, ...r]);
                        break;
                    }
                }
                // The previous completed probe bounds the start of this
                // negative probe conservatively, even with a slow AX call.
                lower = last;
                last = ms;
                if (ms > 45000) throw Error('Keep this timeout in the log: ' + name + ' ' + new Date(t).toISOString());
            }
        }
    };
    return run;
}
