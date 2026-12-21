"use server";

import { revalidatePath } from "next/cache";
import { supabaseAdmin } from "@/lib/supabase/server";
import { pushOrderDeleteToSite, pushOrderStatusToSite, pushStockToSites } from "@/lib/site-sync";
import { getCategoriesFingerprintAction } from "@/app/(app)/stock/actions";
import { computeLineCogs, computeRecipeUnitCost } from "@/lib/cogs";
import { getSaleUnitCost } from "@/lib/websiteProducts/purchaseCosts";
import { getSessionUser, requireEdit } from "@/lib/supabase/auth-server";
import { buildOrdersCsv, buildOrdersSheet, inRange, type OrdersRange } from "@/lib/ordersCsv";
import { fetchOrdersBackupData } from "@/lib/ordersBackupData";
import { buildXlsx } from "@/lib/xlsxWriter";
import { ppToday } from "@/lib/phnomPenhTime";
import type { FulfillmentStatus, OrderSource, PaymentMethod, ProductSiteLink } from "@/types/database";

export type DueDelivery = {
  id: string;
  invoiceNumber: string | null;
  customerName: string | null;
  brandName: string;
  deliveryAt: string;
  overdue: boolean;
};

// A cheap "has anything changed" fingerprint for the live-update watcher
// (see LiveOrdersWatcher): id + fulfillment_status for the most recent
// orders. Polled every few seconds and diffed against the previous poll --
// any difference (a new order, or a status flip) triggers a router.refresh()
// so a website order (created by /api/order-sync, or status-updated by
// /api/order-status-sync -- neither of which goes through this browser, so
// nothing here would otherwise know to refresh) shows up without anyone
// having to reload the page. Capped at the most recent 100 -- an older order
// changing status while nobody's watching it live isn't worth the extra
// payload on every poll.
// A full backup of the orders: every order (all statuses) with its items, one row
// per item -- see lib/ordersCsv.ts. Two formats:
//   "xlsx" -- an Excel workbook laid out to be read (plain-English columns first,
//             phones kept as text, dates as real dates, Khmer intact);
//   "csv"  -- the flat technical file for other tools: one row per ORDER (no
//             product lines -- the Excel file has those).
// The file holds customer names, phones and addresses, so it is limited to
// Administration and Cooperate Admin. Read in pages of 1000 (the database caps a
// single query), so a long history is complete rather than silently cut off.
// Returned as base64 bytes so nothing -- notably the CSV's UTF-8 marker -- is
// altered on the way to the browser.
const BACKUP_ROLES = new Set(["admin", "accountance"]);

export async function exportOrdersBackupAction(
  format: "xlsx" | "csv",
  // Only the orders dated in this range (Orders list dates); left out = every order.
  range?: OrdersRange
): Promise<{ filename: string; mime: string; base64: string; orderCount: number }> {
  const user = await getSessionUser();
  if (!user || !BACKUP_ROLES.has(user.role)) {
    throw new Error("Only Administration and Cooperate Admin can back up orders");
  }

  const day = /^\d{4}-\d{2}-\d{2}$/;
  const from = range?.from && day.test(range.from) ? range.from : undefined;
  const to = range?.to && day.test(range.to) ? range.to : undefined;
  const picked = from || to ? { from, to } : undefined;
  const { orders, items } = await fetchOrdersBackupData(picked, format === "xlsx");

  const orderCount = orders.filter((o) => inRange(o, picked)).length;
  const stem = picked
    ? `nova-pos-orders-${from ?? "start"}-to-${to ?? ppToday()}`
    : `nova-pos-orders-backup-${ppToday()}`;
  if (format === "xlsx") {
    const { columns, rows } = buildOrdersSheet(orders, items, picked);
    return {
      filename: `${stem}.xlsx`,
      mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      base64: buildXlsx("Orders", columns, rows).toString("base64"),
      orderCount,
    };
  }
  return {
    filename: `${stem}.csv`,
    mime: "text/csv;charset=utf-8",
    base64: Buffer.from(buildOrdersCsv(orders, items, picked, false), "utf8").toString("base64"),
    orderCount,
  };
}

export async function getRecentOrderActivityAction(): Promise<
  { id: string; fulfillmentStatus: FulfillmentStatus }[]
> {
  const { data, error } = await supabaseAdmin
    .from("orders")
    .select("id, fulfillment_status")
    .order("created_at", { ascending: false })
    .limit(100);
  if (error) throw error;
  return (data ?? []).map((o) => ({ id: o.id, fulfillmentStatus: o.fulfillment_status }));
}

