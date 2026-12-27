// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import ts from 'typescript';
import { expect, it } from 'vitest';

const ROOT = process.cwd();
const HELPER_MODULE = '@/lib/readAllRows';
const BOUNDS = new Set(['range', 'limit', 'single', 'maybeSingle']);
const WRITES = new Set(['insert', 'upsert', 'update', 'delete']);

/** Key: file, function, then the query without its select. Value: what keeps the read under 1,000 rows. */
const ALLOWLIST: Record<string, string> = {
    "src/features/library/documentsService.ts fetchDocumentsByIds from('documents').in('id', batch)":
        'documentIdBatches passes at most 100 primary keys.',
    "src/features/roster/rosterService.ts documentSummaries from('documents').in('id', ids)":
        'documentIdBatches passes at most 100 primary keys.',
    "src/features/roster/rosterService.ts documentThumbRevs from('documents').in('id', ids)":
        'documentIdBatches passes at most 100 primary keys.',
    "src/features/roster/copyIndex.ts readCopyRows from('documents').in('id', ids)":
        'documentIdBatches passes at most 100 primary keys.',
    "src/features/student/studentApi.ts fetchMyAssignments from('documents').in('id', ids)":
        'documentIdBatches passes at most 100 primary keys.',
    "src/features/notes/notesService.ts listNoteRecipients from('managed_students').in('student_user_id', ids)":
        'documentIdBatches passes at most 100 ids, and student_user_id is unique.',
    "src/features/billing/entitlementsService.ts loadUsage from('usage_counters').eq('month', key)":
        'One row per usage metric for the caller in one month.',
    "src/features/share/shareService.ts listShareLinks from('share_links').eq('document_id', docId).is('revoked_at', null).order('created_at', { ascending: false })":
        'Links on one score, each made by hand by its owner.',
    "src/features/share/shareService.ts listPendingInvites from('document_invites').eq('document_id', docId).is('accepted_at', null).is('revoked_at', null).gt('expires_at', now.toISOString()).order('created_at', { ascending: true })":
        'Invites on one score, each typed by its owner (30 an hour at most) and gone after 14 days.',
    "src/sync/syncEngine.ts fetchMany from('annotations').eq('document_id', docId).in('id', ids)":
        'Primary keys of marks from one sync batch: 40 pushed, 100 reconciled or 500 pulled.',
};

const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const path = join(dir, entry.name);
        return entry.isDirectory() ? walk(path) : [path];
    });

type MethodCall = ts.CallExpression & { expression: ts.PropertyAccessExpression };

const isMethodCall = (node: ts.Node): node is MethodCall =>
    ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression);

const isWrapper = (node: ts.Node) =>
    ts.isParenthesizedExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node);

const isAssignment = (node: ts.Node): node is ts.BinaryExpression =>
    ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken;

const descendants = (node: ts.Node): ts.Node[] => {
    const found: ts.Node[] = [];
    const visit = (child: ts.Node): void => {
        found.push(child);
        ts.forEachChild(child, visit);
    };
    ts.forEachChild(node, visit);
    return found;
};

const isExported = (declaration: ts.Node): boolean => {
    const statement = ts.isVariableDeclaration(declaration) ? declaration.parent.parent : declaration;
    return (
        ts.canHaveModifiers(statement) &&
        !!ts.getModifiers(statement)?.some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword)
    );
};

const chainOf = (end: ts.Expression): { root: ts.Expression; calls: MethodCall[] } => {
    const calls: MethodCall[] = [];
    let root = end;
    for (;;) {
        if (isMethodCall(root)) {
            calls.unshift(root);
            root = root.expression.expression;
        } else if (isWrapper(root)) {
            root = root.expression;
        } else {
            return { root, calls };
        }
    }
};

const functionName = (node: ts.Node): string | undefined => {
    if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) return node.name?.getText();
    if (!ts.isArrowFunction(node) && !ts.isFunctionExpression(node)) return undefined;
    const { parent } = node;
    return ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent) ? parent.name.getText() : undefined;
};

