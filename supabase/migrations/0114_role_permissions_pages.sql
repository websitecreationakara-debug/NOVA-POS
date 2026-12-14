-- Role permissions are now set per page/tab (e.g. marketing.product-insight, stock.ledger), not
-- just per section, so the section list is no longer fixed in the table. The keys are validated
-- by the app (lib/roleAccess.ts).
alter table if exists role_permissions drop constraint if exists role_permissions_section_check;

-- Choices saved under 0113 covered a whole section: carry each over to that section's pages.
insert into role_permissions (role, section, level)
select r.role, p.page, r.level
from role_permissions r
join (values
  ('accountance', 'accountance.expenses'), ('accountance', 'accountance.reports'), ('accountance', 'accountance.cogs'),
  ('marketing', 'marketing.crm'), ('marketing', 'marketing.crm-charts'), ('marketing', 'marketing.product-insight'),
  ('marketing', 'marketing.cost-control'), ('marketing', 'marketing.broadcast'),
  ('stock', 'stock.ledger'), ('stock', 'stock.invoices'), ('stock', 'stock.reorder')
) as p(section, page) on p.section = r.section
on conflict (role, section) do nothing;

delete from role_permissions where section in ('accountance', 'marketing');
