import { assertEquals } from 'jsr:@std/assert@1';

import { fetchWorkPageHtml, mwFetch, parseComposerFromTitle, workPageUrl } from '../_shared/imslp.ts';
import { fetchLiveWorkEditions } from '../_shared/imslpWorkFetch.ts';

let handler: ((req: Request) => Promise<Response>) | undefined;
const realServe = Deno.serve;
(Deno as { serve: unknown }).serve = (h: (req: Request) => Promise<Response>) => {
    handler = h;
    return { finished: Promise.resolve(), shutdown: () => Promise.resolve() };
};
try {
    await import('./index.ts');
} finally {
    (Deno as { serve: unknown }).serve = realServe;
}
if (!handler) throw new Error('imslp-work did not call Deno.serve');
const serve = handler;

const TITLE = 'Nocturnes, Op.9 (Chopin, Frédéric)';
const WIKITEXT = `
{{#fte:imslpfile
|File Name 1=PMLP02312-Chopin_Urtext.pdf
|File Description 1=Complete Score
|Publisher Information={{P|Henle|Munich||1980|123}} {{Urtext}}
|Editor={{LinkEd|Ewald|Zimmermann}}
}}
{{#fte:imslpfile
|File Name 1=PMLP02312-Chopin_Restricted.pdf
|File Description 1=Modern Edition
|Publisher Information={{P|Edition Peters|Leipzig||1955}}
}}
`;

const PARSED_HTML = `
<div class="we_file_dlarrwrap">
    <a href="/wiki/Special:ImagefromIndex/1001/abc">Complete Score</a>
    <span class="we_file_info2"><a href="/wiki/File:PMLP02312-Chopin_Urtext.pdf" title="File:PMLP02312-Chopin_Urtext.pdf">#1001</a></span>
</div>
<div class="we_edition_info">
    <tr><th>Copyright</th><td><a href="/wiki/IMSLP:Public_Domain">Public Domain</a> <a href="/wiki/Special:IMSLPTagger?indexes=1001">tag</a></td></tr>
</div>
<div class="we_file_dlarrwrap">
    <a href="/wiki/Special:ImagefromIndex/1002/def">Modern Edition</a>
    <span class="we_file_info2"><a href="/wiki/File:PMLP02312-Chopin_Restricted.pdf" title="File:PMLP02312-Chopin_Restricted.pdf">#1002</a></span>
</div>
<div class="we_edition_info">
    <tr><th>Copyright</th><td><a href="/wiki/IMSLP:Public_Domain">Public Domain</a> <span style="color:red"><b>Non-PD US</b></span> <a href="/wiki/Special:IMSLPTagger?indexes=1002">tag</a></td></tr>
</div>
`;

const mockUpstream = (url: URL): Response => {
    const json = (body: unknown) =>
        new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

    if (url.searchParams.get('action') === 'parse') {
        return json({ parse: { text: { '*': PARSED_HTML } } });
    }
    if (url.searchParams.get('prop') === 'imageinfo') {
        return json({
            query: {
                pages: {
                    '1': {
                        title: 'File:PMLP02312-Chopin_Urtext.pdf',
                        imageinfo: [{ size: 222_000, mime: 'application/pdf' }],
                    },
                    '2': {
                        title: 'File:PMLP02312-Chopin_Restricted.pdf',
                        imageinfo: [{ size: 333_000, mime: 'application/pdf' }],
                    },
                },
            },
        });
    }
    return json({
        query: {
            pages: {
                '99': {
                    title: TITLE,
                    images: [
                        { title: 'File:PMLP02312-Chopin_Urtext.pdf' },
                        { title: 'File:PMLP02312-Chopin_Restricted.pdf' },
                    ],
                    revisions: [{ '*': WIKITEXT }],
                },
            },
        },
    });
};

Deno.test(
    'imslp-work HTTP endpoint and shared fetchLiveWorkEditions produce identical edition and license output',
    async () => {
        const originalFetch = globalThis.fetch;
        const originalLog = console.log;
        console.log = () => undefined;
        globalThis.fetch = (input: string | URL | Request) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            return Promise.resolve(mockUpstream(url));
        };

        try {
            const httpRes = await serve(
                new Request('https://edge.test/functions/v1/imslp-work', {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'cf-connecting-ip': '203.0.113.222',
                    },
                    body: JSON.stringify({ title: TITLE }),
                }),
            );
            assertEquals(httpRes.status, 200);
            const httpBody = await httpRes.json();

            const sharedRes = await fetchLiveWorkEditions({ admin: null, mwFetch, fetchWorkPageHtml }, TITLE);
            assertEquals(sharedRes.found, true);
            if (!sharedRes.found) {
                return;
            }

            const sharedPayload = {
                title: sharedRes.canonicalTitle,
                composer: parseComposerFromTitle(sharedRes.canonicalTitle),
                imslpUrl: workPageUrl(sharedRes.canonicalTitle),
                editions: sharedRes.editions,
            };

            assertEquals(httpBody, sharedPayload);
            assertEquals(httpBody.editions.length, 2);
            assertEquals(httpBody.editions[0].downloadable, true);
            assertEquals(httpBody.editions[0].urtext, true);
            assertEquals(httpBody.editions[1].downloadable, false);
            assertEquals(httpBody.editions[1].restriction, 'Non-PD US');
        } finally {
            globalThis.fetch = originalFetch;
            console.log = originalLog;
        }
    },
);
