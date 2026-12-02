import { cache } from "react";
import { supabaseAdmin } from "@/lib/supabase/server";
import { catalogForBrandSlug, configuredCatalogs } from "@/lib/websiteProducts/catalogs";
import { getWebsiteProduct, listWebsiteAddons, listWebsiteCategories, listWebsiteProducts } from "@/lib/websiteProducts/client";
import { countLowStock } from "@/lib/websiteProducts/stock";
import type { WebsiteCatalogId } from "@/lib/websiteProducts/types";
import { formatInvoiceNumber, invoiceMonthStamp, invoiceMonthStartIso } from "@/lib/invoiceNumber";
import { ppDay, ppDayEnd, ppDayStart, ppToday } from "@/lib/phnomPenhTime";
import { STOCK_TRACKING_START } from "@/lib/stockTracking";
import { buildDailyLedger, daysOfMonth, LEDGER_OWN_PREFIX, type DailyLedgerRow, type LedgerDeletion, type LedgerSiteItem } from "@/lib/dailyLedger";
import { COUNTED_FULFILLMENT_STATUSES } from "@/lib/orderStatus";
import { orderForBrandShare } from "@/lib/orderBrandShare";
import { ALL_PAYMENT_METHODS, type PaymentMethod } from "@/lib/paymentMethods";
import {
  computeGrossMargin,
  resolveMarginLines,
  SALE_TIME_COST_FROM,
  splitByWeight,
  summarizeCogsByDay,
  summarizeMarginLines,
  unitsSoldByCost,
  type MarginLine,
} from "@/lib/cogs";
import { productWeightGrams } from "@/lib/costControl";
import { readAllPages } from "@/lib/supabase/readAllPages";
import {
  getEffectiveProductCost,
  getEffectiveProductCosts,
  getLinkedStockCost10pcts,
  getLinkedStockOriginalCosts,
} from "@/lib/websiteProducts/purchaseCosts";
import type {
  Brand,
  CashReconciliation,
  Category,
  Expense,
  FulfillmentStatus,
  Order,
  Product,
} from "@/types/database";

export type ProductWithStock = Product & {
  stock_quantity: number;
  low_stock_threshold: number;
  site_link: { site: string; site_product_id: string; variation_id: string } | null;
};

// Sales/Stock fall back to brands[0] as the default brand when no ?brand= is
// given -- Bosba Premium Foods is the primary business, so it goes first
// regardless of alphabetical order (which would otherwise put BOSBA
// Drink&Snack first).
export const DEFAULT_BRAND_SLUG = "bosba-premium-foods";

// Sentinel "brand id" the Accountance page uses for its "All Businesses"
// view -- the queries below drop their brand_id filter entirely when they
// see it, combining all brands' rows instead of scoping to one.
export const ALL_BUSINESSES_ID = "all";

// The database returns at most 1000 rows per request, so a plain select over a
// big table is silently cut short (once there were >1000 orders, whole months
// vanished from the Dashboard). Reads every row, 1000 at a time -- the query
// needs a stable .order() so the pages don't overlap.
type RowPage<T> = {
  range(from: number, to: number): PromiseLike<{ data: T[] | null; error: { message: string } | null }>;
};
async function selectAll<T>(query: RowPage<T>): Promise<{ data: T[]; error: { message: string } | null }> {
  const out: T[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await query.range(from, from + 999);
    if (error) return { data: out, error };
    out.push(...(data ?? []));
    if (!data || data.length < 1000) return { data: out, error: null };
  }
}

// Every page asks for the businesses first and they almost never change (nothing in
// the app edits them), so the list is kept for a minute per server instance and
// shared by loads that overlap.
const BRANDS_TTL_MS = 60_000;
let brandsCache: { at: number; value: Promise<Brand[]> } | null = null;

export function getBrands(): Promise<Brand[]> {
  if (brandsCache && Date.now() - brandsCache.at < BRANDS_TTL_MS) return brandsCache.value;
  const value = loadBrands();
  const entry = { at: Date.now(), value };
  brandsCache = entry;
  // A failed read isn't kept, so the next load tries again.
  value.catch(() => {
    if (brandsCache === entry) brandsCache = null;
  });
  return value;
}

async function loadBrands(): Promise<Brand[]> {
  const { data, error } = await supabaseAdmin.from("brands").select("*").order("name");
  if (error) throw error;
  const brands = data ?? [];
  return brands.toSorted((a, b) =>
    a.slug === DEFAULT_BRAND_SLUG ? -1 : b.slug === DEFAULT_BRAND_SLUG ? 1 : 0
  );
}

type ProductRow = Product & {
  stock_levels: { quantity: number; low_stock_threshold: number } | null;
  product_site_links: { site: string; site_product_id: string; variation_id: string }[];
};

function mapProductRows(products: ProductRow[]): ProductWithStock[] {
  return products.map((p) => {
    const { stock_levels, product_site_links, ...product } = p;
    return {
      ...product,
      stock_quantity: stock_levels?.quantity ?? 0,
      low_stock_threshold: stock_levels?.low_stock_threshold ?? 0,
      site_link: product_site_links?.[0] ?? null,
    };
  });
}

export async function getCatalogForBrand(brandId: string): Promise<{
  categories: Category[];
  products: ProductWithStock[];
}> {
  const [{ data: categories, error: catError }, { data: products, error: prodError }] =
    await Promise.all([
      supabaseAdmin
        .from("categories")
        .select("*")
        .eq("brand_id", brandId)
        .order("sort_order"),
      // Embed stock_levels via its FK to products instead of a second
      // query with .in(productIds) -- that broke once a brand's catalog
      // grew past a few hundred products (URL length limit on the GET).
      supabaseAdmin
        .from("products")
        .select(
          "*, stock_levels(quantity, low_stock_threshold), product_site_links(site, site_product_id, variation_id)"
        )
        .eq("brand_id", brandId)
        .eq("is_active", true)
        .order("name"),
    ]);

  if (catError) throw catError;
  if (prodError) throw prodError;

  return { categories: categories ?? [], products: mapProductRows((products ?? []) as ProductRow[]) };
}

// Same as getCatalogForBrand, but filters by the brand's slug via an embedded
// join instead of its id -- lets the default-brand page load (no ?brand= in
// the URL, e.g. clicking Sales/Stock in the sidebar) start this fetch
// immediately in parallel with getBrands(), instead of waiting on getBrands()
// first just to resolve which id "the default brand" even is.
export async function getCatalogForBrandSlug(slug: string): Promise<{
  categories: Category[];
  products: ProductWithStock[];
}> {
  const [{ data: categories, error: catError }, { data: products, error: prodError }] =
    await Promise.all([
      supabaseAdmin
        .from("categories")
        .select("*, brands!inner(slug)")
        .eq("brands.slug", slug)
        .order("sort_order"),
      supabaseAdmin
        .from("products")
        .select(
          "*, stock_levels(quantity, low_stock_threshold), product_site_links(site, site_product_id, variation_id), brands!inner(slug)"
        )
        .eq("brands.slug", slug)
        .eq("is_active", true)
        .order("name"),
    ]);

  if (catError) throw catError;
  if (prodError) throw prodError;

  const cleanCategories = (categories ?? []).map(({ brands: _brands, ...c }) => c) as Category[];
  const cleanProducts = ((products ?? []) as (ProductRow & { brands: { slug: string } })[]).map(
    ({ brands: _brands, ...p }) => p as ProductRow
  );

  return { categories: cleanCategories, products: mapProductRows(cleanProducts) };
}

export type DailySalesSummary = {
  cashTotal: number;
  // Every non-cash method combined -- the "expected non-cash" figure cash
  // reconciliation needs. Was bankQrTotal back when bank_qr was the only
  // non-cash method.
  nonCashTotal: number;
  // Per-method totals (cash included), for the Reports view's payment
  // breakdown -- only methods with a nonzero total are included.
  paymentBreakdown: { method: PaymentMethod; total: number }[];
  orderCount: number;
  total: number;
};

export async function getDailySales(
  brandId: string,
  fromDate: string,
  toDate: string
): Promise<{ summary: DailySalesSummary; orders: Order[] }> {
  // One business's view of an order that spans several businesses (see
  // order_brands, migration 0058): only that business's share of the money.
  // "All businesses" reads the orders whole.
  const scoped = brandId !== ALL_BUSINESSES_ID;
  // Only the columns the Accountance page and its CSV use (plus the money fields a
  // business's share scales) -- a year of full order rows was ~3 MB, read and then
  // sent to the browser. The pages are read in parallel (see readAllPages).
  const columns = "id, subtotal, discount, tax, total, delivery_fee, payment_method, paid_at, list_at";
  const rows = await readAllPages<Order & { order_brands?: { share: number }[] }>((withCount) => {
    let query = supabaseAdmin
      .from("orders")
      .select(scoped ? `${columns}, order_brands!inner(brand_id, share)` : columns, {
        count: withCount ? "exact" : undefined,
      })
      .eq("status", "paid")
      .in("fulfillment_status", COUNTED_FULFILLMENT_STATUSES)
      // Counted on the order's list day (migration 0062): the day a Pre-Order was
      // changed to another status, else its own date.
      .gte("list_at", ppDayStart(fromDate))
      .lte("list_at", ppDayEnd(toDate));
    if (scoped) query = query.eq("order_brands.brand_id", brandId);
    return query.order("list_at", { ascending: false }).order("id");
  });
  // paid_at is swapped for that same day, so the charts and CSV built from these
  // orders bucket them where their revenue is counted.
  const orders = rows.map(({ order_brands, ...o }) =>
    orderForBrandShare({ ...o, paid_at: o.list_at ?? o.paid_at } as Order, Number(order_brands?.[0]?.share ?? 1))
  );
  // A paid order with no payment_method recorded (create_online_order()
  // allows it, and it can be cleared via Edit) still got paid somehow --
  // counted as cash, the POS's own default, rather than left out of every
  // bucket and only ever showing up in the Total revenue card.
  const totalsByMethod = new Map<PaymentMethod, number>();
  for (const o of orders) {
    const method = (o.payment_method ?? "cash") as PaymentMethod;
    totalsByMethod.set(method, (totalsByMethod.get(method) ?? 0) + o.total);
  }
  const cashTotal = totalsByMethod.get("cash") ?? 0;
  const paymentBreakdown = ALL_PAYMENT_METHODS.filter((m) => totalsByMethod.has(m)).map((method) => ({
    method,
    total: totalsByMethod.get(method) ?? 0,
  }));
  // Every paid order's own total -- i.e. what its invoice says. Kept as its
  // own sum (rather than summing the per-method buckets) so it stays
  // correct even if a method is ever missing from ALL_PAYMENT_METHODS.
  const total = orders.reduce((sum, o) => sum + o.total, 0);
  const nonCashTotal = total - cashTotal;

  return {
    summary: { cashTotal, nonCashTotal, paymentBreakdown, orderCount: orders.length, total },
    orders,
  };
}

export async function getReconciliation(
  brandId: string,
  date: string
): Promise<CashReconciliation | null> {
  // Reconciling counted cash only makes sense against one business's own
  // till -- there's no single "counted cash" figure across all 3 combined.
  if (brandId === ALL_BUSINESSES_ID) return null;
  const { data, error } = await supabaseAdmin
    .from("cash_reconciliations")
    .select("*")
    .eq("brand_id", brandId)
    .eq("reconciliation_date", date)
    .maybeSingle();

  if (error) throw error;
  return data;
}

// When each of a business's products last had its stock changed by hand (a Stock page edit,
// waste, ...) in the last `days` days -- product id -> ISO time of the latest change. Stock put
// back by a cancelled/deleted order isn't an update someone made, so it's left out. Powers the
// Stock page's "Recently updated" filter.
export async function getRecentStockUpdates(brandId: string, days: number): Promise<Map<string, string>> {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  const { data, error } = await selectAll(
    supabaseAdmin
      .from("stock_adjustments")
      .select("product_id, reason, created_at, products!inner(brand_id)")
      .eq("products.brand_id", brandId)
      .gte("created_at", since)
      .order("created_at", { ascending: false })
      .order("id")
  );
  if (error) throw error;
  const latest = new Map<string, string>();
  for (const r of data as unknown as { product_id: string; reason: string | null; created_at: string }[]) {
    if ((r.reason ?? "").startsWith("Order ")) continue;
    if (!latest.has(r.product_id)) latest.set(r.product_id, r.created_at);
  }
  return latest;
}

// What the Stock page shows for a business that has a website: the website's own products
// (and add-ons) and their stock. Returns the total units, the keys ("siteProductId::variationId")
// of everything that is on the website (so POS products that aren't -- old test items, items
// taken off the site -- can be left out), and the subset of keys whose stock is actually counted
// (add-ons and some products have no stock number, i.e. unlimited). null for a business with no
// website or one that can't be reached -- the caller then falls back to the POS stock.
export async function websiteStock(
  brandSlug: string
): Promise<{ units: number; keys: Set<string>; trackedKeys: Set<string> } | null> {
  const catalog = catalogForBrandSlug(brandSlug);
  if (!catalog) return null;
  try {
    const siteProducts = await listWebsiteProducts(catalog.id);
    let units = 0;
    const keys = new Set<string>();
    const trackedKeys = new Set<string>();
    const add = (key: string, stock: number | null | undefined) => {
      keys.add(key);
      if (stock !== null && stock !== undefined) {
        units += Number(stock);
        trackedKeys.add(key);
      }
    };
    for (const wp of siteProducts) {
      const isVariable = (wp.type === "variable" || wp.type === "variant") && (wp.variations?.length ?? 0) > 0;
      if (isVariable) {
        for (const v of wp.variations!) add(`${wp.id}::${v.id ?? ""}`, v.stock);
      } else {
        add(`${wp.id}::`, wp.stock);
      }
    }
    // The storefront's add-ons (rice, sauce, ...) are sold and restocked like products, so
    // they count too. A missing add-ons list just leaves them out.
    try {
      for (const a of await listWebsiteAddons(catalog.id)) add(`${a.id}::`, a.stock);
    } catch {
      // add-ons unreachable -- products alone still count
    }
    return { units, keys, trackedKeys };
  } catch {
    return null;
  }
}

export type StockUnits = {
  // Units in stock at the start of the range: the stock now, with everything that moved
  // stock since then undone (restocks, waste, orders). Follows the date picker.
  beginning: number;
  // Units added by hand (Stock page restocks) in the range, net of any taken back out by hand
  // -- order cancel/delete restocks are returns of stock already counted as sold, so they're left out.
  purchased: number;
  // Units sold to customers in the range (paid, counted fulfillment statuses).
  sold: number;
  // The units sold to customers in the range (same as `sold`).
  ending: number;
  // The products behind `purchased`: each product's net stock added by hand in the range and when
  // it was last changed (newest first). Products whose changes cancel out are left out.
  purchasedItems: { productId: string; name: string; quantity: number; lastAt: string }[];
};

