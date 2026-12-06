import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export interface FeatureMapRow {
    area: string;
    journey: string;
    smokeCheck: string;
}

export interface JourneyHeading {
    level: 2 | 3;
    text: string;
}

export interface JourneyDoc {
    id: string;
    headings: JourneyHeading[];
}

export const SKILL_DIR = '.claude/skills/verify-cleffy';

const FEATURES_DIR = `${SKILL_DIR}/features`;

export const readRepoFile = (path: string): string => readFileSync(resolve(process.cwd(), path), 'utf8');

const cells = (line: string): string[] =>
    line
        .replace(/^\||\|$/g, '')
        .split('|')
        .map((cell) => cell.trim());

const journeyIdFromCell = (cell: string): string =>
    /^\[([a-z0-9][a-z0-9-]{0,63})\]\(\.\/\1\.md\)$/.exec(cell)?.[1] ?? '';

export const featureMapRows = (): FeatureMapRow[] =>
    readRepoFile(`${FEATURES_DIR}/README.md`)
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.startsWith('|'))
        .map(cells)
        .flatMap(([area = '', journey = '', smokeCheck = '']) => {
            const path = /^`([^`]+)`$/.exec(area)?.[1];
            return path ? [{ area: path, journey: journeyIdFromCell(journey), smokeCheck }] : [];
        });

export const functionRows = (): (FeatureMapRow & { name: string })[] =>
    featureMapRows().flatMap((row) => {
        const name = /^supabase\/functions\/([^/]+)$/.exec(row.area)?.[1];
        return name ? [{ ...row, name }] : [];
    });

const section = (markdown: string, heading: string): string =>
    markdown.split(new RegExp(`^## ${heading}\\s*$`, 'm'))[1]?.split(/^## /m)[0] ?? '';

export const journeyLinks = (): string[] =>
    [
        ...section(readRepoFile(`${FEATURES_DIR}/README.md`), 'Journeys').matchAll(
            /\[([a-z0-9][a-z0-9-]{0,63})\]\(\.\/\1\.md\)/g,
        ),
    ].flatMap((match) => (match[1] ? [match[1]] : []));

const headingsOf = (markdown: string): JourneyHeading[] =>
    [...markdown.matchAll(/^(##|###) (.+)$/gm)].map((match) => ({
        level: match[1] === '##' ? 2 : 3,
        text: (match[2] ?? '').trim(),
    }));

export const journeyDocs = (): JourneyDoc[] =>
    readdirSync(resolve(process.cwd(), FEATURES_DIR))
        .filter((name) => name.endsWith('.md') && name !== 'README.md')
        .sort()
        .map((name) => ({
            id: name.replace(/\.md$/, ''),
            headings: headingsOf(readRepoFile(`${FEATURES_DIR}/${name}`)),
        }));
