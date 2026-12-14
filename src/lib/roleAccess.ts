import type { StaffRole } from "@/types/database";

// Client-safe (no server imports): what each role may do on each page. An admin sets it on
// Staff Accounts (stored in role_permissions, migrations 0113/0114); DEFAULT_PERMISSIONS is what
// applies until they do -- it is the access the app had before it became editable.

export type AccessLevel = "none" | "read" | "edit";
export type PageGroup = "sales" | "stock" | "orders" | "accountance" | "marketing";
export type PageKey =
  | "sales"
  | "stock"
  | "stock.ledger"
  | "stock.invoices"
  | "stock.reorder"
  | "orders"
  | "accountance.expenses"
  | "accountance.reports"
  | "accountance.cogs"
  | "marketing.crm"
  | "marketing.crm-charts"
  | "marketing.product-insight"
  | "marketing.cost-control"
  | "marketing.broadcast";
export type PageAccess = Record<PageKey, AccessLevel>;
export type RolePermissions = Record<StaffRole, PageAccess>;

export const GROUP_LABELS: Record<PageGroup, string> = {
  sales: "Sales",
  stock: "Stock",
  orders: "Orders",
  accountance: "Accounting",
  marketing: "Marketing",
};

// Every page (or tab) an admin can set separately, in the order the sidebar shows them. `href` is
// where a link to it goes.
export const PAGES: { key: PageKey; group: PageGroup; label: string; href: string }[] = [
  { key: "sales", group: "sales", label: "Sales", href: "/sales" },
  { key: "stock", group: "stock", label: "Stock", href: "/stock" },
  { key: "stock.ledger", group: "stock", label: "Daily Ledger", href: "/stock/ledger" },
  { key: "stock.invoices", group: "stock", label: "Supplier Invoices", href: "/stock/invoices" },
  { key: "stock.reorder", group: "stock", label: "Reorder Suggestions", href: "/stock/reorder" },
  { key: "orders", group: "orders", label: "Orders", href: "/orders" },
  { key: "accountance.expenses", group: "accountance", label: "Expense & Accounts Payable", href: "/accountance?tab=expenses" },
  { key: "accountance.reports", group: "accountance", label: "Financial Reporting & P&L", href: "/accountance?tab=reports" },
  { key: "accountance.cogs", group: "accountance", label: "COGS & Margin Tracking", href: "/accountance?tab=cogs" },
  { key: "marketing.crm", group: "marketing", label: "CRM", href: "/marketing?tab=promotions" },
  { key: "marketing.crm-charts", group: "marketing", label: "CRM Charts", href: "/marketing?tab=crm-charts" },
  { key: "marketing.product-insight", group: "marketing", label: "Product Insight", href: "/marketing?tab=product-insight" },
  { key: "marketing.cost-control", group: "marketing", label: "Cost Control", href: "/marketing?tab=cost-control" },
  { key: "marketing.broadcast", group: "marketing", label: "Broadcast", href: "/marketing?tab=broadcast" },
];

// Roles whose access an admin can change. Admin always has full access.
export const EDITABLE_ROLES: StaffRole[] = ["sales", "stock", "accountance", "marketing"];

const groupAccess = (levels: Partial<Record<PageGroup, AccessLevel>>): PageAccess =>
  Object.fromEntries(PAGES.map((p) => [p.key, levels[p.group] ?? "none"])) as PageAccess;

const ALL_EDIT = groupAccess({ sales: "edit", stock: "edit", orders: "edit", accountance: "edit", marketing: "edit" });

export const DEFAULT_PERMISSIONS: RolePermissions = {
  admin: ALL_EDIT,
  // "Sale Customer Support": Sales + Orders, Stock and Marketing.
  sales: groupAccess({ sales: "edit", stock: "edit", orders: "edit", marketing: "edit" }),
  stock: groupAccess({ stock: "edit", orders: "edit" }),
  // "Cooperate Admin": everything except Staff Accounts.
  accountance: ALL_EDIT,
  // "Marketing Promotion": Marketing + Orders, and Sales and Stock.
  marketing: groupAccess({ marketing: "edit", sales: "edit", stock: "edit", orders: "edit" }),
};

const MARKETING_TABS: Record<string, PageKey> = {
  promotions: "marketing.crm",
  "crm-charts": "marketing.crm-charts",
  "product-insight": "marketing.product-insight",
  "cost-control": "marketing.cost-control",
  broadcast: "marketing.broadcast",
};
const ACCOUNTANCE_TABS: Record<string, PageKey> = {
  expenses: "accountance.expenses",
  reports: "accountance.reports",
  cogs: "accountance.cogs",
};

// The page at a URL, or "open" for the dashboard and invoices (every role), or null if it isn't
// one of the app's pages (Staff Accounts included -- that is admin only).
export function pageForUrl(pathname: string, tab: string | null): PageKey | "open" | null {
  if (pathname === "/" || pathname.startsWith("/invoice")) return "open";
  if (pathname.startsWith("/sales")) return "sales";
  if (pathname.startsWith("/orders")) return "orders";
  if (pathname.startsWith("/stock/ledger")) return "stock.ledger";
  if (pathname.startsWith("/stock/invoices")) return "stock.invoices";
  if (pathname.startsWith("/stock/reorder")) return "stock.reorder";
  if (pathname.startsWith("/stock")) return "stock";
  if (pathname.startsWith("/accountance/margin")) return "accountance.cogs";
  if (pathname.startsWith("/accountance")) return ACCOUNTANCE_TABS[tab ?? ""] ?? "accountance.expenses";
  if (pathname.startsWith("/marketing")) return MARKETING_TABS[tab ?? ""] ?? "marketing.crm";
  return null;
}

export function accessForRole(perms: RolePermissions, role: string): PageAccess | undefined {
  return perms[role as StaffRole];
}

export function levelForPage(role: string, access: PageAccess | undefined, page: PageKey): AccessLevel {
  if (role === "admin") return "edit";
  return access?.[page] ?? "none";
}

export function levelForUrl(role: string, access: PageAccess | undefined, pathname: string, tab: string | null): AccessLevel {
  if (role === "admin") return "edit";
  if (!access) return "none";
  const page = pageForUrl(pathname, tab);
  if (page === "open") return "edit";
  return page ? access[page] : "none";
}

// Whether any page of the group is open to the role (so its sidebar entry shows), and where the
// entry should lead: the first of its pages the role can open.
export function firstVisibleHref(role: string, access: PageAccess | undefined, group: PageGroup): string | null {
  const page = PAGES.find((p) => p.group === group && levelForPage(role, access, p.key) !== "none");
  return page?.href ?? null;
}

export function groupForPath(pathname: string): PageGroup | null {
  const page = pageForUrl(pathname, null);
  return page && page !== "open" ? (PAGES.find((p) => p.key === page)?.group ?? null) : null;
}
