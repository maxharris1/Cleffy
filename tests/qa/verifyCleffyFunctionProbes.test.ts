// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';

import { FUNCTION_CONTRACTS } from './featureContracts';

vi.mock('npm:@supabase/supabase-js@2', () => import('@supabase/supabase-js'));
vi.mock('npm:stripe@18', () => ({ default: class {} }));
vi.mock('npm:@anthropic-ai/sdk', () => ({ default: class {} }));

type Handler = (req: Request) => Response | Promise<Response>;

let served: Handler | undefined;
vi.stubGlobal('Deno', {
    serve: (first: unknown, second?: unknown) => {
        served = (typeof first === 'function' ? first : second) as Handler;
        return {};
    },
    env: { get: () => undefined },
});

const loadHandler = async (name: string): Promise<Handler> => {
    served = undefined;
    await import(`../../supabase/functions/${name}/index.ts`);
    if (!served) throw new Error(`${name}/index.ts did not call Deno.serve`);
    return served;
};

describe('QA Edge Function probes', () => {
    it.each(FUNCTION_CONTRACTS.filter((fn) => fn.probes.length > 0))(
        '$name answers its lane probes',
        async ({ name, probes }) => {
            const handler = await loadHandler(name);
            for (const { method, status } of probes) {
                const response = await handler(new Request(`http://127.0.0.1:54321/functions/v1/${name}`, { method }));
                const statusClass = status === '2xx' ? Math.floor(response.status / 100) * 100 : response.status;
                expect(statusClass, `${method} ${name}`).toBe(status === '2xx' ? 200 : status);
            }
        },
    );
});
