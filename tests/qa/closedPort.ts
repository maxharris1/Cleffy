import { randomInt } from 'node:crypto';
import { createServer } from 'node:net';

/**
 * A loopback port nothing listens on. It sits below the range systems hand out for
 * `listen(0)`, so a parallel test cannot be given it before the caller uses it.
 */
export const getClosedPort = async (): Promise<number> => {
    for (let attempt = 0; attempt < 50; attempt++) {
        const port = randomInt(20_000, 32_000);
        const probe = createServer();
        const free = await new Promise<boolean>((resolve) => {
            probe.once('error', () => resolve(false));
            probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
        });
        if (free) {
            return port;
        }
    }
    throw new Error('No free port between 20000 and 32000');
};
