import {
  ALL_BUSINESSES_ID,
  getBrands,
  getCogsSummary,
  getDailySales,
  getExpensesForDateRange,
  getProductAdsExpenses,
  getMarginOrderDiscountTotal,
  getMarginReport,
  getReconciliation,
  getStockUnits,
  getWasteLog,
  type WasteLogEntry,
} from "@/lib/supabase/queries";
import type { Brand } from "@/types/database";
import { ppToday } from "@/lib/phnomPenhTime";
import AccountanceClient from "./AccountanceClient";
import { getSessionUser } from "@/lib/supabase/auth-server";
import { accessForRole, levelForPage } from "@/lib/roleAccess";
import { getRolePermissions } from "@/lib/rolePermissions";

function todayIso() {
  return ppToday();
}

function addDaysIso(dateStr: string, delta: number): string {
  const d = new Date(`${dateStr}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

// The immediately preceding period of the same length as [fromDate, toDate]
// -- e.g. viewing a single day compares against yesterday, a 7-day week
// compares against the 7 days before it. Powers the summary cards' small
// vs-previous-period trend badges.
function previousPeriodRange(fromDate: string, toDate: string): { from: string; to: string } {
  const lengthDays =
    Math.round(
      (new Date(`${toDate}T00:00:00.000Z`).getTime() - new Date(`${fromDate}T00:00:00.000Z`).getTime()) /
        86_400_000
    ) + 1;
  const to = addDaysIso(fromDate, -1);
  const from = addDaysIso(to, -(lengthDays - 1));
  return { from, to };
}

// "2026-09" -> the first and last calendar day of that month. Date.UTC's
// day-0 rolls back to the last day of the *previous* month, so passing the
// target month as if it were 1-indexed (m, not m - 1) lands on its last day.
function monthRange(monthStr: string): { from: string; to: string } {
  const [y, m] = monthStr.split("-").map(Number);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${monthStr}-01`, to: `${monthStr}-${String(lastDay).padStart(2, "0")}` };
}

function yearRange(yearStr: string): { from: string; to: string } {
  return { from: `${yearStr}-01-01`, to: `${yearStr}-12-31` };
}

// Any date -> the Monday on or before it (UTC), same "week starts Monday"
// convention PeriodBarChart's mondayOf() uses on the Dashboard, so a
// business's week means the same thing everywhere in the app.
function mondayOf(dateStr: string): string {
  const d = new Date(`${dateStr}T00:00:00.000Z`);
  const dow = d.getUTCDay(); // 0 = Sun .. 6 = Sat
  d.setUTCDate(d.getUTCDate() - (dow === 0 ? 6 : dow - 1));
  return d.toISOString().slice(0, 10);
}

// `weekStr` is any date within the target week (canonically its Monday, but
// stepping/navigation just needs *a* date inside the week) -> that week's
// Monday-Sunday range.
function weekRange(weekStr: string): { from: string; to: string } {
  const from = mondayOf(weekStr);
  const sunday = new Date(`${from}T00:00:00.000Z`);
  sunday.setUTCDate(sunday.getUTCDate() + 6);
  return { from, to: sunday.toISOString().slice(0, 10) };
}

// "2026-Q3" -> that quarter's first and last calendar day.
function quarterRange(quarterStr: string): { from: string; to: string } {
  const [yearPart, qPart] = quarterStr.split("-Q");
  const y = Number(yearPart);
  const startMonth = (Number(qPart) - 1) * 3; // 0-indexed
  const lastDay = new Date(Date.UTC(y, startMonth + 3, 0)).getUTCDate();
  return {
    from: `${y}-${String(startMonth + 1).padStart(2, "0")}-01`,
    to: `${y}-${String(startMonth + 3).padStart(2, "0")}-${String(lastDay).padStart(2, "0")}`,
  };
}

function quarterOf(dateStr: string): string {
  const [y, m] = dateStr.split("-").map(Number);
  return `${y}-Q${Math.floor((m - 1) / 3) + 1}`;
}

const ACCOUNTANCE_TABS = ["expenses", "reports", "cogs"] as const;
export type AccountanceTab = (typeof ACCOUNTANCE_TABS)[number];

// A pseudo-brand for the "All Businesses" option in the brand dropdown --
// not a real row, just enough of a Brand for AccountanceClient to render its
// name/id like any other selection. getDailySales/getExpensesForDate/etc.
// all special-case ALL_BUSINESSES_ID to combine every real brand's rows
// instead of filtering to one.
const ALL_BUSINESSES_BRAND: Brand = {
  id: ALL_BUSINESSES_ID,
  slug: ALL_BUSINESSES_ID,
  name: "All Businesses",
  logo_url: null,
  created_at: "",
};