const keyOf = (fileName: string, select: MethodCall): string => {
    let end: ts.Expression = select;
    while (ts.isPropertyAccessExpression(end.parent) && isMethodCall(end.parent.parent)) end = end.parent.parent;
    const { root, calls } = chainOf(end);
    const query = calls
        .filter((call) => call !== select)
        .map((call) => `${call.expression.name.text}(${call.arguments.map((arg) => arg.getText()).join(', ')})`);
    if (calls[0]?.expression.name.text !== 'from') query.unshift(root.getText());

    let owner: ts.Node | undefined = select;
    while (owner && !functionName(owner)) owner = owner.parent;
    const name = owner ? functionName(owner) : '(module)';
    return `${fileName} ${name} ${query.join('.')}`.replace(/\s+/g, ' ');
};

const unpagedReads = (sources: Record<string, string>): string[] => {
    const files = new Map(
        Object.entries(sources).map(([name, source]) => [
            name,
            ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true),
        ]),
    );
    const checker = ts
        .createProgram(
            [...files.keys()],
            { noLib: true, noResolve: true, types: [], jsx: ts.JsxEmit.Preserve },
            {
                getSourceFile: (name) => files.get(name),
                fileExists: (name) => files.has(name),
                readFile: (name) => sources[name],
                writeFile: () => undefined,
                getDefaultLibFileName: () => 'lib.d.ts',
                getCurrentDirectory: () => '',
                getCanonicalFileName: (name) => name,
                useCaseSensitiveFileNames: () => true,
                getNewLine: () => '\n',
            },
        )
        .getTypeChecker();

    const symbolOf = (id: ts.Identifier): ts.Symbol | undefined => {
        if (ts.isShorthandPropertyAssignment(id.parent)) return checker.getShorthandAssignmentValueSymbol(id.parent);
        if (ts.isExportSpecifier(id.parent)) return checker.getExportSpecifierLocalTargetSymbol(id.parent);
        return checker.getSymbolAtLocation(id);
    };

    const usesOf = (name: ts.Identifier): ts.Identifier[] => {
        const symbol = symbolOf(name);
        return descendants(name.getSourceFile()).filter(
            (node): node is ts.Identifier =>
                ts.isIdentifier(node) &&
                node.text === name.text &&
                symbolOf(node) === symbol &&
                symbol?.valueDeclaration !== node.parent &&
                !(isAssignment(node.parent) && node.parent.left === node),
        );
    };

    const isHelperArgument = (node: ts.Node): boolean => {
        const call = node.parent;
        if (!ts.isCallExpression(call) || call.arguments[0] !== node || !ts.isIdentifier(call.expression)) return false;
        const declaration = symbolOf(call.expression)?.declarations?.[0];
        return (
            !!declaration &&
            ts.isImportSpecifier(declaration) &&
            (declaration.propertyName ?? declaration.name).text === 'readAllRows' &&
            (declaration.parent.parent.parent.moduleSpecifier as ts.StringLiteral).text === HELPER_MODULE
        );
    };

    const isWrite = (query: ts.Expression): boolean => {
        const { root, calls } = chainOf(query);
        if (calls.some((call) => WRITES.has(call.expression.name.text))) return true;
        const declaration = ts.isIdentifier(root) ? symbolOf(root)?.valueDeclaration : undefined;
        return (
            !!declaration &&
            ts.isVariableDeclaration(declaration) &&
            !!declaration.initializer &&
            isWrite(declaration.initializer)
        );
    };

    const isUnconditionallyBoundedBefore = (use: ts.Identifier, query: ts.Expression): boolean =>
        descendants(use.getSourceFile()).some((node) => {
            if (!isAssignment(node) || !ts.isExpressionStatement(node.parent) || !ts.isIdentifier(node.left)) {
                return false;
            }
            const { root, calls } = chainOf(node.right);
            const block = node.parent.parent;
            return (
                node.pos >= query.end &&
                node.end <= use.pos &&
                (ts.isBlock(block) || ts.isSourceFile(block)) &&
                use.end <= block.end &&
                symbolOf(node.left) === symbolOf(use) &&
                ts.isIdentifier(root) &&
                symbolOf(root) === symbolOf(use) &&
                calls.some((call) => BOUNDS.has(call.expression.name.text))
            );
        });

    const isVariableBounded = (name: ts.Identifier, query: ts.Expression, seen: Set<ts.Symbol>): boolean => {
        const symbol = symbolOf(name);
        if (!symbol) return false;
        if (seen.has(symbol)) return true;
        if (symbol.valueDeclaration && isExported(symbol.valueDeclaration)) return false;
        const next = new Set(seen).add(symbol);
        return usesOf(name).every((use) => isUnconditionallyBoundedBefore(use, query) || isBounded(use, next));
    };

    const isBuilderBounded = (builder: ts.SignatureDeclaration, seen: Set<ts.Symbol>): boolean => {
        if (ts.getModifiers(builder as ts.ArrowFunction)?.some(({ kind }) => kind === ts.SyntaxKind.AsyncKeyword)) {
            return false;
        }
        if (isHelperArgument(builder)) return true;
        const declaration = ts.isFunctionDeclaration(builder) ? builder : builder.parent;
        if (!ts.isFunctionDeclaration(declaration) && !ts.isVariableDeclaration(declaration)) return false;
        if (!declaration.name || !ts.isIdentifier(declaration.name) || isExported(declaration)) return false;
        return usesOf(declaration.name).every(
            (use) =>
                isHelperArgument(use) ||
                (ts.isCallExpression(use.parent) && use.parent.expression === use && isBounded(use.parent, seen)),
        );
    };

    const isBounded = (query: ts.Expression, seen: Set<ts.Symbol>): boolean => {
        const { parent } = query;
        if (ts.isPropertyAccessExpression(parent) && isMethodCall(parent.parent)) {
            return BOUNDS.has(parent.name.text) || isBounded(parent.parent, seen);
        }
        if (isWrapper(parent) || (ts.isConditionalExpression(parent) && parent.condition !== query)) {
            return isBounded(parent, seen);
        }
        if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
            return isVariableBounded(parent.name, query, seen);
        }
        if (isAssignment(parent) && ts.isIdentifier(parent.left)) return isVariableBounded(parent.left, query, seen);
        if (ts.isReturnStatement(parent) || ts.isArrowFunction(parent)) {
            const builder = ts.findAncestor(parent, ts.isFunctionLike);
            return !!builder && isBuilderBounded(builder, seen);
        }
        return false;
    };

    const isHeadOnly = (select: MethodCall): boolean => {
        const options = select.arguments[1];
        if (!options || !ts.isObjectLiteralExpression(options)) return false;
        // The last property wins, and a spread or computed key may set `head`.
        const last = options.properties.findLast(
            ({ name }) => !name || ts.isComputedPropertyName(name) || name.text === 'head',
        );
        return (
            !!last &&
            ts.isPropertyAssignment(last) &&
            !ts.isComputedPropertyName(last.name) &&
            last.initializer.kind === ts.SyntaxKind.TrueKeyword
        );
    };

    return [...files].flatMap(([name, file]) =>
        descendants(file)
            .filter(isMethodCall)
            .filter(
                (call) =>
                    call.expression.name.text === 'select' &&
                    // A discarded result is `input.select()`: a query that nothing awaits is never sent.
                    !ts.isExpressionStatement(call.parent) &&
                    !isWrite(call) &&
                    !isHeadOnly(call) &&
                    !isBounded(call, new Set()),
            )
            .map((call) => keyOf(name, call)),
    );
};

