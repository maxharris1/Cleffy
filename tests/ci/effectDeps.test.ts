// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import { expect, it } from 'vitest';

const ROOT = process.cwd();

const DISABLE = /eslint-disable(?:-next-line|-line)?\s+react-hooks\/exhaustive-deps/;

const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const path = join(dir, entry.name);
        return entry.isDirectory() ? walk(path) : [path];
    });

const hits = (): string[] =>
    walk(resolve(ROOT, 'src'))
        .filter((file) => /\.tsx?$/.test(file))
        .flatMap((file) =>
            readFileSync(file, 'utf8')
                .split('\n')
                .flatMap((line, index) => (DISABLE.test(line) ? [`${relative(ROOT, file)}:${index + 1}`] : [])),
        );

it('reads effect values through useEffectEvent instead of disabling exhaustive-deps', () => {
    expect(DISABLE.test('// eslint-disable-next-line react-hooks/exhaustive-deps')).toBe(true);
    expect(DISABLE.test('/* eslint-disable react-hooks/exhaustive-deps */')).toBe(true);
    expect(
        hits(),
        'Do not disable react-hooks/exhaustive-deps. Read values that must not re-run the effect through useEffectEvent, and list only the values that should re-run.',
    ).toEqual([]);
});
