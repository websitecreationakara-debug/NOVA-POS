import { NextResponse, type NextRequest } from "next/server";
import {
  MAX_ROWS,
  MCP_TABLES,
  FILTER_OPS,
  buildTableQuery,
  sameSecret,
  visibleColumns,
  type QueryArgs,
} from "@/lib/mcpPos";

export const dynamic = "force-dynamic";

// Read-only MCP server (Model Context Protocol, JSON over HTTP) so ClickUp AI can
// answer questions from POS data. Connect it in ClickUp > App Center > MCP Servers
// with this URL and the bearer secret MCP_AUTH_TOKEN. Like the other /api routes it
// authenticates itself with that secret instead of a login -- see src/proxy.ts.
//
// What it may show is decided in src/lib/mcpPos.ts (table list, hidden columns).
// It never writes: tables are read with GET only; the two report tools call
// read-only database functions.

const SERVER_INSTRUCTIONS = [
  "NOVA POS data (Cambodia; amounts in USD; days are Phnom Penh days).",
  "Revenue counts only orders with status 'paid' AND fulfillment_status in (processing, delivered, complete); cancelled / new_order orders do not count.",
  "An order belongs to the day in orders.list_at (else paid_at).",
  "For totals use the daily_sales and product_insight tools -- they add up in the database. Use query_table for individual rows; it returns at most 500 rows per call, so filter by date and use count:true for 'how many'.",
  "Customer phone numbers, emails and addresses are not available.",
].join(" ");

const TOOLS = [
  {
    name: "list_tables",
    description: "List the POS tables that can be read and the columns of each. Call this first if unsure what exists.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "query_table",
    description:
      `Read rows from one POS table (read-only, max ${MAX_ROWS} rows per call). Filter by column, sort, page with offset. ` +
      "Set count:true to also get the total number of matching rows. Dates are ISO timestamps, e.g. list_at gte 2026-12-01T00:00:00+07:00.",
    inputSchema: {
      type: "object",
      properties: {
        table: { type: "string", enum: Object.keys(MCP_TABLES) },
        columns: { type: "array", items: { type: "string" }, description: "Columns to return (default: all visible)." },
        filters: {
          type: "array",
          items: {
            type: "object",
            properties: {
              column: { type: "string" },
              op: { type: "string", enum: [...FILTER_OPS] },
              value: { description: "Text, number, boolean, or a list for op 'in'. For 'is' use null/true/false." },
            },
            required: ["column", "op", "value"],
          },
        },
        order_by: { type: "string" },
        descending: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: MAX_ROWS },
        offset: { type: "integer", minimum: 0 },
        count: { type: "boolean", description: "Also return the total number of matching rows." },
      },
      required: ["table"],
    },
  },
  {
    name: "daily_sales",
    description:
      "Revenue, order count and delivery fees per day per business (brand) between two dates, counting only orders that count as sales. Use this for sales totals and trends.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "First day, YYYY-MM-DD." },
        to: { type: "string", description: "Last day, YYYY-MM-DD." },
      },
      required: ["from", "to"],
    },
  },
  {
    name: "product_insight",
    description:
      "Product Insight for a period: revenue, units, orders, top products by revenue and by units, sales by category and by business, per-day trend, and products often bought together.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "First day YYYY-MM-DD; omit for all time." },
        to: { type: "string", description: "Last day YYYY-MM-DD." },
        brand_id: { type: "string", description: "Optional business id to limit to one business." },
      },
      required: ["to"],
    },
  },
];

// ---------- database access (service key stays here, GET / read-only RPC only) ----------
function db() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("The server is missing its Supabase settings");
  return { url, headers: { apikey: key, Authorization: `Bearer ${key}` } };
}

let columnCache: { at: number; tables: Record<string, string[]> } | null = null;

// Every table's column names, from PostgREST's own schema listing (cached 10 minutes).
async function knownColumns(): Promise<Record<string, string[]>> {
  if (columnCache && Date.now() - columnCache.at < 10 * 60_000) return columnCache.tables;
  const { url, headers } = db();
  const res = await fetch(`${url}/rest/v1/`, { headers: { ...headers, Accept: "application/openapi+json" } });
  if (!res.ok) throw new Error(`Could not read the database schema (HTTP ${res.status})`);
  const spec = (await res.json()) as { definitions?: Record<string, { properties?: Record<string, unknown> }> };
  const tables: Record<string, string[]> = {};
  for (const [name, def] of Object.entries(spec.definitions ?? {})) tables[name] = Object.keys(def.properties ?? {});
  columnCache = { at: Date.now(), tables };
  return tables;
}

