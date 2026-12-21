import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { callTopic } from '@/sync/callChannel';
import { docDbTopic, docTopic } from '@/sync/realtimeChannel';

/**
 * Drift guard for the realtime topics.
 *
 * The client subscribes to topic names it builds itself; the database
 * broadcasts to topic names its triggers build, and RLS resolves membership
 * from topic names its helper functions parse. Nothing connects the three but
 * this test. A mismatch is silent in production — peers simply stop seeing
 * each other's committed marks — so it is made loud here, against the latest
 * migration that (re)defines each function.
 *
 * Resolved from the project root, like applyMigrationsInSync.test.ts.
 */
const MIGRATIONS_DIR = 'supabase/migrations';

const latestDefinition = (fn: string): string => {
    const pattern = new RegExp(`create or replace function public\\.${fn}\\b[\\s\\S]*?\\$\\$;`, 'i');
    const files = readdirSync(resolve(process.cwd(), MIGRATIONS_DIR))
        .filter((name) => name.endsWith('.sql'))
        .sort()
        .reverse();
    for (const name of files) {
        const match = readFileSync(resolve(process.cwd(), MIGRATIONS_DIR, name), 'utf8').match(pattern);
        if (match) {
            return match[0];
        }
    }
    throw new Error(`no migration defines public.${fn}`);
};

describe('realtime topics stay in sync with the database', () => {
    it('builds the topics the policies resolve', () => {
        expect(docTopic('x')).toBe('doc:x');
        expect(docDbTopic('x')).toBe('doc-db:x');
        expect(latestDefinition('topic_document_role')).toContain("'doc:%'");
        expect(latestDefinition('db_topic_document_role')).toContain("'doc-db:%'");
    });

    it('names a rotated generation the way the database does', () => {
        // document_live_topic / document_db_topic: ':' || generation, none at 0.
        expect(docTopic('x', 2)).toBe('doc:x:2');
        expect(docDbTopic('x', 2)).toBe('doc-db:x:2');
        expect(latestDefinition('document_live_topic')).toContain("'doc:' || doc::text");
        expect(latestDefinition('document_db_topic')).toContain("'doc-db:' || doc::text");
        for (const fn of ['document_live_topic', 'document_db_topic']) {
            expect(latestDefinition(fn)).toMatch(/when public\.document_realtime_epoch \(doc\) = 0 then ''/);
            expect(latestDefinition(fn)).toMatch(/else ':' \|\| public\.document_realtime_epoch \(doc\)::text/);
        }
    });

    it.each(['broadcast_annotation_changes', 'broadcast_document_changes', 'broadcast_score_analysis_changes'])(
        '%s broadcasts on the receive-only doc-db topic',
        (fn) => {
            const body = latestDefinition(fn);
            expect(body).toMatch(/public\.document_db_topic \(/);
            // Never on the topic every editor may send on.
            expect(body).not.toMatch(/'doc:'\s*\|\|/);
            expect(body).not.toMatch(/document_live_topic/);
        },
    );
});

describe('call topics', () => {
    const uuid = '0f8fad5b-d9cb-469f-a165-70867728950e';
    const student = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
    const parser = latestDefinition('realtime_call_topic');
    const pattern = parser.match(/'(\^call:[^']*\$)'/)?.[1];

    it('anchors the whole topic with a canonical generation', () => {
        expect(pattern).toBeDefined();
        expect(pattern).toContain(':(0|[1-9][0-9]{0,8}):');
        expect(parser).toMatch(/public\.document_realtime_epoch \(v_score\)/);
    });

    it.each([0, 12, 999_999_999])('builds a topic accepted by the policy at generation %i', (epoch) => {
        const topic = callTopic(uuid, epoch, student);
        expect(topic).toBe(`call:${uuid}:${epoch}:${student}`);
        expect(new RegExp(pattern!).test(topic)).toBe(true);
    });

    it.each([-1, 1.5, NaN, Infinity, 1_000_000_000])('rejects invalid generation %s', (epoch) => {
        expect(() => callTopic(uuid, epoch, student)).toThrow(RangeError);
    });

    it.each([
        'call:x:0:y',
        `call:${uuid}:01:${student}`,
        `call:${uuid}:0:${student}:extra`,
        `call:${uuid}:0:${student}:`,
        `call:${uuid.toUpperCase()}:0:${student}`,
        `doc:${uuid}`,
        `doc:${uuid}:0:${student}`,
    ])('rejects %s', (topic) => {
        expect(new RegExp(pattern!).test(topic)).toBe(false);
    });

    it('gates both policies on the parser for authenticated callers only', () => {
        expect(latestDefinition('call_topic_allowed')).toMatch(/public\.realtime_call_topic \(topic\)/);
        const migration = readFileSync(
            resolve(process.cwd(), MIGRATIONS_DIR, '20261231120100_realtime_call_topics.sql'),
            'utf8',
        );
        const policies = migration.match(/create policy call_topic_\w+[\s\S]*?\);/g) ?? [];
        expect(
            policies.map((policy) => policy.match(/call_topic_\w+ on realtime\.messages for \w+ to \w+/)?.[0]),
        ).toEqual([
            'call_topic_receive on realtime.messages for select to authenticated',
            'call_topic_send on realtime.messages for insert to authenticated',
        ]);
        for (const policy of policies) {
            expect(policy).toContain("extension in ('broadcast', 'presence')");
            expect(policy).toContain("realtime.topic () like 'call:%'");
            expect(policy).toContain('public.call_topic_allowed (realtime.topic ())');
        }
    });
});

