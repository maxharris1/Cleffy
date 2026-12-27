/* global location, getComputedStyle, requestAnimationFrame, innerHeight */
// Optional tests on the generated local Library only. Keep this independent
// from observe.js so neither observer needs to run continuously.
(() => {
    if (location.origin !== 'http://127.0.0.1:5173') return;
    const get = (s) => document.querySelector(s);
    const links = () => [...document.querySelectorAll('a[href^="/doc/"]')];
    const hash = (xs) => {
        let h = 0;
        for (const s of xs.join('|')) h = (h * 31 + s.charCodeAt(0)) | 0;
        return h;
    };
    const send = (row) =>
        navigator.sendBeacon('/observations', JSON.stringify([{ start: performance.timeOrigin, ...row }]));
    function test(event, label) {
        const at = performance.now();
        let seenBusy = false;
        const check = () => {
            const elapsed = performance.now() - at;
            const row = { event, label, at, ms: Math.round(elapsed * 10) / 10 };
            if (elapsed > 6000) return send({ ...row, error: 'timeout' });
            if (event === 'facet') {
                const p = get('.imslp-panel-view[aria-busy]');
                const busy =
                    document.body.innerText.includes('Searching scores') || p?.getAttribute('aria-busy') === 'true';
                seenBusy ||= busy;
                if (seenBusy && !busy && p && +getComputedStyle(p).opacity > 0) {
                    const names = [...p.querySelectorAll('li button')].map((n) => n.innerText.replace(/\n/g, ' '));
                    if (names.length) return send({ ...row, count: names.length, hash: hash(names) });
                }
            } else {
                const nodes = links(),
                    status = get('#library-search')?.closest('main')?.textContent || '';
                const count = nodes.length;
                const ready =
                    label === 'Beethoven'
                        ? status.match(/(\d+) found/)?.[1] === String(count)
                        : label === 'A–Z'
                          ? status.includes('100+ scores, A–Z')
                          : status.includes('Showing 100 most recent');
                if (
                    ready &&
                    count &&
                    nodes[0].getBoundingClientRect().bottom > 0 &&
                    nodes[0].getBoundingClientRect().top < innerHeight &&
                    +getComputedStyle(nodes[0].closest('.library-card')).opacity >= 0.9
                )
                    return send({ ...row, count, hash: hash(nodes.map((a) => a.getAttribute('href'))) });
            }
            requestAnimationFrame(check);
        };
        requestAnimationFrame(check);
    }
    document.addEventListener(
        'input',
        (e) => {
            if (e.target.id === 'library-search' && ['', 'Beethoven'].includes(e.target.value))
                test('libraryEdit', e.target.value || 'reset');
        },
        true,
    );
    document.addEventListener(
        'click',
        (e) => {
            const b = e.target.closest('button');
            if (!b) return;
            const text = b.innerText.trim();
            if (get('#library-search') && ['A–Z', 'Recent'].includes(text)) test('librarySort', text);
            if (get('.imslp-search-input') && ['Baroque', 'Violin'].includes(text))
                test('facet', text + (b.getAttribute('aria-pressed') === 'true' ? ' off' : ' on'));
        },
        true,
    );
    document.addEventListener(
        'keydown',
        (e) => {
            if (!get('#library-search') || !['End', 'Home'].includes(e.key)) return;
            const at = performance.now(),
                gaps = [];
            let last = at;
            function scan() {
                const now = performance.now();
                gaps.push(Math.round((now - last) * 10) / 10);
                last = now;
                const nodes = links();
                const n = e.key === 'End' ? nodes.at(-1) : nodes[0];
                if (
                    n &&
                    n.getBoundingClientRect().bottom > 0 &&
                    n.getBoundingClientRect().top < innerHeight &&
                    n.closest('.library-card')?.querySelector('img')?.naturalWidth
                )
                    return send({ event: 'scroll', label: e.key, at, ms: now - at, gaps, count: nodes.length });
                if (now - at > 4000) return send({ event: 'scroll', label: e.key, at, error: 'timeout', gaps });
                requestAnimationFrame(scan);
            }
            requestAnimationFrame(scan);
        },
        true,
    );
})();