// `query` filters a function that returns a table (rows), done by the database --
// the database caps any response at 1000 rows, oldest first, so an unfiltered
// daily list would silently drop the newest days.
async function rpc(fn: string, body: Record<string, unknown>, query?: URLSearchParams): Promise<unknown> {
  const { url, headers } = db();
  const res = await fetch(`${url}/rest/v1/rpc/${fn}${query ? `?${query}` : ""}`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${fn} failed (HTTP ${res.status}): ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

const isDay = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);

// ---------- tools ----------
async function runTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  switch (name) {
    case "list_tables": {
      const known = await knownColumns();
      return Object.keys(MCP_TABLES)
        .filter((t) => known[t])
        .map((t) => ({ table: t, columns: visibleColumns(t, known[t]) }));
    }
    case "query_table": {
      const known = await knownColumns();
      const q = args as unknown as QueryArgs;
      const params = buildTableQuery(q, known[q.table] ?? []);
      const { url, headers } = db();
      const res = await fetch(`${url}/rest/v1/${q.table}?${params}`, {
        method: "GET",
        headers: { ...headers, ...(args.count ? { Prefer: "count=exact" } : {}) },
      });
      if (!res.ok) throw new Error(`Query failed (HTTP ${res.status}): ${(await res.text()).slice(0, 200)}`);
      const rows = (await res.json()) as unknown[];
      const range = res.headers.get("content-range"); // "0-99/1234"
      const total = args.count && range?.includes("/") ? Number(range.split("/")[1]) : undefined;
      return { returned: rows.length, ...(total !== undefined && !Number.isNaN(total) ? { total_count: total } : {}), rows };
    }
    case "daily_sales": {
      if (!isDay(args.from) || !isDay(args.to)) throw new Error("from and to must be days like 2026-12-01");
      const range = new URLSearchParams();
      range.append("day", `gte.${args.from}`);
      range.append("day", `lte.${args.to}`);
      range.set("order", "day.asc");
      const rows = (await rpc(
        "dashboard_order_days",
        { p_statuses: ["processing", "delivered", "complete"], p_brand_id: null },
        range
      )) as { brand_name: string; day: string; revenue: number; orders: number; delivery_fees: number }[];
      if (rows.length >= 1000) throw new Error("That period has too many rows to total reliably. Ask for a shorter period (for example one quarter at a time).");
      const sum = (k: "revenue" | "orders" | "delivery_fees") =>
        Math.round(rows.reduce((s, r) => s + Number(r[k]), 0) * 100) / 100;
      return {
        totals: { revenue: sum("revenue"), orders: sum("orders"), delivery_fees: sum("delivery_fees") },
        note: "A mixed-business order is split across its businesses, so orders can be fractional per business.",
        rows,
      };
    }
    case "product_insight": {
      if (!isDay(args.to) || (args.from != null && !isDay(args.from))) throw new Error("from and to must be days like 2026-12-01");
      return rpc("product_insight", {
        p_from: args.from ?? null,
        p_to: args.to,
        p_brand: typeof args.brand_id === "string" ? args.brand_id : null,
      });
    }
    default:
      throw new Error(`Unknown tool "${name}"`);
  }
}

// ---------- JSON-RPC ----------
type RpcRequest = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };

const MAX_TEXT = 80_000;

async function handle(msg: RpcRequest): Promise<Record<string, unknown> | null> {
  const id = msg.id ?? null;
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id, result });
  const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });

  // A message with no id is a notification (e.g. notifications/initialized): no reply.
  if (msg.id === undefined) return null;

  switch (msg.method) {
    case "initialize":
      return reply({
        protocolVersion: typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "nova-pos", version: "1.0.0" },
        instructions: SERVER_INSTRUCTIONS,
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: TOOLS });
    case "tools/call": {
      const name = msg.params?.name;
      if (typeof name !== "string" || !TOOLS.some((t) => t.name === name)) return fail(-32602, "Unknown tool");
      try {
        const out = await runTool(name, (msg.params?.arguments as Record<string, unknown>) ?? {});
        let text = JSON.stringify(out);
        if (text.length > MAX_TEXT) {
          text = `${text.slice(0, MAX_TEXT)}\n[Output cut off -- narrow the dates, add filters or lower the limit.]`;
        }
        return reply({ content: [{ type: "text", text }] });
      } catch (err) {
        // Tool errors go back as a result the AI can read and correct itself from.
        return reply({ isError: true, content: [{ type: "text", text: err instanceof Error ? err.message : "Tool failed" }] });
      }
    }
    default:
      return fail(-32601, `Method not found: ${msg.method}`);
  }
}

export async function POST(request: NextRequest) {
  const secret = process.env.MCP_AUTH_TOKEN;
  const auth = request.headers.get("authorization") ?? "";
  if (!secret || !sameSecret(auth, `Bearer ${secret}`)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON" } }, { status: 400 });
  }

  const messages = (Array.isArray(body) ? body : [body]) as RpcRequest[];
  const replies = (await Promise.all(messages.map(handle))).filter((r) => r !== null);
  if (!replies.length) return new NextResponse(null, { status: 202 });
  return NextResponse.json(Array.isArray(body) ? replies : replies[0]);
}

// This server has no streaming channel; tell clients so instead of leaving them waiting.
export async function GET() {
  return new NextResponse(null, { status: 405, headers: { Allow: "POST" } });
}