// The one thing LiveOrdersWatcher polls: a string that changes whenever
// anything in the database is written (see migration 0049) -- orders,
// categories, stock, products, customers, promotions, expenses, etc. -- so the
// watcher makes a single request per tick. If the migration hasn't been
// applied yet, fall back to the order + category fingerprints it used to poll
// separately, so those keep refreshing in the meantime.
export async function getLiveChangeStampAction(): Promise<string> {
  const { data, error } = await supabaseAdmin.rpc("live_change_stamp");
  if (!error) return data ?? "";
  const [orders, categories] = await Promise.all([
    getRecentOrderActivityAction(),
    getCategoriesFingerprintAction(),
  ]);
  return `fallback|${orders.map((o) => `${o.id}:${o.fulfillmentStatus}`).join(",")}|${categories}`;
}

// How many orders are still waiting to be picked up by staff -- the sidebar's
// "Orders" badge. Every order counts, whether it was charged in the POS or came
// in from a website, and from any day, as long as its status is still
// "pre_order" or "new_order". Moving it on to Processing / Delivered /
// Complete / Cancel drops it from the count.
export async function getNewOnlineOrdersCountAction(): Promise<number> {
  const { count, error } = await supabaseAdmin
    .from("orders")
    .select("id", { count: "exact", head: true })
    .in("fulfillment_status", ["pre_order", "new_order"]);
  if (error) throw error;
  return count ?? 0;
}

// Orders whose customer-requested delivery time is within the next 1 hour
// (or already past) and that aren't finished yet -- what the alert bell polls.
// Returns [] if the delivery_at column isn't there yet (migration 0020), so a
// missing migration doesn't blow up the app shell.
export async function getDueDeliveries(): Promise<DueDelivery[]> {
  const cutoff = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  try {
    const { data, error } = await supabaseAdmin
      .from("orders")
      .select("id, invoice_number, customer_name, delivery_at, fulfillment_status, brands!orders_brand_id_fkey(name)")
      .eq("status", "paid")
      .not("delivery_at", "is", null)
      .lte("delivery_at", cutoff)
      .order("delivery_at", { ascending: true })
      .limit(50);
    if (error) throw error;

    const now = Date.now();
    const settled = new Set(["delivered", "complete", "cancelled"]);
    return (data ?? [])
      .filter(
        (o): o is typeof o & { delivery_at: string } =>
          o.delivery_at != null && !settled.has(o.fulfillment_status)
      )
      .map((o) => ({
        id: o.id,
        invoiceNumber: o.invoice_number,
        customerName: o.customer_name,
        brandName: (o.brands as { name: string } | null)?.name ?? "—",
        deliveryAt: o.delivery_at,
        overdue: new Date(o.delivery_at).getTime() < now,
      }));
  } catch {
    return [];
  }
}

export type OrderItemInput = {
  productId: string;
  quantity: number;
  unitPrice: number;
  sizeLabel?: string | null;
};

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export type OrderEditInput = {
  customerName: string;
  customerPhone: string;
  customerAddress: string;
  // Set when staff picked an existing customer from the suggestions: the order
  // moves onto that customer. undefined keeps the order's current customer.
  customerId?: string;
  brandId: string;
  items: OrderItemInput[];
  // Staff enter a % and a flat "minus" separately; both fold into the
  // order's single `discount` dollar amount (same as checkout, migration 0012).
  discountPercent: number;
  minusAmount: number;
  deliveryFee: number;
  // Customer-requested delivery date & time as an ISO string. "" / undefined
  // clears it (ASAP / same day).
  deliveryAt?: string;
  // "" clears it (unpaid/unknown); undefined leaves it be.
  paymentMethod?: PaymentMethod | "";
  // Free-text note / description. "" clears it; undefined leaves it be.
  note?: string;
  // How the order was placed. undefined leaves it be.
  orderSource?: OrderSource;
};

