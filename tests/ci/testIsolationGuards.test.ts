// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import ts from 'typescript';
import { expect, it } from 'vitest';

const ROOT = process.cwd();

const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const path = join(dir, entry.name);
        return entry.isDirectory() ? walk(path) : [path];
    });

const testFiles = [...walk(resolve(ROOT, 'src')), ...walk(resolve(ROOT, 'tests'))].filter((file) =>
    /\.test\.tsx?$/.test(file),
);

const cleanupMethods = new Map([
    ['useFakeTimers', 'useRealTimers'],
    ['stubGlobal', 'unstubAllGlobals'],
    ['stubEnv', 'unstubAllEnvs'],
]);

const missingCleanup = (file: string): string[] => {
    const source = readFileSync(file, 'utf8');
    if (!/\b(useFakeTimers|stubGlobal|stubEnv)\b/.test(source)) return [];

    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
    const called = new Set<string>();
    const required = new Set<string>();

    const visit = (node: ts.Node, insideFunction: boolean) => {
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
            const receiver = node.expression.expression;
            if (ts.isIdentifier(receiver) && receiver.text === 'vi') {
                const method = node.expression.name.text;
                called.add(method);
                const cleanup = cleanupMethods.get(method);
                if (cleanup && (insideFunction || method === 'useFakeTimers')) required.add(cleanup);
            }
        }
        const nested = insideFunction || ts.isFunctionLike(node);
        ts.forEachChild(node, (child) => visit(child, nested));
    };

    visit(tree, false);
    return [...required]
        .filter((method) => !called.has(method))
        .map((method) => `${relative(ROOT, file)} needs vi.${method}()`);
};

it('requires cleanup calls in files that use fake timers or stub globals and env inside functions', () => {
    expect(testFiles.flatMap(missingCleanup)).toEqual([]);
});
