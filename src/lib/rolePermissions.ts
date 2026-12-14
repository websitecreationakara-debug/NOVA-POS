import { supabaseAdmin } from "@/lib/supabase/server";
import { DEFAULT_PERMISSIONS, PAGES, type RolePermissions } from "@/lib/roleAccess";

// Server-only. Read on every request by the route guard, so it is kept for a few seconds per
// server instance; a change an admin saves applies at once on the instance that saved it and
// within TTL_MS on the others.
const TTL_MS = 10_000;
let cached: { at: number; perms: RolePermissions } | null = null;

export function clearRolePermissionsCache() {
  cached = null;
}

export async function getRolePermissions(): Promise<RolePermissions> {
  if (cached && Date.now() - cached.at < TTL_MS) return cached.perms;

  const perms: RolePermissions = JSON.parse(JSON.stringify(DEFAULT_PERMISSIONS));
  // A failed read (e.g. migration 0113 not applied yet) just means the defaults apply.
  const { data } = await supabaseAdmin.from("role_permissions").select("role, section, level");
  for (const row of data ?? []) {
    const page = PAGES.find((p) => p.key === row.section);
    if (page && perms[row.role]) perms[row.role][page.key] = row.level;
  }
  cached = { at: Date.now(), perms };
  return perms;
}