// One save for everything editable on the order detail page: the customer's
// phone/address, the business it belongs to, the discount / minus / delivery
// figures, and the line items (change quantity or price, drop a line, add
// more products). Stock is moved by the net per-product difference, money is
// recomputed from scratch, and the new counts are pushed to any linked
// storefront. Ordered writes, not one transaction -- same trade-off as the
// post-charge updates in chargeOrder().
export async function updateOrderAction(
  orderId: string,
  input: OrderEditInput
): Promise<void> {
  await requireEdit("orders");
  const clean = input.items
    .map((i) => ({
      productId: i.productId,
      quantity: round2(Number(i.quantity)),
      unitPrice: round2(Number(i.unitPrice)),
      sizeLabel: i.sizeLabel?.trim() || null,
    }))
    .filter((i) => i.productId && i.quantity > 0 && i.unitPrice >= 0);

  if (clean.length === 0) {
    throw new Error("An order needs at least one product.");
  }
  if (!input.brandId) {
    throw new Error("Pick a business for the order.");
  }

  const [{ data: order, error: orderErr }, { data: existing, error: itemsErr }] = await Promise.all([
    supabaseAdmin.from("orders").select("id, customer_id").eq("id", orderId).maybeSingle(),
    supabaseAdmin.from("order_items").select("id, product_id, quantity, unit_cost, cost_source").eq("order_id", orderId),
  ]);
  if (orderErr) throw orderErr;
  if (itemsErr) throw itemsErr;
  if (!order) throw new Error("Order not found.");

  // What the old lines' recipes (if any) consumed, so it can be handed back
  // below -- same idea as giving back the sold product's own stock.
  const existingItemIds = (existing ?? []).map((r) => r.id);
  const { data: existingIngredients, error: existingIngErr } = existingItemIds.length
    ? await supabaseAdmin
        .from("order_item_ingredients")
        .select("ingredient_product_id, quantity")
        .in("order_item_id", existingItemIds)
    : { data: [], error: null };
  if (existingIngErr) throw existingIngErr;

  // Price each new line the same way charge_order() does: from the
  // product's Stock Total at this moment ("direct" -- see
  // getSaleUnitCost), or, if it has a recipe, from summing the
  // recipe's ingredient costs ("recipe") -- and work out what that recipe now
  // needs to consume. A product that was ALREADY on this order keeps the cost
  // recorded when it was sold: editing an order (a quantity, the customer, a
  // price) must not re-cost lines at today's Total.
  const productIds = [...new Set(clean.map((i) => i.productId))];
  const { data: recipeRows, error: recipeErr } = productIds.length
    ? await supabaseAdmin
        .from("recipe_items")
        .select(
          "product_id, ingredient_product_id, quantity, products!recipe_items_ingredient_product_id_fkey(cost_price)"
        )
        .in("product_id", productIds)
    : { data: [], error: null };
  if (recipeErr) throw recipeErr;

  const recipesByProduct = new Map<
    string,
    { ingredientProductId: string; quantity: number; costPrice: number | null }[]
  >();
  for (const r of recipeRows ?? []) {
    const list = recipesByProduct.get(r.product_id) ?? [];
    list.push({
      ingredientProductId: r.ingredient_product_id,
      quantity: r.quantity,
      costPrice: (r.products as { cost_price: number | null } | null)?.cost_price ?? null,
    });
    recipesByProduct.set(r.product_id, list);
  }

  const directCostProductIds = productIds.filter((id) => !recipesByProduct.has(id));
  // The cost already recorded on this order for a product, if any.
  // A cost typed into the Margin Report (cost_source "report") is kept too, and stays marked as typed.
  const recordedCostByProduct = new Map<string, { cost: number; source: "direct" | "report" }>();
  for (const row of existing ?? []) {
    if (
      (row.cost_source === "direct" || row.cost_source === "report") &&
      row.unit_cost !== null &&
      !recordedCostByProduct.has(row.product_id)
    ) {
      recordedCostByProduct.set(row.product_id, { cost: Number(row.unit_cost), source: row.cost_source });
    }
  }
  const directCostByProduct = new Map<string, number | null>();
  await Promise.all(
    directCostProductIds.map(async (id) => {
      directCostByProduct.set(
        id,
        recordedCostByProduct.get(id)?.cost ?? (await getSaleUnitCost(id).catch(() => null))
      );
    })
  );

  const pricedItems = clean.map((it) => {
    const recipe = recipesByProduct.get(it.productId);
    const id = crypto.randomUUID();
    if (recipe && recipe.length > 0) {
      const unitCost = computeRecipeUnitCost(recipe.map((r) => ({ quantity: r.quantity, costPrice: r.costPrice })));
      return {
        id,
        ...it,
        unitCost,
        cogs: computeLineCogs(unitCost, it.quantity),
        costSource: "recipe" as const,
        ingredients: recipe.map((r) => ({
          ingredientProductId: r.ingredientProductId,
          quantity: r.quantity * it.quantity,
          unitCost: r.costPrice,
        })),
      };
    }
    const unitCost = directCostByProduct.get(it.productId) ?? null;
    return {
      id,
      ...it,
      unitCost,
      cogs: computeLineCogs(unitCost, it.quantity),
      costSource: (recordedCostByProduct.get(it.productId)?.source ?? "direct") as "direct" | "report",
      ingredients: [] as { ingredientProductId: string; quantity: number; unitCost: number | null }[],
    };
  });

  // Net stock movement per product (sold products and recipe ingredients
  // alike -- both just live in stock_levels): what the old lines consumed
  // minus what the new lines consume. Positive => hand stock back; negative
  // => take more.
  const delta = new Map<string, number>();
  // A can pack takes its can count off the stock per sold unit (migration 0088).
  const { data: unitRows, error: unitErr } = await supabaseAdmin
    .from("products")
    .select("id, stock_units_per_sale")
    .in("id", [...new Set([...(existing ?? []).map((r) => r.product_id), ...pricedItems.map((i) => i.productId)])]);
  if (unitErr) throw unitErr;
  const unitsOf = new Map((unitRows ?? []).map((r) => [r.id, Number(r.stock_units_per_sale) || 1]));
  for (const row of existing ?? []) {
    delta.set(row.product_id, (delta.get(row.product_id) ?? 0) + Number(row.quantity) * (unitsOf.get(row.product_id) ?? 1));
  }
  for (const row of existingIngredients ?? []) {
    delta.set(
      row.ingredient_product_id,
      (delta.get(row.ingredient_product_id) ?? 0) + Number(row.quantity)
    );
  }
  for (const it of pricedItems) {
    delta.set(it.productId, (delta.get(it.productId) ?? 0) - it.quantity * (unitsOf.get(it.productId) ?? 1));
    for (const ing of it.ingredients) {
      delta.set(ing.ingredientProductId, (delta.get(ing.ingredientProductId) ?? 0) - ing.quantity);
    }
  }

  const { error: delErr } = await supabaseAdmin
    .from("order_items")
    .delete()
    .eq("order_id", orderId);
  if (delErr) throw delErr;

  const { error: insErr } = await supabaseAdmin.from("order_items").insert(
    pricedItems.map((i) => ({
      id: i.id,
      order_id: orderId,
      product_id: i.productId,
      quantity: i.quantity,
      unit_price: i.unitPrice,
      line_total: round2(i.quantity * i.unitPrice),
      unit_cost: i.unitCost,
      cogs: i.cogs,
      cost_source: i.costSource,
      // Only sent when set, so orders without a custom size still save
      // before migration 0050 is applied.
      ...(i.sizeLabel ? { size_label: i.sizeLabel } : {}),
    }))
  );
  if (insErr) throw insErr;

  const ingredientRows = pricedItems.flatMap((i) =>
    i.ingredients.map((ing) => ({
      order_item_id: i.id,
      ingredient_product_id: ing.ingredientProductId,
      quantity: ing.quantity,
      unit_cost: ing.unitCost,
    }))
  );
  if (ingredientRows.length > 0) {
    const { error: ingErr } = await supabaseAdmin.from("order_item_ingredients").insert(ingredientRows);
    if (ingErr) throw ingErr;
  }

  const subtotal = round2(clean.reduce((s, i) => s + i.quantity * i.unitPrice, 0));
  const pct = Math.min(100, Math.max(0, Number(input.discountPercent) || 0));
  const minus = Math.max(0, round2(Number(input.minusAmount) || 0));
  const deliveryFee = Math.max(0, round2(Number(input.deliveryFee) || 0));
  const discount = Math.min(subtotal, round2(subtotal * (pct / 100) + minus));
  const total = Math.max(0, round2(subtotal - discount + deliveryFee));

  const phone = input.customerPhone.trim();
  const name = input.customerName.trim();
  const address = input.customerAddress.trim();

  // A blank string clears the requested delivery time; anything unparseable
  // is left untouched rather than crashing the save.
  let deliveryAt: string | null | undefined;
  if (input.deliveryAt === "") {
    deliveryAt = null;
  } else if (input.deliveryAt) {
    const parsed = new Date(input.deliveryAt);
    if (!Number.isNaN(parsed.getTime())) deliveryAt = parsed.toISOString();
  }

  const paymentMethod: PaymentMethod | null | undefined =
    input.paymentMethod === "" ? null : input.paymentMethod;

  const { error: updErr } = await supabaseAdmin
    .from("orders")
    .update({
      brand_id: input.brandId,
      customer_phone: phone || null,
      customer_name: name || null,
      ...(input.customerId ? { customer_id: input.customerId } : {}),
      subtotal,
      discount,
      delivery_fee: deliveryFee,
      total,
      ...(deliveryAt !== undefined ? { delivery_at: deliveryAt } : {}),
      ...(paymentMethod !== undefined ? { payment_method: paymentMethod } : {}),
    })
    .eq("id", orderId);
  if (updErr) throw updErr;

  // Address is only stored on the customer record (see getInvoice), so it
  // has to be written there. Keep the customer's phone in step too, but only
  // when no other customer already owns that number (customers.phone is
  // unique -- migration 0011).
  const customerId = input.customerId ?? order.customer_id;
  if (customerId) {
    const patch: { address: string | null; phone?: string } = { address: address || null };
    // A picked customer keeps their own number (it may be their 2nd phone).
    if (phone && !input.customerId) {
      const { data: clash } = await supabaseAdmin
        .from("customers")
        .select("id")
        .eq("phone", phone)
        .neq("id", customerId)
        .maybeSingle();
      if (!clash) patch.phone = phone;
    }
    await supabaseAdmin.from("customers").update(patch).eq("id", customerId);
  }

  for (const [productId, move] of delta) {
    if (move === 0) continue;
    const { data: sl } = await supabaseAdmin
      .from("stock_levels")
      .select("quantity")
      .eq("product_id", productId)
      .maybeSingle();
    if (sl) {
      await supabaseAdmin
        .from("stock_levels")
        .update({ quantity: Number(sl.quantity) + move, updated_at: new Date().toISOString() })
        .eq("product_id", productId);
    } else {
      await supabaseAdmin.from("stock_levels").insert({
        product_id: productId,
        quantity: move,
        low_stock_threshold: 0,
        updated_at: new Date().toISOString(),
      });
    }
  }

  // Note lives on migration 0021; a project that hasn't run it yet just
  // skips this rather than failing the whole save (42703 = undefined column,
  // PGRST204 = column missing from PostgREST's schema cache).
  if (input.note !== undefined) {
    const { error: noteErr } = await supabaseAdmin
      .from("orders")
      .update({ note: input.note.trim() || null })
      .eq("id", orderId);
    if (noteErr && noteErr.code !== "42703" && noteErr.code !== "PGRST204") throw noteErr;
  }

  // Who saved this edit (migration 0105); same undefined-column tolerance as note above.
  const editor = await getSessionUser();
  if (editor) {
    const { error: byErr } = await supabaseAdmin.from("orders").update({ updated_by: editor.id }).eq("id", orderId);
    if (byErr && byErr.code !== "42703" && byErr.code !== "PGRST204") throw byErr;
  }

  // order_source lives on migration 0037; same undefined-column tolerance as
  // note above.
  if (input.orderSource !== undefined) {
    const { error: sourceErr } = await supabaseAdmin
      .from("orders")
      .update({ order_source: input.orderSource })
      .eq("id", orderId);
    if (sourceErr && sourceErr.code !== "42703" && sourceErr.code !== "PGRST204") throw sourceErr;
  }

  revalidatePath(`/invoice/${orderId}`);
  revalidatePath(`/orders/${orderId}`);
  revalidatePath("/orders");
  revalidatePath("/stock");
  revalidatePath("/sales");
  await pushStockToSites([...delta.keys()]);
}

