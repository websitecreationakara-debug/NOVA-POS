// What the read-only MCP server at /api/mcp may show to ClickUp AI, and how its
// query arguments are turned into a safe PostgREST request. Pure functions so the
// rules can be tested without a database.
//
// Safety model: the server only ever sends GET requests for tables (it can't write),
// only reads tables listed here, never selects "*" (so a column added later stays
// hidden until it is known), and refuses to read, filter or sort by a hidden column.

// Tables ClickUp AI may read, with the columns that stay hidden. Add a table here to
// expose it; add a column to `hide` to cover it up. profiles (staff logins) and any
// table not listed are never readable.
export const MCP_TABLES: Record<string, { hide: string[] }> = {
  orders: { hide: ["customer_phone", "customer_email", "payment_reference", "fbc", "fbp"] },
  order_items: { hide: [] },
  order_brands: { hide: [] },
  order_item_ingredients: { hide: [] },
  products: { hide: [] },
  categories: { hide: [] },
  brands: { hide: [] },
  stock_levels: { hide: [] },
  stock_adjustments: { hide: [] },
  stock_movements: { hide: [] },
  customers: {
    hide: ["phone", "second_phone", "email", "address", "page_uid", "photo_url", "notes", "dob", "yob"],
  },
  sets: { hide: [] },
  set_items: { hide: [] },
  recipe_items: { hide: [] },
  promotions: { hide: [] },
  expenses: { hide: [] },
  cash_reconciliations: { hide: [] },
  product_price_history: { hide: [] },
  product_ads_expenses: { hide: [] },
  website_product_purchase_costs: { hide: [] },
  supplier_invoices: { hide: [] },
  supplier_invoice_items: { hide: [] },
  daily_ledger_entries: { hide: [] },
  daily_ledger_products: { hide: [] },
  daily_ledger_product_entries: { hide: [] },
};

export const MAX_ROWS = 500;
export const DEFAULT_ROWS = 100;

export const FILTER_OPS = ["eq", "neq", "gt", "gte", "lt", "lte", "like", "ilike", "is", "in"] as const;
export type FilterOp = (typeof FILTER_OPS)[number];

export type QueryFilter = { column: string; op: FilterOp; value: unknown };

export type QueryArgs = {
  table: string;
  columns?: string[];
  filters?: QueryFilter[];
  order_by?: string;
  descending?: boolean;
  limit?: number;
  offset?: number;
};

// `known` = every column the database has for the table (from its OpenAPI listing).
export function visibleColumns(table: string, known: string[]): string[] {
  const rule = MCP_TABLES[table];
  if (!rule) return [];
  return known.filter((c) => !rule.hide.includes(c));
}

const COLUMN_NAME = /^[a-z_][a-z0-9_]*$/;

function scalar(v: unknown): string {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  throw new Error("Filter values must be text, numbers or true/false");
}

// PostgREST's in.(...) list: quote every item so commas / parentheses inside a value are safe.
const inList = (items: unknown[]) =>
  `(${items.map((i) => `"${scalar(i).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`).join(",")})`;

// Turns the arguments into the PostgREST query string, or throws a readable Error.
export function buildTableQuery(args: QueryArgs, known: string[]): URLSearchParams {
  if (!Object.prototype.hasOwnProperty.call(MCP_TABLES, args.table)) {
    throw new Error(`Table "${args.table}" is not available. Use list_tables to see what can be read.`);
  }
  const allowed = visibleColumns(args.table, known);
  if (!allowed.length) throw new Error(`Table "${args.table}" does not exist in the database.`);
  const check = (c: unknown): string => {
    if (typeof c !== "string" || !COLUMN_NAME.test(c) || !allowed.includes(c)) {
      throw new Error(`Column "${String(c)}" is not available on ${args.table}. Allowed: ${allowed.join(", ")}`);
    }
    return c;
  };

  const params = new URLSearchParams();
  const cols = args.columns?.length ? args.columns.map(check) : allowed;
  params.set("select", cols.join(","));

  for (const f of args.filters ?? []) {
    const column = check(f.column);
    if (!(FILTER_OPS as readonly string[]).includes(f.op)) throw new Error(`Unknown filter operator "${f.op}"`);
    if (f.op === "in") {
      if (!Array.isArray(f.value) || !f.value.length) throw new Error('Operator "in" needs a non-empty list');
      params.append(column, `in.${inList(f.value)}`);
    } else if (f.op === "is") {
      if (!(f.value === null || f.value === true || f.value === false || f.value === "null")) {
        throw new Error('Operator "is" only accepts null, true or false');
      }
      params.append(column, `is.${f.value === null ? "null" : String(f.value)}`);
    } else {
      params.append(column, `${f.op}.${scalar(f.value)}`);
    }
  }

  if (args.order_by) params.set("order", `${check(args.order_by)}.${args.descending ? "desc" : "asc"}`);
  const limit = Math.min(Math.max(Math.floor(Number(args.limit ?? DEFAULT_ROWS)) || DEFAULT_ROWS, 1), MAX_ROWS);
  params.set("limit", String(limit));
  params.set("offset", String(Math.max(Math.floor(Number(args.offset ?? 0)) || 0, 0)));
  return params;
}

// Constant-time string compare, for the bearer secret.
export function sameSecret(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
