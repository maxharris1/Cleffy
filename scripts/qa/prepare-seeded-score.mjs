// SQL cannot write Storage objects, so the seeded qa-one-score row has no PDF
// (docs/qa-lane.md, "Seeded states").
//
//     eval "$(npx supabase status -o env | grep -E '^(API_URL|ANON_KEY)=')"
//     CLEFFY_LOCAL_SUPABASE_URL="$API_URL" CLEFFY_LOCAL_ANON_KEY="$ANON_KEY" \
//         node scripts/qa/prepare-seeded-score.mjs [--verify]

import { constants, inflateSync } from 'node:zlib';

import { PDFDocument, PDFName, PDFRawStream, StandardFonts, rgb } from 'pdf-lib';

const FIXTURE = Object.freeze({
    email: 'qa-one-score@cleffy.test',
    password: 'cleffy-local-test',
    ownerId: 'a0000000-0000-4000-8000-000000000012',
    documentId: 'b0000000-0000-4000-8000-000000000011',
    title: 'Satie — Gymnopédie No. 1 (seed)',
    bucket: 'scores',
    storagePath: 'b0000000-0000-4000-8000-000000000011/original.pdf',
    pageCount: 3,
});

const LABEL = 'LOCAL QA FIXTURE - NOT AN ENGRAVING OF SATIE';
const FIXED_DATE = new Date('2026-01-01T00:00:00.000Z');
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const EXIT = { setup_failure: 1, refused: 2 };

let writes = 0;

class Outcome extends Error {
    constructor(status, code, detail) {
        super(detail);
        this.status = status;
        this.code = code;
    }
}

const setupFailure = (code, detail) => {
    throw new Outcome('setup_failure', code, detail);
};
const refuse = (code, detail) => {
    throw new Outcome('refused', code, detail);
};

const buildFixturePdf = async () => {
    const pdf = await PDFDocument.create({ updateMetadata: false });
    pdf.setTitle(`${FIXTURE.title} - ${LABEL}`);
    pdf.setSubject(LABEL);
    pdf.setProducer('scripts/qa/prepare-seeded-score.mjs');
    pdf.setCreator('scripts/qa/prepare-seeded-score.mjs');
    pdf.setCreationDate(FIXED_DATE);
    pdf.setModificationDate(FIXED_DATE);
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    for (let n = 1; n <= FIXTURE.pageCount; n++) {
        const page = pdf.addPage([612, 792]);
        page.drawText(LABEL, { x: 72, y: 720, size: 14, font });
        page.drawText(`Page ${n} of ${FIXTURE.pageCount}`, { x: 72, y: 696, size: 12, font });
        for (let staff = 0; staff < 6; staff++) {
            for (let line = 0; line < 5; line++) {
                const y = 620 - staff * 90 - line * 8;
                page.drawLine({ start: { x: 72, y }, end: { x: 540, y }, thickness: 0.75, color: rgb(0, 0, 0) });
            }
        }
    }
    return Buffer.from(await pdf.save());
};

// PDFDocument.load leaves content streams compressed, so a damaged page only shows when it is inflated.
const damagedStream = (pdf) => {
    for (const [ref, object] of pdf.context.enumerateIndirectObjects()) {
        if (!(object instanceof PDFRawStream) || object.dict.get(PDFName.of('Filter')) !== PDFName.of('FlateDecode')) {
            continue;
        }
        try {
            inflateSync(object.contents, { finishFlush: constants.Z_SYNC_FLUSH });
        } catch (error) {
            return `object ${ref.toString()} does not inflate: ${error.message}`;
        }
    }
    return undefined;
};

const localOrigin = (raw) => {
    let url;
    try {
        url = new URL(raw);
    } catch {
        refuse('nonlocal_target', 'CLEFFY_LOCAL_SUPABASE_URL is not a URL');
    }
    if (url.protocol !== 'http:' || !LOCAL_HOSTS.has(url.hostname) || url.username || url.password) {
        refuse('nonlocal_target', `${url.protocol}//${url.host} is not a local http address`);
    }
    return url.origin;
};

