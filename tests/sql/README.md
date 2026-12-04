# SQL proofs

The `db-proofs` job starts a local Supabase stack, applies the migrations,
and runs every `tests/sql/*.sql` file plus
`supabase/sql-tests/sharing_access_control.sql`. Adding a SQL file to this
directory includes it in the next CI run. See the [CI workflow](../../.github/workflows/ci.yml)
for stack setup and the command.

The [proof runner](../../scripts/ci/sql-proof.sh) checks the output of each
file. Most proofs print one row per check and end with `failures | total`.
The column integrity proofs print failed checks and end with `ALL n CHECKS PASSED`
or `k OF n CHECKS FAILED`. A SQL error, a failed check, or a summary that
disagrees with the rows fails the job.

Older proofs construct row-removal statements at runtime for compatibility with
their original SQL runner. The billing proofs rely on migration `20261013120101`
to grant the service role access to `public.subscriptions` on the local stack.

Realtime proofs use the local Realtime service and its partition for the
current day. Run SQL proofs only on the local CI stack.
