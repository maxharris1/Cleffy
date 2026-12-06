import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { posix } from 'node:path';

import { expect, it } from 'vitest';

it('resolves local links and documentation paths in shipped docs and configuration comments', () => {
    const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0');
    const config = /(?:\.(?:example|sh|toml|ya?ml|conf)|(?:^|\/)(?:Dockerfile|\.\w+ignore))$/;
    const markdownPath = /(?<![\w./:~-])(?:[\w.-]+\/)*[\w.-]+\.md\b/gi;

    for (const source of files) {
        const markdown = /\.md$/i.test(source);
        if (!markdown && !config.test(source)) continue;

        const directory = posix.dirname(source);
        const lines = readFileSync(source, 'utf8').split('\n');
        for (const [index, line] of lines.entries()) {
            const prose = markdown ? line : line.match(/(?:^|\s)#\s*(.*)/)?.[1];
            if (!prose) continue;

            const mentions = prose.replace(/\]\(([^\s)]+)\)/g, (_, destination: string) => {
                const [target] = destination.split(/[?#]/);
                if (target && !/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(target)) {
                    const path = target.startsWith('/') ? target.slice(1) : posix.join(directory, decodeURI(target));
                    expect.soft(existsSync(path), `${source}:${index + 1} links to ${target}`).toBe(true);
                }
                return '';
            });

            for (const [target] of mentions.matchAll(markdownPath)) {
                const found = existsSync(posix.join(directory, target)) || existsSync(target);
                expect.soft(found, `${source}:${index + 1} mentions ${target}`).toBe(true);
            }
        }
    }
});
