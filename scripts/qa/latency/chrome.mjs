/* global innerHeight,innerWidth,getComputedStyle */
// Connected Chrome only. Supply an existing tab and an output function.
// No automatic actions are taken when creating a driver.
export function chromeTrials(local, out) {
    const now = () => Date.now(),
        ledger = [],
        data = [];
    const q1 = [
        'Bach',
        'Mozart',
        'Beethoven',
        'Chopin',
        'nocturne',
        'sonata',
        'Chopin nocturne',
        'Well-Tempered Clavier',
        'BWV 846',
    ];
    const q2 = [
        'clementi sonatina',
        'liszt transcendental',
        'Alkan esquisses',
        'moonli',
        'beethovn',
        'Für Elise',
        'gymnopédies',
        'zxqvklmnost',
    ];
    const popularQs = ['moonlight', 'fur elise', 'clair de lune', 'gymnopedies'];
    const wanted = ['Piano Sonata No.14', 'Für Elise', 'Suite bergamasque', '3 Gymnopédies'];
    const moon = 'Piano Sonata No.14, Op.27 No.2 Beethoven, Ludwig van';
    const ev = (t, f, a) => t.playwright.evaluate(f, a);
    const snap = (t) => t.playwright.domSnapshot();
    const button = (t, name) => t.playwright.getByRole('button', { name, exact: true });
    const link = (t, name) => t.playwright.getByRole('link', { name, exact: true });
    const key = async (t, name) => button(t, name).press('Enter', { timeoutMs: 2000 });
    const keyLib = async (t) => link(t, 'Library').press('Enter');
    const keySearch = async (t) => link(t, 'Find a score').press('Enter');
    const box = (t) => t.playwright.getByRole('searchbox', { name: 'Search scores by composer or piece' });
    const goLib = (t) => link(t, 'Library').click();
    const goSearch = (t) => link(t, 'Find a score').click();
    const clearMeasured = async (t) =>
        measure(t, 'clear', () => button(t, 'Clear search').click(), popular, 'popular', 2500);
    const pick = async (t, title) =>
        measure(t, 'pick ' + title, () => button(t, title).click({ timeoutMs: 2500 }), edProbe, 'add', 7000);
    const backSearch = async (t) => {
        await button(t, 'Back').click();
        await box(t).waitFor({ state: 'visible' });
        return ev(t, () => [
            document.querySelector('input.imslp-search-input')?.value,
            document.querySelector('.imslp-panel-view')?.innerText.slice(0, 110),
        ]);
    };
    const observe = async (t, probe, signal, timeout = 2800) => {
        let start = now(),
            r;
        do {
            r = await ev(t, probe);
            if (r.signals.failure) throw Error('Stop and inspect the error in Chrome');
            if (r.signals[signal]) return r;
        } while (now() - start < timeout);
        throw Error(JSON.stringify(r));
    };
    const libraryReady = () =>
        observe(
            local,
            () => {
                let n = [...document.querySelectorAll('.library-card img')].slice(0, 5);
                return {
                    signals: {
                        ok:
                            document.querySelectorAll('a[href^="/doc/"]').length >= 100 &&
                            n.length === 5 &&
                            n.every((i) => i.naturalWidth && getComputedStyle(i).opacity >= 0.9),
                    },
                    info: [document.visibilityState, n.length],
                };
            },
            'ok',
        );
    const shelf = () => observe(local, popular, 'popular');
    const localSeries = async (qs, wait, typed = false) => {
        let results = [];
        for (let q of qs) {
            let r = await lwork(q, wait, typed);
            results.push([q, r[0], r[2], (await snap(local)).match(/different edition \((\d+)\)/)?.[1]]);
            await lback();
        }
        out(results);
    };
    const lback = async () => {
        await key(local, 'Back');
        await box(local).waitFor({ state: 'visible' });
        await lclear();
    };
    const lclear = async () => {
        await key(local, 'Clear search');
        await shelf();
    };
    const lquery = async (q, typed = false) => {
        if (typed) await box(local).pressSequentially(q);
        else await box(local).fill(q);
        let r = await observe(local, searchProbe, 'done', 10000);
        if (!r.info[0] && !r.info[5]) throw Error(q);
        return r.info;
    };
    const lwork = async (q, wait = 0, typed = false) => {
        let r = await lquery(q, typed);
        if (!r[1]?.startsWith(wanted[popularQs.indexOf(q)])) throw Error(JSON.stringify(r));
        if (wait) await dwell(wait);
        await key(local, r[1]);
        await observe(local, edProbe, 'add', 10000);
        return r;
    };
    const startSearch = async () => {
        await keySearch(local);
        await shelf();
    };
    const roundTrips = async (n) => {
        for (let i = 0; i < n; i++) {
            await libraryReady();
            await keySearch(local);
            await shelf();
            await keyLib(local);
            await libraryReady();
        }
        await ls();
    };
    const idleRuns = async (n) => {
        for (let i = 0; i < n; i++) {
            await local.reload();
            await libraryReady();
            await dwell(1450);
            await keySearch(local);
            await shelf();
            await keyLib(local);
            await libraryReady();
        }
        await ls();
    };
    const freshWorks = async (n) => {
        for (let i = 0; i < n; i++) {
            await local.reload();
            await libraryReady();
            await dwell(1450);
            await startSearch();
            await localSeries(popularQs, i % 2 ? 500 : 0);
            await keyLib(local);
            await libraryReady();
        }
    };
    const repeatSuite = async () => {
        await localSeries(Array(10).fill('moonlight'), 0);
        await localSeries(popularQs, 0, true);
        let summary = [];
        for (let q of [...q1, ...q2]) {
            try {
                let r = await lquery(q);
                summary.push([q, r[0], r[2]]);
            } catch (e) {
                summary.push([q, String(e).slice(0, 130)]);
                out((await snap(local)).slice(-440));
                out(summary);
                throw e;
            }
            await lclear();
        }
        out(summary);
    };
    // Local production-mode import and saved-score trials. Reloading is
    // explicit because the preview alternates bundles on each document GET.
    const scoreLink = (id) => {
        if (!/^[0-9a-f-]{36}$/.test(id) || id.startsWith('bb328f00')) throw Error('Test ID required');
        return local.playwright.locator('a[href="/doc/' + id + '"]');
    };
    const qaLibrary = async (reload) => {
        if ((await local.url()) !== 'http://127.0.0.1:5173/library') throw Error('Loopback Library only');
        if (reload) await local.reload();
        await local.playwright.locator('a[href^="/doc/"]').first().waitFor({ state: 'visible' });
        if (!(await snap(local)).includes('qa-subscribed@cleffy.test')) throw Error('Local QA only');
    };
    const pdfReturn = async (i, id, saved) => {
        await local.playwright.locator('canvas[data-page-index="0"]').waitFor({ state: 'visible', timeoutMs: 7000 });
        await dwell(saved ? (i === 1 ? 1650 : 850) : i === 1 ? 2100 : 1100);
        await link(local, 'Back to library').press('Enter');
        await scoreLink(id).waitFor({ state: 'visible', timeoutMs: 9000 });
    };
    const pdfImport = async (i, reload = true) => {
        const edition = ['Ullstein, 1918', 'Bessel', 'SheetMusic 29267'][i];
        if (!edition) throw Error('Unknown edition');
        await qaLibrary(reload);
        await startSearch();
        await lwork(popularQs[i]);
        if (i === 2) {
            await key(local, 'Choose a different edition (145)');
            const choice = 'E. Fromont, 1905 SheetMusic 29267';
            await radio(local, choice).click();
            if (!(await snap(local)).includes('radio "' + choice + '" [checked]')) throw Error('Check scan');
        }
        if (
            !(await local.url()).startsWith('http://127.0.0.1:5173/search?work=') ||
            !(await snap(local)).includes(edition)
        )
            throw Error('Review the edition and account');
        await dwell(500);
        const at = new Date().toISOString();
        await button(local, 'Add to my library').click();
        await link(local, 'Back to library').waitFor({ state: 'visible', timeoutMs: 16000 });
        const id = (await local.url()).split('/doc/')[1]?.split('?')[0];
        scoreLink(id);
        if (ledger.includes(id)) throw Error('Repeated ID');
        ledger.push(id);
        out({ id, i, at });
        await pdfReturn(i, id, false);
    };
    const pdfReopen = async (ids, order, reload = true) => {
        await qaLibrary(reload);
        for (const i of order) {
            const id = ids[i];
            const card = scoreLink(id);
            if (!(await card.innerText({ timeoutMs: 4000 })).startsWith(wanted[i])) throw Error('Check ledger');
            await card.press('Enter');
            await pdfReturn(i, id, true);
        }
    };
    const quietBatch = async () => {
        for (let q of popularQs.slice(0, 3)) {
            await startSearch();
            await lwork(q, 500);
            if (q === 'clair de lune') {
                await key(local, 'Choose a different edition (145)');
                let title = 'E. Fromont, 1905 SheetMusic 29267';
                if (!(await snap(local)).includes('radio "' + title + '"')) throw Error('edition');
                await radio(local, title).press('Space');
                if (!(await snap(local)).includes('radio "' + title + '" [checked]')) throw Error('selection');
                await key(local, 'Choose a different edition (145)');
            }
            let s = await snap(local);
            if (
                !(await local.url()).startsWith('http://127.0.0.1:5173/search?work=') ||
                !s.includes('qa-subscribed@cleffy.test') ||
                !s.includes(['Ullstein, 1918', 'Bessel', 'SheetMusic 29267'][popularQs.indexOf(q)])
            )
                throw Error('wrong account or score');
            await key(local, 'Add to my library');
            await link(local, 'Back to library').waitFor({ state: 'visible', timeoutMs: 26000 });
            await local.playwright.locator('canvas').first().waitFor({ state: 'visible', timeoutMs: 6000 });
            await dwell(2100);
            await backVerify();
            await libraryReady();
        }
    };
    const backVerify = async () => {
        let id = (await local.url()).split('/doc/')[1];
        if (!id || ledger.includes(id)) throw Error('document');
        ledger.push(id);
        await link(local, 'Back to library').press('Enter');
        let loc = local.playwright.locator('a[href="/doc/' + id + '"]');
        await loc.waitFor({ state: 'visible' });
        await local.reload();
        await loc.waitFor({ state: 'visible' });
        out([id, await loc.innerText({ timeoutMs: 1500 })]);
        await ls();
    };
    const radio = (t, name) => t.playwright.getByRole('radio', { name, exact: true });
    const ls = async () =>
        out(
            await ev(local, () => [
                document.visibilityState,
                innerWidth,
                innerHeight,
                document.querySelectorAll('a[href^="/doc/"]').length,
                [...document.querySelectorAll('a[href^="/doc/"]')]
                    .slice(0, 6)
                    .map((n) => Math.round(n.getBoundingClientRect().top)),
                document.images.length,
            ]),
        );
    const dwell = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const libBox = () => local.playwright.getByRole('searchbox', { name: 'Search scores', exact: true });
    const currentSort = () => {
        let links = document.querySelectorAll('a[href^="/doc/"]');
        let status = [...document.querySelectorAll('p')].find(
            (x) =>
                x.textContent.includes('found') ||
                x.textContent.includes('scores, A–Z') ||
                x.textContent.includes('most recent'),
        )?.textContent;
        return {
            signals: {
                filter: status === links.length + ' found',
                az: status?.endsWith('A–Z') && links.length === 100,
                recent: status?.endsWith('recent') && links.length === 100,
            },
            info: [status, links.length],
        };
    };
    const libraryTests = async (n) => {
        for (let i = 0; i < n; i++) {
            await libBox().fill('Beethoven');
            await observe(local, currentSort, 'filter');
            await libBox().fill('');
            await observe(local, currentSort, 'recent');
            await key(local, 'A–Z');
            await observe(local, currentSort, 'az');
            await key(local, 'Recent');
            await observe(local, currentSort, 'recent');
        }
        out(await ev(local, currentSort));
    };
    const alternatingLibrary = async (n) => {
        for (let i = 0; i < n; i++) {
            await local.reload();
            await libraryReady();
            await keySearch(local);
            await box(local).waitFor({ state: 'visible', timeoutMs: 3000 });
            await keyLib(local);
            await libraryReady();
            await libraryTests(1);
        }
    };
    const endProbe = () => {
        let nodes = [...document.querySelectorAll('a[href^="/doc/"]')];
        let ready = (n) =>
            n?.getBoundingClientRect().top < innerHeight &&
            n.getBoundingClientRect().bottom > 0 &&
            !!n.closest('.library-card')?.querySelector('img')?.naturalWidth;
        return { signals: { End: ready(nodes[nodes.length - 1]), Home: ready(nodes[0]) }, info: nodes.length };
    };
    const measuredJumps = async (n) => {
        for (let i = 0; i < n; i++) {
            await button(local, 'Recent').press('End');
            await dwell(500);
            await observe(local, endProbe, 'End', 3000);
            await local.playwright.locator('a[href^="/doc/"]').last().press('Home');
            await dwell(500);
            await observe(local, endProbe, 'Home', 3000);
        }
        out(await ev(local, endProbe));
    };
    const finishJump = async () => {
        await local.playwright.locator('a[href^="/doc/"]').last().press('End');
        await observe(local, endProbe, 'End', 5000);
        await local.playwright.locator('a[href^="/doc/"]').last().press('Home');
        await observe(local, endProbe, 'Home', 5000);
    };
    const facets = async () => {
        await startSearch();
        let result = [await lquery('Bach')];
        for (let [group, name] of [
            ['Era', 'Baroque'],
            ['Instrument', 'Violin'],
        ]) {
            await key(local, group);
            await key(local, name);
            await dwell(900);
            let r = await observe(local, searchProbe, 'done', 8000);
            result.push(r.info);
        }
        out(result);
        await keyLib(local);
        await libraryReady();
    };
    const measure = async (t, tag, act, probe, done, timeout = 12000, filter = null) => {
        let start = now(),
            r = { tag, at: new Date(start).toISOString(), bounds: {} };
        data.push(r);
        try {
            await act();
            let end = now();
            r.action = end - start;
            let sawBusy = false,
                last = end,
                n = 0;
            do {
                let pre = now(),
                    { signals, info, busy } = await ev(t, probe),
                    post = now();
                n++;
                if (filter) {
                    sawBusy ||= busy;
                    signals = { done: signals.done && sawBusy && info[4]?.includes(filter), failure: signals.failure };
                }
                for (let [k, yes] of Object.entries(signals))
                    if (yes && !r.bounds[k]) r.bounds[k] = [last - end, post - start];
                last = pre;
                r.info = info;
                r.samples = n;
                if (signals[done] || signals.failure) return r;
            } while (now() - end < timeout);
            r.error = 'timeout';
        } catch (e) {
            r.error = e.message.slice(0, 100);
        }
        return r;
    };
    const edProbe = () => {
        let h = document.querySelector('h2'),
            b = [...document.querySelectorAll('button')].find((n) => n.innerText.startsWith('Add to')),
            vis = (n) =>
                !!n &&
                n.getBoundingClientRect().height > 0 &&
                n.getBoundingClientRect().top < innerHeight &&
                n.getBoundingClientRect().bottom > 0 &&
                getComputedStyle(n).opacity !== '0';
        return {
            signals: {
                panel: vis(h),
                editions: [...document.querySelectorAll('button')].some(
                    (n) => n.innerText.includes('Choose a different edition') && !n.disabled && vis(n),
                ),
                add: vis(b) && !b.disabled,
                failure: !!document.querySelector('[role=alert]')?.innerText,
            },
            info: [h?.innerText, b?.innerText, document.visibilityState],
        };
    };
    const searchProbe = () => {
        let p = document.querySelector('.imslp-panel-view[aria-busy]'),
            rows = p ? [...p.querySelectorAll('li button')] : [],
            first = rows[0],
            txt = document.body.innerText,
            busy = txt.includes('Searching scores') || p?.getAttribute('aria-busy') === 'true',
            empty = /No (results|scores|matches|works)|couldn.t find/i.test(txt),
            ready =
                !!p &&
                !busy &&
                getComputedStyle(p).opacity !== '0' &&
                !!first &&
                !first.disabled &&
                first.getBoundingClientRect().top < innerHeight &&
                first.getBoundingClientRect().bottom > 0,
            names = ready ? rows.map((n) => n.innerText.replace(/\n/g, ' ')) : [];
        const q = document.querySelector('input.imslp-search-input')?.value?.toLowerCase();
        const expected = {
            moonlight: 'Piano Sonata No.14',
            'fur elise': 'Für Elise',
            'clair de lune': 'Suite bergamasque',
            gymnopedies: '3 Gymnopédies',
        }[q];
        let hash = 0;
        for (let s of names.join('|')) hash = (hash * 31 + s.charCodeAt(0)) | 0;
        return {
            signals: {
                target:
                    !!expected &&
                    !!p &&
                    getComputedStyle(p).opacity !== '0' &&
                    rows.some(
                        (n) =>
                            n.innerText.startsWith(expected) &&
                            !n.disabled &&
                            n.getBoundingClientRect().height > 0 &&
                            n.getBoundingClientRect().top < innerHeight &&
                            n.getBoundingClientRect().bottom > 0,
                    ),
                ready,
                done: ready || (!busy && empty),
                failure: /Too many requests|try again|failed to fetch/i.test(txt) && !busy && !empty && !ready,
            },
            busy,
            info: [names.length, names[0], hash, document.visibilityState, txt.match(/Piano · [^\n]+/)?.[0], empty],
        };
    };
    const popular = () => {
        let p = document.querySelector('.imslp-panel-view'),
            value = document.querySelector('input.imslp-search-input')?.value;
        return {
            signals: {
                popular:
                    value === '' && !!p && p.innerText.startsWith('POPULAR') && getComputedStyle(p).opacity === '1',
            },
            info: [value, p?.innerText.slice(0, 12)],
        };
    };
    const libraryProbe = () => {
        let visible = (n) => {
                let r = n.getBoundingClientRect();
                if (r.top >= innerHeight || r.bottom <= 0 || !r.height) return false;
                for (; n; n = n.parentElement) if (+getComputedStyle(n).opacity < 0.9) return false;
                return true;
            },
            links = [...document.querySelectorAll('a[href^="/doc/"]')].filter(visible),
            imgs = [...document.images].filter((n) => n.naturalWidth && n.complete && visible(n));
        return {
            signals: {
                titles: links.length > 0,
                covers: links.length > 0 && imgs.length >= links.length,
                actual: links.length > 0 && imgs.filter((n) => n.closest('.library-card')).length >= links.length,
            },
            info: [
                links.length,
                imgs.length,
                document.visibilityState,
                imgs.filter((n) => n.closest('.library-card')).length,
            ],
        };
    };
    const findProbe = () => {
        let n = document.querySelector('input.imslp-search-input');
        return {
            signals: { editable: !!n && n.getBoundingClientRect().height > 0 && !n.disabled && !n.readOnly },
            info: [n === document.activeElement, document.visibilityState],
        };
    };
    const query = async (t, q, typed = false) =>
        measure(
            t,
            (typed ? 'type ' : 'fill ') + q,
            () => (typed ? box(t).pressSequentially(q) : box(t).fill(q)),
            searchProbe,
            'done',
        );
    const read = async (t, q, open = false, typed = false) => {
        let check = await ev(t, popular);
        if (!check.signals.popular) return out(check);
        let r = await query(t, q, typed);
        if (!r.bounds.done) {
            out((await snap(t)).slice(-450));
            return false;
        }
        if (open && r.info[1]) {
            let e = await pick(t, r.info[1]);
            e.edition = (await snap(t))
                .split('\n')
                .filter((l) => l.includes('Choose a different') || l.includes('Recommended') || l.includes('generic: '))
                .slice(-4)
                .join(' ')
                .slice(-190);
            if (!e.bounds.add) return false;
            await backSearch(t);
        }
        let c = await clearMeasured(t);
        return !!c.bounds.popular;
    };
    const run = async (t, qs, open = false, typed = false) => {
        let i = data.length;
        for (let q of qs) if (!(await read(t, q, open, typed))) break;
        out(
            data
                .slice(i)
                .filter((r) => r.tag !== 'clear' || r.error)
                .map((r) => [r.tag, r.bounds.done || r.bounds.add || r.error, r.info?.slice(0, 2)]),
        );
    };
    const warm = async (t, n, choose = true) => {
        let i = data.length;
        for (let j = 0; j < n; j++) {
            let q = 'moonlight';
            if (!(await ev(t, popular)).signals.popular) break;
            let r = await query(t, q);
            if (r.info?.[1] !== moon) break;
            if (choose) {
                let e = await measure(t, 'work-key', () => key(t, moon), edProbe, 'add', 5500);
                if (!e.bounds.add) break;
                await key(t, 'Back');
                await box(t).waitFor({ state: 'visible', timeoutMs: 1500 });
            }
            let c = await measure(t, 'clear-key', () => key(t, 'Clear search'), popular, 'popular', 1800);
            if (c.error) break;
        }
        out(data.slice(i).map((r) => r.bounds.done || r.bounds.add || r.bounds.popular || r.error));
    };
    const navigate = async (t, n) => {
        let start = data.length;
        for (let i = 0; i < n; i++) {
            let k = i % 2 === 1;
            let f = await measure(
                t,
                k ? 'find-key' : 'find',
                () => (k ? link(t, 'Find a score').press('Enter') : goSearch(t)),
                findProbe,
                'editable',
                2500,
            );
            if (f.error) break;
            let l = await measure(
                t,
                k ? 'library-key' : 'library',
                () => (k ? link(t, 'Library').press('Enter') : goLib(t)),
                libraryProbe,
                'covers',
                2000,
            );
            if (l.error) break;
        }
        out(data.slice(start).map((r) => [r.tag, r.bounds, r.info, r.error]));
    };
    // Matched read-only blocks, each starting where the previous one ended.
    // Keep partial actions in data and stop on any unexpected state.
    const checked = async (action, signal) => {
        const r = await action;
        if (r.error || !r.bounds[signal]) throw Error('Inspect ' + r.tag);
        return r;
    };
    const hostedFind = async (tag) => {
        await checked(
            measure(local, tag, () => keySearch(local), findProbe, 'editable', 4000),
            'editable',
        );
        await shelf();
    };
    const hostedLibrary = (tag, reload = false) =>
        checked(
            measure(local, tag, () => (reload ? local.reload() : keyLib(local)), libraryProbe, 'covers', 6000),
            'covers',
        );
    const hostedPicks = async () => {
        await observe(local, libraryProbe, 'covers');
        await hostedFind('find-first');
        for (const [i, q] of popularQs.entries()) {
            const r = await checked(query(local, q), 'done');
            const title = r.info[1];
            if (!title?.startsWith(wanted[i])) throw Error('Check the first result for ' + q);
            await dwell(500);
            const pick = await checked(
                measure(local, 'pick ' + title, () => key(local, title), edProbe, 'add', 15000),
                'add',
            );
            const snapshot = await snap(local);
            pick.edition = snapshot.match(/Choose a different edition \((\d+)\)/)?.[1];
            pick.publisher = snapshot.match(/- generic: ([^\n]+)\n\s*- generic: Recommended/)?.[1];
            if (!pick.edition) throw Error('Inspect edition choices');
            await key(local, 'Back');
            await box(local).waitFor({ state: 'visible' });
            await checked(clearMeasured(local), 'popular');
        }
    };
    const hostedQueries = async () => {
        for (const [qs, typed] of [
            [q1, false],
            [q2, false],
            [popularQs.slice(0, 2), true],
        ]) {
            for (const q of qs) if (!(await read(local, q, false, typed))) throw Error('Inspect ' + q);
        }
        await checked(query(local, 'Bach'), 'done');
        for (const [group, name] of [
            ['Era', 'Baroque'],
            ['Instrument', 'Violin'],
        ]) {
            await key(local, group);
            await checked(
                measure(local, 'filter ' + name, () => key(local, name), searchProbe, 'done', 12000, name),
                'done',
            );
        }
        await hostedLibrary('library-first');
    };
    const hostedRepeats = async () => {
        const start = data.length;
        await navigate(local, 10);
        if (data.length !== start + 20 || !data.at(-1).bounds.covers) throw Error('Inspect navigation');
        await hostedLibrary('library-reload', true);
        await hostedFind('find-reload');
        await warm(local, 10);
        if (data.length !== start + 52 || !data.at(-1).bounds.popular) throw Error('Inspect warm trials');
    };
    const hostedIdle = async () => {
        for (let i = 0; i < 10; i++) {
            await hostedLibrary('library-revisit');
            await hostedLibrary('library-reload', true);
            await dwell(1450);
            await hostedFind('find-idle');
        }
    };
    const hostedRank = async (n) => {
        for (let i = 0; i < n; i++) {
            await hostedLibrary('rank-reload', true);
            await hostedFind('rank-find');
            for (const q of ['sonata', 'Bach', 'Beethoven', 'nocturne', 'piano']) {
                await checked(query(local, q), 'done');
                await checked(
                    measure(local, 'clear-key', () => key(local, 'Clear search'), popular, 'popular', 3500),
                    'popular',
                );
            }
            await hostedLibrary('rank-back');
        }
    };
    return {
        alternatingLibrary,
        hostedRank,
        data,
        hostedPicks,
        hostedQueries,
        hostedRepeats,
        hostedIdle,
        ledger,
        q1,
        q2,
        popularQs,
        wanted,
        moon,
        ev,
        snap,
        button,
        link,
        key,
        keyLib,
        keySearch,
        box,
        goLib,
        goSearch,
        clearMeasured,
        pick,
        backSearch,
        observe,
        libraryReady,
        shelf,
        localSeries,
        lback,
        lclear,
        lquery,
        lwork,
        startSearch,
        roundTrips,
        idleRuns,
        freshWorks,
        repeatSuite,
        pdfImport,
        pdfReopen,
        quietBatch,
        backVerify,
        radio,
        ls,
        dwell,
        libBox,
        currentSort,
        libraryTests,
        endProbe,
        measuredJumps,
        finishJump,
        facets,
        measure,
        edProbe,
        searchProbe,
        popular,
        libraryProbe,
        findProbe,
        query,
        read,
        run,
        warm,
        navigate,
    };
}
