"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Check, Pencil, Plus, RefreshCw, Trash2, X } from "lucide-react";
import { updateOrderAction } from "@/app/(app)/orders/actions";
import {
  searchCustomersByName,
  searchCustomersByPhone,
  type CustomerSuggestion,
} from "@/app/(app)/sales/actions";
import { notifyOrdersChanged } from "@/lib/ordersChanged";
import { PAYMENT_METHOD_LABELS, type PaymentMethod } from "@/lib/paymentMethods";
import { ORDER_SOURCE_LABELS, type OrderSource } from "@/lib/orderSource";
import { khmerNameWeight } from "@/lib/weight";
import { formatUsd } from "@/lib/formatNumber";

function formatMoney(n: number) {
  return formatUsd(n);
}

// "YYYY-MM-DDTHH:MM" local value for <input type="datetime-local">, from an
// ISO timestamp -- same approach as the Sales page's own delivery picker.
function isoToLocalMinute(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  d.setSeconds(0, 0);
  return `${d.toLocaleDateString("en-CA")}T${d.toTimeString().slice(0, 5)}`;
}

type Row = {
  key: string;
  productId: string;
  name: string;
  unit: string;
  quantity: number;
  unitPrice: number;
  sizeLabel?: string | null;
  nameKm?: string | null;
  unitKm?: string | null;
  weightLabel?: string | null;
  imageUrl?: string | null;
};

export type OrderEditorItem = {
  productId: string;
  name: string;
  unit: string;
  quantity: number;
  unitPrice: number;
  // Custom size sold ("100g") -- carried through so saving doesn't drop it.
  sizeLabel?: string | null;
  // Khmer name / unit, shown instead of the English ones when the product has them.
  nameKm?: string | null;
  unitKm?: string | null;
  // The product's weight text from its website listing ("1pc (125g)").
  weightLabel?: string | null;
  // The product's picture, for the pop-up opened by clicking its row.
  imageUrl?: string | null;
};

let rowSeq = 0;
function toRows(items: OrderEditorItem[]): Row[] {
  return items.map((i) => ({ key: `r${rowSeq++}`, ...i }));
}

