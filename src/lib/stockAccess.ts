import { getSessionUser, requireAccess } from "@/lib/supabase/auth-server";
import type { PageKey } from "@/lib/roleAccess";

// Server Actions are their own endpoint, reachable regardless of which page
// rendered them, so the /stock route guard in middleware isn't enough -- every
// Stock action re-checks what the admin has given the caller's role on that Stock page
// (Staff Accounts > Role permissions): `write` actions need edit access, the rest (lists,
// searches, exports) only need to be able to open the page. `page` is the Stock page the
// action belongs to -- the main Stock page unless said otherwise.
export async function requireStockAccess(write = false, page: PageKey = "stock") {
  return requireAccess(page, write ? "edit" : "read");
}

// For actions that belong to the Accounting page's Stock numbers (cost the units were sold at,
// editing/deleting waste entries, moving a product): kept to the roles that always had them --
// sales and marketing can open Stock but not Accounting -- and still needs edit access on Stock.
const FULL_STOCK_ACCESS_ROLES = new Set(["admin", "stock", "accountance"]);

export async function requireFullStockAccess() {
  const user = await getSessionUser();
  if (!user || !FULL_STOCK_ACCESS_ROLES.has(user.role)) {
    throw new Error("You don't have access to Stock");
  }
  return requireAccess("stock", "edit");
}
