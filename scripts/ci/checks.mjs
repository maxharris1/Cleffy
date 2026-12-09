#!/usr/bin/env node
// NEEDS is `toJSON(needs)`; FORK_PR is 'true' on a fork PR.
import { checksProblems } from './checksRules.mjs';

const needs = JSON.parse(process.env.NEEDS ?? '{}');
for (const [name, job] of Object.entries(needs)) console.log(`${name}: ${job.result}`);
const problems = checksProblems(needs, { forkPr: process.env.FORK_PR === 'true' });
for (const problem of problems) console.log(`::error::${problem}`);
process.exit(problems.length > 0 ? 1 : 0);
