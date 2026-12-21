/* global location, addEventListener, innerWidth, innerHeight, PerformanceObserver, getComputedStyle, requestAnimationFrame, cancelAnimationFrame */
// QA preview only. No auth fields, URLs, response bodies or private library titles.
(() => {
    if (location.origin !== 'http://127.0.0.1:5173') return;
    const start = performance.timeOrigin,
        now = () => performance.now(),
        round = (x) => Math.round(x * 10) / 10;
    const rows = [];
    let timer;
    function flush() {
        clearTimeout(timer);
        if (rows.length) navigator.sendBeacon('/observations', JSON.stringify(rows.splice(0)));
    }
    addEventListener('pagehide', flush);
    function emit(row) {
        rows.push({ start, ...row });
        if (rows.length === 1) timer = setTimeout(flush, 380);
    }
    emit({
        event: 'boot',
        size: [innerWidth, innerHeight],
        sw: !!navigator.serviceWorker.controller,
        bundle: document.querySelector('script[type=module]')?.src.split('/').pop(),
    });
    new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
            if (e.entryType === 'mark' && e.name.startsWith('cleffy:'))
                emit({ mark: e.name.slice(7), at: round(e.startTime) });
            if (e.entryType === 'longtask') emit({ event: 'longtask', at: round(e.startTime), ms: round(e.duration) });
            if (e.entryType !== 'resource') continue;
            const u = new URL(e.name);
            const endpoint =
                u.origin === 'http://127.0.0.1:54421'
                    ? u.pathname.match(
                          /\/(imslp-search|imslp-work|imslp-download|documents|thumbnails|scores|token)(?:\/|$)/,
                      )?.[1]
                    : null;
            if (endpoint)
                emit({ endpoint, at: round(e.startTime), ms: round(e.duration), status: e.responseStatus || null });
        }
    }).observe({ entryTypes: ['resource', 'mark', 'longtask'] });
    const get = (s) => document.querySelector(s);
    const visible = (el, min = 0) => {
        if (!el || el.disabled || document.hidden) return false;
        const rect = el.getBoundingClientRect();
        if (
            !rect.height ||
            !rect.width ||
            rect.top >= innerHeight ||
            rect.bottom <= 0 ||
            rect.right <= 0 ||
            rect.left >= innerWidth
        )
            return false;
        for (let n = el; n; n = n.parentElement) {
            const s = getComputedStyle(n);
            if (+s.opacity <= min || s.visibility === 'hidden') return false;
        }
        return true;
    };
    const targets = {
        moonlight: 'Piano Sonata No.14, Op.27 No.2',
        'fur elise': 'Für Elise, WoO 59',
        'clair de lune': 'Suite bergamasque',
        gymnopedies: '3 Gymnopédies',
        'BWV 846': 'Prelude and Fugue in C major, BWV 846',
    };
    let frame, current;
    function begin(event, q) {
        if (current) finish('superseded');
        const row = (current = { event, at: round(now()), q });
        const stamp = (k) => (row[k] ??= round(now() - row.at));
        const previous = get('.imslp-panel-view[aria-busy]');
        let sawBusy = false;
        function sample() {
            if (current !== row) return;
            if (now() - row.at > 16000) return finish('timeout');
            if (document.hidden) row.hidden = true;
            if (event === 'find') {
                const field = get('.imslp-search-input');
                if (visible(field) && !field.readOnly) {
                    stamp('editable');
                    row.focus = document.activeElement === field;
                    return finish();
                }
            } else if (event === 'library' || event === 'login' || event === 'reload') {
                const links = [...document.querySelectorAll('a[href^="/doc/"]')];
                if (visible(links[0], 0.899)) stamp('title');
                if (links.length >= 5 && links.slice(0, 5).every((n) => visible(n, 0.899))) stamp('titles');
                if (links.length >= 100) stamp('allRows');
                const covers = [...document.querySelectorAll('.library-card img')].slice(0, 5);
                if (covers.length === 5 && covers.every((n) => n.complete && n.naturalWidth && visible(n, 0.899)))
                    stamp('covers');
                if (row.titles && row.covers && row.allRows) return finish();
            } else if (event === 'search') {
                const p = get('.imslp-panel-view[aria-busy]');
                const busy = p?.getAttribute('aria-busy') === 'true';
                sawBusy ||= busy;
                if (p && visible(p) && (previous !== p || sawBusy)) {
                    const nodes = [...p.querySelectorAll('li button')];
                    if (visible(nodes[0])) stamp('first');
                    if (targets[q] && nodes.some((n) => n.textContent.includes(targets[q]) && visible(n)))
                        stamp('target');
                    if (!busy && nodes.length && visible(nodes[0])) {
                        stamp('complete');
                        row.count = nodes.length;
                        row.firstTitle = nodes[0].innerText.split('\n')[0];
                        let hash = 0;
                        for (const s of nodes.map((n) => n.innerText.replace(/\n/g, ' ')).join('|'))
                            hash = (hash * 31 + s.charCodeAt(0)) | 0;
                        row.hash = hash;
                        return finish();
                    }
                }
                if (!p && document.body.innerText.includes('No matches')) {
                    row.count = 0;
                    stamp('complete');
                    return finish();
                }
            } else if (event === 'work') {
                if (visible(get('.imslp-panel-view h2'))) stamp('panel');
                const add = get('.imslp-action-footer button');
                if (visible(add) && add.textContent.includes('Add to')) {
                    stamp('enabled');
                    return finish();
                }
            } else if (event === 'clear') {
                if (visible(get('.imslp-panel-view h3')) && get('.imslp-panel-view h3').textContent === 'Popular') {
                    stamp('popular');
                    return finish();
                }
            }
            frame = requestAnimationFrame(sample);
        }
        frame = requestAnimationFrame(sample);
    }
    function finish(reason) {
        cancelAnimationFrame(frame);
        if (current) emit({ ...current, reason });
        current = null;
    }
    document.addEventListener(
        'input',
        (e) => {
            if (!e.target.matches('.imslp-search-input')) return;
            const q = e.target.value.trim();
            if (q.length >= 2) begin('search', q);
            else if (!q) begin('clear');
            else finish('edit');
        },
        true,
    );
    document.addEventListener(
        'click',
        (e) => {
            const n = e.target.closest('a,button');
            if (!n) return;
            if (n.getAttribute('href') === '/search') begin('find');
            else if (n.getAttribute('href') === '/library') begin('library');
            else if (n.closest('.imslp-panel-view li') && get('.imslp-search-input'))
                begin('work', n.innerText.split('\n')[0]);
            else if (n.getAttribute('aria-label') === 'Clear search') begin('clear');
            else if (n.innerText.startsWith('Add to my library')) emit({ event: 'add', at: round(now()) });
        },
        true,
    );
    document.addEventListener(
        'submit',
        () => {
            if (location.pathname === '/login') begin('login');
        },
        true,
    );
    if (location.pathname === '/library') begin('reload');
})();
