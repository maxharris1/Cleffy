// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import ts from 'typescript';
import { expect, it } from 'vitest';

const ROOT = process.cwd();
const RULE = 'react-hooks/exhaustive-deps';
const DIRECTIVE = /^eslint-disable(?:-next-line|-line)?(?:\s|$)/;
const JUSTIFICATION = /\s-{2,}\s[\s\S]*/;
const BLOCK_ONLY = /^eslint-disable(?:\s|$)/;
const QUOTED = /^(['"]?)([\s\S]*)\1$/;

const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const path = join(dir, entry.name);
        return entry.isDirectory() ? walk(path) : [path];
    });

const comments = (file: ts.SourceFile): ts.CommentRange[] => {
    const seen = new Map<number, ts.CommentRange>();
    const visit = (node: ts.Node): void => {
        const children = node.getChildren(file);
        if (children.length === 0 && node.kind !== ts.SyntaxKind.JsxText) {
            const ranges = [
                ...(ts.getLeadingCommentRanges(file.text, node.pos) ?? []),
                ...(ts.getTrailingCommentRanges(file.text, node.end) ?? []),
            ];
            for (const range of ranges) seen.set(range.pos, range);
        }
        children.forEach(visit);
    };
    visit(file);
    return [...seen.values()];
};

const disablesRule = (comment: string): boolean => {
    const isLine = comment.startsWith('//');
    const body = isLine ? comment.slice(2) : comment.slice(2, -2);
    const value = body.replace(JUSTIFICATION, '').trim();
    if (!DIRECTIVE.test(value) || (isLine && BLOCK_ONLY.test(value))) return false;
    const rules = value
        .replace(/^\S+/, '')
        .split(',')
        .map((rule) => rule.trim().replace(QUOTED, '$2'))
        .filter(Boolean);
    return rules.length === 0 || rules.includes(RULE);
};

const disablingLines = (name: string, source: string): number[] => {
    const file = ts.createSourceFile(
        name,
        source,
        ts.ScriptTarget.Latest,
        true,
        name.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    return comments(file)
        .filter((range) => disablesRule(source.slice(range.pos, range.end)))
        .map((range) => file.getLineAndCharacterOfPosition(range.pos).line + 1)
        .sort((a, b) => a - b);
};

const hits = (): string[] =>
    walk(resolve(ROOT, 'src'))
        .filter((file) => /\.tsx?$/.test(file))
        .flatMap((file) =>
            disablingLines(file, readFileSync(file, 'utf8')).map((line) => `${relative(ROOT, file)}:${line}`),
        );

it('recognizes every ESLint directive that disables exhaustive-deps', () => {
    const lines = (source: string) => disablingLines('probe.tsx', source);

    expect(lines('// eslint-disable-next-line react-hooks/exhaustive-deps\nuseEffect(f, []);')).toEqual([1]);
    expect(lines('useEffect(f, []); // eslint-disable-line react-hooks/exhaustive-deps')).toEqual([1]);
    expect(lines('/* eslint-disable react-hooks/exhaustive-deps */')).toEqual([1]);
    expect(lines('// eslint-disable-next-line\nuseEffect(f, []);')).toEqual([1]);
    expect(lines('/* eslint-disable */')).toEqual([1]);
    expect(
        lines(
            "import { useEffect } from 'react';\nexport function useProbe(value: string) {\n    // eslint-disable-next-line -- Only run on mount\n    useEffect(() => { document.title = value; }, []);\n}\n",
        ),
    ).toEqual([3]);
    expect(lines('/* eslint-disable -- every rule, including exhaustive-deps */\nexport {};')).toEqual([1]);
    expect(
        lines('/* eslint-disable @typescript-eslint/no-explicit-any, react-hooks/exhaustive-deps */\nexport {};'),
    ).toEqual([1]);
    expect(lines('// eslint-disable-next-line no-console,react-hooks/exhaustive-deps -- keep the log')).toEqual([1]);
    expect(lines('// eslint-disable-next-line react-hooks/exhaustive-deps --- Only run on mount')).toEqual([1]);
    expect(lines('// eslint-disable-next-line ---- Only run on mount')).toEqual([1]);
    expect(lines('// eslint-disable-next-line\t--\tOnly run on mount')).toEqual([1]);
    expect(lines('// eslint-disable-next-line "react-hooks/exhaustive-deps"')).toEqual([1]);
    expect(lines("/* eslint-disable no-console, 'react-hooks/exhaustive-deps' -- keep the log */")).toEqual([1]);
    expect(lines('const a = 1;\n/*\n  eslint-disable react-hooks/exhaustive-deps\n*/\nexport {};')).toEqual([2]);
    expect(lines('const a = 1;\n/* eslint-disable\n   react-hooks/exhaustive-deps */')).toEqual([2]);
    expect(
        lines(
            'export const C = () => (\n  <div>\n    {/* eslint-disable-line react-hooks/exhaustive-deps */}\n  </div>\n);',
        ),
    ).toEqual([3]);
});

it('ignores directives that leave exhaustive-deps on', () => {
    const lines = (source: string) => disablingLines('probe.tsx', source);

    expect(
        lines(
            "// eslint-disable-next-line no-console -- Logs an example of eslint-disable react-hooks/exhaustive-deps for the linter docs.\nconsole.log('example');",
        ),
    ).toEqual([]);
    expect(lines('// eslint-disable-next-line no-console --- see "react-hooks/exhaustive-deps" in the docs')).toEqual(
        [],
    );
    expect(lines('// eslint-disable-next-line "react-hooks/exhaustive-deps\'')).toEqual([]);
    expect(lines('// eslint-disable-next-line-foo react-hooks/exhaustive-deps')).toEqual([]);
    expect(lines('// eslint-disable react-hooks/exhaustive-deps\nexport {};')).toEqual([]);
    expect(lines('// eslint-disable\nexport {};')).toEqual([]);
    expect(lines('// eslint-disable-next-line:react-hooks/exhaustive-deps')).toEqual([]);
    expect(lines('// eslint-disable-next-line @typescript-eslint/no-explicit-any\nlet a: any;')).toEqual([]);
    expect(lines("const doc = '// eslint-disable-next-line react-hooks/exhaustive-deps';")).toEqual([]);
    expect(lines('const doc = `/* eslint-disable react-hooks/exhaustive-deps */`;')).toEqual([]);
    expect(lines('// see eslint-disable react-hooks/exhaustive-deps in the docs')).toEqual([]);
    expect(lines('/**\n * eslint-disable react-hooks/exhaustive-deps\n */\nexport {};')).toEqual([]);
    expect(lines('export const C = () => <p>// eslint-disable-next-line react-hooks/exhaustive-deps</p>;')).toEqual([]);
});

it('reads effect values through useEffectEvent instead of disabling exhaustive-deps', () => {
    expect(
        hits(),
        'Do not disable react-hooks/exhaustive-deps. Read values that must not re-run the effect through useEffectEvent, and list only the values that should re-run.',
    ).toEqual([]);
}, 20_000);
