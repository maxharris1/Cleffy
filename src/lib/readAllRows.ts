/** supabase/config.toml max_rows: PostgREST answers with at most this many rows. */
export const POSTGREST_MAX_ROWS = 1000;

export interface PageResponse<Row> {
    data: Row[] | null;
    error: { message: string } | null;
}

export interface RangeableQuery<Row> {
    range: (from: number, to: number) => PromiseLike<PageResponse<Row>>;
}

export const readAllRows = async <Row>(buildQuery: () => RangeableQuery<Row>, errorPrefix?: string): Promise<Row[]> => {
    const rows: Row[] = [];
    for (let from = 0; ; from += POSTGREST_MAX_ROWS) {
        const { data, error } = await buildQuery().range(from, from + POSTGREST_MAX_ROWS - 1);
        if (error) {
            throw errorPrefix ? new Error(`${errorPrefix}: ${error.message}`, { cause: error }) : error;
        }
        const page = data ?? [];
        rows.push(...page);
        if (page.length < POSTGREST_MAX_ROWS) {
            return rows;
        }
    }
};
