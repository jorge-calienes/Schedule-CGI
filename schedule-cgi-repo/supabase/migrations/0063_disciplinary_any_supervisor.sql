-- The disciplinary tracker was scoped to a staff member's own chain of
-- command (staff_in_supervisor_chain) — but supervisors regularly cover or
-- act on incidents for staff outside their direct team (cross-team coverage,
-- same-area shift leads), so that scoping hid the tab/record for anyone not
-- a direct-or-ancestor supervisor. Open it up: any signed-in supervisor
-- account (plus admins, as before) can view, log, edit, and delete
-- disciplinary actions for any staff member.

drop policy if exists disc_select on disciplinary_actions;
drop policy if exists disc_insert on disciplinary_actions;
drop policy if exists disc_update on disciplinary_actions;
drop policy if exists disc_delete on disciplinary_actions;

create policy disc_select on disciplinary_actions for select
  using (
    (select role from accounts where user_id = (select auth.uid())) = 'admin'
    or exists (
      select 1 from accounts a
      where a.user_id = (select auth.uid())
        and a.role = 'supervisor'
        and a.linked_supervisor_id is not null
    )
  );

create policy disc_insert on disciplinary_actions for insert
  with check (
    created_by = (select id from accounts where user_id = (select auth.uid()))
    and (
      (select role from accounts where user_id = (select auth.uid())) = 'admin'
      or exists (
        select 1 from accounts a
        where a.user_id = (select auth.uid())
          and a.role = 'supervisor'
          and a.linked_supervisor_id is not null
      )
    )
  );

create policy disc_update on disciplinary_actions for update
  using (
    (select role from accounts where user_id = (select auth.uid())) = 'admin'
    or exists (
      select 1 from accounts a
      where a.user_id = (select auth.uid())
        and a.role = 'supervisor'
        and a.linked_supervisor_id is not null
    )
  )
  with check (
    (select role from accounts where user_id = (select auth.uid())) = 'admin'
    or exists (
      select 1 from accounts a
      where a.user_id = (select auth.uid())
        and a.role = 'supervisor'
        and a.linked_supervisor_id is not null
    )
  );

create policy disc_delete on disciplinary_actions for delete
  using (
    (select role from accounts where user_id = (select auth.uid())) = 'admin'
    or exists (
      select 1 from accounts a
      where a.user_id = (select auth.uid())
        and a.role = 'supervisor'
        and a.linked_supervisor_id is not null
    )
  );