const compare = (reads: string[], allowlist: Record<string, string>) => ({
    unlisted: reads.filter((read) => !(read in allowlist)),
    stale: Object.keys(allowlist).filter((key) => !reads.includes(key)),
});

const IMPORT = `import { readAllRows } from '${HELPER_MODULE}';\n`;
const probe = (body: string) => unpagedReads({ 'probe.ts': `${IMPORT}async function probe(sb, x) {\n${body}\n}` });

it.each([
    ['a plain read', `const { data } = await sb.from('t').select('*').eq('a', x);`],
    ['a read of every column by default', `const { data } = await sb.from('t').select();`],
    ['a query built in steps', `let q = sb.from('t').select('*'); if (x) q = q.eq('a', x); await q.order('id');`],
    ['a query split at the table', `const t = sb.from('t'); const q = t.select('*'); await q;`],
    ['a query assigned after its declaration', `let q; q = sb.from('t').select('*'); await q;`],
    ['a limit on one branch only', `let q = sb.from('t').select('*'); if (x) { q = q.limit(5); } await q;`],
    ['a limit on one side of a ternary', `const q = sb.from('t').select('*'); await (x ? q.limit(5) : q);`],
    ['a limit on one of two uses', `const q = sb.from('t').select('*'); await q.limit(5); await q;`],
    ['a query from a local builder', `const all = () => sb.from('t').select('*'); await all().eq('a', x);`],
    ['a query handed to another function', `await Promise.all([sb.from('t').select('*')]);`],
    ['a query returned in an object', `const q = sb.from('t').select('*'); return { q };`],
    ['a count that also returns rows', `await sb.from('t').select('*', { count: 'exact' });`],
    ['a head-only default that a spread can override', `await sb.from('t').select('id', { head: true, ...x });`],
    [
        'a head-only default that a computed key can override',
        `await sb.from('t').select('id', { head: true, [x]: false });`,
    ],
    ['a computed key that may not be head', `await sb.from('t').select('id', { [x]: true });`],
    [
        'a head-only default overridden by a quoted key',
        `await sb.from('t').select('id', { head: true, 'head': false });`,
    ],
    ['an await inside the helper callback', `await readAllRows(async () => await sb.from('t').select('*'));`],
    [
        'a local function named like the helper',
        `const readAllRows = (f) => f(); await readAllRows(() => sb.from('t').select('*'));`,
    ],
])('flags %s', (_, body) => {
    expect(probe(body)).toHaveLength(1);
});

