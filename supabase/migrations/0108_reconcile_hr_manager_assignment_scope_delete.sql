begin;

alter table public.hr_employee_assignments
  drop constraint if exists hr_employee_assignments_manager_scope_fkey,
  add constraint hr_employee_assignments_manager_scope_fkey
    foreign key (manager_employee_id, organization_id)
    references public.hr_employees(id, organization_id)
    on delete set null (manager_employee_id);

commit;
