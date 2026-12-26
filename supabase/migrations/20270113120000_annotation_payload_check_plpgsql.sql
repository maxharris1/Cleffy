-- The check on a mark's payload costs less per mark.
--
-- annotation_payload_valid (20261010120301) runs for every mark written, from
-- the annotations_payload_shape constraint. As a SQL function with a pinned
-- search_path it cannot be inlined, so each call started and ended a query of
-- its own. As PL/pgSQL the same expression is prepared once a session. Copying
-- marks for a class (assign_copies) calls it once per mark per student.
--
-- The expression is 20261010120301's, word for word, so it accepts and refuses
-- the same payloads. The signature, immutability, search_path and grants stay,
-- and the constraint is not touched, so no stored row is read again.

create or replace function public.annotation_payload_valid (p_kind text, p_payload jsonb) returns boolean
language plpgsql immutable parallel safe
set search_path = '' as $$
begin
    -- coalesce: a missing or mistyped key makes its test NULL, and a CHECK
    -- passes on NULL.
    return coalesce(
        jsonb_typeof(p_payload) = 'object'
        and octet_length(p_payload::text) <= 1048576
        and case
            -- A nested CASE, not AND: SQL does not promise to evaluate AND's
            -- arms in order, and jsonb_array_length raises on a non-array.
            when p_kind in ('stroke', 'highlight') then case
                when jsonb_typeof(p_payload -> 'pts') is distinct from 'array' then false
                else
                    jsonb_array_length(p_payload -> 'pts') >= 3
                    and jsonb_array_length(p_payload -> 'pts') % 3 = 0
                    -- Strict jsonpath (lax would unwrap a nested array into
                    -- its numbers): an element that is not a number, or is out
                    -- of range, makes the filter match.
                    and not jsonb_path_exists(
                        p_payload, 'strict $.pts[*] ? (@.type() != "number" || @ < -1 || @ > 2)'
                    )
                    and public.annotation_payload_number (p_payload -> 'w') > 0
                    and public.annotation_payload_number (p_payload -> 'w') <= 1
                    and (not p_payload ? 'sp' or p_payload -> 'sp' = '1'::jsonb)
                    and (not p_payload ? 'src' or p_payload -> 'src' = '1'::jsonb)
            end
            when p_kind = 'text' then
                public.annotation_payload_number (p_payload -> 'x') between -1 and 2
                and public.annotation_payload_number (p_payload -> 'y') between -1 and 2
                and public.annotation_payload_number (p_payload -> 'size') > 0
                and public.annotation_payload_number (p_payload -> 'size') <= 1
                and jsonb_typeof(p_payload -> 'text') = 'string'
                and char_length(p_payload ->> 'text') <= 10000
                and (not p_payload ? 'src' or p_payload -> 'src' = '1'::jsonb)
                and (not p_payload ? 'sf' or p_payload -> 'sf' = '1'::jsonb)
                and (not p_payload ? 'hw' or p_payload -> 'hw' = '1'::jsonb)
                and (not p_payload ? 'bold' or p_payload -> 'bold' = '1'::jsonb)
                and (not p_payload ? 'italic' or p_payload -> 'italic' in ('0'::jsonb, '1'::jsonb))
                and (not p_payload ? 'font' or p_payload -> 'font' in ('"sans"'::jsonb, '"serif"'::jsonb))
            else false
        end,
        false
    );
end;
$$;

revoke all on function public.annotation_payload_valid (text, jsonb) from public;
revoke all on function public.annotation_payload_valid (text, jsonb) from anon;
grant execute on function public.annotation_payload_valid (text, jsonb) to authenticated, service_role;
