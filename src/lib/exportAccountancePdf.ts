"use client";

import { formatUsd } from "@/lib/formatNumber";

// The Accountance page's numbers are already plain text/numbers (no chart or
// invoice layout to preserve), so this builds the PDF directly from jsPDF's
// text primitives instead of screenshotting the page like exportInvoicePdf
// does -- smaller output, crisp text at any zoom, and no dependency on the
// page's on-screen theme/colors.
export async function exportAccountancePdf(
  filename: string,
  data: {
    businessName: string;
    rangeLabel: string;
    paymentBreakdown: { label: string; total: number }[];
    orderCount: number;
    total: number;
    expenses: { description: string; category: string | null; amount: number }[];
    expenseTotal: number;
  }
): Promise<void> {
  const { jsPDF } = await import("jspdf");
  const money = (n: number) => formatUsd(n);

  const pdf = new jsPDF({ unit: "mm", format: "a4" });
  const marginX = 18;
  const pageW = pdf.internal.pageSize.getWidth();
  const pageH = pdf.internal.pageSize.getHeight();
  let y = 20;

  function ensureRoom(nextLineHeight: number) {
    if (y + nextLineHeight > pageH - 16) {
      pdf.addPage();
      y = 20;
    }
  }

  pdf.setFont("helvetica", "bold");
  pdf.setFontSize(16);
  pdf.text("Accounting Report", marginX, y);
  y += 8;

  pdf.setFont("helvetica", "normal");
  pdf.setFontSize(11);
  pdf.text(data.businessName, marginX, y);
  y += 6;
  pdf.setTextColor(110);
  pdf.text(data.rangeLabel, marginX, y);
  pdf.setTextColor(0);
  y += 10;

  function sectionTitle(title: string) {
    ensureRoom(10);
    pdf.setFont("helvetica", "bold");
    pdf.setFontSize(12);
    pdf.text(title, marginX, y);
    y += 2;
    pdf.setDrawColor(210);
    pdf.line(marginX, y, pageW - marginX, y);
    y += 6;
    pdf.setFont("helvetica", "normal");
    pdf.setFontSize(10.5);
  }

  function row(label: string, value: string, bold = false) {
    ensureRoom(7);
    pdf.setFont("helvetica", bold ? "bold" : "normal");
    pdf.text(label, marginX, y);
    pdf.text(value, pageW - marginX, y, { align: "right" });
    y += 7;
  }

  sectionTitle("Summary");
  for (const b of data.paymentBreakdown) {
    row(`${b.label} sales`, money(b.total));
  }
  row("Orders", String(data.orderCount));
  row("Total revenue", money(data.total), true);
  y += 4;

  sectionTitle("Expenses");
  if (data.expenses.length === 0) {
    pdf.setTextColor(110);
    pdf.text("No expenses logged for this period.", marginX, y);
    pdf.setTextColor(0);
    y += 7;
  } else {
    for (const e of data.expenses) {
      ensureRoom(7);
      const label = e.description
        ? e.category
          ? `${e.description} (${e.category})`
          : e.description
        : e.category || "Expense";
      pdf.text(label, marginX, y, { maxWidth: pageW - marginX * 2 - 30 });
      pdf.text(money(e.amount), pageW - marginX, y, { align: "right" });
      y += 7;
    }
  }
  y += 1;
  row("Total expenses", money(data.expenseTotal), true);
  y += 4;

  sectionTitle("Net");
  row("Net (sales - expenses)", money(data.total - data.expenseTotal), true);

  const safeName = filename.replace(/[\\/:*?"<>|]/g, "-");
  pdf.save(`${safeName}.pdf`);
}

// The Margin Report's footer figures, exactly as the page shows them.
export type MarginReportTotals = {
  productCount: number;
  units: number;
  revenue: number;
  unitCost: number;
  sellingPrice: number;
  cogs: number;
  grossProfit: number | null;
  ads: number;
  gpad: number | null;
  marginPct: number | null;
};
export type MarginReportGrandTotal = {
  orderDiscount: number;
  revenue: number;
  cogs: number;
  grossProfit: number | null;
  ads: number;
  gpad: number | null;
  marginPct: number | null;
};

// The Margin Report as a landscape table: one row per product (as filtered/sorted
// on screen), plus a totals row. Month view adds the Ads Spend + GPAD columns.
export async function exportMarginReportPdf(
  filename: string,
  data: {
    businessName: string;
    rangeLabel: string;
    showAds: boolean;
    rows: {
      name: string;
      unitsSold: number;
      revenue: number;
      unitCost: number | null;
      sellingPrice: number;
      totalCogs: number | null;
      grossProfit: number | null;
      ads: number;
      gpad: number | null;
      marginPct: number | null;
    }[];
    totals: MarginReportTotals;
    grand: MarginReportGrandTotal | null;
  }
): Promise<void> {
  const { jsPDF } = await import("jspdf");
  const money = (n: number | null) => (n === null ? "-" : formatUsd(n));
  const pct = (n: number | null) => (n === null ? "-" : `${n.toFixed(1)}%`);
  // Units: at most 2 decimals (no floating-point tails like 207.69000000000003).
  const qty = (n: number) => String(Math.round(n * 100) / 100);

  const pdf = new jsPDF({ unit: "mm", format: "a4", orientation: "landscape" });
  const marginX = 12;
  const pageW = pdf.internal.pageSize.getWidth();
  const pageH = pdf.internal.pageSize.getHeight();
  let y = 16;

  // Right edge of each numeric column; the product name takes the left.
  const cols: { label: string; right: number }[] = [];
  const labels = ["Units Sold", "Unit Cost", "Unit Price", "Revenue", "Total COGS", "Gross Profit"];
  if (data.showAds) labels.push("Ads Spend", "GPAD");
  labels.push("Margin %");
  const colW = data.showAds ? 24 : 28;
  labels.forEach((label, i) => cols.push({ label, right: pageW - marginX - (labels.length - 1 - i) * colW }));
  const nameMaxW = cols[0].right - colW - marginX;

  function header() {
    pdf.setFont("helvetica", "bold");
    pdf.setFontSize(9);
    pdf.text("Product", marginX, y);
    for (const c of cols) pdf.text(c.label, c.right, y, { align: "right" });
    y += 2;
    pdf.setDrawColor(200);
    pdf.line(marginX, y, pageW - marginX, y);
    y += 5;
    pdf.setFont("helvetica", "normal");
  }

  function line(name: string, cells: string[], bold = false) {
    if (y + 6 > pageH - 12) {
      pdf.addPage();
      y = 16;
      header();
    }
    pdf.setFont("helvetica", bold ? "bold" : "normal");
    pdf.setFontSize(8.5);
    pdf.text(pdf.splitTextToSize(name, nameMaxW)[0] ?? "", marginX, y);
    cells.forEach((cell, i) => pdf.text(cell, cols[i].right, y, { align: "right" }));
    y += 6;
  }

  pdf.setFont("helvetica", "bold");
  pdf.setFontSize(15);
  pdf.text("Margin Report", marginX, y);
  y += 6;
  pdf.setFont("helvetica", "normal");
  pdf.setFontSize(10);
  pdf.text(`${data.businessName}  |  ${data.rangeLabel}`, marginX, y);
  y += 8;
  header();

  for (const r of data.rows) {
    const cells = [
      qty(r.unitsSold),
      money(r.unitCost),
      money(r.sellingPrice),
      money(r.revenue),
      money(r.totalCogs),
      money(r.grossProfit),
    ];
    if (data.showAds) cells.push(money(r.ads), money(r.gpad));
    cells.push(pct(r.marginPct));
    // The PDF's built-in font can't draw non-Latin names (they print as garbage), so
    // those rows are left off the table; the Total still counts them.
    if (!/[^\u0000-ÿ]/.test(r.name)) line(r.name, cells);
  }

  // Same Total / Order discount / Grand Total rows as the on-screen report.
  const t = data.totals;
  const totalCells = [
    qty(t.units),
    money(t.unitCost),
    money(t.sellingPrice),
    money(t.revenue),
    money(t.cogs),
    money(t.grossProfit),
  ];
  if (data.showAds) totalCells.push(money(t.ads), money(t.gpad));
  totalCells.push(pct(t.marginPct));
  y += 1;
  pdf.line(marginX, y - 4, pageW - marginX, y - 4);
  line(`Total (${t.productCount} products)`, totalCells, true);

  const g = data.grand;
  if (g) {
    pdf.setTextColor(110);
    line("Order discount", ["", "", "", `-${formatUsd(g.orderDiscount)}`]);
    pdf.setTextColor(0);
    pdf.line(marginX, y - 4, pageW - marginX, y - 4);
    const grandCells = ["", "", "", money(g.revenue), money(g.cogs), money(g.grossProfit)];
    if (data.showAds) grandCells.push(money(g.ads), money(g.gpad));
    grandCells.push(pct(g.marginPct));
    line("Grand Total", grandCells, true);
  }

  const safeName = filename.replace(/[\\/:*?"<>|]/g, "-");
  pdf.save(`${safeName}.pdf`);
}
