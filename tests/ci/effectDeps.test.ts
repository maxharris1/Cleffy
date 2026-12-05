// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import { expect, it } from 'vitest';

const ROOT = process.cwd();
const RULE = 'react-hooks/exhaustive-deps';

const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const path = join(dir, entry.name);
        return entry.isDirectory() ? walk(path) : [path];
    });

/** Rules named by one ESLint disable directive, or none when the directive names no rules. */
const ruleList = (line: string, from: number): string[] => {
    const rest = line.slice(from);
    const end = rest.search(/\s--|\*\//);
    const list = (end >= 0 ? rest.slice(0, end) : rest).trim();
    return list
        ? list
              .split(',')
              .map((rule) => rule.trim())
              .filter(Boolean)
        : [];
};

const disablesExhaustiveDeps = (line: string): boolean => {
    const directive = /(?:\/\/|\/\*)\s*eslint-disable(?:-next-line|-line)?\b/g;
    for (const match of line.matchAll(directive)) {
        const rules = ruleList(line, (match.index ?? 0) + match[0].length);
        if (rules.length === 0 || rules.includes(RULE)) return true;
    }
    return false;
};

const hits = (): string[] =>
    walk(resolve(ROOT, 'src'))
        .filter((file) => /\.tsx?$/.test(file))
        .flatMap((file) =>
            readFileSync(file, 'utf8')
                .split('\n')
                .flatMap((line, index) =>
                    disablesExhaustiveDeps(line) ? [`${relative(ROOT, file)}:${index + 1}`] : [],
                ),
        );

it('reads effect values through useEffectEvent instead of disabling exhaustive-deps', () => {
    expect(disablesExhaustiveDeps('// eslint-disable-next-line react-hooks/exhaustive-deps')).toBe(true);
    expect(disablesExhaustiveDeps('/* eslint-disable react-hooks/exhaustive-deps */')).toBe(true);
    expect(disablesExhaustiveDeps('// eslint-disable-next-line')).toBe(true);
    expect(
        disablesExhaustiveDeps('/* eslint-disable @typescript-eslint/no-explicit-any, react-hooks/exhaustive-deps */'),
    ).toBe(true);
    expect(
        disablesExhaustiveDeps('// eslint-disable-next-line no-console, react-hooks/exhaustive-deps -- keep the log'),
    ).toBe(true);
    expect(
        disablesExhaustiveDeps(
            '// eslint-disable-next-line no-console -- Logs an example of eslint-disable react-hooks/exhaustive-deps for the linter docs.',
        ),
    ).toBe(false);
    expect(
        hits(),
        'Do not disable react-hooks/exhaustive-deps. Read values that must not re-run the effect through useEffectEvent, and list only the values that should re-run.',
    ).toEqual([]);
});
