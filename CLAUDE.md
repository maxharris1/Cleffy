# Cleffy

- Verify changes with `npm run lint:check`, `npm run typecheck`, and `npm run test`.
- The full test suite takes minutes. Run it once, after your last edit, and use single test files before that. If it fails only in files your change cannot affect, name them in your handoff instead of running it again.
- Push with plain `git push`. Force pushes are denied here, `--force-with-lease` included, so if `dev` moved, merge it instead of rebasing.
- When behavior changes, look through `docs/`, `.claude/skills/` and `scripts/qa/` for anything that describes or checks the old behavior, in plain words as well as by name. Update it in the same change, even if the ticket does not list it.
- Never push directly to `dev` or `main` or mutate a hosted Supabase project.
- Marketing surfaces use public-domain repertoire only.
