// Daily insight report for ClickUp, run by .github/workflows/clickup-insight.yml.
//
// Builds yesterday's Sale / Product / Customer Insight (Phnom Penh day) from
// Supabase and creates ONE task for it in a ClickUp list, with the figures as
// markdown tables in the task description.
//
// It runs on a GitHub runner, not inside the app, for the same reason as the Drive
// backup (the app is on Cloudflare Workers). Node built-ins only -- no npm install.
//
// Same money rule as Marketing > Product Insight: only orders that are paid and
// Processing / Delivered / Complete count, filed under the day the Orders list uses
// (list_at, else paid_at).
//
// Environment:
//   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
//   CLICKUP_API_TOKEN   ClickUp > avatar > Settings > Apps > API Token (pk_...)
//   CLICKUP_LIST_ID     the list the tasks go into (number in the list's URL / "Copy ID")
//   REPORT_DATE=YYYY-MM-DD   report on this day instead of yesterday
//   DRY_RUN=1                print the report, don't create the task

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, CLICKUP_API_TOKEN, CLICKUP_LIST_ID } = process.env;
const dryRun = process.env.DRY_RUN === "1";

function fail(message) {
  console.error(`ClickUp insight failed: ${message}`);
  process.exit(1);
}

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) fail("SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY is not set");
if (!dryRun && (!CLICKUP_API_TOKEN || !CLICKUP_LIST_ID)) fail("CLICKUP_API_TOKEN or CLICKUP_LIST_ID is not set");

// ---------- dates (Phnom Penh, UTC+7, no daylight saving) ----------
const PP_MS = 7 * 3600 * 1000;
const ppDay = (ms) => new Date(ms + PP_MS).toISOString().slice(0, 10);
const addDays = (ymd, n) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const startOf = (ymd) => `${ymd}T00:00:00+07:00`;

const REPORT_DATE = process.env.REPORT_DATE;
if (REPORT_DATE && !/^\d{4}-\d{2}-\d{2}$/.test(REPORT_DATE)) fail("REPORT_DATE must look like 2026-12-03");
const day = REPORT_DATE || addDays(ppDay(Date.now()), -1);
const prevDay = addDays(day, -1);

