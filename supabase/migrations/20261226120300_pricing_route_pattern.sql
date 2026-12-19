create or replace function public.web_route_patterns () returns text[]
language sql
immutable
parallel safe
set search_path = ''
as $$
    select array[
        '/',
        '/pricing',
        '/login',
        '/register',
        '/forgot-password',
        '/update-password',
        '/student',
        '/student/claim',
        '/student/welcome',
        '/assignments',
        '/library',
        '/search',
        '/students',
        '/students/:studentId',
        '/account',
        '/admin/reports',
        '/settings',
        '/doc/:documentId',
        '/try',
        '/join/:token',
        '/s',
        '/invite',
        '/gift',
        '/auth/callback',
        '/privacy',
        '/children-privacy',
        '/terms',
        '/cancel',
        '/refunds',
        '/copyright',
        '/report',
        '/account-deleted'
    ]::text[]
$$;

revoke all on function public.web_route_patterns () from public, anon, authenticated;

grant execute on function public.web_route_patterns () to service_role;
