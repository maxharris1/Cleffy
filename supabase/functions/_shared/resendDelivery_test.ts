import { type ResendEmail, type ResendResult, sendViaResend } from './resendDelivery.ts';

const assert = (condition: unknown, message = 'assertion failed'): void => {
    if (!condition) throw new Error(message);
};

const base = { from: 'a@cleffy.io', subject: 's' };

const fakeFetch = () => {
    const bodies: string[] = [];
    const fetch = ((_url: string | URL | Request, init?: RequestInit) => {
        bodies.push(String(init?.body));
        return Promise.resolve(
            new Response(JSON.stringify({ id: 'email_1' }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
            }),
        );
    }) as typeof globalThis.fetch;
    return { fetch, bodies };
};

const send = async (email: ResendEmail, allowedDomains: string | null = 'resend.dev') => {
    const previous = Deno.env.get('RESEND_ALLOWED_DOMAINS');
    if (allowedDomains === null) {
        Deno.env.delete('RESEND_ALLOWED_DOMAINS');
    } else {
        Deno.env.set('RESEND_ALLOWED_DOMAINS', allowedDomains);
    }
    try {
        const { fetch, bodies } = fakeFetch();
        const result = await sendViaResend({ apiKey: 're_test', idempotencyKey: 'test-outbox-1', email, fetch });
        return { result, bodies };
    } finally {
        if (previous === undefined) {
            Deno.env.delete('RESEND_ALLOWED_DOMAINS');
        } else {
            Deno.env.set('RESEND_ALLOWED_DOMAINS', previous);
        }
    }
};

const assertSent = (result: ResendResult, bodies: string[], label: string) => {
    assert(result.outcome === 'sent', `${label}: expected sent, got ${JSON.stringify(result)}`);
    assert(bodies.length === 1, `${label}: expected one fetch, got ${bodies.length}`);
};

const assertRecipientNotAllowed = (result: ResendResult, bodies: string[], label: string) => {
    assert(
        result.outcome === 'rejected' && result.reason === 'recipient_not_allowed' && result.status === null,
        `${label}: expected recipient_not_allowed, got ${JSON.stringify(result)}`,
    );
    assert(bodies.length === 0, `${label}: expected no fetch, got ${bodies.length}`);
};

Deno.test('valid resend.dev sends go out under the allowlist', async () => {
    const emails: Array<[string, ResendEmail]> = [
        ['delivered', { ...base, to: ['delivered@resend.dev'] }],
        ['plus tag', { ...base, to: ['delivered+qa@resend.dev'] }],
        ['display name', { ...base, to: ['QA <bounced@resend.dev>'] }],
        [
            'string cc and bcc',
            { ...base, to: ['delivered@resend.dev'], cc: 'complained@resend.dev', bcc: 'suppressed@resend.dev' },
        ],
        ['harmless header', { ...base, to: ['delivered@resend.dev'], headers: { 'X-Entity-Ref-ID': 'abc' } }],
    ];
    for (const [label, email] of emails) {
        const { result, bodies } = await send(email);
        assertSent(result, bodies, label);
    }
});

Deno.test('toJSON spoofing is judged on the serialized payload', async () => {
    const { result, bodies } = await send({
        ...base,
        to: ['delivered@resend.dev'],
        toJSON: () => ({ ...base, to: ['victim@example.org'] }),
    });
    assertRecipientNotAllowed(result, bodies, 'toJSON to victim');
});

Deno.test('a toJSON that serializes an allowed payload sends exactly that payload', async () => {
    const serialized = { ...base, to: ['delivered+x@resend.dev'] };
    const { result, bodies } = await send({ ...base, to: ['delivered@resend.dev'], toJSON: () => serialized });
    assertSent(result, bodies, 'toJSON allowed');
    assert(bodies[0] === JSON.stringify(serialized), `posted body: ${bodies[0]}`);
});

Deno.test('recipient-like headers are rejected while the allowlist is active', async () => {
    const victim = 'victim@example.org';
    const headerSets: Array<Record<string, string>> = [
        { Bcc: victim },
        { bcc: victim },
        { To: victim },
        { CC: victim },
        { ' cc ': victim },
        { 'X-Entity-Ref-ID': 'ok', Bcc: victim },
    ];
    for (const headers of headerSets) {
        const { result, bodies } = await send({ ...base, to: ['delivered@resend.dev'], headers });
        assertRecipientNotAllowed(result, bodies, JSON.stringify(headers));
    }
    const viaToJSON = await send({
        ...base,
        to: ['delivered@resend.dev'],
        toJSON: () => ({ ...base, to: ['delivered@resend.dev'], headers: { Bcc: victim } }),
    });
    assertRecipientNotAllowed(viaToJSON.result, viaToJSON.bodies, 'headers from toJSON');
});

Deno.test('recipient headers pass when the allowlist is not set', async () => {
    const { result, bodies } = await send(
        { ...base, to: ['someone@example.org'], headers: { Bcc: 'other@example.org' } },
        null,
    );
    assertSent(result, bodies, 'allowlist unset');
});
