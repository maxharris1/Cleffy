import { parseLimitResponse, type LimitReachedError } from '@/features/billing/limitErrors';
import { getSupabase, requireSupabaseConfig } from '@/lib/supabase';

/**
 * Calls into the billing Edge Functions.
 *
 * These use raw fetch rather than `functions.invoke` for the same reason
 * imslpApi.importImslpPdfToStorage does: invoke collapses any non-2xx into a
 * FunctionsHttpError and throws the parsed body away, and the whole point of the
 * 402 responses is that the client can read and render them.
 */

const errorFromJsonBody = async (res: Response): Promise<{ message: string; code: string | null }> => {
    try {
        const body = (await res.json()) as { error?: unknown; message?: unknown; code?: unknown };
        const message =
            (typeof body.message === 'string' && body.message) ||
            (typeof body.error === 'string' && body.error) ||
            `Request failed (${res.status})`;
        const code = typeof body.code === 'string' && body.code ? body.code : null;
        return { message, code };
    } catch {
        return { message: `Request failed (${res.status})`, code: null };
    }
};

export const callEdgeFunction = async (name: string, payload: unknown): Promise<Response> => {
    const supabase = getSupabase();
    const { data: sessionData } = await supabase.auth.getSession();
    const accessToken = sessionData.session?.access_token;
    if (!accessToken) {
        throw new Error('Not signed in');
    }

    const { url: projectUrl, anonKey } = requireSupabaseConfig();
    return fetch(`${projectUrl}/functions/v1/${name}`, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${accessToken}`,
            apikey: anonKey,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
    });
};

/** Reads a 402 out of any metered endpoint's response, or null if it is not one. */
export const limitErrorFrom = async (response: Response): Promise<LimitReachedError | null> =>
    parseLimitResponse(response);

const urlFrom = async (response: Response): Promise<string> => {
    const body = (await response.json()) as { url?: string };
    if (!body.url) {
        throw new Error('Stripe did not return a URL');
    }
    return body.url;
};

/**
 * The auto-renewal consent the buyer ticked: the exact sentence, and the
 * country that set the currency. stripe-checkout rebuilds the sentence itself
 * and refuses a checkout whose wording differs (supabase/functions/_shared/checkoutFlow.ts).
 */
export interface CheckoutConsent {
    accepted: true;
    country: string;
    text: string;
    trial?: true;
    trialEndsOn?: string;
    timeZone?: string;
    /** A free-access holder's grant end, as the buyer's local date: the first charge falls on it. */
    firstChargeOn?: string;
}

export class CheckoutError extends Error {
    constructor(
        message: string,
        public readonly code: string | null,
    ) {
        super(message);
        this.name = 'CheckoutError';
    }
}

/** Starts Checkout for a price and returns the hosted URL to send the teacher to. */
export const createCheckoutSession = async (priceId: string, consent: CheckoutConsent): Promise<string> => {
    const response = await callEdgeFunction('stripe-checkout', { priceId, consent });
    if (!response.ok) {
        const { message, code } = await errorFromJsonBody(response);
        throw new CheckoutError(message, code);
    }
    return urlFrom(response);
};

export class NoBillingAccountError extends Error {
    constructor() {
        super('You have not subscribed yet, so there is nothing to manage.');
        this.name = 'NoBillingAccountError';
    }
}

/** Opens the Customer Portal, where plan changes and cancellation happen. */
export const createPortalSession = async (): Promise<string> => {
    const response = await callEdgeFunction('stripe-portal', {});
    if (response.status === 404) {
        throw new NoBillingAccountError();
    }
    if (!response.ok) {
        throw new Error((await errorFromJsonBody(response)).message);
    }
    return urlFrom(response);
};

/** Stripe's hosted pages are full-page redirects, not embeds. */
export const redirectTo = (url: string): void => {
    window.location.assign(url);
};
