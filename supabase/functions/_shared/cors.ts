/** CORS headers for browser calls from the app origin. */
export const corsHeaders: Record<string, string> = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-imslp-sync-secret',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Expose-Headers': 'Server-Timing',
};

export const jsonResponse = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), {
        status,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });

// Cache the browser's method/header permission only. Every POST still
// passes through the gateway, caller checks, and the original rate limits.
export const optionsResponse = (maxAgeSeconds?: number): Response =>
    new Response('ok', {
        headers: maxAgeSeconds ? { ...corsHeaders, 'Access-Control-Max-Age': String(maxAgeSeconds) } : corsHeaders,
    });
