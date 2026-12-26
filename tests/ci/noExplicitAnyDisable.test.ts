// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import ts from 'typescript';
import { expect, it } from 'vitest';

const ROOT = process.cwd();
const RULE = '@typescript-eslint/no-explicit-any';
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

it('does not suppress @typescript-eslint/no-explicit-any', () => {
    const hits = walk(resolve(ROOT, 'src'))
        .filter((file) => /\.tsx?$/.test(file))
        .flatMap((file) =>
            disablingLines(file, readFileSync(file, 'utf8')).map((line) => `${relative(ROOT, file)}:${line}`),
        );
    expect(
        hits,
        'Do not disable @typescript-eslint/no-explicit-any. Replace `any` with a real type, as in usePagedList: type the fetcher as `Promise<Page<Row, Cursor> & Extra>` instead of `Page<any, any>`.',
    ).toEqual([]);
}, 20_000);