// ---------- Supabase ----------
const headers = { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` };

async function rest(path, params) {
  const rows = [];
  const PAGE = 1000;
  for (let from = 0; ; from += PAGE) {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}?${params}`, {
      headers: { ...headers, "Range-Unit": "items", Range: `${from}-${from + PAGE - 1}` },
    });
    if (!res.ok) fail(`reading ${path} returned HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const page = await res.json();
    rows.push(...page);
    if (page.length < PAGE) break;
  }
  return rows;
}

async function productInsight(from, to) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/product_insight`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ p_from: from, p_to: to }),
  });
  if (!res.ok) fail(`product_insight returned HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

// Orders that count towards money, filed under [from, to] (inclusive Phnom Penh days).
function countedOrders(from, to) {
  const params = new URLSearchParams({
    select: "id,customer_id,customer_name,total,delivery_fee,discount,payment_method",
    status: "eq.paid",
    fulfillment_status: "in.(processing,delivered,complete)",
    order: "id.asc",
  });
  params.append("list_at", `gte.${startOf(from)}`);
  params.append("list_at", `lt.${startOf(addDays(to, 1))}`);
  return rest("orders", params);
}

// ---------- numbers ----------
const num = (v) => Number(v) || 0;
const r2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
const usd = (n) => `$${num(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const count = (n) => num(n).toLocaleString("en-US");
const cell = (s) => String(s).replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
const table = (head, rows) =>
  rows.length
    ? [`| ${head.join(" | ")} |`, `| ${head.map(() => "---").join(" | ")} |`, ...rows.map((r) => `| ${r.map(cell).join(" | ")} |`)].join("\n")
    : "_Nothing._";

const METHOD = { cash: "Cash", aba_pay: "ABA Pay", wing: "Wing", khqr: "KHQR", card: "Visa/Mastercard", bank_qr: "Bank/QR (legacy)" };
const delta = (now, before) =>
  before > 0 ? `${now >= before ? "+" : ""}${r2(((now - before) / before) * 100)}% vs ${prevDay}` : `no sales on ${prevDay}`;

const [orders, prevOrders, product] = await Promise.all([
  countedOrders(day, day),
  countedOrders(prevDay, prevDay),
  productInsight(day, day),
]);

// Sale Insight
const sum = (list, key) => list.reduce((s, o) => s + num(o[key]), 0);
const revenue = sum(orders, "total");
const prevRevenue = sum(prevOrders, "total");
const byMethod = new Map();
for (const o of orders) {
  const k = METHOD[o.payment_method] ?? "Not set";
  const e = byMethod.get(k) ?? { orders: 0, total: 0 };
  e.orders += 1;
  e.total += num(o.total);
  byMethod.set(k, e);
}

// Customer Insight
const buyers = new Map(); // customer_id -> { name, orders, spent }
let walkIn = 0;
for (const o of orders) {
  if (!o.customer_id) {
    walkIn += 1;
    continue;
  }
  const e = buyers.get(o.customer_id) ?? { name: o.customer_name || "Unnamed", orders: 0, spent: 0 };
  e.orders += 1;
  e.spent += num(o.total);
  buyers.set(o.customer_id, e);
}

// A buyer is "returning" if they had a counted order before this day.
const returning = new Set();
const ids = [...buyers.keys()];
for (let i = 0; i < ids.length; i += 100) {
  const params = new URLSearchParams({
    select: "customer_id",
    status: "eq.paid",
    fulfillment_status: "in.(processing,delivered,complete)",
    customer_id: `in.(${ids.slice(i, i + 100).join(",")})`,
    order: "id.asc",
  });
  params.append("list_at", `lt.${startOf(day)}`);
  for (const r of await rest("orders", params)) returning.add(r.customer_id);
}

const newlyRegistered = await (async () => {
  const params = new URLSearchParams({ select: "id", order: "id.asc" });
  params.append("created_at", `gte.${startOf(day)}`);
  params.append("created_at", `lt.${startOf(addDays(day, 1))}`);
  return (await rest("customers", params)).length;
})();

const topBuyers = [...buyers.values()].sort((a, b) => b.spent - a.spent || a.name.localeCompare(b.name)).slice(0, 5);

// ---------- the task ----------
const named = (list) => list.slice(0, 5).map((p, i) => [i + 1, p.name, usd(p.revenue), count(p.units)]);
const description = [
  `# Daily Insight – ${day}`,
  "",
  "## Sale Insight",
  `- **Orders:** ${count(orders.length)}`,
  `- **Revenue:** ${usd(revenue)} (${delta(revenue, prevRevenue)})`,
  `- **Average order:** ${usd(orders.length ? revenue / orders.length : 0)}`,
  `- **Delivery fees:** ${usd(sum(orders, "delivery_fee"))} · **Discounts:** ${usd(sum(orders, "discount"))}`,
  "",
  table(
    ["Payment method", "Orders", "Total"],
    [...byMethod.entries()].sort((a, b) => b[1].total - a[1].total).map(([k, v]) => [k, count(v.orders), usd(v.total)])
  ),
  "",
  "## Product Insight",
  `- **Items sold:** ${count(product.units)} across ${count(product.products)} products (item prices: ${usd(product.revenue)})`,
  "",
  "**Top products by revenue**",
  "",
  table(["#", "Product", "Revenue", "Units"], named(product.top_revenue ?? [])),
  "",
  "**Top products by units**",
  "",
  table(["#", "Product", "Revenue", "Units"], named(product.top_units ?? [])),
  "",
  "**By category**",
  "",
  table(["Category", "Revenue"], (product.by_category ?? []).slice(0, 8).map((c) => [c.name, usd(c.value)])),
  "",
  "**By business**",
  "",
  table(["Business", "Revenue"], (product.by_brand ?? []).map((c) => [c.name, usd(c.value)])),
  "",
  "## Customer Insight",
  `- **Customers who bought:** ${count(buyers.size)} (${count(buyers.size - returning.size)} new buyers, ${count(returning.size)} returning)`,
  `- **Orders without a customer:** ${count(walkIn)}`,
  `- **New customers registered:** ${count(newlyRegistered)}`,
  "",
  "**Top customers by spend**",
  "",
  table(["#", "Customer", "Orders", "Spent"], topBuyers.map((b, i) => [i + 1, b.name, count(b.orders), usd(b.spent)])),
  "",
  "_Sent automatically by NOVA POS. Counts paid orders that are Processing / Delivered / Complete, filed by the Orders list day (Phnom Penh)._",
].join("\n");

const name = `Daily Insight – ${day}`;

// A short version for the chat channel (chat doesn't draw tables): the headline
// figures plus a link to the task, which has the full report.
const chatMessage = (taskUrl) =>
  [
    `**${name}**`,
    `- Sales: ${count(orders.length)} orders, ${usd(revenue)} (${delta(revenue, prevRevenue)}), average ${usd(orders.length ? revenue / orders.length : 0)}`,
    `- Products: ${count(product.units)} items sold across ${count(product.products)} products`,
    ...(product.top_revenue ?? []).slice(0, 3).map((p, i) => `   ${i + 1}. ${p.name} – ${usd(p.revenue)}`),
    `- Customers: ${count(buyers.size)} bought (${count(buyers.size - returning.size)} new, ${count(returning.size)} returning), ${count(newlyRegistered)} newly registered`,
    ...(taskUrl ? [`Full report: ${taskUrl}`] : []),
  ].join("\n");

if (dryRun) {
  console.log(`${name}\n\n${description}\n\n--- chat message ---\n${chatMessage("https://app.clickup.com/t/<task>")}`);
  process.exit(0);
}

const res = await fetch(`https://api.clickup.com/api/v2/list/${encodeURIComponent(CLICKUP_LIST_ID)}/task`, {
  method: "POST",
  headers: { Authorization: CLICKUP_API_TOKEN, "Content-Type": "application/json" },
  body: JSON.stringify({ name, markdown_description: description }),
});
if (!res.ok) fail(`ClickUp returned HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
const task = await res.json();
console.log(`Created ClickUp task "${name}": ${task.url ?? task.id}`);

// Optional: also post the short version to a ClickUp Chat channel.
const { CLICKUP_WORKSPACE_ID, CLICKUP_CHANNEL_ID } = process.env;
if (CLICKUP_WORKSPACE_ID && CLICKUP_CHANNEL_ID) {
  const chat = await fetch(
    `https://api.clickup.com/api/v3/workspaces/${encodeURIComponent(CLICKUP_WORKSPACE_ID)}/chat/channels/${encodeURIComponent(CLICKUP_CHANNEL_ID)}/messages`,
    {
      method: "POST",
      headers: { Authorization: CLICKUP_API_TOKEN, "Content-Type": "application/json" },
      body: JSON.stringify({ type: "message", content_format: "text/md", content: chatMessage(task.url) }),
    }
  );
  if (!chat.ok) fail(`the task was created, but posting to the channel returned HTTP ${chat.status}: ${(await chat.text()).slice(0, 300)}`);
  console.log("Posted the summary to the ClickUp channel.");
} else {
  console.log("CLICKUP_WORKSPACE_ID / CLICKUP_CHANNEL_ID not set -- skipped the channel message.");
}