const keyRole = (key) => {
    if (key.startsWith('sb_publishable_')) return 'anon';
    if (key.startsWith('sb_secret_')) return 'service_role';
    const parts = key.split('.');
    if (parts.length !== 3) return undefined;
    try {
        return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')).role;
    } catch {
        return undefined;
    }
};

const checkKey = (key) => {
    const role = keyRole(key);
    if (role === 'service_role') refuse('service_role_key', 'CLEFFY_LOCAL_ANON_KEY is a service-role key');
    if (role !== 'anon')
        refuse('unrecognized_key', 'CLEFFY_LOCAL_ANON_KEY is neither a publishable key nor an anon JWT');
};

// Storage answers some errors as HTTP 400 with the real status in the body.
const storageStatus = (response) => {
    let code;
    try {
        code = Number(JSON.parse(response.bytes.toString('utf8')).statusCode);
    } catch {
        code = NaN;
    }
    return Number.isInteger(code) ? code : response.status;
};

const run = async (mode, env) => {
    const origin = localOrigin(env.CLEFFY_LOCAL_SUPABASE_URL);
    const key = env.CLEFFY_LOCAL_ANON_KEY;
    checkKey(key);
    const hidden =
        mode === 'verify'
            ? (detail) => setupFailure('inaccessible', detail)
            : (detail) => refuse('wrong_identity', detail);

    const request = async (path, { method = 'GET', token, headers = {}, body } = {}) => {
        try {
            const response = await fetch(`${origin}${path}`, {
                method,
                body,
                redirect: 'error',
                headers: { apikey: key, ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
            });
            return { status: response.status, ok: response.ok, bytes: Buffer.from(await response.arrayBuffer()) };
        } catch (error) {
            setupFailure('inaccessible', `${method} ${path}: ${error.cause?.message ?? error.message}`);
        }
    };
    const json = (response) => JSON.parse(response.bytes.toString('utf8'));

    const signIn = await request('/auth/v1/token?grant_type=password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: FIXTURE.email, password: FIXTURE.password }),
    });
    if (!signIn.ok) hidden(`sign-in as ${FIXTURE.email} answered ${signIn.status}`);
    const session = json(signIn);
    if (session.user?.id !== FIXTURE.ownerId) {
        refuse('wrong_identity', `${FIXTURE.email} signed in as ${session.user?.id}, not ${FIXTURE.ownerId}`);
    }
    if (session.user.email !== FIXTURE.email) {
        refuse('wrong_identity', `the session belongs to ${session.user.email}, not ${FIXTURE.email}`);
    }
    const token = session.access_token;

    const rows = async (path) => {
        const response = await request(path, { token, headers: { Accept: 'application/json' } });
        if (!response.ok) setupFailure('inaccessible', `GET ${path} answered ${response.status}`);
        return json(response);
    };

    const snapshot = async () => {
        const [document] = await rows(
            `/rest/v1/documents?id=eq.${FIXTURE.documentId}&select=id,owner_id,title,storage_path,page_count,archived_at`,
        );
        if (!document) hidden(`document ${FIXTURE.documentId} is not visible to ${FIXTURE.email}`);
        const [member] = await rows(
            `/rest/v1/document_members?document_id=eq.${FIXTURE.documentId}&user_id=eq.${FIXTURE.ownerId}&select=role`,
        );
        if (!member) hidden(`${FIXTURE.email} has no membership on document ${FIXTURE.documentId}`);
        const active = await rows(`/rest/v1/documents?owner_id=eq.${FIXTURE.ownerId}&archived_at=is.null&select=id`);
        return { document, role: member.role, activeScores: active.map((row) => row.id).sort() };
    };

    const checkIdentity = ({ document, role, activeScores }) => {
        const expected = {
            id: FIXTURE.documentId,
            owner_id: FIXTURE.ownerId,
            title: FIXTURE.title,
            storage_path: FIXTURE.storagePath,
            page_count: FIXTURE.pageCount,
            archived_at: null,
        };
        for (const [field, value] of Object.entries(expected)) {
            if (document[field] !== value) {
                refuse(
                    'wrong_identity',
                    `document ${field} is ${JSON.stringify(document[field])}, not ${JSON.stringify(value)}`,
                );
            }
        }
        if (role !== 'owner') refuse('wrong_identity', `${FIXTURE.email} is ${role} on the document, not owner`);
        if (activeScores.length !== 1 || activeScores[0] !== FIXTURE.documentId) {
            refuse('wrong_identity', `${FIXTURE.email} owns ${activeScores.length} active scores, not only the seed`);
        }
    };

    const objectPath = `${FIXTURE.bucket}/${FIXTURE.storagePath}`;
    const readObject = async () => {
        const response = await request(`/storage/v1/object/authenticated/${objectPath}`, { token });
        if (response.ok) return response.bytes;
        const status = storageStatus(response);
        if (status === 404) return null;
        setupFailure('inaccessible', `reading ${objectPath} answered ${status}`);
    };

    const fixture = await buildFixturePdf();
    const before = await snapshot();
    checkIdentity(before);
    const existing = await readObject();

    if (mode === 'verify') {
        if (!existing) setupFailure('missing', `${objectPath} does not exist`);
        let pdf;
        try {
            pdf = await PDFDocument.load(existing, { updateMetadata: false });
        } catch (error) {
            setupFailure('corrupt', `${objectPath} is not a readable PDF: ${error.message}`);
        }
        const damage = damagedStream(pdf);
        if (damage) setupFailure('corrupt', `${objectPath} has a damaged stream: ${damage}`);
        const pageCount = pdf.getPageCount();
        if (pageCount !== FIXTURE.pageCount) {
            setupFailure('wrong_page_count', `${objectPath} has ${pageCount} pages, not ${FIXTURE.pageCount}`);
        }
        if (!existing.equals(fixture)) refuse('unrelated_existing_object', `${objectPath} is not the QA fixture`);
        return { status: 'verified', writes };
    }

    const settle = (bytes) => {
        if (!bytes) return null;
        if (!bytes.equals(fixture)) refuse('unrelated_existing_object', `${objectPath} holds other bytes; left as is`);
        return { status: 'already_prepared', writes };
    };

    const prepared = settle(existing);
    if (prepared) return prepared;

    const upload = await request(`/storage/v1/object/${objectPath}`, {
        method: 'POST',
        token,
        headers: { 'Content-Type': 'application/pdf', 'x-upsert': 'false' },
        body: fixture,
    });
    if (!upload.ok) {
        const status = storageStatus(upload);
        if (status === 409) {
            const raced = settle(await readObject());
            if (raced) return raced;
        }
        setupFailure('upload_failed', `uploading ${objectPath} answered ${status}`);
    }
    writes = 1;

    const stored = await readObject();
    if (!stored?.equals(fixture)) setupFailure('state_changed', `${objectPath} does not read back as the fixture`);
    const after = await snapshot();
    if (JSON.stringify(after) !== JSON.stringify(before)) {
        setupFailure('state_changed', 'the document, membership or score count changed during the upload');
    }
    return { status: 'provisioned', writes };
};

const main = async () => {
    const args = process.argv.slice(2);
    const mode = args[0] === '--verify' ? 'verify' : 'prepare';
    let result;
    try {
        if (args.length > 1 || (args.length === 1 && args[0] !== '--verify')) {
            refuse('usage', 'usage: prepare-seeded-score.mjs [--verify]');
        }
        for (const name of ['CLEFFY_LOCAL_SUPABASE_URL', 'CLEFFY_LOCAL_ANON_KEY']) {
            if (!process.env[name]) refuse('usage', `${name} is not set`);
        }
        result = await run(mode, process.env);
    } catch (error) {
        if (!(error instanceof Outcome)) throw error;
        result = { status: error.status, code: error.code, writes, detail: error.message };
        process.exitCode = EXIT[error.status];
    }
    console.log(JSON.stringify({ mode, ...result }));
};

await main();