export default function OrderEditor({
  orderId,
  brands,
  brandId,
  customerName,
  customerPhone,
  customerAddress,
  deliveryLabel,
  deliveryAt,
  paymentMethod,
  orderSource,
  websiteLabel,
  discount,
  deliveryFee,
  note,
  items,
}: {
  orderId: string;
  brands: { id: string; name: string }[];
  brandId: string;
  customerName: string;
  customerPhone: string;
  customerAddress: string;
  deliveryLabel: string | null;
  deliveryAt: string | null;
  paymentMethod: PaymentMethod | null;
  // Where the customer came from (POS orders), e.g. Meta / TikTok / Telegram.
  orderSource: OrderSource;
  // Set for a website order: the storefront it came in through (then the source is not editable).
  websiteLabel: string | null;
  discount: number;
  deliveryFee: number;
  note: string;
  items: OrderEditorItem[];
}) {
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The product whose row was clicked -- shown in a pop-up with its picture and name.
  const [preview, setPreview] = useState<{
    name: string;
    imageUrl: string | null;
    englishName: string;
    khmerName: string;
    scale: string;
    unitPrice: number;
    detail: string;
  } | null>(null);

  // Draft fields, only meaningful while editing.
  const [draft, setDraft] = useState<Row[]>([]);
  const [dPhone, setDPhone] = useState("");
  const [dName, setDName] = useState("");
  const [dAddress, setDAddress] = useState("");
  const [dBrandId, setDBrandId] = useState(brandId);
  const [dPercent, setDPercent] = useState("");
  const [dMinus, setDMinus] = useState("");
  const [dDelivery, setDDelivery] = useState("");
  const [dDeliveryAt, setDDeliveryAt] = useState("");
  const [dPaymentMethod, setDPaymentMethod] = useState<PaymentMethod | "">("");
  const [dNote, setDNote] = useState("");
  const [dOrderSource, setDOrderSource] = useState<OrderSource>(orderSource);
  // Existing customer picked from the suggestions (the order moves onto them).
  const [dCustomerId, setDCustomerId] = useState<string | undefined>();
  const [suggestions, setSuggestions] = useState<CustomerSuggestion[]>([]);
  const [suggestFor, setSuggestFor] = useState<"name" | "phone" | null>(null);
  const searchDebounce = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Escape closes the product pop-up.
  useEffect(() => {
    if (!preview) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPreview(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [preview]);

  const viewRows = useMemo(() => toRows(items), [items]);
  const rows = editing ? draft : viewRows;

  const subtotal = rows.reduce((s, r) => s + r.quantity * r.unitPrice, 0);
  const liveDiscount = editing
    ? Math.min(
        subtotal,
        subtotal * ((Number(dPercent) || 0) / 100) + (Number(dMinus) || 0)
      )
    : discount;
  const liveDelivery = editing ? Number(dDelivery) || 0 : deliveryFee;
  const total = Math.max(0, subtotal - liveDiscount + liveDelivery);

  const brandName = brands.find((b) => b.id === brandId)?.name ?? "—";

  const suggestionList = (field: "name" | "phone") =>
    suggestFor === field && suggestions.length > 0 ? (
      <div className="absolute left-0 right-0 top-full z-20 mt-1 max-h-64 overflow-y-auto rounded-lg border border-border bg-card shadow-xl">
        {suggestions.map((c) => (
          <button
            type="button"
            key={c.id}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => pickCustomer(c)}
            className="flex w-full flex-col px-3 py-2 text-left text-sm hover:bg-black/[.04] dark:hover:bg-white/[.06]"
          >
            <span>{field === "name" ? c.name : c.phone}</span>
            <span className="text-xs text-muted-foreground">
              {field === "name" ? c.phone : c.name}
              {c.address ? ` · ${c.address}` : ""}
            </span>
          </button>
        ))}
      </div>
    ) : null;

  function startEdit() {
    setDraft(toRows(items));
    setDPhone(customerPhone);
    setDName(customerName);
    setDAddress(customerAddress);
    setDBrandId(brandId);
    setDPercent("");
    setDMinus(discount ? String(discount) : "");
    setDDelivery(deliveryFee ? String(deliveryFee) : "");
    setDDeliveryAt(deliveryAt ? isoToLocalMinute(deliveryAt) : "");
    setDPaymentMethod(paymentMethod ?? "");
    setDNote(note);
    setDOrderSource(orderSource);
    setDCustomerId(undefined);
    setSuggestions([]);
    setSuggestFor(null);
    setError(null);
    setEditing(true);
  }

  // Typing a name or phone looks up existing customers, same as the Sales page.
  function lookup(field: "name" | "phone", value: string) {
    if (field === "name") setDName(value);
    else setDPhone(value);
    setDCustomerId(undefined);
    setSuggestFor(field);
    if (searchDebounce.current) clearTimeout(searchDebounce.current);
    const trimmed = value.trim();
    if (!trimmed) {
      setSuggestions([]);
      return;
    }
    searchDebounce.current = setTimeout(async () => {
      try {
        setSuggestions(
          field === "name"
            ? await searchCustomersByName(trimmed)
            : await searchCustomersByPhone(trimmed)
        );
      } catch {
        setSuggestions([]);
      }
    }, 250);
  }

  function pickCustomer(c: CustomerSuggestion) {
    setDName(c.name);
    setDPhone(c.phone);
    setDAddress(c.address ?? "");
    setDCustomerId(c.id);
    setSuggestions([]);
    setSuggestFor(null);
  }

  function cancel() {
    setError(null);
    setEditing(false);
  }

  function patchRow(key: string, patch: Partial<Row>) {
    setDraft((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  }

  function removeRow(key: string) {
    setDraft((rs) => rs.filter((r) => r.key !== key));
  }

  async function save() {
    const payload = draft
      .filter((r) => r.quantity > 0)
      .map((r) => ({
        productId: r.productId,
        quantity: r.quantity,
        unitPrice: r.unitPrice,
        sizeLabel: r.sizeLabel,
      }));
    if (payload.length === 0) {
      setError("An order needs at least one product.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await updateOrderAction(orderId, {
        customerName: dName,
        customerPhone: dPhone,
        customerAddress: dAddress,
        customerId: dCustomerId,
        brandId: dBrandId,
        items: payload,
        discountPercent: Number(dPercent) || 0,
        minusAmount: Number(dMinus) || 0,
        deliveryFee: Number(dDelivery) || 0,
        deliveryAt: dDeliveryAt ? new Date(dDeliveryAt).toISOString() : "",
        paymentMethod: dPaymentMethod,
        note: dNote,
        orderSource: websiteLabel ? undefined : dOrderSource,
      });
      notifyOrdersChanged();
      setEditing(false);
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't save the changes.");
    } finally {
      setSaving(false);
    }
  }

  const fieldCls =
    "w-full rounded border border-border bg-transparent px-2 py-1 text-sm outline-none focus:border-foreground/40";
  // <select>'s dropdown popup is a native OS control -- the app's own
  // `color-scheme` (globals.css) only reliably darkens it in some
  // browser/OS combos, so this pins it explicitly per element instead of
  // leaving it to inherit and sometimes render as unreadable light-on-white.
  const selectCls = `${fieldCls} bg-card [color-scheme:light] dark:[color-scheme:dark]`;

  return (
    <div>
      <div className="mt-4 flex items-center justify-between">
        <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          Order details
        </h2>
        {!editing ? (
          <button
            type="button"
            onClick={startEdit}
            className="inline-flex items-center gap-1.5 rounded-lg border border-border px-2.5 py-1 text-xs font-medium hover:bg-black/[.04] dark:hover:bg-white/[.06]"
          >
            <Pencil className="size-3.5" />
            Edit
          </button>
        ) : (
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={cancel}
              disabled={saving}
              className="inline-flex items-center gap-1.5 rounded-lg border border-border px-2.5 py-1 text-xs font-medium hover:bg-black/[.04] disabled:opacity-50 dark:hover:bg-white/[.06]"
            >
              <X className="size-3.5" />
              Cancel
            </button>
            <button
              type="button"
              onClick={save}
              disabled={saving}
              className="inline-flex items-center gap-1.5 rounded-lg bg-brand px-2.5 py-1 text-xs font-semibold text-white disabled:opacity-50"
            >
              {saving ? (
                <RefreshCw className="size-3.5 animate-spin" />
              ) : (
                <Check className="size-3.5" />
              )}
              {saving ? "Saving…" : "Save changes"}
            </button>
          </div>
        )}
      </div>

      <div className="mt-3 grid grid-cols-2 gap-x-4 gap-y-3 text-sm sm:grid-cols-3">
        <div className="relative">
          <p className="mb-1 text-muted-foreground">Customer name</p>
          {editing ? (
            <>
              <input
                value={dName}
                autoComplete="off"
                onChange={(e) => lookup("name", e.target.value)}
                onBlur={() => setTimeout(() => setSuggestFor(null), 150)}
                className={fieldCls}
              />
              {suggestionList("name")}
            </>
          ) : (
            <p className="font-medium">{customerName || "—"}</p>
          )}
        </div>
        <div className="relative">
          <p className="mb-1 text-muted-foreground">Phone Number</p>
          {editing ? (
            <>
              <input
                value={dPhone}
                autoComplete="off"
                onChange={(e) => lookup("phone", e.target.value)}
                onBlur={() => setTimeout(() => setSuggestFor(null), 150)}
                className={fieldCls}
              />
              {suggestionList("phone")}
            </>
          ) : (
            <p className="font-medium">{customerPhone || "—"}</p>
          )}
        </div>
        <div>
          <p className="mb-1 text-muted-foreground">Address</p>
          {editing ? (
            <input
              value={dAddress}
              onChange={(e) => setDAddress(e.target.value)}
              className={fieldCls}
            />
          ) : (
            <p className="font-medium">{customerAddress || "—"}</p>
          )}
        </div>
        <div>
          <p className="mb-1 text-muted-foreground">Business</p>
          {editing ? (
            <select
              value={dBrandId}
              onChange={(e) => setDBrandId(e.target.value)}
              className={selectCls}
            >
              {brands.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          ) : (
            <p className="font-medium">{brandName}</p>
          )}
        </div>
        {(editing || deliveryLabel) && (
          <div>
            <p className="mb-1 text-muted-foreground">Requested delivery</p>
            {editing ? (
              <input
                type="datetime-local"
                value={dDeliveryAt}
                onChange={(e) => setDDeliveryAt(e.target.value)}
                className={fieldCls}
              />
            ) : (
              <p className="font-medium">{deliveryLabel}</p>
            )}
          </div>
        )}
        {(editing || paymentMethod) && (
          <div>
            <p className="mb-1 text-muted-foreground">Payment method</p>
            {editing ? (
              <select
                value={dPaymentMethod}
                onChange={(e) => setDPaymentMethod(e.target.value as PaymentMethod | "")}
                className={selectCls}
              >
                <option value="">—</option>
                {(Object.keys(PAYMENT_METHOD_LABELS) as PaymentMethod[]).map((pm) => (
                  <option key={pm} value={pm}>
                    {PAYMENT_METHOD_LABELS[pm]}
                  </option>
                ))}
              </select>
            ) : (
              <p className="font-medium">
                {paymentMethod ? PAYMENT_METHOD_LABELS[paymentMethod] : "—"}
              </p>
            )}
          </div>
        )}
        <div>
          <p className="mb-1 text-muted-foreground">Customer source</p>
          {editing && !websiteLabel ? (
            <select
              value={dOrderSource}
              onChange={(e) => setDOrderSource(e.target.value as OrderSource)}
              className={selectCls}
            >
              {(Object.keys(ORDER_SOURCE_LABELS) as OrderSource[]).map((src) => (
                <option key={src} value={src}>
                  {ORDER_SOURCE_LABELS[src]}
                </option>
              ))}
            </select>
          ) : (
            <p className="font-medium">
              {websiteLabel ? `Website ${websiteLabel}` : (ORDER_SOURCE_LABELS[orderSource] ?? "—")}
            </p>
          )}
        </div>
        {(editing || note) && (
          <div className="col-span-2 sm:col-span-3">
            <p className="mb-1 text-muted-foreground">Description</p>
            {editing ? (
              <textarea
                rows={2}
                value={dNote}
                onChange={(e) => setDNote(e.target.value)}
                placeholder="Note for this order"
                className={`${fieldCls} resize-y`}
              />
            ) : (
              <p className="font-medium whitespace-pre-wrap">{note}</p>
            )}
          </div>
        )}
      </div>

      <div className="mt-6">
        <div className="mb-2 flex items-center gap-2">
          <h2 className="text-base font-semibold">Products</h2>
          <span className="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">
            {rows.length}
          </span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm [&_td]:pr-3 [&_th]:pr-3">
            <thead>
              <tr className="border-b border-border text-left text-xs font-semibold text-muted-foreground">
                <th className="min-w-[8rem] py-2">Product Name</th>
                <th className="py-2 text-right">Amount</th>
                <th className="py-2">Unit</th>
                <th className="py-2 text-right">Unit Price</th>
                <th className="py-2 text-right">Total</th>
                {editing && <th className="py-2" />}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr
                  key={r.key}
                  onClick={
                    editing
                      ? undefined
                      : () =>
                          setPreview({
                            name: `${r.nameKm?.trim() || r.name}${r.sizeLabel ? ` — ${r.sizeLabel}` : ""}`,
                            imageUrl: r.imageUrl ?? null,
                            englishName: r.name,
                            khmerName: r.nameKm?.trim() ?? "",
                            scale: r.unitKm?.trim() || r.unit,
                            unitPrice: r.unitPrice,
                            detail: r.sizeLabel || r.weightLabel || "",
                          })
                  }
                  className={`border-b border-border ${editing ? "" : "cursor-pointer hover:bg-black/[.03] dark:hover:bg-white/[.05]"}`}
                >
                  <td className="py-2 pr-2">
                    {r.nameKm?.trim() || r.name}
                    {r.sizeLabel ? ` — ${r.sizeLabel}` : ""}
                    {(r.nameKm?.trim() ? khmerNameWeight(r) : r.weightLabel) && (
                      <span className="ml-1.5 text-sm font-semibold text-foreground/80">
                        {r.nameKm?.trim() ? khmerNameWeight(r) : r.weightLabel}
                      </span>
                    )}
                  </td>
                  <td className="py-2 text-right">
                    {editing ? (
                      <input
                        type="number"
                        min={0}
                        step="1"
                        value={r.quantity === 0 ? "" : r.quantity}
                        onChange={(e) =>
                          patchRow(r.key, {
                            quantity: e.target.value === "" ? 0 : Math.max(0, Number(e.target.value)),
                          })
                        }
                        className="w-16 rounded border border-border bg-transparent px-2 py-1 text-right text-sm"
                      />
                    ) : (
                      r.quantity
                    )}
                  </td>
                  <td className="py-2">{r.unitKm?.trim() || r.unit}</td>
                  <td className="py-2 text-right">
                    {editing ? (
                      <input
                        type="number"
                        min={0}
                        step="0.01"
                        value={r.unitPrice === 0 ? "" : r.unitPrice}
                        onChange={(e) =>
                          patchRow(r.key, {
                            unitPrice:
                              e.target.value === "" ? 0 : Math.max(0, Number(e.target.value)),
                          })
                        }
                        className="w-20 rounded border border-border bg-transparent px-2 py-1 text-right text-sm"
                      />
                    ) : (
                      formatMoney(r.unitPrice)
                    )}
                  </td>
                  <td className="py-2 text-right font-medium text-success">
                    {formatMoney(r.quantity * r.unitPrice)}
                  </td>
                  {editing && (
                    <td className="py-2 pl-2 text-right">
                      <button
                        type="button"
                        onClick={() => removeRow(r.key)}
                        className="rounded p-1 text-muted-foreground hover:bg-red-500/10 hover:text-red-500"
                        title="Remove product"
                      >
                        <Trash2 className="size-4" />
                      </button>
                    </td>
                  )}
                </tr>
              ))}
              {rows.length === 0 && (
                <tr>
                  <td
                    colSpan={editing ? 6 : 5}
                    className="py-3 text-center text-xs text-muted-foreground"
                  >
                    No products yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        {/* Adding a product opens the full Sales screen with this order's
            cart, customer and totals already loaded -- staff pick from the
            catalog there and hit "Update order" to save it back. */}
        <Link
          href={`/sales?editOrder=${orderId}`}
          className="mt-3 inline-flex items-center gap-1.5 rounded-lg border border-dashed border-border px-3 py-1.5 text-sm font-medium text-muted-foreground hover:border-foreground/40 hover:text-foreground"
        >
          <Plus className="size-4" />
          Add product
        </Link>
      </div>

      <div className="mt-6 ml-auto flex max-w-xs flex-col gap-1.5 text-sm">
        {editing ? (
          <>
            <label className="flex items-center justify-between gap-2">
              <span className="text-muted-foreground">Discount %</span>
              <input
                type="number"
                min={0}
                step="0.01"
                value={dPercent}
                onChange={(e) => setDPercent(e.target.value)}
                placeholder="0"
                className="w-24 rounded border border-border bg-transparent px-2 py-1 text-right"
              />
            </label>
            <label className="flex items-center justify-between gap-2">
              <span className="text-muted-foreground">Minus $</span>
              <input
                type="number"
                min={0}
                step="0.01"
                value={dMinus}
                onChange={(e) => setDMinus(e.target.value)}
                placeholder="0"
                className="w-24 rounded border border-border bg-transparent px-2 py-1 text-right"
              />
            </label>
            <label className="flex items-center justify-between gap-2">
              <span className="text-muted-foreground">Delivery $</span>
              <input
                type="number"
                min={0}
                step="0.01"
                value={dDelivery}
                onChange={(e) => setDDelivery(e.target.value)}
                placeholder="0"
                className="w-24 rounded border border-border bg-transparent px-2 py-1 text-right"
              />
            </label>
          </>
        ) : (
          <>
            {discount > 0 && (
              <div className="flex justify-between text-muted-foreground">
                <span>Discount</span>
                <span>-{formatMoney(discount)}</span>
              </div>
            )}
            {deliveryFee > 0 && (
              <div className="flex justify-between text-muted-foreground">
                <span>Delivery</span>
                <span>{formatMoney(deliveryFee)}</span>
              </div>
            )}
          </>
        )}
        <div className="flex justify-between text-muted-foreground">
          <span>Subtotal</span>
          <span>{formatMoney(subtotal)}</span>
        </div>
        {editing && liveDiscount > 0 && (
          <div className="flex justify-between text-muted-foreground">
            <span>Discount</span>
            <span>-{formatMoney(liveDiscount)}</span>
          </div>
        )}
        <div className="mt-1 flex justify-between border-t border-border pt-2 text-base font-bold text-success">
          <span>Grand Total</span>
          <span>{formatMoney(total)}</span>
        </div>
      </div>

      {error && <p className="mt-3 text-right text-sm text-red-500">{error}</p>}

      {preview && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
          onClick={() => setPreview(null)}
        >
          <div
            role="dialog"
            aria-label={preview.name}
            className="relative w-full max-w-md rounded-2xl bg-card p-4 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              onClick={() => setPreview(null)}
              aria-label="Close"
              className="absolute top-3 right-3 rounded-full bg-black/50 p-1 text-white hover:bg-black/70"
            >
              <X className="size-4" />
            </button>
            {preview.imageUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={preview.imageUrl}
                alt={preview.name}
                className="max-h-[70vh] w-full rounded-xl object-contain"
              />
            ) : (
              <div className="flex h-48 w-full items-center justify-center rounded-xl bg-muted text-sm text-muted-foreground">
                No image for this product
              </div>
            )}
            <dl className="mt-4 grid grid-cols-[8rem_1fr] gap-x-4 gap-y-4 px-2 pb-2 text-sm">
              <dt className="text-muted-foreground">English Name</dt>
              <dd>{preview.englishName || "—"}</dd>
              <dt className="text-muted-foreground">Khmer Name</dt>
              <dd>{preview.khmerName || "—"}</dd>
              <dt className="text-muted-foreground">Scale</dt>
              <dd>{preview.scale || "—"}</dd>
              <dt className="text-muted-foreground">Unit Price</dt>
              <dd>{formatMoney(preview.unitPrice)}</dd>
              <dt className="text-muted-foreground">Product Detail</dt>
              <dd>{preview.detail || "—"}</dd>
            </dl>
          </div>
        </div>
      )}
    </div>
  );
}
