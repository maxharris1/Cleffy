// Offline smoke test of the checked-in dashboard, no remote resources.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { JSDOM, VirtualConsole } from 'jsdom';

const page = new URL('../../../docs/performance/dashboard.html', import.meta.url);
const errors = [];
const virtualConsole = new VirtualConsole();
virtualConsole.on('jsdomError', (err) => errors.push(err.message));
const { window } = new JSDOM(readFileSync(page, 'utf8'), { runScripts: 'dangerously', virtualConsole });
const { document } = window;
const all = (selector) => Array.from(document.querySelectorAll(selector));
const ids = all('[id]').map((el) => el.id);
assert.equal(new Set(ids).size, ids.length);
for (const attr of ['aria-labelledby', 'aria-describedby']) {
    for (const el of all('[' + attr + ']'))
        for (const id of el.getAttribute(attr).split(/\s+/)) assert(ids.includes(id), id);
}
for (const link of all('a[href]')) {
    const url = new URL(link.getAttribute('href'), page);
    if (url.protocol === 'file:') assert(existsSync(url), link.getAttribute('href'));
}
const pairs = JSON.parse(document.getElementById('browse-data').textContent);
assert.equal(pairs.length, 20);
for (const id of ['browse-metric', 'candidate']) {
    const select = document.getElementById(id);
    for (const option of select.options) {
        select.value = option.value;
        select.dispatchEvent(new window.Event('change'));
        if (id === 'candidate') {
            for (const button of all('button')) {
                button.click();
                assert(all('#lines tr').length > 0);
            }
        } else {
            const rows = all('#browse-rows tr');
            assert.equal(rows.length, pairs.length);
            const heading = document.getElementById('browse-summary').textContent;
            assert(!/NaN|undefined|Infinity/.test(heading));
            const k = option.value;
            const usable = pairs.filter(
                (row) => Number.isFinite(row['before' + k]) && Number.isFinite(row['after' + k]),
            );
            assert(heading.includes('of ' + usable.length + ' pairs'));
            rows.forEach((row, i) => {
                assert.equal(row.cells[0].textContent, pairs[i].case);
                for (const [j, key] of ['before', 'after'].entries()) {
                    const ms = pairs[i][key + k];
                    assert.equal(row.cells[j + 2].textContent, ms === '' ? '—' : ms.toLocaleString('en-US'));
                }
            });
        }
    }
}
assert.deepEqual(errors, []);
window.close();
console.log('Verified both dashboard selectors, all timing groups, 20 pairs and local links.');