export async function updateFulfillmentStatusAction(
  orderId: string,
  status: FulfillmentStatus
): Promise<void> {
  await requireEdit("orders");
  // set_order_fulfillment_status() (migration 0025) keeps stock in sync with
  // the status: deducted for every non-cancelled status, given back only
  // while "cancelled" -- moved only when crossing that boundary, so cycling
  // statuses back and forth never drifts the total.
  const [{ data: movedStock, error: rpcErr }, { data: order, error: fetchErr }] = await Promise.all([
    supabaseAdmin.rpc("set_order_fulfillment_status", { p_order_id: orderId, p_status: status }),
    supabaseAdmin.from("orders").select("channel, site, site_order_id").eq("id", orderId).single(),
  ]);
  if (rpcErr) throw rpcErr;
  if (fetchErr) throw fetchErr;

  // A completed order is paid: clear its Unpaid flag. A delivered order isn't
  // confirmed paid yet, so flag it Unpaid until it's later marked Complete.
  if (status === "complete" || status === "delivered") {
    const { error: paidErr } = await supabaseAdmin
      .from("orders")
      .update({ is_unpaid: status === "delivered" })
      .eq("id", orderId);
    if (paidErr) throw paidErr;
  }

  if (movedStock && movedStock.length > 0) {
    revalidatePath("/stock");
    revalidatePath("/sales");
    await pushStockToSites(movedStock);
  }

  revalidatePath(`/invoice/${orderId}`);
  revalidatePath(`/orders/${orderId}`);
  revalidatePath("/orders");

  // Mirror of /api/order-status-sync (the website -> POS direction): for an
  // order that came from a storefront, push this status change back out so
  // that storefront's own admin view shows the same thing instead of staying
  // frozen at whatever it started as. Best-effort -- a push failure here
  // shouldn't undo the status change staff just made in POS.
  if (order?.channel === "online" && order.site && order.site_order_id) {
    const site = order.site as ProductSiteLink["site"];
    const siteOrderId = order.site_order_id;
    const result = await pushOrderStatusToSite(site, siteOrderId, status);
    if (!result.ok) {
      console.error(`Failed to push order status to ${site}: ${result.reason}`);
    }
  }
}

