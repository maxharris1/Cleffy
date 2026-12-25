# Cleffy

- While working, run only the tests your change can affect: `npm run test:changed`, or `npx vitest run <file>` for one file.
- Before you finish, verify with `npm run lint:check`, `npm run typecheck`, and `npm run test`. The full suite takes 4 to 6 minutes or more: run it once, in the background if your tool calls can time out, and save its output to a file. If it fails, fix and re-run only the failing files.
- Never push directly to `dev` or `main` or mutate a hosted Supabase project.
- Marketing surfaces use public-domain repertoire only.