// Unit counts behind the COGS tab's inventory boxes, synced with the Stock page: for a business
// with a website, only products that are on the website count (their stock, the stock added
// to them, and the sales of them) -- not old test items that were never on it. Beginning is the
// stock at the start of the range, Purchased is the stock added in the range, Ending is the
// stock sold to customers in the range. Only from the tracking start day on; a range wholly
// before it has no figures.
export async function getStockUnits(
  brandId: string,
  requestedFromDate: string,
  toDate: string
): Promise<StockUnits | null> {
  if (toDate < STOCK_TRACKING_START) return null;
  const fromDate = requestedFromDate < STOCK_TRACKING_START ? STOCK_TRACKING_START : requestedFromDate;
  const scoped = brandId !== ALL_BUSINESSES_ID;
  const from = ppDayStart(fromDate);
  const to = ppDayEnd(toDate);

  let soldQuery = supabaseAdmin
    .from("order_items")
    .select("product_id, quantity, products!inner(brand_id), orders!inner(status, list_at)")
    .eq("orders.status", "paid")
    .in("orders.fulfillment_status", COUNTED_FULFILLMENT_STATUSES)
    .gte("orders.list_at", from)
    .lte("orders.list_at", to);
  let addedQuery = supabaseAdmin
    .from("stock_adjustments")
    .select("product_id, delta, reason, created_at, products!inner(brand_id, name)")
    .eq("category", "other")
    .gte("created_at", from)
    .lte("created_at", to);
  // Everything that moved stock from the start of the range until now, to wind today's stock
  // back to the start: every logged adjustment, every order line (an order takes its stock out
  // when it's created; a cancel/delete puts it back as a logged adjustment), and the ingredients
  // a recipe line used.
  let movedAdjustmentsQuery = supabaseAdmin
    .from("stock_adjustments")
    .select("product_id, delta, products!inner(brand_id)")
    .gte("created_at", from);
  let movedLinesQuery = supabaseAdmin
    .from("order_items")
    .select("product_id, quantity, products!inner(brand_id), orders!inner(created_at)")
    .gte("orders.created_at", from);
  const movedIngredientsQuery = supabaseAdmin
    .from("order_item_ingredients")
    .select("ingredient_product_id, quantity")
    .gte("created_at", from);
  let productsQuery = supabaseAdmin
    .from("products")
    .select("id, brand_id, stock_levels(quantity), product_site_links(site_product_id, variation_id)")
    .eq("is_active", true);
  if (scoped) {
    soldQuery = soldQuery.eq("products.brand_id", brandId);
    addedQuery = addedQuery.eq("products.brand_id", brandId);
    movedAdjustmentsQuery = movedAdjustmentsQuery.eq("products.brand_id", brandId);
    movedLinesQuery = movedLinesQuery.eq("products.brand_id", brandId);
    productsQuery = productsQuery.eq("brand_id", brandId);
  }

  const [sold, added, movedAdjustments, movedLines, movedIngredients, products, brandList] = await Promise.all([
    selectAll(soldQuery.order("id")),
    selectAll(addedQuery.order("id")),
    selectAll(movedAdjustmentsQuery.order("id")),
    selectAll(movedLinesQuery.order("id")),
    selectAll(movedIngredientsQuery.order("id")),
    selectAll(productsQuery.order("id")),
    getBrands(),
  ]);
  if (sold.error) throw sold.error;
  if (added.error) throw added.error;
  if (movedAdjustments.error) throw movedAdjustments.error;
  if (movedLines.error) throw movedLines.error;
  if (movedIngredients.error) throw movedIngredients.error;
  if (products.error) throw products.error;

  type SiteLink = { site_product_id: string; variation_id: string | null };
  const posProducts = products.data as unknown as {
    id: string;
    brand_id: string;
    stock_levels: { quantity: number } | { quantity: number }[] | null;
    product_site_links: SiteLink | SiteLink[] | null;
  }[];

  // Per business: the website's stock and product keys, or (no website / unreachable) the POS stock.
  const brands = brandList.filter((b) => !scoped || b.id === brandId);
  const websites = new Map(
    await Promise.all(brands.map(async (b) => [b.id, await websiteStock(b.slug)] as const))
  );

  let stockNow = 0;
  const counted = new Set<string>(); // POS products that are part of the Stock page's list
  const tracked = new Set<string>(); // ...of which the stock is a real number (not unlimited)
  for (const b of brands) {
    const site = websites.get(b.id) ?? null;
    const brandProducts = posProducts.filter((p) => p.brand_id === b.id);
    if (!site) {
      for (const p of brandProducts) {
        const level = Array.isArray(p.stock_levels) ? p.stock_levels[0] : p.stock_levels;
        stockNow += Number(level?.quantity ?? 0);
        counted.add(p.id);
        tracked.add(p.id);
      }
      continue;
    }
    stockNow += site.units;
    for (const p of brandProducts) {
      const links = Array.isArray(p.product_site_links)
        ? p.product_site_links
        : p.product_site_links
          ? [p.product_site_links]
          : [];
      const keys = links.map((l) => `${l.site_product_id}::${l.variation_id ?? ""}`);
      if (keys.some((k) => site.keys.has(k))) counted.add(p.id);
      if (keys.some((k) => site.trackedKeys.has(k))) tracked.add(p.id);
    }
  }

  const soldUnits = (sold.data as unknown as { product_id: string; quantity: number }[])
    .filter((r) => counted.has(r.product_id))
    .reduce((s, r) => s + Number(r.quantity), 0);
  // Net of the stock added by hand and the stock taken back out by hand (a Stock page edit
  // down, e.g. fixing a mistaken add), so an add that's undone doesn't stay counted.
  const addedByProduct = new Map<string, { productId: string; name: string; quantity: number; lastAt: string }>();
  for (const r of added.data as unknown as {
    product_id: string;
    delta: number;
    reason: string | null;
    created_at: string;
    products: { name: string } | null;
  }[]) {
    if (!counted.has(r.product_id) || (r.reason ?? "").startsWith("Order ")) continue;
    const item = addedByProduct.get(r.product_id) ?? {
      productId: r.product_id,
      name: r.products?.name ?? "—",
      quantity: 0,
      lastAt: r.created_at,
    };
    item.quantity += Number(r.delta);
    if (r.created_at > item.lastAt) item.lastAt = r.created_at;
    addedByProduct.set(r.product_id, item);
  }
  const purchased = Math.max(
    0,
    [...addedByProduct.values()].reduce((s, i) => s + i.quantity, 0)
  );
  const purchasedItems = [...addedByProduct.values()]
    .map((i) => ({ ...i, quantity: round2(i.quantity) }))
    .filter((i) => i.quantity !== 0)
    .sort((a, b) => b.lastAt.localeCompare(a.lastAt));

  // Net stock change since the start of the range, for products whose stock is counted; stock
  // now minus that is the stock at the start.
  const netChange =
    (movedAdjustments.data as unknown as { product_id: string; delta: number }[])
      .filter((r) => tracked.has(r.product_id))
      .reduce((s, r) => s + Number(r.delta), 0) -
    (movedLines.data as unknown as { product_id: string; quantity: number }[])
      .filter((r) => tracked.has(r.product_id))
      .reduce((s, r) => s + Number(r.quantity), 0) -
    (movedIngredients.data as unknown as { ingredient_product_id: string; quantity: number }[])
      .filter((r) => tracked.has(r.ingredient_product_id))
      .reduce((s, r) => s + Number(r.quantity), 0);

  return {
    beginning: round2(stockNow - netChange),
    purchased: round2(purchased),
    sold: round2(soldUnits),
    ending: round2(soldUnits),
    purchasedItems,
  };
}

// Dashboard "Top Products" counts items sold at a unit price above this ($): 0 = every product that was sold for
// money, ranked by sales amount (it used to leave out anything priced $20 or less).
export const TOP_PRODUCT_MIN_PRICE = 0;

export type DashboardStats = {
  totalRevenue: number;
  orderCount: number;
  totalProducts: number;
  dailyRevenue: { date: string; total: number }[];
  dailyOrders: { date: string; total: number }[];
  // Same two series, split out per brand -- lets the dashboard charts switch
  // between "all businesses" (the series above) and a single business's own
  // day/month/year earnings.
  byBrand: {
    brandId: string;
    brandName: string;
    dailyRevenue: { date: string; total: number }[];
    dailyOrders: { date: string; total: number }[];
  }[];
  // Best sellers in the selected range: branches ranked by revenue, top 20
  // products ranked by sales amount (dashboard_stats, migration 0101).
  topBranches: { name: string; revenue: number; orders: number }[];
  topProducts: { name: string; quantity: number; revenue: number }[];
  // Same [fromDate, toDate] scope as totalRevenue/orderCount -- see
  // getCogsSummary, which this reuses the same filtering logic from, for the
  // equivalent numbers scoped to Accountance's own picker instead.
  totalCogs: number;
  hasUnknownCost: boolean;
  grossProfit: number;
  grossMarginPct: number | null;
  wasteCost: number;
  promotionCost: number;
  // Delivery fees charged on the paid orders in the selected range (a part of
  // each order's total, so it's already inside totalRevenue).
  deliveryFees: number;
  // Expenses logged (Accountance > Expenses) with an expense date in the same
  // [fromDate, toDate] range and business.
  expenseTotal: number;
  totalExpenses: number;
};