// Deletes an invoice/order and restores the stock it consumed (see
// delete_order() in supabase/migrations/0016) -- for voiding a mistaken or
// test order, not routine order management.
// Flags an order Unpaid (or back to paid) from the Orders list's row menu. Only
// the flag changes -- the order's payment method, totals and stock are left
// alone, and it keeps counting in revenue.
export async function setOrderUnpaidAction(orderId: string, unpaid: boolean): Promise<void> {
  await requireEdit("orders");
  const { error } = await supabaseAdmin.from("orders").update({ is_unpaid: unpaid }).eq("id", orderId);
  if (error) throw error;

  revalidatePath(`/orders/${orderId}`);
  revalidatePath("/orders");
}

// Sets the order's invoice number by hand (migration 0087). A blank value goes back
// to the automatic YYYYMM-N number. Each typed-in number can belong to one order only.
export async function setInvoiceNumberAction(orderId: string, value: string): Promise<void> {
  await requireEdit("orders");
  const number = value.trim();
  if (number.length > 40) throw new Error("Invoice number is too long (40 characters max).");

  if (number) {
    const { data: clash } = await supabaseAdmin
      .from("orders")
      .select("id")
      .eq("custom_invoice_number", number)
      .neq("id", orderId)
      .limit(1);
    if (clash?.length) throw new Error(`Invoice number ${number} is already used by another order.`);
  }

  const { error } = await supabaseAdmin
    .from("orders")
    .update({ custom_invoice_number: number || null })
    .eq("id", orderId);
  if (error) {
    throw new Error(
      error.code === "42703" || error.code === "PGRST204"
        ? "Run migration 0087 (orders.custom_invoice_number) in Supabase first."
        : error.message
    );
  }

  revalidatePath(`/invoice/${orderId}`);
  revalidatePath(`/orders/${orderId}`);
  revalidatePath("/orders");
}

export async function deleteOrderAction(orderId: string): Promise<void> {
  await requireEdit("orders");
  // Read the storefront link first -- the row is gone once delete_order() runs.
  const { data: order } = await supabaseAdmin
    .from("orders")
    .select("channel, site, site_order_id")
    .eq("id", orderId)
    .maybeSingle();

  const { data, error } = await supabaseAdmin.rpc("delete_order", { p_order_id: orderId });
  if (error) throw error;

  // An order that came from a storefront is removed from that storefront too.
  // Best-effort -- a failure here shouldn't bring back an order staff just deleted.
  if (order?.channel === "online" && order.site && order.site_order_id) {
    const site = order.site as ProductSiteLink["site"];
    const result = await pushOrderDeleteToSite(site, order.site_order_id);
    if (!result.ok) {
      console.error(`Failed to delete order on ${site}: ${result.reason}`);
    }
  }

  revalidatePath(`/invoice/${orderId}`);
  revalidatePath(`/orders/${orderId}`);
  revalidatePath("/orders");
  revalidatePath("/stock");
  revalidatePath("/sales");
  await pushStockToSites(data ?? []);
}