// Reconciling a till count is inherently per single day (one row per
// brand+date in cash_reconciliations) -- once the range covers more than
// one day there's no single "counted cash" figure to enter, so that query
// is skipped rather than picking one day out of the range to reconcile.
function reconciliationFor(brandId: string, fromDate: string, toDate: string) {
  if (fromDate !== toDate || brandId === ALL_BUSINESSES_ID) return Promise.resolve(null);
  return getReconciliation(brandId, fromDate);
}

// The Margin Report (one row per product sold, each priced from its current cost). Total COGS on
// every tab is its total -- the same number the Dashboard shows -- so it is built for every tab
// (it is the heaviest query here). Empty if it could not be built: the page then falls back to
// the COGS summary's own total.
function marginReportFor(_tab: AccountanceTab, brandId: string, fromDate: string, toDate: string) {
  return getMarginReport(brandId, fromDate, toDate).catch(() => []);
}

export default async function AccountancePage({
  searchParams,
}: {
  searchParams: Promise<{
    brand?: string;
    from?: string;
    to?: string;
    date?: string;
    mode?: string;
    week?: string;
    month?: string;
    quarter?: string;
    year?: string;
    tab?: string;
  }>;
}) {
  const {
    brand: brandParam,
    from: fromParam,
    to: toParam,
    date: dateParam,
    mode: modeParam,
    week: weekParam,
    month: monthParam,
    quarter: quarterParam,
    year: yearParam,
    tab: tabParam,
  } = await searchParams;
  // No business picked (the sidebar link carries none) means every business together.
  const brandIdParam = brandParam || ALL_BUSINESSES_ID;
  const today = todayIso();
  const mode =
    modeParam === "week" || modeParam === "month" || modeParam === "quarter" || modeParam === "year"
      ? modeParam
      : "day";
  const week = weekParam || mondayOf(today);
  const month = monthParam || today.slice(0, 7);
  const quarter = quarterParam || quarterOf(today);
  const year = yearParam || today.slice(0, 4);
  const tab = ACCOUNTANCE_TABS.includes(tabParam as AccountanceTab) ? (tabParam as AccountanceTab) : "expenses";

  // `date` is kept as a fallback so any old bookmarked/shared link (before
  // this page had a range) still resolves to that single day.
  let fromDate: string;
  let toDate: string;
  if (mode === "week") ({ from: fromDate, to: toDate } = weekRange(week));
  else if (mode === "month") ({ from: fromDate, to: toDate } = monthRange(month));
  else if (mode === "quarter") ({ from: fromDate, to: toDate } = quarterRange(quarter));
  else if (mode === "year") ({ from: fromDate, to: toDate } = yearRange(year));
  else {
    fromDate = fromParam || dateParam || today;
    toDate = toParam || fromDate;
  }

  // Switching brands always sets ?brand=<a valid id already in the list>,
  // so start these brand-scoped queries immediately instead of waiting
  // for getBrands() to resolve first. Falls back to a second fetch below
  // if the id turns out to be missing/stale.
  //
  // The Expense & Accounts Payable tab is always about every business at once
  // (an expense is logged against any business from its own form), so it
  // ignores the picked business and loads "All Businesses". ?brand= is still
  // kept in the URL so the other tabs go back to the business that was picked.
  const dataBrandParam = tab === "expenses" ? ALL_BUSINESSES_ID : brandIdParam;
  const brandsPromise = getBrands();
  const optimisticDataPromise = dataBrandParam
    ? Promise.all([
        getDailySales(dataBrandParam, fromDate, toDate),
        reconciliationFor(dataBrandParam, fromDate, toDate),
        getExpensesForDateRange(dataBrandParam, fromDate, toDate),
        getCogsSummary(dataBrandParam, fromDate, toDate),
        marginReportFor(tab, dataBrandParam, fromDate, toDate),
      ])
    : null;

  const brands = await brandsPromise;

  if (brands.length === 0) {
    return (
      <main className="p-8">
        <h1 className="text-2xl font-semibold">Accounting</h1>
        <p className="mt-2 text-zinc-500">No brands configured yet.</p>
      </main>
    );
  }

  const selectedBrand =
    brandIdParam === ALL_BUSINESSES_ID
      ? ALL_BUSINESSES_BRAND
      : (brands.find((b) => b.id === brandIdParam) ?? ALL_BUSINESSES_BRAND);
  const currentBrand = tab === "expenses" ? ALL_BUSINESSES_BRAND : selectedBrand;

  // Only the COGS tab needs the waste log -- skip the extra query for every other
  // tab. (The "+ Add waste item" product list loads when that form is opened.)
  const { from: prevFromDate, to: prevToDate } = previousPeriodRange(fromDate, toDate);
  const currentDataPromise =
    optimisticDataPromise && currentBrand.id === dataBrandParam
      ? optimisticDataPromise
      : Promise.all([
          getDailySales(currentBrand.id, fromDate, toDate),
          reconciliationFor(currentBrand.id, fromDate, toDate),
          getExpensesForDateRange(currentBrand.id, fromDate, toDate),
          getCogsSummary(currentBrand.id, fromDate, toDate),
          marginReportFor(tab, currentBrand.id, fromDate, toDate),
        ]);
  const wasteLogPromise: Promise<WasteLogEntry[]> =
    tab === "cogs" ? getWasteLog(currentBrand.id, fromDate, toDate) : Promise.resolve([]);
  // The stock-unit boxes only exist on the COGS tab.
  const stockUnitsPromise =
    tab === "cogs" ? getStockUnits(currentBrand.id, fromDate, toDate) : Promise.resolve(null);
  // Expense Ads typed per product exist only in the COGS tab's Month view.
  const productAdsPromise: Promise<Record<string, number>> =
    tab === "cogs" && mode === "month" ? getProductAdsExpenses(month) : Promise.resolve({});
  // The Margin Report's Grand Total takes the order-level discounts off the product rows' revenue.
  const orderDiscountPromise =
    tab === "cogs"
      ? getMarginOrderDiscountTotal(currentBrand.id, fromDate, toDate).catch(() => 0)
      : Promise.resolve(0);
  const previousPeriodPromise = Promise.all([
    getDailySales(currentBrand.id, prevFromDate, prevToDate),
    getExpensesForDateRange(currentBrand.id, prevFromDate, prevToDate),
    getCogsSummary(currentBrand.id, prevFromDate, prevToDate),
  ]);

  // All three at once (the previous period used to wait for the current one).
  const [
    [{ summary, orders }, reconciliation, expenses, cogsSummaryBase, marginReport],
    wasteLog,
    [{ summary: prevSummary, orders: prevOrders }, prevExpenses, prevCogsSummary],
    stockUnits,
    productAds,
    orderDiscountTotal,
  ] = await Promise.all([
    currentDataPromise,
    wasteLogPromise,
    previousPeriodPromise,
    stockUnitsPromise,
    productAdsPromise,
    orderDiscountPromise,
  ]);

  // Total COGS is the Margin Report's: the sum of the products that have a Total COGS there (a
  // product with no cost price adds nothing) -- what the Dashboard shows, so the two screens match.
  const cogsSummary =
    marginReport.length > 0
      ? {
          ...cogsSummaryBase,
          totalCogs: Math.round(marginReport.reduce((sum, r) => sum + (r.totalCogs ?? 0), 0) * 100) / 100,
          hasUnknownCost: marginReport.some((r) => r.totalCogs === null),
        }
      : cogsSummaryBase;

  const prevExpenseTotal = prevExpenses.reduce((sum, e) => sum + e.amount, 0);
  // Same gross profit as the page itself: revenue less delivery fees less COGS.
  const prevDeliveryFees = prevOrders.reduce((sum, o) => sum + Number(o.delivery_fee ?? 0), 0);
  const prevGrossProfit = prevSummary.total - prevDeliveryFees - prevCogsSummary.totalCogs;
  // Net profit summary card = total revenue - total expenses.
  const prevNetProfit = prevSummary.total - prevExpenseTotal;
  const previousPeriod = {
    cashTotal: prevSummary.cashTotal,
    nonCashTotal: prevSummary.nonCashTotal,
    orderCount: prevSummary.orderCount,
    total: prevSummary.total,
    expenseTotal: prevExpenseTotal,
    cogsTotal: prevCogsSummary.totalCogs,
    grossProfit: prevGrossProfit,
    netProfit: prevNetProfit,
  };

  const [sessionUser, perms] = await Promise.all([getSessionUser(), getRolePermissions()]);

  return (
    <AccountanceClient
      brands={brands}
      currentBrand={currentBrand}
      selectedBrandId={selectedBrand.id}
      mode={mode}
      week={week}
      month={month}
      quarter={quarter}
      year={year}
      fromDate={fromDate}
      toDate={toDate}
      tab={tab}
      summary={summary}
      orders={orders}
      reconciliation={reconciliation}
      expenses={expenses}
      cogsSummary={cogsSummary}
      marginReport={marginReport}
      wasteLog={wasteLog}
      stockUnits={stockUnits}
      productAds={productAds}
      orderDiscountTotal={orderDiscountTotal}
      previousPeriod={previousPeriod}
      readOnly={
        !sessionUser ||
        levelForPage(sessionUser.role, accessForRole(perms, sessionUser.role), `accountance.${tab}`) !== "edit"
      }
    />
  );
}