// Total products across the three storefront catalogs (what the Sales/Stock
// screens actually sell), not the POS `products` table, which still holds a
// much larger seeded catalog that no longer matches the websites. Hits 3
// external APIs, so the dashboard streams this in separately rather than
// blocking its first paint on it.
export async function getWebsiteProductTotal(): Promise<number | null> {
  const catalogs = configuredCatalogs();
  if (catalogs.length === 0) return null;
  const results = await Promise.allSettled(catalogs.map((c) => listWebsiteProducts(c.id)));
  const ok = results.filter(
    (r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof listWebsiteProducts>>> =>
      r.status === "fulfilled"
  );
  if (ok.length === 0) return null;
  return ok.reduce((sum, r) => sum + r.value.length, 0);
}

// Matches the Stock page: for a brand with a storefront, the site's own
// `stock` field (what staff actually see and edit there) is the number that
// counts, not the internal stock_levels table -- otherwise this stat
// disagrees with what the Stock page itself shows for the same brands. Only
// a brand with no storefront configured falls back to the internal
// per-product threshold.
//
// Hits the storefront APIs, so the dashboard streams it in its own Suspense
// boundaries (card + banner) instead of blocking the stats on it; `cache`
// shares the one lookup between them within a request.
export const getLowStockCount = cache(async (): Promise<number> => {
  const catalogs = configuredCatalogs();

  const [websiteResults, brands] = await Promise.all([
    Promise.allSettled(catalogs.map((c) => listWebsiteProducts(c.id))),
    getBrands(),
  ]);

  // Count per sellable unit (each size of a "variable" product separately),
  // the same way the Stock page's own "Low stock" filter does -- counting only
  // parent products here made this stat disagree with what staff see there.
  const websiteLowStock = websiteResults
    .filter((r) => r.status === "fulfilled")
    .reduce((sum, r) => sum + countLowStock(r.value), 0);

  const linkedSlugs = new Set(catalogs.map((c) => c.brandSlug));
  const unlinkedBrandIds = brands.filter((b) => !linkedSlugs.has(b.slug)).map((b) => b.id);
  if (unlinkedBrandIds.length === 0) return websiteLowStock;

  const { data: stockRows, error } = await supabaseAdmin
    .from("stock_levels")
    .select("quantity, low_stock_threshold, products!inner(is_active, brand_id)")
    .eq("products.is_active", true)
    .in("products.brand_id", unlinkedBrandIds)
    .gt("low_stock_threshold", 0);
  if (error) throw error;

  // Excludes quantity 0 -- most products in this system have never had a
  // real count entered and sit at 0 by default, so counting those as "low"
  // would make this stat mostly reflect untracked inventory instead of
  // products that are actually running out.
  const internalLowStock = (stockRows ?? []).filter(
    (s) => s.quantity > 0 && s.quantity <= s.low_stock_threshold
  ).length;

  return websiteLowStock + internalLowStock;
});

// One paid-order total per business per Phnom Penh day (all history) -- the only
// shape the dashboard's cards, Top Branch list and daily charts need.
type OrderDayRow = {
  brand_id: string;
  brand_name: string;
  day: string;
  revenue: number;
  // Orders touching this business -- a mixed order counts once in each of its
  // businesses, so don't add these up across businesses.
  orders: number;
  delivery_fees: number;
  // Adds up to 1 per order across its businesses: the right count for an
  // "All businesses" total (see migration 0058).
  order_share: number;
};

// What the dashboard_stats() function returns (numerics may arrive as strings).
type DashboardStatsRow = {
  order_days: OrderDayRow[];
  product_count: number;
  top_products: { name: string | null; quantity: number; revenue: number }[];
  known_cogs: number;
  uncosted_lines: { product_id: string; quantity: number }[];
  waste_cost: number;
  promotion_cost: number;
  expense_total: number;
};

// The Dashboard's figures take ~1 s to work out (and its two filters can ask for the
// same range again), so a result is kept for a short while per business and range,
// and shared by loads that overlap. Per server instance only: a new order or
// expense can take up to DASHBOARD_TTL_MS to show up here.
const DASHBOARD_TTL_MS = 30_000;
const DASHBOARD_CACHE_MAX = 40;
const dashboardCache = new Map<string, { at: number; value: Promise<DashboardStats> }>();

export function getDashboardStats(brandId: string, fromDate: string, toDate: string): Promise<DashboardStats> {
  const key = `${brandId}|${fromDate}|${toDate}`;
  const hit = dashboardCache.get(key);
  if (hit && Date.now() - hit.at < DASHBOARD_TTL_MS) return hit.value;
  const value = computeDashboardStats(brandId, fromDate, toDate);
  const entry = { at: Date.now(), value };
  dashboardCache.set(key, entry);
  // A failed read isn't kept, and the oldest entries go first so the map stays small.
  value.catch(() => {
    if (dashboardCache.get(key) === entry) dashboardCache.delete(key);
  });
  while (dashboardCache.size > DASHBOARD_CACHE_MAX) dashboardCache.delete(dashboardCache.keys().next().value!);
  return value;
}

async function computeDashboardStats(
  brandId: string,
  fromDate: string,
  toDate: string
): Promise<DashboardStats> {
  // The Margin Report (used for Total COGS below) doesn't depend on the stats,
  // so it starts now and runs alongside them instead of after.
  const marginPromise = getMarginReport(brandId, fromDate, toDate).catch(() => null);

  // One database call: every figure below is summed in PostgreSQL (migration
  // 0071's dashboard_stats), so no orders / order lines / expenses reach Node.
  const { data, error } = await supabaseAdmin.rpc("dashboard_stats", {
    p_statuses: COUNTED_FULFILLMENT_STATUSES,
    p_brand_id: brandId === ALL_BUSINESSES_ID ? null : brandId,
    p_from: ppDayStart(fromDate),
    p_to: ppDayEnd(toDate),
    p_from_day: fromDate,
    p_to_day: toDate,
    p_min_price: TOP_PRODUCT_MIN_PRICE,
  });
  if (error) throw error;
  const stats = data as DashboardStatsRow;
  const totalProducts = Number(stats.product_count);
  const orderDays: OrderDayRow[] = stats.order_days.map((r) => ({
    ...r,
    revenue: Number(r.revenue),
    orders: Number(r.orders),
    delivery_fees: Number(r.delivery_fees),
    order_share: Number(r.order_share ?? r.orders),
  }));

  const expenseTotal = round2(Number(stats.expense_total));
  const wasteCost = round2(Number(stats.waste_cost));
  const promotionCost = round2(Number(stats.promotion_cost));

  // Scoped to the selected [fromDate, toDate] range (the Dashboard's own
  // Day/Week/Month/Quarter/Year picker, same semantics as Accountance's) --
  // not all-time, so these headline numbers match whatever period is picked
  // instead of only ever growing.
  const inRange = (dateStr: string) => dateStr >= fromDate && dateStr <= toDate;
  const daysInRange = orderDays.filter((d) => inRange(d.day));
  const totalRevenue = daysInRange.reduce((sum, d) => sum + d.revenue, 0);
  // Charts: a mixed order is split between its businesses (shares add up to 1 per order).
  const ordersIn = (d: OrderDayRow) => d.order_share;
  const deliveryFees = round2(daysInRange.reduce((sum, d) => sum + d.delivery_fees, 0));

  // Best sellers in the selected range, both ranked by revenue (units sold
  // shown alongside for products).
  const branchTotals = new Map<string, { name: string; revenue: number; orders: number }>();
  for (const d of daysInRange) {
    const e = branchTotals.get(d.brand_id) ?? { name: d.brand_name, revenue: 0, orders: 0 };
    e.revenue += d.revenue;
    branchTotals.set(d.brand_id, e);
  }
  // Orders per business are counted the way the Orders page does: each order once,
  // under its own business (a mixed order is not repeated), so the numbers match.
  await Promise.all(
    Array.from(branchTotals.entries()).map(async ([id, e]) => {
      const { count, error: countError } = await supabaseAdmin
        .from("orders")
        .select("id", { count: "exact", head: true })
        .eq("status", "paid")
        .in("fulfillment_status", COUNTED_FULFILLMENT_STATUSES)
        .eq("brand_id", id)
        .gte("list_at", ppDayStart(fromDate))
        .lte("list_at", ppDayEnd(toDate));
      if (countError) throw countError;
      e.orders = count ?? 0;
    })
  );
  const orderCount = Array.from(branchTotals.values()).reduce((sum, b) => sum + b.orders, 0);
  const topBranches = Array.from(branchTotals.values())
    .map((b) => ({ ...b, revenue: round2(b.revenue) }))
    .sort((a, b) => b.revenue - a.revenue);

  // Total COGS is the Margin Report's: the sum of the products that have a Total
  // COGS there (a product with no cost price adds nothing), so the two match.
  const marginRows = await marginPromise;
  let totalCogs: number;
  let hasUnknownCost: boolean;
  if (marginRows) {
    totalCogs = round2(marginRows.reduce((sum, r) => sum + (r.totalCogs ?? 0), 0));
    hasUnknownCost = marginRows.some((r) => r.totalCogs === null);
  } else {
    // Margin Report unavailable: lines with no recorded cogs are priced from the
    // product's current cost (one lookup per product); the rest was already summed
    // in the database.
    const uncosted = await sumCogsWithFallback(
      stats.uncosted_lines.map((l) => ({ product_id: l.product_id, quantity: Number(l.quantity), cogs: null }))
    );
    totalCogs = round2(Number(stats.known_cogs) + uncosted.totalCogs);
    hasUnknownCost = uncosted.hasUnknownCost;
  }
  const topProducts = stats.top_products.map((p) => ({
    name: p.name ?? "—",
    quantity: Number(p.quantity),
    revenue: Number(p.revenue),
  }));
  // Total expenses = Total COGS + Expenses + Delivery Fees; Gross Profit = revenue - Total expenses.
  const totalExpenses = round2(totalCogs + expenseTotal + deliveryFees);
  const grossProfit = round2(totalRevenue - totalExpenses);
  const grossMarginPct = totalRevenue === 0 ? null : round2((grossProfit / totalRevenue) * 10000) / 100;


  // One row per calendar day that had any revenue -- the client buckets this
  // into weeks/months/years and lets staff page back through history, rather
  // than the server only ever computing "this week/month/year".
  const dailyTotals = new Map<string, number>();
  for (const o of orderDays) {
    dailyTotals.set(o.day, (dailyTotals.get(o.day) ?? 0) + o.revenue);
  }
  const dailyRevenue = Array.from(dailyTotals.entries())
    .map(([date, total]) => ({ date, total }))
    .sort((a, b) => (a.date < b.date ? -1 : 1));

  // Same idea, but counting orders instead of summing their totals.
  const dailyOrderCounts = new Map<string, number>();
  for (const o of orderDays) {
    dailyOrderCounts.set(o.day, (dailyOrderCounts.get(o.day) ?? 0) + ordersIn(o));
  }
  const dailyOrders = Array.from(dailyOrderCounts.entries())
    .map(([date, total]) => ({ date, total: Math.round(total) }))
    .sort((a, b) => (a.date < b.date ? -1 : 1));

  // Same two series again, this time bucketed per brand -- so "how much did
  // this one business earn" can be read off the same charts as the
  // all-businesses total above, instead of only ever showing the combined
  // number.
  const brandRevenue = new Map<string, { name: string; daily: Map<string, number> }>();
  const brandOrderCounts = new Map<string, { name: string; daily: Map<string, number> }>();
  for (const o of orderDays) {
    const name = o.brand_name;

    const revEntry = brandRevenue.get(o.brand_id) ?? { name, daily: new Map<string, number>() };
    revEntry.daily.set(o.day, (revEntry.daily.get(o.day) ?? 0) + o.revenue);
    brandRevenue.set(o.brand_id, revEntry);

    const countEntry = brandOrderCounts.get(o.brand_id) ?? { name, daily: new Map<string, number>() };
    countEntry.daily.set(o.day, (countEntry.daily.get(o.day) ?? 0) + o.orders);
    brandOrderCounts.set(o.brand_id, countEntry);
  }
  const byBrand = Array.from(brandRevenue.keys()).map((brandId) => {
    const rev = brandRevenue.get(brandId)!;
    const counts = brandOrderCounts.get(brandId);
    return {
      brandId,
      brandName: rev.name,
      dailyRevenue: Array.from(rev.daily.entries())
        .map(([date, total]) => ({ date, total }))
        .sort((a, b) => (a.date < b.date ? -1 : 1)),
      dailyOrders: Array.from(counts?.daily.entries() ?? [])
        .map(([date, total]) => ({ date, total }))
        .sort((a, b) => (a.date < b.date ? -1 : 1)),
    };
  });

  return {
    totalRevenue,
    orderCount,
    totalProducts: totalProducts ?? 0,
    dailyRevenue,
    dailyOrders,
    byBrand,
    topBranches,
    topProducts,
    totalCogs,
    hasUnknownCost,
    grossProfit,
    grossMarginPct,
    wasteCost,
    promotionCost,
    deliveryFees,
    expenseTotal,
    totalExpenses,
  };
}

export type OrderListRow = {
  id: string;
  invoiceNumber: string | null;
  brandId: string;
  brandName: string;
  customerName: string | null;
  customerPhone: string | null;
  total: number;
  fulfillmentStatus: FulfillmentStatus;
  paidAt: string | null;
  // The day the list files the order under: the day it was changed away from
  // Pre-Order if it was, else paidAt. paidAt itself (and the invoice number
  // worked out from it) never moves.
  listAt: string | null;
  deliveryAt: string | null;
  settledAt: string | null;
  // Flagged Unpaid from the list's row menu (migration 0059).
  isUnpaid: boolean;
  // Placed by the customer on a storefront website (channel "online"), not at the POS.
  isWebsite: boolean;
  // Untagged orders (payment_method null) are treated as cash, same as reporting.
  paymentMethod: PaymentMethod;
};

export type OrdersListParams = {
  status?: FulfillmentStatus;
  // Only orders flagged Unpaid that aren't cancelled (nothing is owed on those).
  unpaid?: boolean;
  brandId?: string;
  // Where the order was placed: on a storefront website, or at the POS.
  source?: "website" | "pos";
  // Untagged orders (payment_method null) count as cash, same as reporting.
  paymentMethod?: PaymentMethod;
  q?: string;
  from?: string; // YYYY-MM-DD, Phnom Penh day
  to?: string; // YYYY-MM-DD, Phnom Penh day
  page?: number;
  limit?: number;
  // Only the number of matches (`total`), no rows -- one head-only count query,
  // without reading orders or working out invoice numbers. For the Orders page's
  // summary cards.
  countOnly?: boolean;
};

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

// [start, end) of a YYYYMM invoice month as UTC ISO instants (Phnom Penh, UTC+7).
function invoiceMonthRange(stamp: string): { start: string; end: string } {
  const y = Number(stamp.slice(0, 4));
  const m = Number(stamp.slice(4, 6)) - 1;
  const off = 7 * 60 * 60_000;
  return {
    start: new Date(Date.UTC(y, m, 1) - off).toISOString(),
    end: new Date(Date.UTC(y, m + 1, 1) - off).toISOString(),
  };
}

// One page of paid orders (filters + paging applied in the database) plus the
// total number of matches, so the page never loads the whole orders table.
export async function getOrdersList(
  params: OrdersListParams = {}
): Promise<{ rows: OrderListRow[]; total: number }> {
  const { status, brandId, from, to } = params;
  const limit = params.limit ?? 50;
  const offset = ((params.page ?? 1) - 1) * limit;
  const q = params.q?.trim() ?? "";

  // `*` rather than an explicit column list so the page still loads if the
  // 0020 delivery_at migration hasn't been applied yet (o.delivery_at is
  // just undefined until then).
  let query = supabaseAdmin
    .from("orders")
    .select(
      params.countOnly ? "id" : "*, brands!orders_brand_id_fkey(name)",
      { count: "exact", head: params.countOnly }
    )
    .eq("status", "paid");
  // By list_at, not paid_at: a Pre-Order that was changed to another status is
  // filed under the day of that change (migration 0062) while the order keeps
  // its own date and invoice number.
  // Orders delivered on one day share the same list_at (its delivery time), so paid_at
  // breaks the tie -- invoice numbers follow paid_at -- then id keeps pages stable.
  if (!params.countOnly) query = query.order("list_at", { ascending: false }).order("paid_at", { ascending: false }).order("id").range(offset, offset + limit - 1);

  if (status) query = query.eq("fulfillment_status", status);
  if (params.source) query = query.eq("channel", params.source === "website" ? "online" : "pos");
  // Untagged orders (payment_method null) count as cash everywhere else in the
  // app (reporting), so the Cash filter has to match those too.
  if (params.paymentMethod === "cash") query = query.or("payment_method.eq.cash,payment_method.is.null");
  else if (params.paymentMethod) query = query.eq("payment_method", params.paymentMethod);
  if (params.unpaid) query = query.eq("is_unpaid", true).neq("fulfillment_status", "cancelled");
  // Only orders whose business (the Business column) is the chosen one -- a mixed
  // order shows under its main business, not under every business it touches.
  if (brandId) query = query.eq("brand_id", brandId);
  if (from && DAY_RE.test(from)) query = query.gte("list_at", `${from}T00:00:00+07:00`);
  if (to && DAY_RE.test(to)) query = query.lte("list_at", `${to}T23:59:59.999+07:00`);

  if (q) {
    // A full invoice number (YYYYMM-N) is derived, not stored: resolve it to
    // the N-th paid order of that month.
    const invoice = /^(\d{4})(0[1-9]|1[0-2])-(\d+)$/.exec(q);
    // A hand-typed number (migration 0087) is stored, so it matches directly.
    const { data: custom } = await supabaseAdmin
      .from("orders")
      .select("id")
      .eq("status", "paid")
      .eq("custom_invoice_number", q)
      .limit(1);
    if (custom?.length) {
      query = query.eq("id", custom[0].id);
    } else if (invoice) {
      const { start, end } = invoiceMonthRange(invoice[1] + invoice[2]);
      const n = Number(invoice[3]);
      const { data: hit } = await supabaseAdmin
        .from("orders")
        .select("id")
        .eq("status", "paid")
        .gte("paid_at", start)
        .lt("paid_at", end)
        .order("paid_at", { ascending: true })
        .order("id")
        .range(n - 1, n - 1);
      if (!hit?.length) return { rows: [], total: 0 };
      query = query.eq("id", hit[0].id);
    } else {
      // Quoted so a comma/parenthesis in the search isn't parsed as filter syntax.
      const pattern = `"%${q.replace(/[\\"]/g, "\\$&")}%"`;
      query = query.or(`customer_name.ilike.${pattern},customer_phone.ilike.${pattern}`);
    }
  }

  const { data, error, count } = await query;
  if (error) throw error;
  if (params.countOnly) return { rows: [], total: count ?? 0 };

  type Row = {
    id: string;
    brand_id: string;
    customer_name: string | null;
    customer_phone: string | null;
    total: number;
    fulfillment_status: FulfillmentStatus;
    paid_at: string | null;
    delivery_at: string | null;
    settled_at?: string | null;
    list_at?: string | null;
    is_unpaid?: boolean;
    channel?: string;
    custom_invoice_number?: string | null;
    payment_method?: PaymentMethod | null;
    brands: { name: string } | null;
  };

  // Within one day the time of day doesn't matter (a 12 PM and a 6 PM delivery are the
  // same day): newest day first, then by invoice order (paid_at), within this page.
  const sorted = [...((data ?? []) as unknown as Row[])].sort((a, b) => {
    const da = ppDay(a.list_at ?? a.paid_at);
    const db = ppDay(b.list_at ?? b.paid_at);
    if (da !== db) return da < db ? 1 : -1;
    return (b.paid_at ?? "") < (a.paid_at ?? "") ? -1 : (b.paid_at ?? "") > (a.paid_at ?? "") ? 1 : 0;
  });

  const rows: OrderListRow[] = sorted.map((o) => ({
    id: o.id,
    // A number typed in by hand wins over the YYYYMM-N one worked out below.
    invoiceNumber: o.custom_invoice_number ?? null,
    brandId: o.brand_id,
    brandName: o.brands?.name ?? "—",
    customerName: o.customer_name,
    customerPhone: o.customer_phone,
    total: o.total,
    fulfillmentStatus: o.fulfillment_status,
    paidAt: o.paid_at,
    listAt: o.list_at ?? o.paid_at,
    deliveryAt: o.delivery_at ?? null,
    settledAt: o.settled_at ?? null,
    isUnpaid: o.is_unpaid ?? false,
    isWebsite: o.channel === "online",
    paymentMethod: o.payment_method ?? "cash",
  }));

  // Date-based invoice numbers (YYYYMM-N): an order's number is its position
  // among ALL paid orders of its Phnom Penh month, oldest first. For each month
  // on this page, count the earlier orders (base) and list the orders from the
  // page's oldest to newest, so numbering matches regardless of filters/paging.
  // Counted in the database in one call (migration 0076); if that isn't applied
  // yet, fall back to the per-month queries below (slower) -- same numbers.
  const { data: seqs, error: seqError } = await supabaseAdmin.rpc("invoice_sequence", {
    p_order_ids: rows.filter((r) => r.paidAt).map((r) => r.id),
  });
  if (!seqError && seqs) {
    const seqById = seqs as unknown as Record<string, number>;
    for (const r of rows) {
      const n = seqById[r.id];
      if (n && !r.invoiceNumber) r.invoiceNumber = formatInvoiceNumber(r.paidAt, Number(n));
    }
    return { rows, total: count ?? 0 };
  }
  if (seqError && seqError.code !== "PGRST202") throw new Error(seqError.message);

  const byMonth = new Map<string, OrderListRow[]>();
  for (const r of rows) {
    if (!r.paidAt) continue;
    const key = invoiceMonthStamp(r.paidAt);
    const group = byMonth.get(key);
    if (group) group.push(r);
    else byMonth.set(key, [r]);
  }
  await Promise.all(
    [...byMonth.entries()].map(async ([stamp, group]) => {
      const times = group.map((r) => r.paidAt!).sort();
      const minPaid = times[0];
      const maxPaid = times[times.length - 1];
      const { start } = invoiceMonthRange(stamp);
      const [{ count: before }, { data: span }] = await Promise.all([
        supabaseAdmin
          .from("orders")
          .select("id", { count: "exact", head: true })
          .eq("status", "paid")
          .gte("paid_at", start)
          .lt("paid_at", minPaid),
        supabaseAdmin
          .from("orders")
          .select("id")
          .eq("status", "paid")
          .gte("paid_at", minPaid)
          .lte("paid_at", maxPaid)
          .order("paid_at", { ascending: true })
          .order("id"),
      ]);
      const seq = new Map((span ?? []).map((o, i) => [o.id as string, (before ?? 0) + i + 1]));
      for (const r of group) {
        const n = seq.get(r.id);
        if (n && !r.invoiceNumber) r.invoiceNumber = formatInvoiceNumber(r.paidAt, n);
      }
    })
  );

  return { rows, total: count ?? 0 };
}

// Counts for the Orders summary cards + header badge, over every paid order
// (head-only count queries, no rows transferred).
export async function getOrdersSummary(): Promise<{
  total: number;
  newToday: number;
  preOrders: number;
  inProgress: number;
}> {
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Phnom_Penh" });
  const paid = () =>
    supabaseAdmin.from("orders").select("id", { count: "exact", head: true }).eq("status", "paid");
  const [total, newToday, preOrders, inProgress] = await Promise.all([
    paid(),
    paid().eq("fulfillment_status", "new_order").gte("paid_at", `${today}T00:00:00+07:00`),
    paid().eq("fulfillment_status", "pre_order"),
    paid().in("fulfillment_status", ["new_order", "processing"]),
  ]);
  return {
    total: total.count ?? 0,
    newToday: newToday.count ?? 0,
    preOrders: preOrders.count ?? 0,
    inProgress: inProgress.count ?? 0,
  };
}

export type InvoiceData = {
  order: Order;
  // Date-based number (YYYYMM-N) computed from paid_at -- see
  // src/lib/invoiceNumber.ts. Falls back to a short order-id tag if the order
  // has no paid_at yet.
  invoiceNumber: string;
  brandName: string;
  brandSlug: string | null;
  brandLogoUrl: string | null;
  customerAddress: string | null;
  items: {
    productId: string;
    name: string;
    unit: string;
    quantity: number;
    unitPrice: number;
    lineTotal: number;
    // Custom size sold on the line ("100g"), null for a full-size line.
    sizeLabel: string | null;
    // The product's Khmer name, printed under the English one.
    nameKm: string | null;
    // The unit written in Khmer, printed with the English unit.
    unitKm: string | null;
    // The weight text shown for the product on its website listing and in
    // Stock ("1pc (125g)"), printed after the name. null when the product has
    // none, the name already says it, or the line is a custom size.
    weightLabel: string | null;
    // The product's picture, shown in a pop-up when its row on the order page is clicked.
    imageUrl: string | null;
  }[];
};

// The weight text the storefront shows per product ("1pc (125g)"), keyed by
// POS product id. Looked up live from the storefront (best-effort -- a hiccup
// just means no label) and kept briefly so a bulk invoice run doesn't ask for
// the same listing again for every order.
const siteWeightCache = new Map<string, { at: number; text: string | null }>();
const SITE_WEIGHT_TTL_MS = 60_000;

async function getSiteWeightLabels(productIds: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (productIds.length === 0) return out;
  const { data: links } = await supabaseAdmin
    .from("product_site_links")
    .select("product_id, site, site_product_id, variation_id")
    .in("product_id", productIds);
  await Promise.all(
    (links ?? []).map(async (l) => {
      const catalog = catalogForBrandSlug(l.site);
      if (!catalog) return;
      const key = `${l.site}|${l.site_product_id}|${l.variation_id}`;
      let hit = siteWeightCache.get(key);
      if (!hit || Date.now() - hit.at > SITE_WEIGHT_TTL_MS) {
        let text: string | null = null;
        try {
          const wp = await getWebsiteProduct(catalog.id, l.site_product_id);
          const raw = l.variation_id ? wp.variations?.find((v) => v.id === l.variation_id)?.weight : wp.weight;
          text = raw?.trim() || null;
        } catch {
          /* storefront unreachable -- no label */
        }
        hit = { at: Date.now(), text };
        siteWeightCache.set(key, hit);
      }
      if (hit.text) out.set(l.product_id, hit.text);
    })
  );
  return out;
}

// The website listing's picture for POS products, found through the product's website link (the
// size's own picture for a size of a variable product) -- the website is where pictures are
// managed, so it wins over the POS copy. Best effort: a product with no link, or a website that
// can't be reached, just has no entry and keeps its POS picture.
async function getWebsiteImagesForProducts(productIds: string[]): Promise<Map<string, string>> {
  const images = new Map<string, string>();
  if (productIds.length === 0) return images;
  const { data: links } = await supabaseAdmin
    .from("product_site_links")
    .select("product_id, site, site_product_id, variation_id")
    .in("product_id", productIds);
  await Promise.all(
    (links ?? []).map(async (l) => {
      const catalog = catalogForBrandSlug(l.site);
      if (!catalog) return;
      const site = await getWebsiteProduct(catalog.id, l.site_product_id).catch(() => null);
      if (!site) return;
      const variation = l.variation_id ? site.variations?.find((v) => v.id === l.variation_id) : null;
      const url = variation?.image_url ?? site.image_url;
      if (url) images.set(l.product_id, url);
    })
  );
  return images;
}

export async function getInvoice(orderId: string): Promise<InvoiceData | null> {
  const { data: order, error: orderError } = await supabaseAdmin
    .from("orders")
    .select("*, brands!orders_brand_id_fkey(name, slug, logo_url), customers(address)")
    .eq("id", orderId)
    .maybeSingle();

  if (orderError) throw orderError;
  if (!order) return null;

  const { data: items, error: itemsError } = await supabaseAdmin
    .from("order_items")
    .select("product_id, quantity, unit_price, line_total, size_label, products(name, unit, name_km, unit_km, image_url)")
    .eq("order_id", orderId);

  if (itemsError) throw itemsError;

  type ItemRow = {
    product_id: string;
    quantity: number;
    unit_price: number;
    line_total: number;
    size_label: string | null;
    products: {
      name: string;
      unit: string;
      name_km: string | null;
      unit_km: string | null;
      image_url: string | null;
    } | null;
  };
  const { brands, customers, ...orderFields } = order as Order & {
    brands: { name: string; slug: string; logo_url: string | null } | null;
    customers: { address: string | null } | null;
  };

  // Date-based invoice number: its position among that Phnom Penh month's
  // paid orders decides the -N suffix (1st of the month = YYYYMM-1).
  let invoiceNumber = `#${orderFields.id.slice(0, 8)}`;
  if (orderFields.custom_invoice_number) {
    invoiceNumber = orderFields.custom_invoice_number;
  } else if (orderFields.paid_at) {
    const { count } = await supabaseAdmin
      .from("orders")
      .select("id", { count: "exact", head: true })
      .eq("status", "paid")
      .gte("paid_at", invoiceMonthStartIso(orderFields.paid_at))
      .lt("paid_at", orderFields.paid_at);
    invoiceNumber = formatInvoiceNumber(orderFields.paid_at, (count ?? 0) + 1)!;
  }

  const weightLabels = await getSiteWeightLabels([...new Set(((items ?? []) as ItemRow[]).map((i) => i.product_id))]);
  const websiteImages = await getWebsiteImagesForProducts([
    ...new Set(((items ?? []) as ItemRow[]).map((i) => i.product_id)),
  ]);
  const squash = (t: string) => t.toLowerCase().replace(/\s+/g, "");

  return {
    order: orderFields,
    invoiceNumber,
    brandName: brands?.name ?? "—",
    brandSlug: brands?.slug ?? null,
    brandLogoUrl: brands?.logo_url ?? null,
    customerAddress: customers?.address ?? null,
    items: ((items ?? []) as ItemRow[]).map((i) => ({
      productId: i.product_id,
      name: i.products?.name ?? "—",
      unit: i.products?.unit ?? "",
      quantity: i.quantity,
      unitPrice: i.unit_price,
      lineTotal: i.line_total,
      sizeLabel: i.size_label,
      nameKm: i.products?.name_km ?? null,
      unitKm: i.products?.unit_km ?? null,
      imageUrl: websiteImages.get(i.product_id) ?? i.products?.image_url ?? null,
      weightLabel: (() => {
        const label = weightLabels.get(i.product_id) ?? null;
        if (!label || i.size_label) return null;
        return squash(i.products?.name ?? "").includes(squash(label)) ? null : label;
      })(),
    })),
  };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

// A sold line with no recorded cogs (order created before COGS capture
// existed, or before its product had a cost) falls back to that product's
// current effective cost (Stock's Purchase Cost Total, a Set's own Total
// Cost, or plain cost_price -- see getEffectiveProductCost) instead of being
// dropped as "unknown". Only a product with no cost anywhere still leaves
// the summary flagged incomplete. One lookup per distinct product, shared
// across every line that needs it.
async function sumCogsWithFallback(
  items: { product_id: string; quantity: number; cogs: number | null }[]
): Promise<{ totalCogs: number; hasUnknownCost: boolean }> {
  const missingProductIds = [...new Set(items.filter((i) => i.cogs === null).map((i) => i.product_id))];
  const effectiveCostByProduct = await getEffectiveProductCosts(missingProductIds).catch(
    () => new Map<string, number | null>()
  );

  let totalCogs = 0;
  let hasUnknownCost = false;
  for (const item of items) {
    if (item.cogs !== null) {
      totalCogs += item.cogs;
      continue;
    }
    const effectiveCost = effectiveCostByProduct.get(item.product_id) ?? null;
    if (effectiveCost === null) {
      hasUnknownCost = true;
      continue;
    }
    totalCogs += round2(effectiveCost * item.quantity);
  }
  return { totalCogs: round2(totalCogs), hasUnknownCost };
}

export type CogsSummary = {
  totalCogs: number;
  // True if some sold line in range had no cost price recorded -- totalCogs
  // is a partial sum (known costs only), not the true total, when this is set.
  hasUnknownCost: boolean;
  wasteCost: number;
  promotionCost: number;
};

// Powers both the Dashboard's COGS/Waste/Promotion cards and the Accountance
// COGS tab's summary cards -- one query pair (paid order lines' cogs, plus
// stock_adjustments' cost_impact by category) for the same brand/date range
// every other Accountance tab already filters by.
export async function getCogsSummary(
  brandId: string,
  fromDate: string,
  toDate: string
): Promise<CogsSummary> {
  // Added up in the database (migration 0073). If that isn't applied yet, read the
  // lines and adjustments and add them up here (slower) -- same numbers.
  const { data: summary, error: summaryError } = await supabaseAdmin.rpc("cogs_summary", {
    p_statuses: COUNTED_FULFILLMENT_STATUSES,
    p_brand_id: brandId === ALL_BUSINESSES_ID ? null : brandId,
    p_from: ppDayStart(fromDate),
    p_to: ppDayEnd(toDate),
  });
  if (!summaryError && summary) {
    const s = summary as unknown as {
      known_cogs: number;
      uncosted_lines: { product_id: string; quantity: number }[];
      waste_cost: number;
      promotion_cost: number;
    };
    const uncosted = await sumCogsWithFallback(
      s.uncosted_lines.map((l) => ({ product_id: l.product_id, quantity: Number(l.quantity), cogs: null }))
    );
    return {
      totalCogs: round2(Number(s.known_cogs) + uncosted.totalCogs),
      hasUnknownCost: uncosted.hasUnknownCost,
      wasteCost: round2(Number(s.waste_cost)),
      promotionCost: round2(Number(s.promotion_cost)),
    };
  }
  if (summaryError && summaryError.code !== "PGRST202") throw new Error(summaryError.message);

  let itemsQuery = supabaseAdmin
    .from("order_items")
    .select("product_id, quantity, cogs, products!inner(brand_id), orders!inner(status, list_at, paid_at)")
    .eq("orders.status", "paid")
    .in("orders.fulfillment_status", COUNTED_FULFILLMENT_STATUSES)
    .gte("orders.list_at", ppDayStart(fromDate))
    .lte("orders.list_at", ppDayEnd(toDate));
  // By the product's own business, so a mixed order's lines count where they belong.
  if (brandId !== ALL_BUSINESSES_ID) itemsQuery = itemsQuery.eq("products.brand_id", brandId);

  let adjustmentsQuery = supabaseAdmin
    .from("stock_adjustments")
    .select("category, cost_impact, delta, created_at, products!inner(brand_id, price)")
    .gte("created_at", ppDayStart(fromDate))
    .lte("created_at", ppDayEnd(toDate));
  if (brandId !== ALL_BUSINESSES_ID) adjustmentsQuery = adjustmentsQuery.eq("products.brand_id", brandId);

  const [{ data: items, error: itemsError }, { data: adjustments, error: adjError }] = await Promise.all([
    selectAll(itemsQuery.order("id")),
    selectAll(adjustmentsQuery.order("id")),
  ]);
  if (itemsError) throw itemsError;
  if (adjError) throw adjError;

  const { totalCogs, hasUnknownCost } = await sumCogsWithFallback(items ?? []);

  type AdjustmentRow = {
    category: string;
    cost_impact: number | null;
    delta: number;
    products: { brand_id: string; price: number } | null;
  };

  let wasteCost = 0;
  let promotionCost = 0;
  // Same current-price fallback as getWasteLog's display -- an adjustment
  // logged before a cost price ever existed otherwise sits at $0 forever,
  // even though the log right below this card shows a real dollar figure
  // for it.
  for (const a of (adjustments ?? []) as AdjustmentRow[]) {
    const impact =
      a.cost_impact ?? (a.delta < 0 && a.products ? round2(a.products.price * Math.abs(a.delta)) : 0);
    if (a.category === "waste") wasteCost += impact;
    else if (a.category === "promotion") promotionCost += impact;
  }

  return { totalCogs, hasUnknownCost, wasteCost: round2(wasteCost), promotionCost: round2(promotionCost) };
}

export type WasteLogEntry = {
  id: string;
  productName: string;
  // Units wasted, always positive for display -- stock_adjustments stores it
  // as a negative delta.
  quantity: number;
  reason: string;
  // The per-unit cost snapshotted at the time (derived from costImpact /
  // quantity -- stock_adjustments only stores the total, not the unit price
  // it was computed from). null exactly when costImpact is null.
  unitCost: number | null;
  // quantity * unitCost. null when the product had no cost price recorded at
  // the time -- matches wasteCost above counting it as $0, not "unknown".
  costImpact: number | null;
  createdAt: string;
};

// Backs the Waste stat card's expandable list -- every logged waste entry
// (not just the ones with a cost_impact, unlike wasteCost's sum above) so
// staff can see what actually left the shelf even before its cost price was
// set.
export async function getWasteLog(
  brandId: string,
  fromDate: string,
  toDate: string
): Promise<WasteLogEntry[]> {
  let query = supabaseAdmin
    .from("stock_adjustments")
    .select("id, delta, reason, cost_impact, created_at, products!inner(name, brand_id, price)")
    .eq("category", "waste")
    .gte("created_at", ppDayStart(fromDate))
    .lte("created_at", ppDayEnd(toDate))
    .order("created_at", { ascending: false });
  if (brandId !== ALL_BUSINESSES_ID) query = query.eq("products.brand_id", brandId);

  const { data, error } = await query;
  if (error) throw error;

  type Row = {
    id: string;
    delta: number;
    reason: string | null;
    cost_impact: number | null;
    created_at: string;
    products: { name: string; brand_id: string; price: number } | null;
  };

  return ((data ?? []) as Row[]).map((r) => {
    const quantity = Math.abs(r.delta);
    // Entries logged before a cost price ever existed snapshotted null --
    // show the product's current selling price for those instead of a bare
    // "—", same fallback adjustStockAction now uses for new entries. Only
    // the display falls back like this; a later real cost price still wins
    // for the Waste $ total (getCogsSummary), which reads the stored
    // cost_impact directly.
    const unitCost =
      r.cost_impact !== null && quantity !== 0 ? round2(r.cost_impact / quantity) : (r.products?.price ?? null);
    const costImpact = r.cost_impact ?? (unitCost === null ? null : round2(unitCost * quantity));
    return {
      id: r.id,
      productName: r.products?.name ?? "—",
      quantity,
      reason: r.reason ?? "Waste",
      unitCost,
      costImpact,
      createdAt: r.created_at,
    };
  });
}

// A single sellable unit (a plain POS product, one size/flavor of a website
// product, or a storefront add-on) that a Stock-wide product picker can
// offer -- used by Accountance's "Add waste item" (logs waste against it)
// and Cost Control's Set item search (adds it as a set_items row).
// `website` is set whenever the item comes from (or is matched to) one of
// the 3 storefront catalogs' own product list -- acting on one patches that
// site's own stock too, same two-way sync the Stock page's price/stock
// edits already do (see setSimpleProductStockAction/setVariationStockAction).
// `addon` is set for a catalog's separate add-on table instead -- linking one
// only ever creates the POS-side record (see ensurePosProductForSiteProduct);
// nothing writes back to the storefront's add-on endpoint through this path,
// so callers that DO push stock back out to a site (Waste logging) should
// leave addon entries out of their list rather than picking them. `pos` is
// set whenever a POS product already exists for it (plain products always
// have one; a website item/add-on only once someone has edited/sold it, or
// added it to a Set, before) -- absent, picking it creates that link on the
// fly.
export type StockPickerItem = {
  key: string;
  name: string;
  unit: string;
  // For display only -- null means the website item is still unlimited
  // stock and has never been tracked as a real count.
  displayStock: number | null;
  costPrice: number | null;
  // The pack's weight in grams when it can be read reliably (the product's own
  // Stock weight, a weight-only unit, a weight in the name, or a plain weight
  // label like "150g") -- Cost Control prefills a new line's Amount with it.
  weightGrams: number | null;
  pos: { productId: string; currentStock: number } | null;
  website: {
    catalogId: WebsiteCatalogId;
    siteProductId: string;
    variationId: string | null;
    siteStock: number | null;
    price: number;
    imageUrl: string | null;
  } | null;
  addon: {
    catalogId: WebsiteCatalogId;
    addonId: string;
    stock: number | null;
    price: number;
    imageUrl: string | null;
  } | null;
};

// Combines the brand's POS product list with its live storefront catalog (if
// it has one) into one flat pickable list -- see StockPickerItem's comment
// for why each entry carries what it does. Falls back to POS-only products
// if the storefront is unreachable, same as the rest of this app's "never
// let a website fetch failure block Stock/Sales" convention.
// `includeAddons` is opt-in (default false) -- see StockPickerItem's comment
// on why a caller that pushes stock back out to the storefront must not
// enable it.
export async function getStockPickerItems(
  brandId: string,
  brandSlug: string,
  // `stockPageOnly` lists only what the Stock page itself shows (live website products and add-ons, and
  // POS-only products), leaving out leftover POS products whose website product no longer exists.
  options?: { includeAddons?: boolean; stockPageOnly?: boolean }
): Promise<StockPickerItem[]> {
  const catalog = catalogForBrandSlug(brandSlug);
  // The POS products and the storefront's product and add-on lists are read at the same time (each is
  // a separate round trip); a failed storefront read is null and falls back to POS-only below.
  const settle = <T,>(p: Promise<T>) => p.then((value) => ({ value }), () => null);
  const [{ products: posProducts }, sitePrefetch, addonPrefetch] = await Promise.all([
    getCatalogForBrand(brandId),
    catalog ? settle(listWebsiteProducts(catalog.id)) : null,
    catalog && options?.includeAddons ? settle(listWebsiteAddons(catalog.id)) : null,
  ]);

  const items: StockPickerItem[] = [];
  const usedPosKeys = new Set<string>();
  let storefrontLoaded = false;

  if (catalog) {
    try {
      if (!sitePrefetch) throw new Error("Storefront unreachable");
      storefrontLoaded = true;
      const siteProducts = sitePrefetch.value;
      for (const wp of siteProducts) {
        const isVariable =
          (wp.type === "variable" || wp.type === "variant") && (wp.variations?.length ?? 0) > 0;
        const entries = isVariable
          ? wp.variations!.map((v) => ({
              variationId: v.id as string | null,
              stock: v.stock,
              price: v.price,
              imageUrl: v.image_url ?? wp.image_url,
              label: [wp.title, v.weight || v.flavor].filter(Boolean).join(" "),
              weightText: v.weight ?? null,
            }))
          : [
              {
                variationId: null as string | null,
                stock: wp.stock,
                price: wp.price,
                imageUrl: wp.image_url,
                label: wp.title,
                weightText: wp.weight ?? null,
              },
            ];
        for (const e of entries) {
          const posKey = `${wp.id}::${e.variationId ?? ""}`;
          const linked =
            posProducts.find(
              (p) =>
                p.site_link &&
                p.site_link.site_product_id === wp.id &&
                (p.site_link.variation_id || "") === (e.variationId ?? "")
            ) ?? null;
          if (linked) usedPosKeys.add(posKey);
          items.push({
            key: `site:${posKey}`,
            name: e.label,
            unit: "pcs",
            displayStock: linked ? linked.stock_quantity : e.stock,
            costPrice: linked?.cost_price ?? null,
            weightGrams: productWeightGrams(
              linked?.unit ?? "pcs",
              linked?.name ?? e.label,
              linked?.weight_grams,
              e.weightText
            ),
            pos: linked ? { productId: linked.id, currentStock: linked.stock_quantity } : null,
            website: {
              catalogId: catalog.id,
              siteProductId: wp.id,
              variationId: e.variationId,
              siteStock: e.stock,
              price: e.price,
              imageUrl: e.imageUrl,
            },
            addon: null,
          });
        }
      }
    } catch {
      // Storefront unreachable -- fall through to POS-only products below.
    }

    if (options?.includeAddons) {
      try {
        if (!addonPrefetch) throw new Error("Storefront unreachable");
        const addons = addonPrefetch.value;
        for (const a of addons) {
          const addonKey = `${a.id}::`;
          const linked =
            posProducts.find(
              (p) => p.site_link && p.site_link.site_product_id === a.id && (p.site_link.variation_id || "") === ""
            ) ?? null;
          if (linked) usedPosKeys.add(addonKey);
          items.push({
            key: `addon:${a.id}`,
            name: a.title,
            unit: "pcs",
            displayStock: linked ? linked.stock_quantity : a.stock,
            costPrice: linked?.cost_price ?? null,
            weightGrams: productWeightGrams(linked?.unit ?? "pcs", linked?.name ?? a.title, linked?.weight_grams),
            pos: linked ? { productId: linked.id, currentStock: linked.stock_quantity } : null,
            website: null,
            addon: { catalogId: catalog.id, addonId: a.id, stock: a.stock, price: a.price, imageUrl: a.image_url },
          });
        }
      } catch {
        // Storefront unreachable -- fall through to POS-only products below.
      }
    }
  }

  for (const p of posProducts) {
    const key = p.site_link ? `${p.site_link.site_product_id}::${p.site_link.variation_id || ""}` : null;
    if (key && usedPosKeys.has(key)) continue; // already represented above, with its website link
    if (options?.stockPageOnly && storefrontLoaded && !p.pos_only) continue; // not on the Stock page
    items.push({
      key: `pos:${p.id}`,
      name: p.name,
      unit: p.unit,
      displayStock: p.stock_quantity,
      costPrice: p.cost_price,
      weightGrams: productWeightGrams(p.unit, p.name, p.weight_grams),
      pos: { productId: p.id, currentStock: p.stock_quantity },
      website: null,
      addon: null,
    });
  }

  return items;
}

export type MarginReportRow = {
  productId: string;
  // Every POS product behind the row, `productId` (the one with the most revenue) included. More than one when
  // products have the same name -- same weight / size -- and are shown as one row; a different weight or size is
  // its own row. Editing the row's cost or price edits all of them.
  productIds: string[];
  name: string;
  // The product's picture (its POS copy, kept in step with the website's).
  imageUrl: string | null;
  categoryName: string | null;
  unitsSold: number;
  // What customers paid for this product: the invoice Grand Total's share, i.e. the
  // sold lines less the order-level discount plus the order's delivery fee (see
  // getOrderAdjustmentsByProduct).
  revenue: number;
  // The same without the discount, so a discounted row can show what it was.
  revenueBeforeDiscount: number;
  // This product's share of the order-level discounts / delivery fees in range.
  discount: number;
  deliveryFee: number;
  // The product's current cost (Stock's), the same for every date range; only
  // a product with no current cost falls back to the latest cost recorded in
  // range. null (not 0/undefined) when there's no cost at all -- never a
  // silently-wrong number.
  unitCost: number | null;
  // Units sold at each recorded per-sale cost in this range, when any differs
  // from unitCost (the cost changed over time). Total COGS is built from these
  // real costs, so unitCost x unitsSold won't always equal it; empty when they
  // all match.
  soldAt: { unitCost: number; units: number }[];
  // Prefill for the "Add cost price" input when unitCost is null -- the
  // product's current effective cost (Stock's Purchase Cost Total when
  // linked to a website listing, else its own cost_price). Same source
  // Cost Control's Sets use, so filling this in matches Stock instead of
  // requiring the number be looked up and retyped by hand.
  suggestedCost: number | null;
  // The product's current stored selling price -- not what it sold for in the
  // range. Editing it here updates that same stored value.
  sellingPrice: number;
  totalCogs: number | null;
  grossProfit: number | null;
  grossMarginPct: number | null;
  hasUnknownCost: boolean;
};

// An order's delivery fee is stored on the order, not its lines, so it is spread over the
// order's lines in proportion to their totals (in whole cents, so the shares add up to the
// order's exact amount) and summed per product -- same orders, dates and business scoping as
// the Margin Report. The order-level discount is deliberately not spread (see below).
async function getOrderAdjustmentsByProduct(
  brandId: string,
  fromDate: string,
  toDate: string
): Promise<Map<string, { discount: number; deliveryFee: number }>> {
  const { data, error } = await selectAll(
    supabaseAdmin
      .from("orders")
      .select("id, discount, delivery_fee, order_items(product_id, line_total, products(brand_id))")
      .eq("status", "paid")
      .in("fulfillment_status", COUNTED_FULFILLMENT_STATUSES)
      .gt("delivery_fee", 0)
      .gte("list_at", ppDayStart(fromDate))
      .lte("list_at", ppDayEnd(toDate))
      .order("id")
  );
  if (error) throw new Error(error.message);
  const byProduct = new Map<string, { discount: number; deliveryFee: number }>();
  for (const o of data as unknown as {
    discount: number;
    delivery_fee: number | null;
    order_items: { product_id: string; line_total: number; products: { brand_id: string } | null }[];
  }[]) {
    if (o.order_items.length === 0) continue;
    const weights = o.order_items.map((i) => Number(i.line_total));
    // An order-level discount is not any one product's: it is no longer spread over the lines, so
    // each product keeps the price it sold at (the discount shows on the invoice / order totals).
    const deliveryFees = splitByWeight(Number(o.delivery_fee ?? 0), weights);
    o.order_items.forEach((i, n) => {
      if (brandId !== ALL_BUSINESSES_ID && i.products?.brand_id !== brandId) return;
      const e = byProduct.get(i.product_id) ?? { discount: 0, deliveryFee: 0 };
      e.deliveryFee = round2(e.deliveryFee + deliveryFees[n]);
      byProduct.set(i.product_id, e);
    });
  }
  return byProduct;
}

// What the Margin Report's Grand Total row takes off the product rows' revenue (their sold lines plus
// delivery): the order-level discounts in range, worked out per order as lines + delivery - the order's
// saved total, so the Grand Total is the sum of the orders' totals -- the Dashboard's Total Revenue --
// to the cent (an order whose lines add up a cent differently from its saved total included). Same
// orders, dates and business scoping as the report: for one business only its products' share of each
// order's amount (spread over the order's lines by their totals, as delivery fees are).
export async function getMarginOrderDiscountTotal(
  brandId: string,
  fromDate: string,
  toDate: string
): Promise<number> {
  const { data, error } = await selectAll(
    supabaseAdmin
      .from("orders")
      .select("id, total, delivery_fee, order_items(line_total, products(brand_id))")
      .eq("status", "paid")
      .in("fulfillment_status", COUNTED_FULFILLMENT_STATUSES)
      .gt("discount", 0)
      .gte("list_at", ppDayStart(fromDate))
      .lte("list_at", ppDayEnd(toDate))
      .order("id")
  );
  if (error) throw new Error(error.message);
  let total = 0;
  for (const o of data as unknown as {
    total: number;
    delivery_fee: number | null;
    order_items: { line_total: number; products: { brand_id: string } | null }[];
  }[]) {
    if (o.order_items.length === 0) continue;
    const weights = o.order_items.map((i) => Number(i.line_total));
    const lines = weights.reduce((sum, w) => sum + w, 0);
    const taken = round2(lines + Number(o.delivery_fee ?? 0) - Number(o.total));
    const shares = splitByWeight(taken, weights);
    o.order_items.forEach((i, n) => {
      if (brandId !== ALL_BUSINESSES_ID && i.products?.brand_id !== brandId) return;
      total = round2(total + shares[n]);
    });
  }
  return total;
}

// Per-product breakdown behind the COGS tab's Margin Report table (req #9) --
// same brand/date-range scoping as getCogsSummary, grouped by product.
export async function getMarginReport(
  brandId: string,
  fromDate: string,
  toDate: string
): Promise<MarginReportRow[]> {
  type ProductInfo = {
    id: string;
    name: string;
    price: number;
    image_url: string | null;
    categories: { name: string } | null;
  };
  const productById = new Map<string, ProductInfo>();
  const byProduct = new Map<string, MarginLine[]>();

  // Grouped in the database (migration 0075): each product comes back with its
  // lines already collapsed to one per recorded unit cost. If that isn't applied
  // yet, read every sold line and group them here (slower) -- same numbers. More
  // than one day reads every line too, since Total COGS is costed day by day
  // (summarizeCogsByDay) and the grouped lines no longer say which day each was.
  const multiDay = fromDate !== toDate;
  const { data: report, error: reportError } = multiDay
    ? { data: null, error: null }
    : await supabaseAdmin.rpc("margin_report", {
        p_statuses: COUNTED_FULFILLMENT_STATUSES,
        p_brand_id: brandId === ALL_BUSINESSES_ID ? null : brandId,
        p_from: ppDayStart(fromDate),
        p_to: ppDayEnd(toDate),
      });
  if (!reportError && report) {
    const rows = report as unknown as {
      product_id: string;
      name: string;
      price: number | string;
      category_name: string | null;
      lines: {
        quantity: number | string;
        line_total: number | string;
        unit_price?: number | string | null;
        cogs: number | string | null;
        unit_cost: number | string | null;
        paid_at: string | null;
        cost_overridden?: boolean;
      }[];
    }[];
    for (const r of rows) {
      productById.set(r.product_id, {
        id: r.product_id,
        name: r.name,
        price: Number(r.price),
        image_url: null,
        categories: r.category_name === null ? null : { name: r.category_name },
      });
      byProduct.set(
        r.product_id,
        r.lines.map((l) => ({
          quantity: Number(l.quantity),
          lineTotal: Number(l.line_total),
          unitPrice: l.unit_price == null ? null : Number(l.unit_price),
          cogs: l.cogs === null ? null : Number(l.cogs),
          unitCost: l.unit_cost === null ? null : Number(l.unit_cost),
          paidAt: l.paid_at,
          costOverridden: l.cost_overridden === true,
        }))
      );
    }
  } else {
    if (reportError && reportError.code !== "PGRST202") throw new Error(reportError.message);

    // The sold lines are read in parallel pages (one page after another took ~3 s
    // for a year of sales).
    const items = await readAllPages<{
      product_id: string;
      quantity: number;
      line_total: number;
      unit_price: number | null;
      cogs: number | null;
      unit_cost: number | null;
      cost_source?: string | null;
      orders: { list_at: string | null; paid_at: string | null } | null;
    }>((withCount) => {
      let query = supabaseAdmin
        .from("order_items")
        .select(
          "product_id, quantity, line_total, unit_price, cogs, unit_cost, cost_source, products!inner(brand_id), orders!inner(status, list_at, paid_at)",
          { count: withCount ? "exact" : undefined }
        )
        .eq("orders.status", "paid")
        .in("orders.fulfillment_status", COUNTED_FULFILLMENT_STATUSES)
        .gte("orders.list_at", ppDayStart(fromDate))
        .lte("orders.list_at", ppDayEnd(toDate));
      if (brandId !== ALL_BUSINESSES_ID) query = query.eq("products.brand_id", brandId);
      return query.order("id");
    });
    for (const item of items) {
      const lines = byProduct.get(item.product_id) ?? [];
      lines.push({
        quantity: item.quantity,
        lineTotal: item.line_total,
        unitPrice: item.unit_price === null ? null : Number(item.unit_price),
        cogs: item.cogs,
        unitCost: item.unit_cost,
        costOverridden: item.cost_source === "report",
        paidAt: (item.orders as unknown as { list_at: string | null; paid_at: string | null } | null)?.list_at ?? (item.orders as unknown as { paid_at: string | null } | null)?.paid_at ?? null,
      });
      byProduct.set(item.product_id, lines);
    }

    // In chunks: hundreds of ids in one .in() make the request URL too long.
    const ids = [...byProduct.keys()];
    const productPages = await Promise.all(
      Array.from({ length: Math.ceil(ids.length / 150) }, (_, i) =>
        supabaseAdmin
          .from("products")
          .select("id, name, price, image_url, categories(name)")
          .in("id", ids.slice(i * 150, (i + 1) * 150))
      )
    );
    for (const { data: products, error: prodError } of productPages) {
      if (prodError) throw prodError;
      for (const p of (products ?? []) as unknown as ProductInfo[]) productById.set(p.id, p);
    }
  }
  if (byProduct.size === 0) return [];

  // The grouped report doesn't carry pictures, so read them for the rows shown
  // (in chunks, like the product lookup above).
  //
  // Unit Cost is each product's current cost (see getEffectiveProductCost), so
  // it reads the same whichever date range is viewed. Stock's "Total Cost 10%"
  // is what it is taken from when that's filled in.
  //
  // None of these four lookups needs another's result, so they run together.
  const imageIds = [...byProduct.keys()];
  const [imagePages, currentCostByProduct, cost10ByProduct, adjustmentsByProduct] = await Promise.all([
    Promise.all(
      Array.from({ length: Math.ceil(imageIds.length / 150) }, (_, i) =>
        supabaseAdmin
          .from("products")
          .select("id, image_url, brand_id")
          .in("id", imageIds.slice(i * 150, (i + 1) * 150))
      )
    ),
    getEffectiveProductCosts([...byProduct.keys()]).catch(() => new Map<string, number | null>()),
    getLinkedStockCost10pcts([...byProduct.keys()]).catch(() => new Map<string, number | null>()),
    getOrderAdjustmentsByProduct(brandId, fromDate, toDate).catch(
      () => new Map<string, { discount: number; deliveryFee: number }>()
    ),
  ]);
  const imageById = new Map<string, string | null>();
  const brandById = new Map<string, string>();
  for (const { data } of imagePages) {
    for (const p of data ?? []) {
      imageById.set(p.id, p.image_url);
      brandById.set(p.id, p.brand_id);
    }
  }
  // A product linked to a Stock listing takes its Unit Cost from Total Cost 10%
  // only (null when empty) -- not Stock's Total, a typed cost or a recorded sale.
  for (const [id, c] of cost10ByProduct) currentCostByProduct.set(id, c);

  // One row per product...
  const singleRows = Array.from(byProduct.entries()).map(([productId, lines]) => {
    const product = productById.get(productId);
    const linked = cost10ByProduct.has(productId);
    const currentCost = currentCostByProduct.get(productId) ?? null;
    const summary = summarizeMarginLines(lines, currentCost, linked);
    // Costed day by day and added up (the range as one costs a few cents differently).
    const totalCogs = multiDay ? summarizeCogsByDay(lines, currentCost, linked) : summary.totalCogs;
    const adjustment = adjustmentsByProduct.get(productId);
    const discount = Math.min(round2(adjustment?.discount ?? 0), summary.revenue);
    const deliveryFee = round2(adjustment?.deliveryFee ?? 0);
    const revenue = round2(summary.revenue - discount + deliveryFee);
    const row = {
      productId,
      productIds: [productId],
      name: product?.name ?? "—",
      imageUrl: imageById.get(productId) ?? product?.image_url ?? null,
      categoryName: (product?.categories as { name: string } | null)?.name ?? null,
      ...summary,
      totalCogs,
      revenue,
      revenueBeforeDiscount: round2(summary.revenue + deliveryFee),
      discount,
      deliveryFee,
      ...computeGrossMargin(revenue, totalCogs),
      suggestedCost: null as number | null,
      sellingPrice: product?.price ?? round2(summary.revenue / summary.unitsSold),
    };
    return { row, lines, currentCost, linked };
  });

  // ...then products with the same name (the weight / size is part of it: "Salmon Roe Ikura (250g)") of the same
  // business are one row, their sales added up; a different weight or size stays a row of its own.
  const sameName = new Map<string, typeof singleRows>();
  for (const s of singleRows) {
    const named = productById.get(s.row.productId)?.name;
    const key = named
      ? `${brandById.get(s.row.productId) ?? ""}|${named.toLowerCase().replace(/\s+/g, " ").trim()}`
      : `id|${s.row.productId}`;
    sameName.set(key, [...(sameName.get(key) ?? []), s]);
  }
  const rows = [...sameName.values()].map((group) => {
    if (group.length === 1) return group[0].row;
    const ranked = [...group].sort((a, b) => b.row.revenue - a.row.revenue);
    const primary = ranked[0];
    // Every line at the cost it was sold with (a Stock-linked product's at its current cost), added up as one.
    const resolved = group.map((s) => resolveMarginLines(s.lines, s.currentCost, s.linked));
    const allLines = resolved.flatMap((r) => r.lines);
    const costs = group.map((s, i) => (s.linked ? resolved[i].unitCost : s.currentCost));
    // One Unit Cost when every product has the same; otherwise the biggest product's -- the "sold at" list
    // underneath then shows what the others were sold at.
    const unitCostNow = costs.every((c) => c !== null && c === costs[0]) ? costs[0] : primary.row.unitCost;
    const summary = summarizeMarginLines(allLines, unitCostNow, false);
    const totalCogs = multiDay ? summarizeCogsByDay(allLines, unitCostNow, false) : summary.totalCogs;
    const revenue = round2(group.reduce((sum, s) => sum + s.row.revenue, 0));
    const prices = group.map((s) => s.row.sellingPrice);
    return {
      ...primary.row,
      productIds: ranked.map((s) => s.row.productId),
      imageUrl: ranked.map((s) => s.row.imageUrl).find(Boolean) ?? null,
      categoryName: ranked.map((s) => s.row.categoryName).find(Boolean) ?? null,
      ...summary,
      totalCogs,
      revenue,
      revenueBeforeDiscount: round2(group.reduce((sum, s) => sum + s.row.revenueBeforeDiscount, 0)),
      discount: round2(group.reduce((sum, s) => sum + s.row.discount, 0)),
      deliveryFee: round2(group.reduce((sum, s) => sum + s.row.deliveryFee, 0)),
      ...computeGrossMargin(revenue, totalCogs),
      sellingPrice: prices.every((p) => p === prices[0]) ? prices[0] : primary.row.sellingPrice,
    };
  });

  // Only a row with no recorded cost at all (sold before costs were tracked)
  // gets the product's current Stock cost, as a suggestion for "Add cost price".
  for (const r of rows) if (r.unitCost === null) r.suggestedCost = currentCostByProduct.get(r.productId) ?? null;

  return rows.sort((a, b) => b.revenue - a.revenue);
}

export type ProductMarginDetail = {
  name: string;
  // revenue / grossProfit / grossMarginPct follow the invoice Grand Total (see
  // MarginReportRow.revenue).
  summary: ReturnType<typeof summarizeMarginLines>;
  revenueBeforeDiscount: number;
  discount: number;
  deliveryFee: number;
  // Every cost the product was sold at in range, with its units -- the full
  // list behind the Margin Report row's short "N sold at $x" preview.
  costBreakdown: { unitCost: number; units: number; cogs: number; share: number }[];
  sales: {
    orderId: string;
    paidAt: string | null;
    quantity: number;
    unitPrice: number;
    unitCost: number | null;
    lineTotal: number;
    cogs: number | null;
  }[];
};

// One product's Margin Report row opened up: same brand/date-range scoping and
// numbers as getMarginReport, plus the full cost breakdown and each sale.
export async function getProductMarginDetail(
  productId: string,
  brandId: string,
  fromDate: string,
  toDate: string
): Promise<ProductMarginDetail | null> {
  const { data: product, error: productError } = await supabaseAdmin
    .from("products")
    .select("name")
    .eq("id", productId)
    .maybeSingle();
  if (productError) throw productError;
  if (!product) return null;

  let query = supabaseAdmin
    .from("order_items")
    .select("order_id, quantity, unit_price, line_total, cogs, unit_cost, cost_source, products!inner(brand_id), orders!inner(status, list_at, paid_at)")
    .eq("product_id", productId)
    .eq("orders.status", "paid")
    .in("orders.fulfillment_status", COUNTED_FULFILLMENT_STATUSES)
    .gte("orders.list_at", ppDayStart(fromDate))
    .lte("orders.list_at", ppDayEnd(toDate));
  if (brandId !== ALL_BUSINESSES_ID) query = query.eq("products.brand_id", brandId);
  const { data: items, error } = await selectAll(query.order("id"));
  if (error) throw error;

  const cost10Map = await getLinkedStockCost10pcts([productId]).catch(() => new Map<string, number | null>());
  const linked = cost10Map.has(productId);
  // A cost typed into the report (on every line, all at one cost) wins over Total Cost 10%.
  const recordedCosts = new Set(items.map((i) => (i.unit_cost === null ? null : round2(Number(i.unit_cost)))));
  const typedCost =
    items.length > 0 && items.every((i) => i.cost_source === "report") && recordedCosts.size === 1
      ? [...recordedCosts][0]
      : null;
  const cost10 = typedCost ?? cost10Map.get(productId) ?? null;

  const saleDate = (i: (typeof items)[number]) => {
    const o = i.orders as unknown as { list_at: string | null; paid_at: string | null } | null;
    return o?.list_at ?? o?.paid_at ?? null;
  };
  // A sale's cost and COGS as shown: recorded ones (new process), or a linked product's Total Cost 10% (old).
  const saleCost = (i: (typeof items)[number], field: "unit" | "cogs"): number | null => {
    const typed = i.cost_source === "report";
    const paidAt = saleDate(i);
    const oldProcess = paidAt !== null && ppDay(paidAt) < SALE_TIME_COST_FROM;
    if (linked && !typed && (oldProcess || cost10 === null)) {
      const c = cost10;
      return c === null ? null : field === "unit" ? c : round2(c * Number(i.quantity));
    }
    if (field === "unit")
      return i.unit_cost === null ? (i.cogs === null ? null : round2(Number(i.cogs) / Number(i.quantity))) : Number(i.unit_cost);
    return i.cogs === null ? null : Number(i.cogs);
  };

  const sales = items
    .map((i) => ({
      orderId: i.order_id,
      paidAt: (i.orders as unknown as { list_at: string | null; paid_at: string | null } | null)?.list_at ?? (i.orders as unknown as { paid_at: string | null } | null)?.paid_at ?? null,
      quantity: Number(i.quantity),
      unitPrice: Number(i.unit_price),
      // From SALE_TIME_COST_FROM each sale keeps the cost it was sold with; before it, a linked product's sales are
      // costed at its Total Cost 10% (or the cost typed into the report) -- see summarizeMarginLines.
      costOverridden: i.cost_source === "report",
      unitCost: saleCost(i, "unit"),
      lineTotal: Number(i.line_total),
      cogs: saleCost(i, "cogs"),
    }))
    .sort((a, b) => (b.paidAt ?? "").localeCompare(a.paidAt ?? ""));

  const lines: MarginLine[] = sales.map((s) => ({
    quantity: s.quantity,
    unitPrice: s.unitPrice,
    lineTotal: s.lineTotal,
    cogs: s.cogs,
    unitCost: s.unitCost,
    paidAt: s.paidAt,
    costOverridden: s.costOverridden,
  }));
  const currentCost = linked
    ? cost10
    : await getEffectiveProductCost(productId).catch(() => null);
  const rangeSummary = summarizeMarginLines(lines, currentCost, linked);
  // Costed day by day and added up, like the Margin Report row it opens from.
  const baseSummary =
    fromDate === toDate ? rangeSummary : { ...rangeSummary, totalCogs: summarizeCogsByDay(lines, currentCost, linked) };
  const adjustment = (
    await getOrderAdjustmentsByProduct(brandId, fromDate, toDate).catch(
      () => new Map<string, { discount: number; deliveryFee: number }>()
    )
  ).get(productId);
  const discount = Math.min(round2(adjustment?.discount ?? 0), baseSummary.revenue);
  const deliveryFee = round2(adjustment?.deliveryFee ?? 0);
  const netRevenue = round2(baseSummary.revenue - discount + deliveryFee);
  const summary = {
    ...baseSummary,
    revenue: netRevenue,
    ...computeGrossMargin(netRevenue, baseSummary.totalCogs),
  };
  const totalUnits = lines.reduce((s, l) => s + l.quantity, 0);
  const costBreakdown = unitsSoldByCost(lines).map((c) => ({
    ...c,
    cogs: round2(c.unitCost * c.units),
    share: totalUnits === 0 ? 0 : round2((c.units / totalUnits) * 100),
  }));

  return { name: product.name, summary, revenueBeforeDiscount: round2(baseSummary.revenue + deliveryFee), discount, deliveryFee, costBreakdown, sales };
}

// A Margin Report row that is several same-named products (see MarginReportRow.productIds) opened up: each
// product's detail added together -- every sale, the cost breakdown and the totals.
export async function getMergedProductMarginDetail(
  productIds: string[],
  brandId: string,
  fromDate: string,
  toDate: string
): Promise<ProductMarginDetail | null> {
  const parts = (await Promise.all(productIds.map((id) => getProductMarginDetail(id, brandId, fromDate, toDate)))).filter(
    (p): p is ProductMarginDetail => p !== null
  );
  if (parts.length <= 1) return parts[0] ?? null;
  const primary = [...parts].sort((a, b) => b.summary.revenue - a.summary.revenue)[0];

  const byCost = new Map<number, { units: number; cogs: number }>();
  for (const p of parts) {
    for (const c of p.costBreakdown) {
      const e = byCost.get(c.unitCost) ?? { units: 0, cogs: 0 };
      e.units += c.units;
      e.cogs += c.cogs;
      byCost.set(c.unitCost, e);
    }
  }
  const totalUnits = [...byCost.values()].reduce((s, e) => s + e.units, 0);
  const costBreakdown = [...byCost]
    .map(([unitCost, e]) => ({
      unitCost,
      units: round2(e.units),
      cogs: round2(e.cogs),
      share: totalUnits === 0 ? 0 : round2((e.units / totalUnits) * 100),
    }))
    .sort((a, b) => b.units - a.units);

  const revenue = round2(parts.reduce((s, p) => s + p.summary.revenue, 0));
  const totalCogs = parts.some((p) => p.summary.totalCogs === null)
    ? null
    : round2(parts.reduce((s, p) => s + (p.summary.totalCogs ?? 0), 0));
  const costs = parts.map((p) => p.summary.unitCost);
  const summary = {
    ...primary.summary,
    unitsSold: round2(parts.reduce((s, p) => s + p.summary.unitsSold, 0)),
    revenue,
    unitCost: costs.every((c) => c !== null && c === costs[0]) ? costs[0] : primary.summary.unitCost,
    soldAt: [],
    totalCogs,
    ...computeGrossMargin(revenue, totalCogs),
    hasUnknownCost: parts.some((p) => p.summary.hasUnknownCost),
  };
  return {
    name: primary.name,
    summary,
    revenueBeforeDiscount: round2(parts.reduce((s, p) => s + p.revenueBeforeDiscount, 0)),
    discount: round2(parts.reduce((s, p) => s + p.discount, 0)),
    deliveryFee: round2(parts.reduce((s, p) => s + p.deliveryFee, 0)),
    costBreakdown,
    sales: parts.flatMap((p) => p.sales).sort((a, b) => (b.paidAt ?? "").localeCompare(a.paidAt ?? "")),
  };
}

export async function getExpensesForDateRange(
  brandId: string,
  fromDate: string,
  toDate: string
): Promise<Expense[]> {
  let query = supabaseAdmin
    .from("expenses")
    .select("*")
    .gte("expense_date", fromDate)
    .lte("expense_date", toDate)
    .order("created_at", { ascending: false });
  if (brandId !== ALL_BUSINESSES_ID) query = query.eq("brand_id", brandId);
  const { data, error } = await query;

  if (error) throw error;
  return data ?? [];
}

// The Expense Ads typed in the Margin Report for a month (migration 0102), by product id.
export async function getProductAdsExpenses(month: string): Promise<Record<string, number>> {
  const { data, error } = await supabaseAdmin
    .from("product_ads_expenses")
    .select("product_id, amount")
    .eq("month", month);
  if (error) throw error;
  return Object.fromEntries((data ?? []).map((r) => [r.product_id, Number(r.amount)]));
}

type OwnLedgerRow = {
  id: string;
  name: string;
  unit: string;
  unit_price: number;
  category?: string | null;
  first_month?: string | null;
  stock_product_id?: string | null;
};

// A Stock product a ledger product is linked to: its name and quantity now.
// `shown` is how Stock itself names it (the website title and the size / flavor), when that can be worked out.
type LinkedStock = { name: string; quantity: number; shown?: { name: string; size: string } };

// The names and current quantities of the Stock products some ledger products are linked to.
async function stockLinkNames(rows: OwnLedgerRow[]): Promise<Map<string, LinkedStock>> {
  const linkIds = [...new Set(rows.map((o) => o.stock_product_id).filter((id): id is string => !!id))];
  const linkNames = new Map<string, LinkedStock>();
  const pages = await Promise.all(
    Array.from({ length: Math.ceil(linkIds.length / 100) }, (_, i) =>
      supabaseAdmin
        .from("products")
        .select("id, name, stock_levels(quantity), product_site_links(site, site_product_id, variation_id)")
        .in("id", linkIds.slice(i * 100, (i + 1) * 100))
    )
  );
  const siteLinks = new Map<string, { site: string; site_product_id: string; variation_id: string | null }[]>();
  for (const { data } of pages) {
    for (const p of data ?? []) {
      const level = Array.isArray(p.stock_levels) ? p.stock_levels[0] : p.stock_levels;
      linkNames.set(p.id, { name: p.name, quantity: Number(level?.quantity ?? 0) });
      const links = Array.isArray(p.product_site_links) ? p.product_site_links : p.product_site_links ? [p.product_site_links] : [];
      if (links.length > 0) siteLinks.set(p.id, links);
    }
  }

  // The name and size the Stock page shows for each linked website product, named the way the Stock-based
  // ledger names them (title + the variation's weight or flavor). If a storefront can't be reached the
  // ledger product keeps its own name.
  const sites = [...new Set([...siteLinks.values()].flat().map((l) => l.site))];
  const shown = new Map<string, { name: string; size: string }>();
  await Promise.all(
    sites.map(async (site) => {
      const catalog = catalogForBrandSlug(site);
      if (!catalog) return;
      try {
        for (const wp of await listWebsiteProducts(catalog.id)) {
          const variations = (wp.type === "variable" || wp.type === "variant") && (wp.variations?.length ?? 0) > 0 ? wp.variations! : null;
          if (variations) {
            // Stock shows the flavor under the title ("Title(Flavor)") when a variation has a size as well.
            for (const v of variations)
              shown.set(
                `${site}::${wp.id}::${v.id}`,
                v.weight && v.flavor ? { name: `${wp.title}(${v.flavor})`, size: v.weight } : { name: wp.title, size: v.weight || v.flavor || "" }
              );
          } else {
            shown.set(`${site}::${wp.id}::`, { name: wp.title, size: wp.weight ?? "" });
          }
        }
      } catch {
        // Unreachable: those ledger products keep their own names.
      }
    })
  );
  for (const [id, links] of siteLinks) {
    for (const l of links) {
      const hit = shown.get(`${l.site}::${l.site_product_id}::${l.variation_id ?? ""}`);
      if (hit) {
        linkNames.get(id)!.shown = hit;
        break;
      }
    }
  }
  return linkNames;
}

type LedgerActivity = {
  movements: { productId: string; day: string; qty: number }[];
  movementsAfter: { productId: string; qty: number }[];
  purchases: { productId: string; day: string; qty: number }[];
  sold: { productId: string; day: string; qty: number }[];
  other: { productId: string; day: string; qty: number }[];
};

// What happened to the Stock products some ledger products are linked to, filed under the ledger product's id:
// a linked row takes its Begining stock (unless one is typed), P, S and O from Stock (see shapeOwnLedger).
// Worked out the way the Stock-product ledger rows are: movements for the stock level, hand-made adjustments
// as purchases / other out (an order's own "Order ..." adjustments are not either), paid order lines as sold.
async function getLinkedStockActivity(
  rows: OwnLedgerRow[],
  linkNames: Map<string, LinkedStock>,
  month: string
): Promise<LedgerActivity> {
  const activity: LedgerActivity = { movements: [], movementsAfter: [], purchases: [], sold: [], other: [] };
  const ownByStock = new Map<string, string[]>();
  for (const o of rows) {
    if (!o.stock_product_id || !linkNames.has(o.stock_product_id)) continue;
    ownByStock.set(o.stock_product_id, [...(ownByStock.get(o.stock_product_id) ?? []), `${LEDGER_OWN_PREFIX}${o.id}`]);
  }
  const stockIds = [...ownByStock.keys()];
  if (stockIds.length === 0) return activity;

  const days = daysOfMonth(month);
  const from = ppDayStart(days[0]);
  const to = ppDayEnd(days[days.length - 1]);
  // Per Stock product and day: the net stock change (n) and what the ledger already explains it by (p, o, s).
  const tally = { n: new Map<string, Map<string, number>>(), p: new Map<string, Map<string, number>>(), o: new Map<string, Map<string, number>>(), s: new Map<string, Map<string, number>>() };
  const addTo = (map: Map<string, Map<string, number>>, stockId: string, day: string, qty: number) => {
    const byDay = map.get(stockId) ?? new Map<string, number>();
    byDay.set(day, (byDay.get(day) ?? 0) + qty);
    map.set(stockId, byDay);
  };
  for (let i = 0; i < stockIds.length; i += 100) {
    const ids = stockIds.slice(i, i + 100);
    const [movements, after, adjustments, soldLines] = await Promise.all([
      selectAll(
        supabaseAdmin.from("stock_movements").select("product_id, delta, created_at").in("product_id", ids).gte("created_at", from).lte("created_at", to).order("id")
      ),
      selectAll(supabaseAdmin.from("stock_movements").select("product_id, delta").in("product_id", ids).gt("created_at", to).order("id")),
      selectAll(
        supabaseAdmin.from("stock_adjustments").select("product_id, delta, reason, created_at").in("product_id", ids).gte("created_at", from).lte("created_at", to).order("id")
      ),
      selectAll(
        supabaseAdmin
          .from("order_items")
          .select("product_id, quantity, products!inner(stock_units_per_sale), orders!inner(status, list_at)")
          .in("product_id", ids)
          .eq("orders.status", "paid")
          .in("orders.fulfillment_status", COUNTED_FULFILLMENT_STATUSES)
          .gte("orders.list_at", from)
          .lte("orders.list_at", to)
          .order("id")
      ),
    ]);
    for (const r of [movements, after, adjustments, soldLines]) if (r.error) throw r.error;
    const owners = (stockId: string) => ownByStock.get(stockId) ?? [];

    for (const m of movements.data as unknown as { product_id: string; delta: number; created_at: string }[]) {
      addTo(tally.n, m.product_id, ppDay(m.created_at), Number(m.delta));
      for (const own of owners(m.product_id)) activity.movements.push({ productId: own, day: ppDay(m.created_at), qty: Number(m.delta) });
    }
    for (const m of after.data as unknown as { product_id: string; delta: number }[])
      for (const own of owners(m.product_id)) activity.movementsAfter.push({ productId: own, qty: Number(m.delta) });
    for (const a of adjustments.data as unknown as { product_id: string; delta: number; reason: string | null; created_at: string }[]) {
      if ((a.reason ?? "").startsWith("Order ")) continue;
      const delta = Number(a.delta);
      const day = ppDay(a.created_at);
      if (delta > 0) addTo(tally.p, a.product_id, day, delta);
      else if (delta < 0) addTo(tally.o, a.product_id, day, -delta);
      // A supplier invoice puts its own quantity into the ledger's P cell (on the invoice's day) and takes it
      // out again when the invoice is deleted or edited, so the Stock adjustments it makes (and its undo) are not
      // shown as P / O as well -- they would double it, and a deleted invoice would leave a P and an O behind.
      // The same goes for a P / O typed in the ledger itself: it is the typed cell, and also adjusts Stock.
      if (/^(Undo: )?((Removed |Edited )?supplier invoice|Daily Ledger )/i.test(a.reason ?? "")) continue;
      for (const own of owners(a.product_id)) {
        if (delta > 0) activity.purchases.push({ productId: own, day, qty: delta });
        else if (delta < 0) activity.other.push({ productId: own, day, qty: -delta });
      }
    }
    for (const l of soldLines.data as unknown as {
      product_id: string;
      quantity: number;
      products: { stock_units_per_sale: number } | null;
      orders: { list_at: string | null } | null;
    }[]) {
      if (!l.orders?.list_at) continue;
      const qty = Number(l.quantity) * (Number(l.products?.stock_units_per_sale) || 1);
      addTo(tally.s, l.product_id, ppDay(l.orders.list_at), qty);
      for (const own of owners(l.product_id)) activity.sold.push({ productId: own, day: ppDay(l.orders.list_at), qty });
    }
  }

  // Stock set directly (typed on the Stock page, a sync...) moves the quantity without an adjustment or a
  // sale, so P, S and O alone leave the row short of Stock (R stays put while Stock moved). When the
  // month's net change in Stock isn't what P, S and O add up to, the difference is counted as P (it went
  // up) or O (it went down) on the days where the change was unexplained -- never on a day with sales
  // (sales are dated by delivery day, Stock's changes by when they happened), and never more than the
  // month is out by, so a sale-dating difference can't add a phantom one.
  const r2 = (n: number) => Math.round(n * 100) / 100;
  for (const [stockId, nByDay] of tally.n) {
    const get = (map: Map<string, Map<string, number>>, day: string) => map.get(stockId)?.get(day) ?? 0;
    const unexplained = [...nByDay.keys()].sort().map((day) => ({
      day,
      x: r2((nByDay.get(day) ?? 0) - (get(tally.p, day) - get(tally.o, day) - get(tally.s, day))),
      sold: get(tally.s, day) > 0,
    }));
    const total = r2(unexplained.reduce((sum, u) => sum + u.x, 0));
    if (Math.abs(total) < 0.005) continue;
    const sign = total > 0 ? 1 : -1;
    let remaining = Math.abs(total);
    for (const u of unexplained) {
      const x = u.x * sign;
      if (u.sold || x < 0.005 || remaining < 0.005) continue;
      const take = Math.min(x, remaining);
      remaining = r2(remaining - take);
      for (const own of ownByStock.get(stockId) ?? [])
        (sign > 0 ? activity.purchases : activity.other).push({ productId: own, day: u.day, qty: take });
    }
  }
  return activity;
}

// The ledger products and typed values in the shape buildDailyLedger takes. A product linked to a Stock
// product starts its Begining stock, P, S and O from Stock (getLinkedStockActivity); anything typed into a
// cell is kept and wins over Stock's value for that cell.
function shapeOwnLedger(rows: OwnLedgerRow[], linkNames: Map<string, LinkedStock>, typed: { product_id: string; field: string; value: string }[]) {
  return {
    products: rows.map((o) => ({
      id: `${LEDGER_OWN_PREFIX}${o.id}`,
      sku: null,
      fullName: o.name,
      // The name is the ledger product's own (editable in the ledger); a linked product's size starts as Stock's.
      name: o.name,
      size: (o.stock_product_id && linkNames.get(o.stock_product_id)?.shown?.size) || "",
      deletion: { kind: "own" } as const,
      ...(o.stock_product_id && linkNames.has(o.stock_product_id)
        ? {
            stockLink: {
              id: o.stock_product_id,
              name: linkNames.get(o.stock_product_id)!.name,
              quantity: linkNames.get(o.stock_product_id)!.quantity,
            },
          }
        : {}),
      unit: o.unit,
      categoryName: o.category?.trim() || "Added in ledger",
      price: Number(o.unit_price),
      originalCost: null,
      cost10: null,
      quantityNow: o.stock_product_id ? (linkNames.get(o.stock_product_id)?.quantity ?? 0) : 0,
      cost: null,
    })),
    entries: typed.map((e) => ({
      productId: `${LEDGER_OWN_PREFIX}${e.product_id}`,
      field: e.field,
      value: e.value,
    })),
  };
}

// What identifies a ledger product stays with it: its SKU, size and Units per case. Every other cell is typed
// per month, so a month where one of these wasn't typed shows the latest earlier month's instead of starting
// blank. `ids` narrows the lookup to a page of products.
const CARRIED_LEDGER_FIELDS = ["sku", "weight", "case_size"];
async function withCarriedFields(
  brandId: string,
  month: string,
  typed: { product_id: string; field: string; value: string }[],
  ids?: string[]
): Promise<{ product_id: string; field: string; value: string }[]> {
  if (ids && ids.length === 0) return typed;
  let query = supabaseAdmin
    .from("daily_ledger_product_entries")
    .select("product_id, month, field, value, daily_ledger_products!inner(brand_id)")
    .eq("daily_ledger_products.brand_id", brandId)
    .in("field", CARRIED_LEDGER_FIELDS)
    .lt("month", month);
  if (ids) query = query.in("product_id", ids);
  const earlier = await selectAll(query.order("month", { ascending: false }).order("product_id").order("field"));
  if (earlier.error) return typed;
  const have = new Set(typed.map((e) => `${e.product_id}|${e.field}`));
  const extra: { product_id: string; field: string; value: string }[] = [];
  for (const e of earlier.data as unknown as { product_id: string; field: string; value: string }[]) {
    const key = `${e.product_id}|${e.field}`;
    if (have.has(key)) continue;
    have.add(key);
    extra.push({ product_id: e.product_id, field: e.field, value: e.value });
  }
  return [...typed, ...extra];
}

// Products added from the ledger itself (migrations 0091 / 0092) and what was typed into them, in the
// shape buildDailyLedger takes. Before migration 0091 is applied there are none.
async function getOwnLedgerProducts(brandId: string, month: string) {
  const ownQuery = (columns: string) =>
    supabaseAdmin.from("daily_ledger_products").select(columns).eq("brand_id", brandId).order("created_at");
  // category is migration 0092 and first_month 0093; without them the products still show, under
  // "Added in ledger" and in every month.
  // stock_product_id is migration 0100 (the link to a Stock product); without it nothing is linked.
  let res = await ownQuery("id, name, unit, unit_price, category, first_month, stock_product_id");
  if (res.error && /stock_product_id/.test(res.error.message)) res = await ownQuery("id, name, unit, unit_price, category, first_month");
  if (res.error && /first_month/.test(res.error.message)) res = await ownQuery("id, name, unit, unit_price, category");
  if (res.error && /category/.test(res.error.message)) res = await ownQuery("id, name, unit, unit_price");
  if (res.error && !/daily_ledger_products/.test(res.error.message)) throw res.error;
  const rows = ((res.error ? [] : (res.data ?? [])) as unknown as OwnLedgerRow[]).filter(
    (o) => !o.first_month || o.first_month <= month
  );
  const linkNames = await stockLinkNames(rows);
  // Joined to the products (not .in(ids)): hundreds of ids would overflow the request URL.
  const typedRes = rows.length
    ? await selectAll(
        supabaseAdmin
          .from("daily_ledger_product_entries")
          .select("product_id, field, value, daily_ledger_products!inner(brand_id)")
          .eq("daily_ledger_products.brand_id", brandId)
          .eq("month", month)
          .order("product_id")
          .order("field")
      )
    : null;
  if (typedRes?.error) throw typedRes.error;
  return {
    ...shapeOwnLedger(
      rows,
      linkNames,
      await withCarriedFields(brandId, month, (typedRes?.data ?? []) as unknown as { product_id: string; field: string; value: string }[])
    ),
    activity: await getLinkedStockActivity(rows, linkNames, month),
  };
}

export const LEDGER_PAGE_SIZES = [25, 50, 100, 200];

export type DailyLedgerPage = {
  rows: DailyLedgerRow[];
  // How many products match the search (all pages), and which page this is.
  total: number;
  page: number;
  pageCount: number;
  // Every category of the business, for the Add product popup (the rows are only one page of it).
  categories: string[];
};

// One page of the Daily Ledger: only `limit` products (by category, then name) -- the ones matching `q` in
// their name, category or SKU -- and only their typed values for the month. The ledger holds hundreds of
// products with thousands of values per month, so reading and drawing them all made the page slow.
// Falls back to the whole ledger when the columns it pages on (migrations 0092 / 0093) are missing.
export async function getDailyLedgerPage(
  brandId: string,
  month: string,
  opts: { q: string; page: number; limit: number }
): Promise<DailyLedgerPage> {
  const term = opts.q.replace(/[,()%*\\]/g, " ").trim();
  const limit = LEDGER_PAGE_SIZES.includes(opts.limit) ? opts.limit : 50;

  // The SKU is a typed value of the month, so a search for it goes through those.
  let skuIds: string[] = [];
  if (term) {
    const { data } = await supabaseAdmin
      .from("daily_ledger_product_entries")
      .select("product_id, daily_ledger_products!inner(brand_id)")
      .eq("daily_ledger_products.brand_id", brandId)
      .eq("month", month)
      .eq("field", "sku")
      .ilike("value", `%${term}%`)
      .limit(1000);
    skuIds = [...new Set((data ?? []).map((e) => e.product_id as string))];
  }

  const productPage = (columns: string, page: number) => {
    let query = supabaseAdmin
      .from("daily_ledger_products")
      .select(columns, { count: "exact" })
      .eq("brand_id", brandId)
      .or(`first_month.is.null,first_month.lte.${month}`);
    if (term) {
      query = query.or(
        [`name.ilike.%${term}%`, `category.ilike.%${term}%`, ...(skuIds.length ? [`id.in.(${skuIds.join(",")})`] : [])].join(",")
      );
    }
    return query
      .order("category", { ascending: true, nullsFirst: false })
      .order("name")
      .order("id")
      .range((page - 1) * limit, page * limit - 1);
  };
  const withLink = "id, name, unit, unit_price, category, first_month, stock_product_id";
  const withoutLink = "id, name, unit, unit_price, category, first_month";
  const fetchPage = async (page: number) => {
    const first = await productPage(withLink, page);
    return first.error && /stock_product_id/.test(first.error.message) ? productPage(withoutLink, page) : first;
  };
  const categoriesPromise = Promise.resolve(
    supabaseAdmin.from("daily_ledger_products").select("category").eq("brand_id", brandId).limit(5000)
  ).then(({ data }) =>
    [...new Set((data ?? []).map((r) => (r.category ?? "").trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b))
  );

  let page = Math.max(1, Math.floor(opts.page) || 1);
  let res = await fetchPage(page);
  if (res.error) {
    // An older database (no category / first_month to page on): the whole ledger, as before.
    const all = await getDailyLedger(brandId, month);
    return { rows: all, total: all.length, page: 1, pageCount: 1, categories: await categoriesPromise.catch(() => [] as string[]) };
  }
  const total = res.count ?? 0;
  const pageCount = Math.max(1, Math.ceil(total / limit));
  if (page > pageCount) {
    // A page past the end (a search narrowed the list): the last one instead of nothing.
    page = pageCount;
    res = await fetchPage(page);
    if (res.error) throw res.error;
  }
  const rows = (res.data ?? []) as unknown as OwnLedgerRow[];

  const ids = rows.map((r) => r.id);
  const [linkNames, typed, categories] = await Promise.all([
    stockLinkNames(rows),
    ids.length
      ? supabaseAdmin
          .from("daily_ledger_product_entries")
          .select("product_id, field, value")
          .in("product_id", ids)
          .eq("month", month)
          .limit(ids.length * 200)
      : Promise.resolve({ data: [], error: null }),
    categoriesPromise.catch(() => [] as string[]),
  ]);
  if (typed.error) throw typed.error;
  const own = shapeOwnLedger(
    rows,
    linkNames,
    await withCarriedFields(brandId, month, (typed.data ?? []) as { product_id: string; field: string; value: string }[], ids)
  );
  const activity = await getLinkedStockActivity(rows, linkNames, month);
  return {
    rows: buildDailyLedger({
      month,
      today: ppToday(),
      products: own.products,
      ...activity,
      entries: own.entries,
    }),
    total,
    page,
    pageCount,
    categories,
  };
}

// The Daily Ledger lists only the products added to it (from the import or "Add product"), not Stock's.
// Set to true to list the business's Stock products in it as well.
const LEDGER_INCLUDES_STOCK = false;

// The Daily Ledger's data (see lib/dailyLedger.ts): one business, one month ("YYYY-MM").
export async function getDailyLedger(brandId: string, month: string): Promise<DailyLedgerRow[]> {
  if (!LEDGER_INCLUDES_STOCK) {
    const own = await getOwnLedgerProducts(brandId, month);
    return buildDailyLedger({
      month,
      today: ppToday(),
      products: own.products,
      ...own.activity,
      entries: own.entries,
    });
  }
  const days = daysOfMonth(month);
  const fromDay = days[0];
  const toDay = days[days.length - 1];
  const from = ppDayStart(fromDay);
  const to = ppDayEnd(toDay);

  const [products, movements, movementsAfter, adjustments, soldLines] = await Promise.all([
    selectAll(
      supabaseAdmin
        .from("products")
        .select("id, sku, name, unit, price, pos_only, is_active, categories(name), stock_levels(quantity), product_site_links(site_product_id, variation_id)")
        .eq("brand_id", brandId)
        .order("id")
    ),
    selectAll(
      supabaseAdmin
        .from("stock_movements")
        .select("product_id, delta, created_at, products!inner(brand_id)")
        .eq("products.brand_id", brandId)
        .gte("created_at", from)
        .lte("created_at", to)
        .order("id")
    ),
    selectAll(
      supabaseAdmin
        .from("stock_movements")
        .select("product_id, delta, products!inner(brand_id)")
        .eq("products.brand_id", brandId)
        .gt("created_at", to)
        .order("id")
    ),
    selectAll(
      supabaseAdmin
        .from("stock_adjustments")
        .select("product_id, delta, reason, created_at, products!inner(brand_id)")
        .eq("products.brand_id", brandId)
        .gte("created_at", from)
        .lte("created_at", to)
        .order("id")
    ),
    selectAll(
      supabaseAdmin
        .from("order_items")
        .select(
          "product_id, quantity, products!inner(brand_id, stock_units_per_sale), orders!inner(status, list_at)"
        )
        .eq("products.brand_id", brandId)
        .eq("orders.status", "paid")
        .in("orders.fulfillment_status", COUNTED_FULFILLMENT_STATUSES)
        .gte("orders.list_at", from)
        .lte("orders.list_at", to)
        .order("id")
    ),
  ]);
  for (const r of [products, movements, movementsAfter, adjustments, soldLines]) if (r.error) throw r.error;

  // What staff typed into the ledger for this month (migration 0089). Before that migration is
  // applied the ledger just shows the worked-out numbers.
  const typed = await selectAll(
    supabaseAdmin
      .from("daily_ledger_entries")
      .select("product_id, field, value, products!inner(brand_id)")
      .eq("products.brand_id", brandId)
      .eq("month", month)
      .order("product_id")
      .order("field")
  );
  if (typed.error && !/daily_ledger_entries/.test(typed.error.message)) throw typed.error;

  // Removed products dropped from the ledger with its Delete button (migration 0090; before it is
  // applied nothing is hidden).
  const hiddenRes = await selectAll(supabaseAdmin.from("daily_ledger_hidden").select("product_id").order("product_id"));
  if (hiddenRes.error && !/daily_ledger_hidden/.test(hiddenRes.error.message)) throw hiddenRes.error;
  const hiddenIds = new Set<string>((hiddenRes.error ? [] : hiddenRes.data).map((h) => h.product_id as string));

  type ProductRow = {
    id: string;
    sku: string | null;
    name: string;
    unit: string;
    price: number;
    pos_only: boolean;
    is_active: boolean;
    categories: { name: string } | null;
    stock_levels: { quantity: number } | { quantity: number }[] | null;
    product_site_links: { site_product_id: string; variation_id: string }[];
  };
  const allProductRows = products.data as unknown as ProductRow[];

  // The same list Stock shows: the business's website products (one row per size/flavor) and add-ons,
  // plus its POS-only products -- named and grouped the way Stock names and groups them. A product the
  // website no longer lists is not in Stock, so it is not here. If the website can't be reached the
  // ledger falls back to every active POS product.
  const { data: brandRow } = await supabaseAdmin.from("brands").select("slug").eq("id", brandId).single();
  const catalog = brandRow ? catalogForBrandSlug(brandRow.slug) : null;
  type StockViewItem = { name: string; size: string; category: string; site: LedgerSiteItem; deletion: LedgerDeletion };
  const stockView = new Map<string, StockViewItem>();
  let websiteLoaded = false;
  if (catalog) {
    try {
      const [siteProducts, addons, siteCategories] = await Promise.all([
        listWebsiteProducts(catalog.id),
        listWebsiteAddons(catalog.id).catch(() => []),
        listWebsiteCategories(catalog.id).catch(() => []),
      ]);
      const categoryName = new Map(siteCategories.map((c) => [c.id, c.name]));
      for (const wp of siteProducts) {
        const category = (wp.category_id && categoryName.get(wp.category_id)) || "Uncategorized";
        const entries = (wp.type === "variable" || wp.type === "variant") && (wp.variations?.length ?? 0) > 0
          ? wp.variations!.map((v) => ({ id: v.id, size: v.weight || v.flavor || "", price: v.price, stock: v.stock, image: v.image_url ?? wp.image_url }))
          : [{ id: "", size: wp.weight ?? "", price: wp.price, stock: wp.stock, image: wp.image_url }];
        for (const s of entries) {
          const title = [wp.title, s.id ? s.size : ""].filter(Boolean).join(" ");
          stockView.set(`${wp.id}::${s.id}`, {
            name: wp.title,
            size: s.size,
            category,
            site: { catalogId: catalog.id, siteProductId: wp.id, variationId: s.id, title, price: s.price, imageUrl: s.image, stock: s.stock },
            // Deleting the only size deletes the whole product, as it does in Stock.
            deletion:
              s.id && entries.length > 1
                ? { kind: "size", catalogId: catalog.id, productId: wp.id, variationId: s.id, sizeLabel: s.size }
                : { kind: "product", catalogId: catalog.id, productId: wp.id },
          });
        }
      }
      for (const a of addons) {
        stockView.set(`${a.id}::`, {
          name: a.title,
          size: "",
          category: "Add-ons",
          site: { catalogId: catalog.id, siteProductId: a.id, variationId: "", title: a.title, price: a.price, imageUrl: a.image_url, stock: a.stock },
          deletion: { kind: "addon", catalogId: catalog.id, addonId: a.id },
        });
      }
      websiteLoaded = true;
    } catch {
      // Storefront unreachable: keep every active POS product, as named in POS.
    }
  }
  const stockInfo = (p: ProductRow) => {
    for (const l of p.product_site_links) {
      const hit = stockView.get(`${l.site_product_id}::${l.variation_id || ""}`);
      if (hit) return hit;
    }
    return null;
  };
  const inStock = (p: ProductRow) => p.is_active && (!websiteLoaded || p.pos_only || !!stockInfo(p));
  // A product taken out of Stock (deleted on the website, or hidden) stays in the ledger, under its own
  // group. A deleted POS-only product, or one that was linked to a website listing, is always kept; any
  // other leftover only while it has stock or anything happened to it in the month (the old imported
  // products would otherwise flood the list). One still on the website under another record is shown by
  // that record instead, and a nameless draft is never shown.
  const onWebsite = (p: ProductRow) => p.product_site_links.some((l) => stockView.has(`${l.site_product_id}::${l.variation_id || ""}`));
  // A "Set" (a bundle sold as one product, e.g. "Fresh Salmon Set (250g)") has no stock of its own, so it
  // is not in the ledger.
  // Besides the name, any product a Cost Control Set is linked to (sets.linked_product_id) is a set.
  const setRes = await supabaseAdmin.from("sets").select("linked_product_id").eq("brand_id", brandId).not("linked_product_id", "is", null);
  if (setRes.error) throw setRes.error;
  const setProductIds = new Set<string>((setRes.data ?? []).map((s) => s.linked_product_id as string));
  const setSiteKeys = new Set(
    allProductRows.filter((p) => setProductIds.has(p.id)).flatMap((p) => p.product_site_links.map((l) => `${l.site_product_id}::${l.variation_id || ""}`))
  );
  const isSet = (name: string) => /\bset\b/i.test(name);
  const productRows = allProductRows.filter(
    (p) =>
      !setProductIds.has(p.id) &&
      !isSet(stockInfo(p)?.name ?? p.name) &&
      (inStock(p) || (!onWebsite(p) && p.name.trim() !== "" && !hiddenIds.has(p.id)))
  );
  const productIds = productRows.map((p) => p.id);
  const originalCosts = await getLinkedStockOriginalCosts(productIds).catch(() => new Map<string, number | null>());

  // Stock added by hand is a purchase; stock taken out by hand is "other out". The adjustments an
  // order's own cancel/delete writes ("Order ...") are not either -- the order is the sale.
  const purchases: { productId: string; day: string; qty: number }[] = [];
  const other: { productId: string; day: string; qty: number }[] = [];
  for (const a of adjustments.data as unknown as { product_id: string; delta: number; reason: string | null; created_at: string }[]) {
    if ((a.reason ?? "").startsWith("Order ")) continue;
    const day = ppDay(a.created_at);
    const delta = Number(a.delta);
    if (delta > 0) purchases.push({ productId: a.product_id, day, qty: delta });
    else if (delta < 0) other.push({ productId: a.product_id, day, qty: -delta });
  }

  // Website products with no POS product yet still belong in the list (Stock shows them). They get a
  // placeholder id and carry what is needed to create their POS product when something is first typed in.
  const linkedKeys = new Set(productRows.filter(inStock).flatMap((p) => p.product_site_links.map((l) => `${l.site_product_id}::${l.variation_id || ""}`)));
  const unlinked = [...stockView.entries()]
    .filter(([key, v]) => !linkedKeys.has(key) && !setSiteKeys.has(key) && !isSet(v.name))
    .map(([key, v]) => ({
      id: `site:${key}`,
      sku: null,
      fullName: v.name,
      name: v.name,
      size: v.size,
      unit: "pcs",
      categoryName: v.category,
      price: v.site.price,
      originalCost: null,
      cost10: null,
      quantityNow: Math.max(0, v.site.stock ?? 0),
      cost: null,
      site: v.site,
      deletion: v.deletion,
    }));

  const own = await getOwnLedgerProducts(brandId, month);

  return buildDailyLedger({
    month,
    today: ppToday(),
    products: [...own.products, ...productRows.map((p) => {
      const level = Array.isArray(p.stock_levels) ? p.stock_levels[0] : p.stock_levels;
      return {
        id: p.id,
        sku: p.sku,
        fullName: p.name,
        ...(inStock(p) && stockInfo(p) ? { name: stockInfo(p)!.name, size: stockInfo(p)!.size } : {}),
        deletion: !inStock(p) ? ({ kind: "ledger" } as const) : p.pos_only ? ({ kind: "pos" } as const) : (stockInfo(p)?.deletion ?? ({ kind: "pos" } as const)),
        ...(inStock(p) || p.pos_only || p.product_site_links.length > 0 ? {} : { hideWhenEmpty: true }),
        unit: p.unit,
        categoryName: !inStock(p)
          ? "Removed from Stock"
          : websiteLoaded
            ? (stockInfo(p)?.category ?? "POS only")
            : (p.categories?.name ?? "Uncategorized"),
        price: Number(p.price),
        originalCost: originalCosts.get(p.id) ?? null,
        // Like Total Cost, TC+10% is the ledger's own column: typed in, never taken from Stock.
        cost10: null,
        quantityNow: Number(level?.quantity ?? 0),
        // The ledger's Total Cost is its own column: it starts empty and is typed in, never taken from Stock's Total.
        cost: null,
      };
    }), ...unlinked],
    movements: [
      ...(movements.data as unknown as { product_id: string; delta: number; created_at: string }[]).map((m) => ({
        productId: m.product_id,
        day: ppDay(m.created_at),
        qty: Number(m.delta),
      })),
      ...own.activity.movements,
    ],
    movementsAfter: [
      ...(movementsAfter.data as unknown as { product_id: string; delta: number }[]).map((m) => ({
        productId: m.product_id,
        qty: Number(m.delta),
      })),
      ...own.activity.movementsAfter,
    ],
    purchases: [...purchases, ...own.activity.purchases],
    sold: [...(
      soldLines.data as unknown as {
        product_id: string;
        quantity: number;
        products: { stock_units_per_sale: number } | null;
        orders: { list_at: string | null } | null;
      }[]
    )
      .filter((l) => l.orders?.list_at)
      .map((l) => ({
        productId: l.product_id,
        day: ppDay(l.orders!.list_at),
        qty: Number(l.quantity) * (Number(l.products?.stock_units_per_sale) || 1),
      })), ...own.activity.sold],
    other: [...other, ...own.activity.other],
    entries: [
      ...(typed.error ? [] : typed.data).map((e) => ({ productId: e.product_id, field: e.field, value: e.value })),
      ...own.entries,
    ],
  });
}
