-- Lesson pages: one handwritten page per row on a score copy, beside the
-- typed practice_notes of the same lesson day. The owner and student policies
-- and the authenticated grants come in #741 part 2; until then only the service
-- role can touch this table.
-- Pages are not documents rows, so documents_enforce_score_cap never counts them.
create table if not exists public.lesson_pages (
    id uuid primary key,
    document_id uuid not null references public.documents (id) on delete cascade,
    -- Null on a solo player's page. A student assigned to the copy later never
    -- sees a page made before they were.
    student_user_id uuid references auth.users (id) on delete cascade,
    author_id uuid not null references auth.users (id) on delete cascade,
    noted_on date not null default current_date,
    position int not null check (position >= 1),
    paper text not null default 'blank' check (paper in ('blank', 'staff')),
    student_can_draw boolean not null default false,
    shared boolean not null default true,
    title text,
    last_written_at timestamptz,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    constraint lesson_pages_private_no_drawing check (shared or not student_can_draw)
);

create index if not exists lesson_pages_doc_day on public.lesson_pages (document_id, noted_on desc, position);

create index if not exists lesson_pages_student_day on public.lesson_pages (student_user_id, noted_on desc);

drop trigger if exists lesson_pages_touch on public.lesson_pages;

create trigger lesson_pages_touch before update on public.lesson_pages
for each row execute function public.touch_updated_at ();

-- Runs for every role, the service role included, so "fixed after insert" does
-- not rest on the client column grants. Every foreign key here cascades to a
-- delete, never a set-null, so no FK action rewrites a fixed column.
create or replace function public.lesson_pages_guard_columns () returns trigger language plpgsql
set search_path = public as $$
begin
    if not new.shared then
        new.student_can_draw := false;
    end if;

    if tg_op = 'UPDATE' then
        if new.document_id is distinct from old.document_id
            or new.student_user_id is distinct from old.student_user_id
            or new.author_id is distinct from old.author_id
            or new.noted_on is distinct from old.noted_on then
            raise exception 'lesson_pages: document_id, student_user_id, author_id and noted_on are fixed after insert'
                using errcode = '42501';
        end if;
        return new;
    end if;

    if current_user in ('authenticated', 'anon') then
        new.created_at := now();
        new.updated_at := now();
    end if;
    return new;
end;
$$;

drop trigger if exists lesson_pages_guard_columns on public.lesson_pages;

create trigger lesson_pages_guard_columns before insert or update on public.lesson_pages
for each row execute function public.lesson_pages_guard_columns ();

revoke all on function public.lesson_pages_guard_columns () from public, anon, authenticated;

alter table public.lesson_pages enable row level security;

revoke all on table public.lesson_pages from public, anon, authenticated;
grant select, insert, update, delete on table public.lesson_pages to service_role;
