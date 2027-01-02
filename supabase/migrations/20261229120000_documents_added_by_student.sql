-- on delete set null: the teacher keeps the score when the student's account is deleted.
alter table public.documents
    add column if not exists added_by_student uuid references auth.users (id) on delete set null;

create index if not exists documents_added_by_student on public.documents (added_by_student)
where added_by_student is not null;

-- Not SECURITY DEFINER: the guard reads current_user, which a definer function
-- would turn into its owner. The foreign key's on delete set null runs as the
-- table owner, so it passes, as do the service role and definer functions.
create or replace function public.documents_guard_added_by_student () returns trigger language plpgsql
set search_path = public as $$
begin
    if current_user not in ('authenticated', 'anon') then
        return new;
    end if;
    if tg_op = 'INSERT' then
        if new.added_by_student is not null then
            raise exception 'documents.added_by_student is set by the server' using errcode = '42501';
        end if;
        return new;
    end if;
    if new.added_by_student is distinct from old.added_by_student then
        raise exception 'documents.added_by_student cannot be changed' using errcode = '42501';
    end if;
    return new;
end;
$$;

revoke all on function public.documents_guard_added_by_student () from public, anon, authenticated;

drop trigger if exists documents_guard_added_by_student on public.documents;
create trigger documents_guard_added_by_student before insert or update of added_by_student on public.documents
for each row execute function public.documents_guard_added_by_student ();
