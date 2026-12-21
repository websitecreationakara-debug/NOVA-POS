-- Admin-controlled page access per role (Staff Accounts > Role permissions).
-- level: none (page hidden and blocked), read (can look, can't change), edit (full).
-- A role/section with no row keeps the app's built-in default (see lib/roleAccess.ts), so
-- nothing changes until an admin saves a change. Admin is always full access and is not stored.
-- Only ever read/written through the service-role client, so no RLS policies are needed.
create table if not exists role_permissions (
  role text not null check (role in ('sales', 'stock', 'accountance', 'marketing')),
  section text not null check (section in ('sales', 'stock', 'orders', 'accountance', 'marketing')),
  level text not null check (level in ('none', 'read', 'edit')),
  updated_at timestamptz not null default now(),
  primary key (role, section)
);

alter table role_permissions enable row level security;
