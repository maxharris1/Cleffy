/**
 * Vitest copies every `VITE_*` setting of the shell and of `.env.local` into
 * `import.meta.env`. A hosted QA container sets real ones (a Turnstile site
 * key, Stripe test prices) that change what components render, so tests start
 * with none. A test that needs one sets it with `vi.stubEnv`.
 */
for (const env of [process.env, import.meta.env as Record<string, unknown>]) {
    for (const name of Object.keys(env)) {
        if (name.startsWith('VITE_')) Reflect.deleteProperty(env, name);
    }
}