describe('lesson topics', () => {
    const uuid = '0f8fad5b-d9cb-469f-a165-70867728950e';
    const parser = latestDefinition('realtime_lesson_topic');
    const pattern = parser.match(/regexp_match\(\s*topic,\s*'(\^lesson:[^']*\$)'\s*\)/)?.[1];
    const statements = readdirSync(MIGRATIONS_DIR)
        .filter((file) => file.endsWith('.sql'))
        .flatMap((file) => {
            const sql = readFileSync(resolve(MIGRATIONS_DIR, file), 'utf8');
            if (!/lesson:|lesson_topic/i.test(sql)) {
                return [];
            }
            return sql.replace(/--[^\n]*/g, '').match(/\b(?:create\s+policy|grant|revoke)\s+[^;]*;/gi) ?? [];
        })
        .filter((sql) => /lesson:|lesson_topic/i.test(sql))
        .map((sql) => sql.replace(/\s+/g, ' '));

    it('parses only the roster UUID and returns null on a failed cast', () => {
        expect(pattern).toBe('^lesson:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$');
        expect(new RegExp(pattern!).test(`lesson:${uuid}`)).toBe(true);
        expect(parser).toMatch(/returns uuid language plpgsql stable security definer\s+set search_path = public/);
        expect(parser).toContain('return v_parts[1]::uuid;');
        expect(parser).toMatch(/exception when invalid_text_representation then\s+return null;/);
    });

    it.each([
        'lesson:',
        `lesson:${uuid}:x`,
        `lesson:${uuid.toUpperCase()}`,
        'lesson:not-a-uuid',
        `lesson:${uuid}x`,
        `call:${uuid}`,
    ])('rejects %s', (topic) => {
        expect(new RegExp(pattern!).test(topic)).toBe(false);
    });

    it('limits an active roster row to its teacher and a non-revoked student', () => {
        const allowed = latestDefinition('lesson_topic_allowed').replace(/\s+/g, ' ');
        expect(allowed).toContain('returns boolean language sql stable security definer set search_path = public');
        expect(allowed).toContain('from public.managed_students ms where ms.id = public.realtime_lesson_topic (topic)');
        expect(allowed).toContain(
            'ms.archived_at is null and ( ms.teacher_id = auth.uid () or (ms.student_user_id = auth.uid () and not public.student_access_revoked ()) )',
        );
    });

    it('keeps the parser private and exposes only the membership check to authenticated users', () => {
        for (const role of ['public', 'anon', 'authenticated']) {
            expect(statements).toContain(`revoke all on function public.realtime_lesson_topic (text) from ${role};`);
        }
        for (const role of ['public', 'anon']) {
            expect(statements).toContain(`revoke all on function public.lesson_topic_allowed (text) from ${role};`);
        }
        const grants = statements.filter((sql) =>
            /^grant .*\b(?:realtime_lesson_topic|lesson_topic_allowed)\b/i.test(sql),
        );
        expect(grants).toEqual(['grant execute on function public.lesson_topic_allowed (text) to authenticated;']);
    });

    it('permits authenticated broadcast and presence only through the lesson membership check', () => {
        const policies = statements.filter((sql) => /^create policy .* on realtime\.messages\b/i.test(sql));
        const condition = [
            "( realtime.messages.extension in ('broadcast', 'presence')",
            "and realtime.topic () like 'lesson:%'",
            'and public.lesson_topic_allowed (realtime.topic ()) );',
        ].join(' ');
        expect(policies).toEqual([
            `create policy lesson_topic_receive on realtime.messages for select to authenticated using ${condition}`,
            `create policy lesson_topic_send on realtime.messages for insert to authenticated with check ${condition}`,
        ]);
    });
});