it('flags a builder that other files can call', () => {
    expect(unpagedReads({ 'probe.ts': `export const all = (sb) => sb.from('t').select('*').order('id');` })).toEqual([
        "probe.ts all from('t').order('id')",
    ]);
});

it.each([
    ['range', `await sb.from('t').select('*').order('id').range(0, 9);`],
    ['limit', `await sb.from('t').select('*').limit(5);`],
    ['single', `await sb.from('t').select('*').eq('id', x).single();`],
    ['maybeSingle', `await sb.from('t').select('*').eq('id', x).maybeSingle();`],
    ['a head-only count', `await sb.from('t').select('id', { count: 'exact', head: true }).eq('a', x);`],
    ['a head-only count set after a spread', `await sb.from('t').select('id', { ...x, head: true, count: 'exact' });`],
    ['the helper', `await readAllRows(() => sb.from('t').select('*').order('id'));`],
    [
        'the helper around a query built in steps',
        `await readAllRows(() => { let q = sb.from('t').select('*'); if (x) { q = q.eq('a', x); } return q.order('id'); });`,
    ],
    [
        'the helper given a named builder',
        `const all = () => sb.from('t').select('*').order('id'); await readAllRows(all);`,
    ],
    [
        'steps that end in a limit',
        `let q = sb.from('t').select('*'); if (x) { q = q.eq('a', x); } await q.order('id').limit(5);`,
    ],
    ['steps that always set a limit', `let q = sb.from('t').select('*'); q = q.limit(5); await q;`],
    ['rows returned by a write', `await sb.from('t').update({ a: 1 }).eq('id', x).select('id');`],
    ['rows returned by a write in steps', `const w = sb.from('t').insert(x); await w.select();`],
    ['selecting the text of an input', `x.select();`],
])('accepts %s', (_, body) => {
    expect(probe(body)).toEqual([]);
});

it('reports unlisted reads and stale allowlist entries', () => {
    const reads = probe(`await sb.from('t').select('*').in('id', x);`);
    const key = "probe.ts probe from('t').in('id', x)";

    expect(compare(reads, {})).toEqual({ unlisted: [key], stale: [] });
    expect(compare(reads, { [key]: 'bounded' })).toEqual({ unlisted: [], stale: [] });
    expect(compare([], { [key]: 'bounded' })).toEqual({ unlisted: [], stale: [key] });
});

it('pages every Supabase read in src that is not safely bounded', () => {
    const sources = Object.fromEntries(
        walk(resolve(ROOT, 'src'))
            .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
            .map((file) => [relative(ROOT, file), readFileSync(file, 'utf8')] as const)
            .filter(([, source]) => /\bselect\b/.test(source)),
    );
    const { unlisted, stale } = compare(unpagedReads(sources), ALLOWLIST);

    expect(
        unlisted,
        'Supabase cuts a response at 1,000 rows without an error. Read the list with readAllRows (src/lib/readAllRows.ts) over a unique order, or add the read to ALLOWLIST with what bounds it.',
    ).toEqual([]);
    expect(stale, 'These ALLOWLIST entries match no unpaged read. Remove or update them.').toEqual([]);
}, 20_000);
