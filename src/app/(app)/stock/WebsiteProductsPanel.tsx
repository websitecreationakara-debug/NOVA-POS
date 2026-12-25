"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useTransition, type ReactNode } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  ArrowRightLeft,
  Download,
  Pencil,
  RefreshCw,
  Tag,
  Trash2,
  TriangleAlert,
  X,
} from "lucide-react";
import type { ProductWithStock } from "@/lib/supabase/queries";
import Dropdown from "@/components/Dropdown";
import WebsiteAddonsTable from "@/components/WebsiteAddonsTable";
import { PosOnlyProductsTable } from "./PosOnlyProductsDialog";
import { ENGLISH_SCALES, KHMER_SCALES } from "@/lib/khmerScales";
import { getCatalog } from "@/lib/websiteProducts/catalogs";
import {
  derivePurchaseCost,
  purchaseCostKey,
  EMPTY_PURCHASE_COSTS,
  type PurchaseCostFields,
} from "@/lib/websiteProducts/purchaseCosts";
import type {
  WebsiteAddon,
  WebsiteCatalogId,
  WebsiteCategory,
  WebsiteProduct,
  WebsiteProductVariation,
  WebsiteProductWrite,
} from "@/lib/websiteProducts/types";
import { SHARED_VARIATION_STOCK_CATALOG } from "@/lib/websiteProducts/stock";
import { stockGroupKey } from "@/lib/websiteProducts/stockGroups";
import {
  createWebsiteCategoryAction,
  createWebsiteProductAction,
  deleteWebsiteProductAction,
  deleteWebsiteProductVariationAction,
  listWebsiteCategoriesAction,
  listWebsiteProductsAction,
  moveWebsiteProductAction,
  setProductDetailsAction,
  setSimpleProductPriceAction,
  setSimpleProductStockAction,
  setVariationPriceAction,
  setVariationStockAction,
  setWebsitePurchaseCostAction,
  updateWebsiteProductAction,
  uploadWebsiteImageAction,
  setProductImageAction,
} from "./websiteActions";

// Looked-up POS product for one entry (a simple product or one size of a
// "variable" one), keyed by `${site_product_id}::${variation_id}` -- "" for
// variation_id on a simple product's own link.
function posEntryKey(siteProductId: string, variationId: string): string {
  return `${siteProductId}::${variationId}`;
}

// How often to re-pull the storefront catalog so edits made on the website (or
// by another POS user) show up here without a manual refresh. The storefront API
// has no push channel, so this is a poll.
const POLL_INTERVAL_MS = 15_000;

// Rows-per-page choices for the table footer.
const PAGE_SIZE_OPTIONS = [10, 25, 50];

// Sentinel `categoryFilter` value for the "Addons" chip -- picked so it can
// never collide with a real category_id (those are UUIDs).
const ADDONS_FILTER_ID = "__addons__";
// Same idea for the "POS only" chip: products sold at the POS only (migration 0083),
// listed from the POS products rather than the storefront's.
const POS_ONLY_FILTER_ID = "__pos_only__";

const fieldInputClass =
  "rounded border border-black/[.15] bg-transparent px-2.5 py-1.5 text-sm outline-none focus:border-black/40 dark:border-white/[.2] dark:focus:border-white/50";

// A form control with its label and (optional) hint stacked above it, so every
// box says what it's for even after you've typed in it.
function Field({
  label,
  hint,
  required,
  className,
  children,
}: {
  label: string;
  hint?: string;
  required?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <label className={`flex flex-col gap-1 ${className ?? ""}`}>
      <span className="text-xs font-medium text-zinc-500">
        {label}
        {required && <span className="text-red-500"> *</span>}
        {hint && <span className="ml-1 font-normal text-zinc-400">— {hint}</span>}
      </span>
      {children}
    </label>
  );
}

const emptyForm: WebsiteProductWrite = {
  title: "",
  description: "",
  // price/stock left unset so their fields start empty (showing a "0"
  // placeholder) instead of a stuck literal 0 -- submitCreate defaults them
  // back to 0 if still blank.
  category_id: "",
  status: "draft",
  image_url: "",
  weight: "",
  type: "simple",
  featured: false,
};

// Stable key for "did the catalog actually change" — avoids re-rendering the
// table on every poll when nothing moved.
function catalogSignature(products: WebsiteProduct[]): string {
  return products
    .map(
      (p) =>
        `${p.id}:${p.updated_at ?? ""}:${p.price}:${p.sale_price ?? ""}:${p.stock ?? ""}:${p.status}:${p.featured ? 1 : 0}:${p.title}`
    )
    .join("|");
}

// A table row's worth of data: either a simple product as-is, or one
// size/flavor of a "variable" product. The storefront's product API has no
// way to write an individual variation's price/stock (confirmed: PATCH with a
// `variations` body 422s with "No writable fields in body"), so these rows
// are display-only for those two columns -- editing still happens wherever
// the site's own variations are actually managed.
type Entry = {
  product: WebsiteProduct;
  variation: WebsiteProductVariation | null;
  key: string;
};

function toEntries(list: WebsiteProduct[]): Entry[] {
  const out: Entry[] = [];
  for (const p of list) {
    const isVariable = p.type === "variable" || p.type === "variant";
    if (isVariable && p.variations && p.variations.length > 0) {
      for (const v of p.variations) {
        out.push({ product: p, variation: v, key: `${p.id}::${v.id}` });
      }
    } else {
      out.push({ product: p, variation: null, key: p.id });
    }
  }
  return out;
}

export default function WebsiteProductsPanel({
  catalogId,
  brandId,
  moveTargets = [],
  initialProducts,
  initialError,
  posProducts,
  addons,
  initialCategories,
  purchaseCosts,
  recentStockUpdates,
}: {
  catalogId: WebsiteCatalogId;
  // The POS business this storefront belongs to -- for the "+ POS-only product" dialog.
  brandId: string;
  // Other businesses a product can be moved to; none = no Move button.
  moveTargets?: { id: WebsiteCatalogId; label: string }[];
  initialProducts: WebsiteProduct[] | null;
  initialError: string | null;
  // The brand's own POS products, so a "variable" product's sizes can show
  // (and edit) the POS-linked product for that size, if one exists yet --
  // see setVariationPriceAction/setVariationStockAction.
  posProducts: ProductWithStock[];
  // This storefront's add-on catalog, if it has one (empty = no add-on
  // endpoint configured -- see addonsUrlEnv). Rendered as its own table (see
  // WebsiteAddonsTable) when the "Addons" chip is active -- never merged into
  // `products` above, since an add-on id must never flow through the product
  // edit/delete endpoints.
  addons?: WebsiteAddon[];
  // This storefront's live category list, if it has the read-only categories
  // endpoint deployed (see categoriesUrlEnv) -- keeps the filter chips and
  // category picker in sync with the website automatically. Empty for a
  // catalog that hasn't deployed it yet.
  initialCategories?: WebsiteCategory[];
  // Original Cost / Total Cost 10% / Extra Money columns -- POS's own
  // purchasing record (see lib/websiteProducts/purchaseCosts.ts), keyed by
  // purchaseCostKey(siteProductId, variationId).
  purchaseCosts?: Record<string, PurchaseCostFields>;
  // When each entry's stock was last changed by hand in the last 7 days (ISO time), keyed like
  // posEntryKey -- drives the "Recently updated" filter.
  recentStockUpdates?: Record<string, string>;
}) {
  const router = useRouter();
  // Newest first: a product just added sits at the top.
  const posOnlyProducts = useMemo(
    () =>
      posProducts
        .filter((p) => p.pos_only && p.is_active)
        .sort((a, b) => (b.created_at ?? "").localeCompare(a.created_at ?? "")),
    [posProducts]
  );
  const searchParams = useSearchParams();
  const [products, setProducts] = useState<WebsiteProduct[] | null>(initialProducts);
  const [loadError, setLoadError] = useState<string | null>(initialError);
  const [websiteCategories, setWebsiteCategories] = useState<WebsiteCategory[]>(
    initialCategories ?? []
  );
  const [search, setSearch] = useState("");
  const [categoryFilter, setCategoryFilter] = useState<string>("");
  const [outOfStockOnly, setOutOfStockOnly] = useState(false);
  // Only the products whose stock was changed in the last 7 days, newest change first.
  const [recentOnly, setRecentOnly] = useState(false);
  // Pre-checked when linked in from the Dashboard's "Low Stock Items" card
  // (/stock?filter=low) -- read once at mount; later manual toggling doesn't
  // touch the URL.
  const [lowStockOnly, setLowStockOnly] = useState(() => searchParams.get("filter") === "low");
  // Page and page size live in the URL (?page=&limit=) so a reload or shared
  // link lands on the same view -- read once at mount, mirrored back below.
  const [page, setPage] = useState(() => Math.max(parseInt(searchParams.get("page") ?? "", 10) || 1, 1));
  const [pageSize, setPageSize] = useState(() => {
    const n = parseInt(searchParams.get("limit") ?? "", 10);
    return PAGE_SIZE_OPTIONS.includes(n) ? n : 25;
  });
  // Product ids ticked for a bulk action.
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [confirmBulkDelete, setConfirmBulkDelete] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState<WebsiteProductWrite>(emptyForm);
  const [formError, setFormError] = useState<string | null>(null);
  // "+ Create new category…" picked from the Category dropdown -- shows an
  // inline name field instead of immediately touching form.category_id.
  const [showNewCategory, setShowNewCategory] = useState(false);
  const [newCategoryName, setNewCategoryName] = useState("");
  const [categoryError, setCategoryError] = useState<string | null>(null);
  const [creatingCategory, setCreatingCategory] = useState(false);
  const [uploadingImage, setUploadingImage] = useState(false);
  const [imageError, setImageError] = useState<string | null>(null);
  // The Edit box's picture: null = unchanged, "" = remove it, otherwise the newly
  // uploaded URL.
  const [editImage, setEditImage] = useState<string | null>(null);
  const [editImageUploading, setEditImageUploading] = useState(false);
  const [editImageError, setEditImageError] = useState<string | null>(null);
  const [pendingId, setPendingId] = useState<string | null>(null);
  // The row whose Edit box is open (name / Khmer name / scale), and its draft.
  const [editRowKey, setEditRowKey] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState({
    title: "",
    nameKm: "",
    unit: "pcs",
    unitKm: "",
    weightGrams: "",
  });
  const [refreshing, setRefreshing] = useState(false);
  // Set when a row's thumbnail is clicked, so a full-size preview can be shown.
  const [previewImage, setPreviewImage] = useState<{ url: string; title: string } | null>(null);
  const [, startTransition] = useTransition();

  // A brief bottom-right toast confirming a save (price/stock/status/delete) or
  // surfacing an action failure. `loadError` stays reserved for the initial
  // load / background poll failing -- those need to stay on screen.
  const [toast, setToast] = useState<{ id: number; text: string; kind: "ok" | "err" } | null>(null);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), toast.kind === "err" ? 6000 : 3000);
    return () => clearTimeout(t);
  }, [toast]);
  const notify = useCallback((text: string, kind: "ok" | "err" = "ok") => {
    // id keys the element so a new toast replays the slide-in even while one
    // is still on screen.
    setToast({ id: Date.now(), text, kind });
  }, []);

  // Set while the delete-confirmation dialog is open; carries which row the
  // user clicked Delete on. Replaces the old window.confirm().
  const [confirmTarget, setConfirmTarget] = useState<{
    p: WebsiteProduct;
    v: WebsiteProductVariation | null;
  } | null>(null);
  useEffect(() => {
    if (!confirmTarget) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") setConfirmTarget(null);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [confirmTarget]);

  // Set while the "Move to another business" dialog is open.
  const [moveTarget, setMoveTarget] = useState<{ p: WebsiteProduct; to: WebsiteCatalogId } | null>(null);
  const [moving, setMoving] = useState(false);
  useEffect(() => {
    if (!moveTarget || moving) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") setMoveTarget(null);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [moveTarget, moving]);

  // Moves the whole product (every size) to the chosen business.
  function confirmMove() {
    if (!moveTarget || moving) return;
    const { p, to } = moveTarget;
    const toLabel = moveTargets.find((t) => t.id === to)?.label ?? "the other business";
    setMoving(true);
    startTransition(async () => {
      try {
        const result = await moveWebsiteProductAction({ from: catalogId, to, productId: p.id });
        if (result.error !== undefined) {
          notify(result.error, "err");
          return;
        }
        notify(
          result.warnings.length > 0
            ? `Moved “${p.title}” to ${toLabel}. ${result.warnings.join(" ")}`
            : `Moved “${p.title}” to ${toLabel}`
        );
        setMoveTarget(null);
        load();
        router.refresh();
      } catch (e) {
        notify(e instanceof Error ? e.message : "Couldn't move the product", "err");
      } finally {
        setMoving(false);
      }
    });
  }

  // Per-product unsaved edits to the inline price/stock fields. While a product
  // has a draft, polling leaves that field alone so it can't wipe what the user
  // is typing.
  const [drafts, setDrafts] = useState<
    Record<string, { price?: string; stock?: string; title?: string }>
  >({});
  // "Add Stock" column: a quantity being *received* (e.g. a new delivery),
  // not the absolute count -- applying it adds to whatever the current stock
  // already is, then the box clears back to empty/0 rather than sitting at
  // the new total (see applyAddStock).
  const [addStockDrafts, setAddStockDrafts] = useState<Record<string, string>>({});
  // Original Cost / Total Cost 10% / Extra Money / Total -- purely manual
  // inputs (Purchase Cost is always derived; Total is too unless its own
  // override is set -- see derivePurchaseCost).
  const [costDrafts, setCostDrafts] = useState<
    Record<string, { original?: string; total10?: string; extra?: string; total?: string; b2b?: string; moq?: string; sku?: string }>
  >({});

  const posByEntryKey = useMemo(() => {
    const map = new Map<string, ProductWithStock>();
    for (const p of posProducts) {
      if (p.site_link) map.set(posEntryKey(p.site_link.site_product_id, p.site_link.variation_id), p);
    }
    return map;
  }, [posProducts]);

  // Every website product of this business with its stock: a size shows its own stock, a
  // "variable" product shows its sizes added together. Stock is POS's count where the item is
  // linked (the number the Stock column shows), else the website's; null = not tracked.
  // `source` says which website product/size a POS-only product would follow.
  const stockChoices = useMemo(() => {
    const out: {
      name: string;
      nameKm: string | null;
      url: string | null;
      stock: number | null;
      source: { siteProductId: string; variationId: string | null };
      // One size of a product with sizes: its picture is offered, but the stock list shows the
      // product once, with its sizes added together.
      size?: boolean;
    }[] = [];
    const khmerOf = (siteProductId: string, variationId: string) =>
      posByEntryKey.get(posEntryKey(siteProductId, variationId))?.name_km ?? null;
    const stockOf = (siteProductId: string, variationId: string, siteStock: number | null | undefined) => {
      const tracked = siteStock === null || siteStock === undefined ? null : siteStock;
      if (tracked === null) return null;
      return posByEntryKey.get(posEntryKey(siteProductId, variationId))?.stock_quantity ?? tracked;
    };
    for (const p of products ?? []) {
      const sizes = p.variations ?? [];
      const isVariable = (p.type === "variable" || p.type === "variant") && sizes.length > 0;
      if (isVariable) {
        const sizeStocks = sizes.map((v) => stockOf(p.id, v.id, v.stock));
        const tracked = sizeStocks.filter((n): n is number => n !== null);
        out.push({
          name: p.title,
          nameKm: sizes.map((v) => khmerOf(p.id, v.id)).find((k) => !!k) ?? null,
          url: p.image_url,
          // Sizes of one stock group (Drink & Snack: same flavor / ml-L size) show the same one
          // count -- it is counted once per group, then the groups are added up.
          stock:
            tracked.length === 0
              ? null
              : catalogId === SHARED_VARIATION_STOCK_CATALOG
                ? [...new Set(sizes.map(stockGroupKey))]
                    .map((key) => sizeStocks[sizes.findIndex((v) => stockGroupKey(v) === key)])
                    .filter((n): n is number => n !== null)
                    .reduce((sum, n) => sum + n, 0)
                : tracked.reduce((sum, n) => sum + n, 0),
          source: { siteProductId: p.id, variationId: null },
        });
        sizes.forEach((v, i) =>
          out.push({
            name: v.weight ? `${p.title} (${v.weight})` : p.title,
            nameKm: khmerOf(p.id, v.id),
            url: v.image_url ?? p.image_url,
            stock: sizeStocks[i],
            source: { siteProductId: p.id, variationId: v.id },
            size: true,
          })
        );
      } else {
        out.push({
          name: p.title,
          nameKm: khmerOf(p.id, ""),
          url: p.image_url,
          stock: stockOf(p.id, "", p.stock),
          source: { siteProductId: p.id, variationId: null },
        });
      }
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }, [products, posByEntryKey]);

  // Every picture the products of this business already have, once each -- what a POS-only
  // product can borrow a picture from.
  const imageChoices = useMemo(() => {
    const seen = new Set<string>();
    const out: { name: string; nameKm: string | null; url: string | null; stock: number | null }[] = [];
    // A product with no picture is offered too (once per name), so searching its name finds it.
    const add = (name: string, nameKm: string | null, url: string | null | undefined, stock: number | null) => {
      const key = url || `no-image:${name}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push({ name, nameKm, url: url || null, stock });
      }
    };
    for (const c of stockChoices) add(c.name, c.nameKm, c.url, c.stock);
    for (const p of posProducts) if (!p.pos_only) add(p.name, p.name_km, p.image_url, p.stock_quantity);
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }, [stockChoices, posProducts]);

  // Options for the "Category" picker in the add-product form, and the source
  // for the filter chips below. Prefers the storefront's own live category
  // list (see listWebsiteCategories/categoriesUrlEnv) when that endpoint is
  // deployed for this catalog -- a category added or removed on the website
  // then shows up here on the next poll, no hand-editing needed. Falls back
  // to the hand-maintained names in catalogs.ts (plus any other category id
  // seen on a live product, labelled by its id) for a catalog that hasn't
  // deployed the endpoint yet.
  const categoryOptions = useMemo(() => {
    if (websiteCategories.length > 0) {
      // Still offered in the pickers, but marked: a product filed there leaves the list.
      return websiteCategories.map((c) => ({
        id: c.id,
        label: c.hidden ? `${c.name} (hidden)` : c.name,
      }));
    }
    const known = getCatalog(catalogId).categories ?? [];
    const byId = new Map(known.map((c) => [c.id, c.label]));
    for (const p of products ?? []) {
      if (p.category_id && !byId.has(p.category_id)) {
        byId.set(p.category_id, `Unnamed category (${p.category_id.slice(0, 8)}…)`);
      }
    }
    return [...byId].map(([id, label]) => ({ id, label }));
  }, [catalogId, products, websiteCategories]);

  // Categories hidden on the storefront are left out of this list too: no pill,
  // no rows, no counts. Showing one again there brings it back on the next poll.
  const hiddenCategoryIds = useMemo(
    () => new Set(websiteCategories.filter((c) => c.hidden).map((c) => c.id)),
    [websiteCategories]
  );

  // Filter pills. With a live category list, every website category gets a
  // chip -- including ones with zero products right now -- and one deleted on
  // the website disappears here on its own next poll. Without one, mirror the
  // storefront live from products instead: a *named* category shows here only
  // while at least one polled product still references it, so one the site
  // empties out disappears on its own -- no hand-editing catalogs.ts needed
  // for removals. Unnamed categories (no entry in catalogs.ts) are left out of
  // this row entirely -- an "Unnamed category (xxxxxxxx…)" pill isn't useful
  // to filter by; those products stay reachable under "All" until the id is
  // given a real label in catalogs.ts.
  const liveCategoryOptions = useMemo(() => {
    if (websiteCategories.length > 0) {
      return categoryOptions.filter((c) => !hiddenCategoryIds.has(c.id));
    }
    const counts = new Map<string, number>();
    for (const p of products ?? []) {
      if (p.category_id) counts.set(p.category_id, (counts.get(p.category_id) ?? 0) + 1);
    }
    return categoryOptions.filter(
      (c) => !c.label.startsWith("Unnamed category (") && (counts.get(c.id) ?? 0) > 0
    );
  }, [categoryOptions, hiddenCategoryIds, products, websiteCategories]);

  // categoryFilter -> itself + every descendant category id, so picking a
  // parent chip (e.g. "Frozen Seafoods") matches products filed directly
  // under it AND under its children (e.g. "Oyster", "Crab") -- same as how
  // the storefront's own category page rolls children up into the parent's
  // listing. A parent with no products of its own (common: it's purely an
  // organizational grouping) would otherwise always show "No website
  // products yet." even though the website's equivalent page isn't empty.
  // No-op (just the id itself) without a live category list, since the old
  // hand-maintained catalogs.ts list carries no parent/child structure.
  const categoryFilterIds = useMemo(() => {
    if (!categoryFilter || categoryFilter === ADDONS_FILTER_ID || categoryFilter === "__none__") {
      return null;
    }
    if (websiteCategories.length === 0) return new Set([categoryFilter]);
    const childrenOf = new Map<string, string[]>();
    for (const c of websiteCategories) {
      if (!c.parent_id) continue;
      const list = childrenOf.get(c.parent_id);
      if (list) list.push(c.id);
      else childrenOf.set(c.parent_id, [c.id]);
    }
    const ids = new Set<string>();
    const stack = [categoryFilter];
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (ids.has(id)) continue;
      ids.add(id);
      stack.push(...(childrenOf.get(id) ?? []));
    }
    return ids;
  }, [categoryFilter, websiteCategories]);

  // Refs so the polling loop can read current state without re-subscribing.
  const signatureRef = useRef<string>(initialProducts ? catalogSignature(initialProducts) : "");
  const busyRef = useRef(false);
  const pendingIdRef = useRef(pendingId);
  const showFormRef = useRef(showForm);
  useEffect(() => {
    pendingIdRef.current = pendingId;
  }, [pendingId]);
  useEffect(() => {
    showFormRef.current = showForm;
  }, [showForm]);

  // Pull the catalog. `background` polls stay quiet: no spinner, transient
  // failures don't blow away the last-known-good list.
  const refresh = useCallback(
    async (background: boolean) => {
      if (busyRef.current) return;
      busyRef.current = true;
      if (!background) setLoadError(null);
      try {
        const data = await listWebsiteProductsAction(catalogId);
        const nextSig = catalogSignature(data);
        if (nextSig !== signatureRef.current) {
          signatureRef.current = nextSig;
          setProducts(data);
        }
        if (!background) setLoadError(null);
        // Best-effort -- a catalog with no categories endpoint deployed yet
        // just keeps the last-known-good (empty) list, same as add-ons.
        listWebsiteCategoriesAction(catalogId)
          .then(setWebsiteCategories)
          .catch(() => {});
      } catch (e) {
        if (!background) {
          setLoadError(
            e instanceof Error ? e.message : "Failed to load website products"
          );
        }
      } finally {
        busyRef.current = false;
      }
    },
    [catalogId]
  );

  // Poll on an interval while the tab is visible; pull immediately whenever the
  // tab regains focus so a backgrounded POS catches up at once. Polls are
  // skipped while a mutation is in flight or the add form is open.
  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | null = null;

    const canPoll = () =>
      document.visibilityState === "visible" &&
      pendingIdRef.current === null &&
      !showFormRef.current;

    const tick = () => {
      if (canPoll()) void refresh(true);
    };

    const start = () => {
      if (timer === null) timer = setInterval(tick, POLL_INTERVAL_MS);
    };
    const stop = () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };

    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        if (canPoll()) void refresh(true);
        start();
      } else {
        stop();
      }
    };

    if (document.visibilityState === "visible") start();
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", tick);

    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", tick);
    };
  }, [refresh]);

  // Manual pull (Refresh button, and after a create/delete). `refreshing`
  // drives the button's spinner + disabled state so the click has visible
  // feedback -- background polls never set it.
  function load() {
    setRefreshing(true);
    void refresh(false).finally(() => setRefreshing(false));
  }

  function setDraft(id: string, field: "price" | "stock" | "title", value: string) {
    setDrafts((prev) => ({ ...prev, [id]: { ...prev[id], [field]: value } }));
  }

  function clearDraft(id: string, field: "price" | "stock" | "title") {
    setDrafts((prev) => {
      const next = { ...prev };
      const entry = { ...next[id] };
      delete entry[field];
      if (Object.keys(entry).length === 0) delete next[id];
      else next[id] = entry;
      return next;
    });
  }

  function handleImagePick(file: File | null) {
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      setImageError("That file isn't an image");
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      setImageError("Image must be under 5MB");
      return;
    }
    setImageError(null);
    setUploadingImage(true);
    const fd = new FormData();
    fd.set("file", file);
    startTransition(async () => {
      try {
        const { url } = await uploadWebsiteImageAction(fd);
        setForm((f) => ({ ...f, image_url: url }));
      } catch (e) {
        setImageError(e instanceof Error ? e.message : "Upload failed");
      } finally {
        setUploadingImage(false);
      }
    });
  }

  function submitCreate() {
    if (!form.title.trim()) {
      setFormError("Title is required");
      return;
    }
    setFormError(null);
    setImageError(null);
    startTransition(async () => {
      try {
        await createWebsiteProductAction(catalogId, {
          ...form,
          title: form.title.trim(),
          price: Number(form.price ?? 0) || 0,
          stock: Number(form.stock ?? 0) || 0,
        });
        setForm(emptyForm);
        setShowForm(false);
        notify(`Created “${form.title.trim()}”`);
        load();
      } catch (e) {
        setFormError(e instanceof Error ? e.message : "Failed to create product");
      }
    });
  }

  // Creates the category on the storefront (see createWebsiteCategoryAction),
  // then selects it on the in-progress product form and drops it into the
  // local category list so it's usable immediately, without waiting for the
  // next poll.
  function submitNewCategory() {
    const name = newCategoryName.trim();
    if (!name) {
      setCategoryError("Name is required");
      return;
    }
    setCategoryError(null);
    setCreatingCategory(true);
    startTransition(async () => {
      try {
        const category = await createWebsiteCategoryAction(catalogId, { name });
        setWebsiteCategories((prev) => [...prev, category]);
        setForm((f) => ({ ...f, category_id: category.id }));
        setNewCategoryName("");
        setShowNewCategory(false);
        notify(`Created category “${category.name}”`);
      } catch (e) {
        setCategoryError(e instanceof Error ? e.message : "Failed to create category");
      } finally {
        setCreatingCategory(false);
      }
    });
  }

  function openEdit(rowKey: string, p: WebsiteProduct, linked: ProductWithStock | null) {
    setEditDraft({
      title: p.title,
      nameKm: linked?.name_km ?? "",
      unit: linked?.unit ?? "pcs",
      unitKm: linked?.unit_km ?? "",
      weightGrams: linked?.weight_grams != null ? String(linked.weight_grams) : "",
    });
    setEditImage(null);
    setEditImageError(null);
    setEditRowKey(rowKey);
  }

  // Upload a picture from the computer for the Edit box. It is only stored (as a
  // URL) here; the product itself changes when the box is saved.
  function handleEditImagePick(file: File | null) {
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      setEditImageError("File must be an image");
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      setEditImageError("Image must be under 5MB");
      return;
    }
    setEditImageError(null);
    setEditImageUploading(true);
    const fd = new FormData();
    fd.set("file", file);
    startTransition(async () => {
      try {
        const { url } = await uploadWebsiteImageAction(fd);
        setEditImage(url);
      } catch (e) {
        setEditImageError(e instanceof Error ? e.message : "Upload failed");
      } finally {
        setEditImageUploading(false);
      }
    });
  }

  // Save the Edit box: the English name goes to the website (same as the inline
  // name box), the Khmer name and scale to the linked POS product (created on
  // the fly if this row has none yet).
  function saveEdit(p: WebsiteProduct, v: WebsiteProductVariation | null, price: number) {
    const title = editDraft.title.trim();
    if (!title) {
      notify("Name is required", "err");
      return;
    }
    const weightGramsRaw = editDraft.weightGrams.trim();
    const weightGrams = weightGramsRaw === "" ? null : Number(weightGramsRaw);
    if (weightGrams !== null && (Number.isNaN(weightGrams) || weightGrams <= 0)) {
      notify("Weight must be greater than zero", "err");
      return;
    }
    // Same title Sales uses for this row: a size is "<name> (<weight>)".
    const posName = v?.weight ? `${title} (${v.weight})` : title;
    setPendingId(p.id);
    startTransition(async () => {
      try {
        if (title !== p.title) await updateWebsiteProductAction(catalogId, p.id, { title });
        await setProductDetailsAction({
          catalogId,
          siteProductId: p.id,
          variationId: v ? v.id : "",
          title: posName,
          price,
          imageUrl: editImage === "" ? null : (editImage ?? v?.image_url ?? p.image_url),
          seedStock: v ? v.stock : p.stock,
          posName,
          nameKm: editDraft.nameKm,
          unit: editDraft.unit,
          unitKm: editDraft.unitKm,
          weightGrams,
        });
        if (editImage !== null) {
          await setProductImageAction({
            catalogId,
            siteProductId: p.id,
            variationId: v ? v.id : "",
            imageUrl: editImage || null,
          });
        }
        setPendingId(null);
        setEditRowKey(null);
        notify("Saved");
        load();
        router.refresh();
      } catch (e) {
        notify(e instanceof Error ? e.message : "Failed to save", "err");
        setPendingId(null);
      }
    });
  }

  function patch(id: string, input: Partial<WebsiteProductWrite>, label = "Saved") {
    setPendingId(id);
    startTransition(async () => {
      try {
        await updateWebsiteProductAction(catalogId, id, input);
        setPendingId(null);
        notify(label);
        load();
      } catch (e) {
        notify(e instanceof Error ? e.message : "Failed to update product", "err");
        setPendingId(null);
      }
    });
  }

  // Editing a "variable" product's size: keyed (pending/drafts) by the
  // variation's own id, not its parent product's -- variation ids are
  // distinct UUIDs, so this shares the same drafts/pendingId state as simple
  // products without collision. Writes the website's own variation first
  // (the source of truth for this size), then mirrors it into POS's own
  // linked product (creating it on first edit if needed) so Sales charges
  // the right amount.
  function patchVariationPrice(
    product: WebsiteProduct,
    variation: WebsiteProductVariation,
    linked: ProductWithStock | null,
    price: number
  ) {
    setPendingId(variation.id);
    startTransition(async () => {
      try {
        await setVariationPriceAction({
          catalogId,
          siteProductId: product.id,
          variationId: variation.id,
          title: `${product.title} (${variation.weight ?? ""})`.trim(),
          imageUrl: variation.image_url ?? product.image_url,
          alreadyLinked: linked != null,
          seedStock: variation.stock,
          price,
        });
        setPendingId(null);
        notify(`Price updated — ${product.title}${variation.weight ? ` (${variation.weight})` : ""}`);
        router.refresh();
      } catch (e) {
        notify(e instanceof Error ? e.message : "Failed to update this size's price", "err");
        setPendingId(null);
      }
    });
  }

  function patchVariationStock(
    product: WebsiteProduct,
    variation: WebsiteProductVariation,
    linked: ProductWithStock | null,
    stock: number | null
  ) {
    setPendingId(variation.id);
    startTransition(async () => {
      try {
        await setVariationStockAction({
          catalogId,
          siteProductId: product.id,
          variationId: variation.id,
          title: `${product.title} (${variation.weight ?? ""})`.trim(),
          imageUrl: variation.image_url ?? product.image_url,
          alreadyLinked: linked != null,
          seedPrice: linked?.price ?? variation.price,
          currentStock: linked?.stock_quantity ?? 0,
          stock,
        });
        setPendingId(null);
        notify(`Stock updated — ${product.title}${variation.weight ? ` (${variation.weight})` : ""}`);
        router.refresh();
      } catch (e) {
        notify(e instanceof Error ? e.message : "Failed to update this size's stock", "err");
        setPendingId(null);
      }
    });
  }

  // Same as patchVariationPrice/Stock but for a simple (non-variable)
  // product's own price/stock -- links it to a POS product the same way a
  // "variable" product's size does (see setSimpleProductPriceAction), so it
  // can be found in Cost Control's Set item search afterward.
  function patchSimpleProductPrice(product: WebsiteProduct, linked: ProductWithStock | null, price: number) {
    setPendingId(product.id);
    startTransition(async () => {
      try {
        await setSimpleProductPriceAction({
          catalogId,
          siteProductId: product.id,
          title: product.title,
          imageUrl: product.image_url,
          alreadyLinked: linked != null,
          seedStock: product.stock,
          price,
        });
        setPendingId(null);
        notify(`Price updated — ${product.title}`);
        router.refresh();
      } catch (e) {
        notify(e instanceof Error ? e.message : "Failed to update price", "err");
        setPendingId(null);
      }
    });
  }

  function patchSimpleProductStock(
    product: WebsiteProduct,
    linked: ProductWithStock | null,
    stock: number | null
  ) {
    setPendingId(product.id);
    startTransition(async () => {
      try {
        await setSimpleProductStockAction({
          catalogId,
          siteProductId: product.id,
          title: product.title,
          imageUrl: product.image_url,
          alreadyLinked: linked != null,
          seedPrice: linked?.price ?? product.price,
          currentStock: linked?.stock_quantity ?? 0,
          stock,
        });
        setPendingId(null);
        notify(`Stock updated — ${product.title}`);
        router.refresh();
      } catch (e) {
        notify(e instanceof Error ? e.message : "Failed to update stock", "err");
        setPendingId(null);
      }
    });
  }

  // "Add Stock" column: adds the typed quantity to whatever's currently on
  // hand (e.g. a new delivery of 2 on top of an existing 5 -> 7) instead of
  // replacing it -- the usual way stock actually gets restocked. The box
  // itself always clears back to empty once applied, whether it succeeded or
  // not: a zero/blank amount is a no-op, and a real failure already shows in
  // the toast, so there's nothing useful left to retype.
  function applyAddStock(
    editId: string,
    p: WebsiteProduct,
    v: WebsiteProductVariation | null,
    linked: ProductWithStock | null,
    currentStock: number | null
  ) {
    const raw = addStockDrafts[editId];
    const amount = parseFloat(raw ?? "");
    setAddStockDrafts((prev) => {
      const next = { ...prev };
      delete next[editId];
      return next;
    });
    if (!raw || Number.isNaN(amount) || amount === 0) return;
    // Unlimited (null) has nothing to add on top of -- adding stock to one
    // starts tracking it from 0, same as a brand-new delivery.
    const newStock = (currentStock ?? 0) + amount;
    if (v) patchVariationStock(p, v, linked, newStock);
    else patchSimpleProductStock(p, linked, newStock);
  }

  // Original Cost / Total Cost 10% / Extra Money / Total -- each box saves
  // independently on blur, same as Price/Stock. Purely an internal
  // purchasing record kept in POS's own database (see
  // lib/websiteProducts/purchaseCosts.ts); never sent to the storefront.
  function saveCostField(
    costKey: string,
    siteProductId: string,
    variationId: string,
    field: "original" | "total10" | "extra" | "total" | "b2b" | "moq" | "sku",
    currentValue: number | string | null
  ) {
    const raw = costDrafts[costKey]?.[field];
    if (raw === undefined) return;
    const clearField = () =>
      setCostDrafts((prev) => {
        const rowDraft = { ...(prev[costKey] ?? {}) };
        delete rowDraft[field];
        const next = { ...prev };
        if (Object.keys(rowDraft).length === 0) delete next[costKey];
        else next[costKey] = rowDraft;
        return next;
      });

    const trimmed = raw.trim();
    // MOQ (a number or words, e.g. "12" or "1 carton") and SKU are free text; the rest are amounts.
    if (field === "moq" || field === "sku") {
      const text = trimmed === "" ? null : trimmed.slice(0, 60);
      if (text === currentValue) {
        clearField();
        return;
      }
      startTransition(async () => {
        try {
          await setWebsitePurchaseCostAction(catalogId, siteProductId, variationId, { [field]: text });
          router.refresh();
        } catch (e) {
          notify(e instanceof Error ? e.message : `Failed to save ${field === "sku" ? "SKU" : "MOQ"}`, "err");
        } finally {
          clearField();
        }
      });
      return;
    }
    const value = trimmed === "" ? null : parseFloat(trimmed);
    if ((value !== null && (Number.isNaN(value) || value < 0)) || value === currentValue) {
      clearField();
      return;
    }

    const dbField =
      field === "original"
        ? "original_cost"
        : field === "total10"
          ? "total_cost_10pct"
          : field === "extra"
            ? "extra_money"
            : field === "b2b"
              ? "b2b_price"
              : "total_override";
    startTransition(async () => {
      try {
        await setWebsitePurchaseCostAction(catalogId, siteProductId, variationId, { [dbField]: value });
        router.refresh();
      } catch (e) {
        notify(e instanceof Error ? e.message : "Failed to save cost", "err");
      } finally {
        clearField();
      }
    });
  }

  // What a delete on this row actually does. For a "variable" product's size we
  // remove just that size via its own sub-route so the product and its other
  // sizes stay -- unless it's the last size left, where an empty variable
  // product is useless, so we drop the whole product instead. For a simple
  // product it's always the whole product.
  function deletePlan(p: WebsiteProduct, v: WebsiteProductVariation | null) {
    const lastSize = v != null && (p.variations?.length ?? 0) <= 1;
    const wholeProduct = v == null || lastSize;
    const sizeLabel = v?.weight ? `“${v.weight}”` : "this size";
    return {
      wholeProduct,
      lastSize,
      // Id the row's pending "…" is keyed on (variation id for a lone-size
      // delete, else product id -- sibling sizes share the product id).
      pendingId: v && !wholeProduct ? v.id : p.id,
      title: wholeProduct ? "Delete this product?" : "Delete this size?",
      body: !wholeProduct
        ? `Removes ${sizeLabel} of “${p.title}” from the website. This can’t be undone.`
        : lastSize
          ? `${sizeLabel} is the last size of “${p.title}”, so the whole product will be removed from the website. This can’t be undone.`
          : `Removes “${p.title}” from the website. This can’t be undone.`,
    };
  }

  // Clicking Delete just opens the confirmation dialog (see confirmTarget).
  function remove(p: WebsiteProduct, v: WebsiteProductVariation | null) {
    setConfirmTarget({ p, v });
  }

  // Runs the delete the dialog is confirming.
  function confirmRemove() {
    if (!confirmTarget) return;
    const { p, v } = confirmTarget;
    const plan = deletePlan(p, v);
    setPendingId(plan.pendingId);
    startTransition(async () => {
      try {
        if (v && !plan.wholeProduct) {
          await deleteWebsiteProductVariationAction(catalogId, p.id, v.id);
        } else {
          await deleteWebsiteProductAction(catalogId, p.id);
        }
        setPendingId(null);
        setConfirmTarget(null);
        notify(
          plan.wholeProduct
            ? `Deleted “${p.title}”`
            : `Deleted ${v?.weight ? `“${v.weight}”` : "the"} size of “${p.title}”`
        );
        load();
      } catch (e) {
        const detail = e instanceof Error ? e.message : "Failed to delete";
        notify(
          v && !plan.wholeProduct
            ? `Couldn't delete this size — the storefront may not support removing sizes one at a time yet. (${detail})`
            : detail,
          "err"
        );
        setPendingId(null);
        setConfirmTarget(null);
      }
    });
  }

  // Expand every "variable" product into one row per size/flavor -- its own
  // price/stock are meaningless at the parent level (always 0/null) -- then
  // search/filter over the resulting rows.
  const q = search.trim().toLowerCase();
  // A-Z by name -- the storefront API returns products in its own arbitrary
  // (usually creation) order, not alphabetical. Stable sort keeps a
  // "variable" product's own sizes in their existing relative order since
  // they all share the same title.
  const listed = (products ?? []).filter(
    (p) => !p.category_id || !hiddenCategoryIds.has(p.category_id)
  );
  const allEntries = toEntries(listed).sort((a, b) =>
    a.product.title.localeCompare(b.product.title, undefined, { sensitivity: "base" })
  );
  // null stock means unlimited -- never out of stock or low, same as the
  // Sales grid's "Stock untracked" treatment.
  const lowStockCount = allEntries.filter(({ product: p, variation: v }) => {
    const s = v ? v.stock : p.stock;
    return s !== null && s > 0 && s <= 5;
  }).length;
  const outOfStockCount = allEntries.filter(({ product: p, variation: v }) => {
    const s = v ? v.stock : p.stock;
    return s !== null && s <= 0;
  }).length;
  const recentKeyOf = ({ product: p, variation: v }: { product: WebsiteProduct; variation: WebsiteProductVariation | null }) =>
    posEntryKey(p.id, v ? v.id : "");
  const recentCount = allEntries.filter((e) => !!recentStockUpdates?.[recentKeyOf(e)]).length;

  const filtered = allEntries.filter(({ product: p, variation: v }) => {
    const weight = v?.weight ?? p.weight;
    const stock = v ? v.stock : p.stock;
    return (
      (!q ||
        p.title.toLowerCase().includes(q) ||
        (weight ?? "").toLowerCase().includes(q) ||
        (p.taste_notes ?? "").toLowerCase().includes(q) ||
        (purchaseCosts?.[purchaseCostKey(p.id, v ? v.id : "")]?.sku ?? "").toLowerCase().includes(q)) &&
      (!categoryFilter ||
        (categoryFilter === "__none__"
          ? !p.category_id
          : !!p.category_id && !!categoryFilterIds?.has(p.category_id))) &&
      (!outOfStockOnly || (stock !== null && stock <= 0)) &&
      (!lowStockOnly || (stock !== null && stock > 0 && stock <= 5)) &&
      (!recentOnly || !!recentStockUpdates?.[posEntryKey(p.id, v ? v.id : "")])
    );
  });
  if (recentOnly) {
    filtered.sort((a, b) =>
      (recentStockUpdates?.[recentKeyOf(b)] ?? "").localeCompare(recentStockUpdates?.[recentKeyOf(a)] ?? "")
    );
  }
  // Same search box, applied to the Addons tab too -- title/description match.
  const filteredAddons = (addons ?? []).filter(
    (a) => !q || a.title.toLowerCase().includes(q) || (a.description ?? "").toLowerCase().includes(q)
  );
  // Searching on the "All" chip also lists matching addons (below the
  // products) -- they live in their own table, so without this a search for an
  // addon only worked after switching to the Addons chip.
  const showAddonMatches =
    !categoryFilter && !!q && !outOfStockOnly && !lowStockOnly && !recentOnly && filteredAddons.length > 0;
  // Same for POS-only products: they aren't website products, so a search on the
  // "All" chip lists the matching ones too (and the POS only chip honors the search).
  const filteredPosOnly = q
    ? posOnlyProducts.filter((p) => p.name.toLowerCase().includes(q) || (p.name_km ?? "").toLowerCase().includes(q))
    : posOnlyProducts;
  const showPosOnlyMatches =
    !categoryFilter && !!q && !outOfStockOnly && !lowStockOnly && !recentOnly && filteredPosOnly.length > 0;
  // Linked POS product's cost_price per addon -- the Total box's fallback -- and
  // its Khmer name / scale, for the addon Edit box.
  const addonFallbackCosts: Record<string, number> = {};
  const addonLinkedDetails: Record<
    string,
    { nameKm: string; unit: string; unitKm: string; weightGrams: string }
  > = {};
  for (const a of addons ?? []) {
    const linked = posByEntryKey.get(posEntryKey(a.id, ""));
    if (linked?.cost_price != null) addonFallbackCosts[a.id] = linked.cost_price;
    if (linked) {
      addonLinkedDetails[a.id] = {
        nameKm: linked.name_km ?? "",
        unit: linked.unit,
        unitKm: linked.unit_km ?? "",
        weightGrams: linked.weight_grams != null ? String(linked.weight_grams) : "",
      };
    }
  }
  const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize));
  // Snap back to page 1 whenever the result set changes under the current page.
  const filterKey = `${q}|${categoryFilter}|${outOfStockOnly}|${lowStockOnly}|${recentOnly}|${pageSize}|${pageCount}`;
  const [prevFilterKey, setPrevFilterKey] = useState(filterKey);
  if (filterKey !== prevFilterKey) {
    setPrevFilterKey(filterKey);
    setPage(1);
  }
  const currentPage = Math.min(page, pageCount);
  const paged = filtered.slice((currentPage - 1) * pageSize, currentPage * pageSize);

  // Mirror the effective page/page size into the URL (no refetch, no history entry).
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get("page") === String(currentPage) && params.get("limit") === String(pageSize)) return;
    params.set("page", String(currentPage));
    params.set("limit", String(pageSize));
    window.history.replaceState(null, "", `/stock?${params.toString()}`);
  }, [currentPage, pageSize]);

  // --- Bulk selection --------------------------------------------------------
  const pageProductIds = useMemo(
    () => Array.from(new Set(paged.map((e) => e.product.id))),
    [paged]
  );
  const allOnPageSelected =
    pageProductIds.length > 0 && pageProductIds.every((id) => selected.has(id));

  function toggleSelected(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleSelectPage() {
    setSelected((prev) => {
      const next = new Set(prev);
      if (allOnPageSelected) pageProductIds.forEach((id) => next.delete(id));
      else pageProductIds.forEach((id) => next.add(id));
      return next;
    });
  }

  async function bulkSetStatus(status: WebsiteProductWrite["status"]) {
    const ids = Array.from(selected);
    if (ids.length === 0) return;
    setBulkBusy(true);
    let ok = 0;
    for (const id of ids) {
      try {
        await updateWebsiteProductAction(catalogId, id, { status });
        ok++;
      } catch {
        /* keep going; report the tally at the end */
      }
    }
    setBulkBusy(false);
    setSelected(new Set());
    notify(
      ok === ids.length
        ? `${ok} product${ok === 1 ? "" : "s"} set to ${status === "published" ? "Published" : "Draft"}`
        : `${ok} of ${ids.length} updated — ${ids.length - ok} failed`,
      ok === ids.length ? "ok" : "err"
    );
    load();
  }

  async function bulkDelete() {
    const ids = Array.from(selected);
    if (ids.length === 0) return;
    setBulkBusy(true);
    let ok = 0;
    for (const id of ids) {
      try {
        await deleteWebsiteProductAction(catalogId, id);
        ok++;
      } catch {
        /* keep going */
      }
    }
    setBulkBusy(false);
    setSelected(new Set());
    setConfirmBulkDelete(false);
    notify(
      ok === ids.length
        ? `Deleted ${ok} product${ok === 1 ? "" : "s"}`
        : `Deleted ${ok} of ${ids.length} — ${ids.length - ok} failed`,
      ok === ids.length ? "ok" : "err"
    );
    load();
  }

  function exportCsv() {
    const rows = allEntries.map(({ product: p, variation: v }) => ({
      title: v?.weight ? `${p.title} (${v.weight})` : p.title,
      price: v ? v.price : p.price,
      stock: (v ? v.stock : p.stock) ?? "",
      status: p.status,
      category_id: p.category_id ?? "",
    }));
    const headers = ["title", "price", "stock", "status", "category_id"];
    const esc = (val: unknown) => {
      const s = String(val ?? "");
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const csv = [
      headers.join(","),
      ...rows.map((r) => headers.map((h) => esc(r[h as keyof typeof r])).join(",")),
    ].join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${getCatalog(catalogId).label.replace(/\s+/g, "-").toLowerCase()}-stock.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="flex flex-col lg:h-full">
      <div className="flex flex-wrap items-center gap-3 border-b border-black/[.08] px-3 py-3 sm:px-6 dark:border-white/[.145]">
        <input
          type="text"
          placeholder="Search products…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="min-w-[12rem] flex-1 rounded-full border border-border bg-card px-4 py-2 text-sm shadow-sm transition-shadow outline-none focus:border-brand/50 focus:shadow-md focus:shadow-brand/10"
        />
        <button
          onClick={() => setShowForm((v) => !v)}
          className={`shrink-0 rounded-full px-4 py-2 text-sm font-semibold transition-all ${
            showForm
              ? "border border-border bg-card shadow-sm hover:shadow-md"
              : "bg-gradient-to-r from-[#2879bd] to-[#3f9fd0] text-white shadow-md shadow-brand/30 hover:-translate-y-px hover:shadow-lg"
          }`}
        >
          {showForm ? "Cancel" : "+ Add product"}
        </button>
        <button
          onClick={exportCsv}
          className="flex shrink-0 items-center gap-1.5 rounded-full border border-border bg-card px-4 py-2 text-sm font-medium shadow-sm transition-all hover:-translate-y-px hover:shadow-md"
        >
          <Download className="size-3.5" />
          Export CSV
        </button>
        <button
          onClick={load}
          disabled={refreshing}
          className="flex shrink-0 items-center gap-1.5 rounded-full border border-border bg-card px-4 py-2 text-sm font-medium shadow-sm transition-all hover:-translate-y-px hover:shadow-md disabled:opacity-60"
        >
          <RefreshCw className={`size-3.5 ${refreshing ? "animate-spin" : ""}`} />
          {refreshing ? "Refreshing…" : "Refresh"}
        </button>
        <button
          onClick={() => {
            setLowStockOnly((v) => !v);
            setOutOfStockOnly(false);
          }}
          className={`flex shrink-0 items-center gap-1.5 rounded-full border px-4 py-2 text-sm font-medium transition-all ${
            lowStockOnly
              ? "border-amber-500 bg-amber-500 text-white shadow-md shadow-amber-500/30"
              : "border-border bg-card shadow-sm hover:-translate-y-px hover:shadow-md"
          }`}
        >
          Low stock
          <span
            className={`rounded-full px-1.5 text-xs font-semibold ${
              lowStockOnly ? "bg-white/25" : "bg-amber-500/15 text-amber-600 dark:text-amber-400"
            }`}
          >
            {lowStockCount}
          </span>
        </button>
        <button
          onClick={() => {
            setOutOfStockOnly((v) => !v);
            setLowStockOnly(false);
          }}
          className={`flex shrink-0 items-center gap-1.5 rounded-full border px-4 py-2 text-sm font-medium transition-all ${
            outOfStockOnly
              ? "border-red-500 bg-red-500 text-white shadow-md shadow-red-500/30"
              : "border-border bg-card shadow-sm hover:-translate-y-px hover:shadow-md"
          }`}
        >
          Out of stock
          <span
            className={`rounded-full px-1.5 text-xs font-semibold ${
              outOfStockOnly ? "bg-white/25" : "bg-red-500/15 text-red-600 dark:text-red-400"
            }`}
          >
            {outOfStockCount}
          </span>
        </button>
        <button
          onClick={() => setRecentOnly((v) => !v)}
          title="Products whose stock was changed in the last 7 days, newest first"
          className={`flex shrink-0 items-center gap-1.5 rounded-full border px-4 py-2 text-sm font-medium transition-all ${
            recentOnly
              ? "border-transparent bg-gradient-to-r from-[#2879bd] to-[#3f9fd0] text-white shadow-md shadow-brand/30"
              : "border-border bg-card shadow-sm hover:-translate-y-px hover:shadow-md"
          }`}
        >
          Recently updated
          <span
            className={`rounded-full px-1.5 text-xs font-semibold ${
              recentOnly ? "bg-white/25" : "bg-brand/15 text-brand"
            }`}
          >
            {recentCount}
          </span>
        </button>
      </div>

      {/* Phones: one swipeable row instead of a wall of wrapped chips. */}
      <div className="flex gap-2 overflow-x-auto border-b border-black/[.08] px-3 py-3 sm:flex-wrap sm:overflow-visible sm:px-6 dark:border-white/[.145] [&>button]:shrink-0">
        <button
          type="button"
          onClick={() => setCategoryFilter("")}
          className={`rounded-full border px-3.5 py-1.5 text-xs font-medium transition-all ${
            categoryFilter === ""
              ? "border-transparent bg-gradient-to-r from-[#2879bd] to-[#3f9fd0] text-white shadow-md shadow-brand/30"
              : "border-border bg-card text-muted-foreground hover:-translate-y-px hover:border-brand/40 hover:text-foreground hover:shadow-sm"
          }`}
        >
          All
        </button>
        {liveCategoryOptions.map((c) => (
          <button
            key={c.id}
            type="button"
            onClick={() => setCategoryFilter(c.id)}
            className={`rounded-full border px-3.5 py-1.5 text-xs font-medium transition-all ${
              categoryFilter === c.id
                ? "border-transparent bg-gradient-to-r from-[#2879bd] to-[#3f9fd0] text-white shadow-md shadow-brand/30"
                : "border-border bg-card text-muted-foreground hover:-translate-y-px hover:border-brand/40 hover:text-foreground hover:shadow-sm"
            }`}
          >
            {c.label}
          </button>
        ))}
        <button
          type="button"
          onClick={() => setCategoryFilter("__none__")}
          className={`rounded-full border px-3.5 py-1.5 text-xs font-medium transition-all ${
            categoryFilter === "__none__"
              ? "border-transparent bg-gradient-to-r from-[#2879bd] to-[#3f9fd0] text-white shadow-md shadow-brand/30"
              : "border-border bg-card text-muted-foreground hover:-translate-y-px hover:border-brand/40 hover:text-foreground hover:shadow-sm"
          }`}
        >
          Uncategorized
        </button>
        {!!addons?.length && (
          <button
            type="button"
            onClick={() => setCategoryFilter(ADDONS_FILTER_ID)}
            className={`rounded-full border px-3.5 py-1.5 text-xs font-medium transition-all ${
              categoryFilter === ADDONS_FILTER_ID
                ? "border-transparent bg-gradient-to-r from-[#2879bd] to-[#3f9fd0] text-white shadow-md shadow-brand/30"
                : "border-border bg-card text-muted-foreground hover:-translate-y-px hover:border-brand/40 hover:text-foreground hover:shadow-sm"
            }`}
          >
            Addons ({addons.length})
          </button>
        )}
        <button
          type="button"
          onClick={() => setCategoryFilter(POS_ONLY_FILTER_ID)}
          title="Products sold at the POS only, not on the website"
          className={`rounded-full border px-3.5 py-1.5 text-xs font-medium transition-all ${
            categoryFilter === POS_ONLY_FILTER_ID
              ? "border-transparent bg-gradient-to-r from-[#2879bd] to-[#3f9fd0] text-white shadow-md shadow-brand/30"
              : "border-border bg-card text-muted-foreground hover:-translate-y-px hover:border-brand/40 hover:text-foreground hover:shadow-sm"
          }`}
        >
          POS only ({posOnlyProducts.length})
        </button>
      </div>

      {selected.size > 0 && (
        <div className="flex flex-wrap items-center gap-2 border-b border-black/[.08] bg-brand/10 px-6 py-2.5 text-sm dark:border-white/[.145]">
          <span className="font-semibold">{selected.size} selected</span>
          <button
            onClick={() => bulkSetStatus("published")}
            disabled={bulkBusy}
            className="rounded-full border border-black/[.15] px-3 py-1 text-xs font-medium disabled:opacity-50 dark:border-white/[.2]"
          >
            Publish
          </button>
          <button
            onClick={() => bulkSetStatus("draft")}
            disabled={bulkBusy}
            className="rounded-full border border-black/[.15] px-3 py-1 text-xs font-medium disabled:opacity-50 dark:border-white/[.2]"
          >
            Set to Draft
          </button>
          <button
            onClick={() => setConfirmBulkDelete(true)}
            disabled={bulkBusy}
            className="rounded-full border border-red-300 px-3 py-1 text-xs font-medium text-red-600 disabled:opacity-50 dark:border-red-900 dark:text-red-400"
          >
            Delete
          </button>
          {bulkBusy && <span className="text-xs text-zinc-500">Working…</span>}
          <button
            onClick={() => setSelected(new Set())}
            className="ml-auto text-xs font-medium text-zinc-500 hover:text-foreground"
          >
            Clear
          </button>
        </div>
      )}

      {showForm && (
        <div className="border-b border-black/[.08] bg-black/[.02] px-6 py-5 dark:border-white/[.145] dark:bg-white/[.02]">
          <h3 className="mb-4 text-sm font-semibold">New product</h3>
          <div className="grid grid-cols-2 gap-x-4 gap-y-3.5 md:grid-cols-4">
            <Field label="Title" required className="col-span-2">
              <input
                type="text"
                placeholder="e.g. Hojicha Roasted Green Tea"
                value={form.title}
                onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))}
                className={fieldInputClass}
              />
            </Field>
            <Field label="Price">
              <div className="flex items-center gap-1 rounded border border-black/[.15] px-2.5 py-1.5 focus-within:border-black/40 dark:border-white/[.2] dark:focus-within:border-white/50">
                <span className="select-none text-sm text-zinc-400">$</span>
                <input
                  type="number"
                  min={0}
                  step="0.01"
                  placeholder="0"
                  value={form.price ?? ""}
                  onChange={(e) =>
                    setForm((f) => ({
                      ...f,
                      price: e.target.value === "" ? undefined : Number(e.target.value),
                    }))
                  }
                  className="w-full min-w-0 border-0 bg-transparent p-0 text-right text-sm tabular-nums outline-none"
                />
              </div>
            </Field>
            <Field label="Stock">
              <input
                type="number"
                min={0}
                placeholder="0"
                value={form.stock ?? ""}
                onChange={(e) =>
                  setForm((f) => ({
                    ...f,
                    stock: e.target.value === "" ? undefined : Number(e.target.value),
                  }))
                }
                className={`${fieldInputClass} text-right tabular-nums`}
              />
            </Field>
            <Field label="Status">
              <Dropdown
                value={form.status ?? "draft"}
                onChange={(v) =>
                  setForm((f) => ({ ...f, status: v as WebsiteProductWrite["status"] }))
                }
                options={[
                  { value: "draft", label: "Draft — hidden on the site" },
                  { value: "published", label: "Published — live on the site" },
                ]}
              />
            </Field>
            <Field label="Weight" hint="optional">
              <input
                type="text"
                placeholder="e.g. 500ml, 40g"
                value={form.weight ?? ""}
                onChange={(e) => setForm((f) => ({ ...f, weight: e.target.value }))}
                className={fieldInputClass}
              />
            </Field>
            <Field label="Category" hint="optional">
              <Dropdown
                value={showNewCategory ? "__new__" : (form.category_id ?? "")}
                onChange={(v) => {
                  if (v === "__new__") {
                    setShowNewCategory(true);
                    setCategoryError(null);
                    return;
                  }
                  setShowNewCategory(false);
                  setForm((f) => ({ ...f, category_id: v }));
                }}
                options={[
                  { value: "", label: "— No category —" },
                  ...categoryOptions.map((c) => ({ value: c.id, label: c.label })),
                  { value: "__new__", label: "+ Create new category…" },
                ]}
              />
              {showNewCategory && (
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    autoFocus
                    placeholder="New category name"
                    value={newCategoryName}
                    onChange={(e) => setNewCategoryName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        submitNewCategory();
                      }
                    }}
                    className={`${fieldInputClass} min-w-[10rem] flex-1`}
                  />
                  <button
                    type="button"
                    disabled={creatingCategory}
                    onClick={submitNewCategory}
                    className="rounded border border-black/[.15] px-3 py-1.5 text-sm disabled:opacity-50 dark:border-white/[.2]"
                  >
                    {creatingCategory ? "Adding…" : "Add"}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setShowNewCategory(false);
                      setNewCategoryName("");
                      setCategoryError(null);
                    }}
                    className="rounded border border-black/[.15] px-3 py-1.5 text-sm dark:border-white/[.2]"
                  >
                    Cancel
                  </button>
                  {categoryError && <p className="w-full text-xs text-red-500">{categoryError}</p>}
                </div>
              )}
            </Field>
            <Field label="Image" hint="optional" className="col-span-2 md:col-span-4">
              <div className="flex flex-wrap items-center gap-3">
                <div className="h-16 w-16 shrink-0 overflow-hidden rounded border border-black/[.1] bg-zinc-100 dark:border-white/[.15] dark:bg-zinc-800">
                  {form.image_url ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={form.image_url} alt="" className="h-full w-full object-cover" />
                  ) : (
                    <div className="flex h-full w-full items-center justify-center text-[9px] text-zinc-400">
                      No image
                    </div>
                  )}
                </div>
                <label className="cursor-pointer rounded border border-black/[.15] px-3 py-1.5 text-sm dark:border-white/[.2]">
                  {uploadingImage
                    ? "Uploading…"
                    : form.image_url
                      ? "Replace image"
                      : "Upload from computer"}
                  <input
                    type="file"
                    accept="image/*"
                    className="hidden"
                    disabled={uploadingImage}
                    onChange={(e) => {
                      const file = e.target.files?.[0] ?? null;
                      e.target.value = "";
                      handleImagePick(file);
                    }}
                  />
                </label>
                {form.image_url && !uploadingImage && (
                  <button
                    type="button"
                    onClick={() => setForm((f) => ({ ...f, image_url: "" }))}
                    className="text-xs text-red-500"
                  >
                    Remove
                  </button>
                )}
                <input
                  type="text"
                  placeholder="or paste an image URL"
                  value={form.image_url ?? ""}
                  onChange={(e) => setForm((f) => ({ ...f, image_url: e.target.value }))}
                  className={`${fieldInputClass} min-w-[12rem] flex-1`}
                />
              </div>
              {imageError && <span className="mt-1 text-xs text-red-500">{imageError}</span>}
            </Field>
          </div>
          {formError && <p className="mt-3 text-xs text-red-500">{formError}</p>}
          <div className="mt-4 flex gap-2">
            <button
              onClick={submitCreate}
              className="rounded border border-brand bg-brand px-4 py-1.5 text-sm font-medium text-white hover:brightness-95"
            >
              Create product
            </button>
            <button
              onClick={() => setShowForm(false)}
              className="rounded border border-black/[.15] px-4 py-1.5 text-sm dark:border-white/[.2]"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      <div className="overflow-x-auto lg:flex-1 lg:overflow-auto">
        {categoryFilter === POS_ONLY_FILTER_ID ? (
          <div className="space-y-3 px-3 py-4 sm:px-6">
            <p className="text-xs text-muted-foreground">
              Sold at the POS only — not shown on the website. They appear in Sales under “POS only”.
            </p>
            <PosOnlyProductsTable
              brandId={brandId}
              products={filteredPosOnly}
              purchaseCosts={purchaseCosts}
              imageChoices={imageChoices}
              stockChoices={stockChoices}
              catalogId={catalogId}
            />
          </div>
        ) : categoryFilter === ADDONS_FILTER_ID ? (
          <WebsiteAddonsTable
            catalogId={catalogId}
            addons={filteredAddons}
            purchaseCosts={purchaseCosts}
            fallbackCosts={addonFallbackCosts}
            linkedDetails={addonLinkedDetails}
            onPreviewImage={setPreviewImage}
          />
        ) : (
        <>
        {loadError && <p className="px-6 py-3 text-sm text-red-500">{loadError}</p>}
        {products === null && !loadError && (
          <p className="px-6 py-8 text-center text-sm text-zinc-500">Loading…</p>
        )}
        {products && (
          <table className="w-full border-collapse text-sm">
            <thead className="sticky top-0 bg-zinc-50 dark:bg-zinc-900">
              <tr className="border-b border-black/[.08] text-left text-xs text-zinc-500 dark:border-white/[.145]">
                <th className="w-10 py-2 pl-6">
                  <input
                    type="checkbox"
                    aria-label="Select all on this page"
                    checked={allOnPageSelected}
                    onChange={toggleSelectPage}
                    className="align-middle accent-[var(--brand)]"
                  />
                </th>
                <th className="w-14 px-3 py-2 font-medium">Image</th>
                <th className="w-[14rem] max-w-[14rem] min-w-[12rem] px-3 py-2 font-medium">Product</th>
                <th className="w-20 bg-black/[.015] px-2 py-2 text-right font-medium text-brand dark:bg-white/[.02]">
                  Original Cost
                </th>
                <th className="w-20 bg-black/[.015] px-2 py-2 text-right font-medium text-brand dark:bg-white/[.02]">
                  Total Cost 10%
                </th>
                <th className="w-20 bg-black/[.015] px-2 py-2 text-right font-medium text-foreground/70 dark:bg-white/[.02]">
                  Purchase Cost
                </th>
                <th className="w-20 bg-black/[.015] px-2 py-2 text-right font-medium text-brand dark:bg-white/[.02]">
                  Extra Cost
                </th>
                <th className="w-[6.5rem] border-r border-black/[.08] bg-black/[.015] px-2 py-2 text-right font-medium text-foreground/70 dark:border-white/[.145] dark:bg-white/[.02]">
                  Total
                </th>
                <th className="w-24 px-2 py-2 text-right font-medium text-success">Price</th>
                <th className="w-24 px-2 py-2 text-right font-medium text-success">B2B Price</th>
                <th className="w-28 px-2 py-2 text-right font-medium">MOQ</th>
                <th className="w-20 px-2 py-2 text-right font-medium">Stock</th>
                <th className="w-20 px-2 py-2 text-right font-medium">Add Stock</th>
                <th className="w-32 px-3 py-2 font-medium">Status</th>
                <th className="w-16 px-2 py-2 text-right font-medium">Actions</th>
              </tr>
            </thead>
            <tbody>
              {paged.map(({ product: p, variation: v, key }) => {
                // The POS product linked to this item (size or simple
                // product), if anyone has already sold it or edited it here
                // before -- null means editing will create one on the fly
                // (see patchVariationPrice/Stock and
                // patchSimpleProductPrice/Stock).
                const linked = posByEntryKey.get(posEntryKey(p.id, v ? v.id : "")) ?? null;
                const editId = v ? v.id : p.id;
                const currentPrice = linked?.price ?? (v ? v.price : p.price);
                // The storefront's own stock is the source of truth for
                // "unlimited" (null) -- once it's tracked (non-null), prefer
                // POS's own linked count the same way price does.
                const siteStock = v ? v.stock : p.stock;
                const currentStock = siteStock === null ? null : (linked?.stock_quantity ?? siteStock);
                const priceValue = drafts[editId]?.price ?? String(currentPrice);
                const stockValue =
                  drafts[editId]?.stock ?? (currentStock === null ? "" : String(currentStock));
                const imageUrl = v?.image_url ?? p.image_url;
                // A weight that's only a bare number ("5", "10", "750") has no scale, so it's
                // not shown next to the name.
                const rawWeight = (v?.weight ?? p.weight)?.trim();
                const weight = rawWeight && /^\d+(?:\.\d+)?$/.test(rawWeight) ? undefined : rawWeight;
                // A size's own price/stock is POS's tracked value for it (see
                // patchVariationPrice/Stock) -- separate from, and never
                // written back to, the website's own listing for this size.
                const editTitle = v ? "Updates this size's price/stock on the website too" : undefined;
                const costKey = purchaseCostKey(p.id, v ? v.id : "");
                const savedCosts = purchaseCosts?.[costKey] ?? EMPTY_PURCHASE_COSTS;
                const { purchaseCost, total } = derivePurchaseCost(savedCosts);
                const originalCostValue =
                  costDrafts[costKey]?.original ??
                  (savedCosts.originalCost === null ? "" : String(savedCosts.originalCost));
                const total10Value =
                  costDrafts[costKey]?.total10 ??
                  (savedCosts.totalCost10pct === null ? "" : String(savedCosts.totalCost10pct));
                const extraValue =
                  costDrafts[costKey]?.extra ??
                  (savedCosts.extraMoney === null ? "" : String(savedCosts.extraMoney));
                const totalValue =
                  costDrafts[costKey]?.total ??
                  (savedCosts.totalOverride === null ? "" : String(savedCosts.totalOverride));
                const b2bValue =
                  costDrafts[costKey]?.b2b ?? (savedCosts.b2bPrice === null ? "" : String(savedCosts.b2bPrice));
                const moqValue =
                  costDrafts[costKey]?.moq ?? (savedCosts.moq === null ? "" : String(savedCosts.moq));
                const skuValue = costDrafts[costKey]?.sku ?? savedCosts.sku ?? "";
                return (
                  <tr
                    key={key}
                    className={`border-b border-black/[.06] align-top dark:border-white/[.08] ${
                      selected.has(p.id) ? "bg-brand/5" : ""
                    }`}
                  >
                    <td className="py-2 pl-6">
                      <input
                        type="checkbox"
                        aria-label={`Select ${p.title}`}
                        checked={selected.has(p.id)}
                        onChange={() => toggleSelected(p.id)}
                        className="align-middle accent-[var(--brand)]"
                      />
                    </td>
                    <td className="px-3 py-2">
                      {imageUrl ? (
                        <button
                          type="button"
                          onClick={() => setPreviewImage({ url: imageUrl, title: p.title })}
                          aria-label={`View picture of ${p.title}`}
                          className="block h-10 w-10 shrink-0 overflow-hidden rounded border border-black/[.1] bg-zinc-100 dark:border-white/[.15] dark:bg-zinc-800"
                        >
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img src={imageUrl} alt="" className="h-full w-full object-cover" />
                        </button>
                      ) : (
                        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded border border-black/[.1] bg-zinc-100 text-[9px] text-zinc-400 dark:border-white/[.15] dark:bg-zinc-800">
                          No img
                        </div>
                      )}
                    </td>
                    <td className="w-[14rem] max-w-[14rem] min-w-[12rem] px-3 py-2">
                      {/* Editable name. Keyed by p.id (not editId) so the sibling
                          size-rows of a "variable" product share one draft and
                          rename the parent together. */}
                      <div className="flex min-w-0 items-baseline gap-2">
                      <input
                        type="text"
                        title={p.title}
                        value={drafts[p.id]?.title ?? p.title}
                        disabled={pendingId === p.id}
                        onChange={(e) => setDraft(p.id, "title", e.target.value)}
                        onBlur={(e) => {
                          const title = e.target.value.trim();
                          if (title && title !== p.title) {
                            patch(p.id, { title }, "Name updated");
                          }
                          clearDraft(p.id, "title");
                        }}
                        className="field-sizing-content max-w-full min-w-0 rounded border border-transparent bg-transparent px-1 py-0.5 font-medium hover:border-black/[.15] focus:border-black/40 focus:outline-none disabled:opacity-50 dark:hover:border-white/[.2] dark:focus:border-white/50"
                      />
                      {weight && <span className="shrink-0 text-xs text-zinc-400">{weight}</span>}
                      </div>
                      {/* SKU box, between the English and Khmer names. Saves on blur / Enter. */}
                      <label className="group mt-1 flex w-full min-w-0 items-center gap-1.5 rounded-lg bg-zinc-100 px-2 py-1 ring-1 ring-inset ring-black/[.06] transition focus-within:bg-white focus-within:ring-2 focus-within:ring-[var(--brand)] hover:bg-zinc-200/70 dark:bg-muted dark:ring-border dark:focus-within:bg-zinc-900 dark:hover:bg-muted">
                        <Tag className="size-3 shrink-0 text-brand/60 group-focus-within:text-[var(--brand)]" aria-hidden />
                        <input
                          type="text"
                          maxLength={60}
                          placeholder="SKU"
                          title="SKU"
                          aria-label={`SKU of ${p.title}`}
                          value={skuValue}
                          onChange={(e) =>
                            setCostDrafts((prev) => ({
                              ...prev,
                              [costKey]: { ...prev[costKey], sku: e.target.value },
                            }))
                          }
                          onKeyDown={(e) => {
                            if (e.key === "Enter") e.currentTarget.blur();
                          }}
                          onBlur={() => saveCostField(costKey, p.id, v ? v.id : "", "sku", savedCosts.sku)}
                          className="w-full min-w-0 bg-transparent font-mono text-[11px] font-medium tracking-wide text-foreground/80 outline-none placeholder:font-sans placeholder:font-normal placeholder:text-muted-foreground focus:text-zinc-800 dark:text-zinc-400 dark:focus:text-zinc-100"
                        />
                      </label>
                      {/* The saved translations (Edit button), so it's visible at a glance
                          which products already have them: Khmer name with its scale
                          next to it. */}
                      {(linked?.name_km || linked?.unit_km) && (
                        <div className="mt-0.5 flex flex-wrap items-baseline gap-x-2 px-1">
                          {linked?.name_km && (
                            <span lang="km" className="text-sm">
                              {linked.name_km}
                            </span>
                          )}
                          <span className="text-xs text-zinc-400">
                            {linked?.unit}
                            {linked?.unit_km && (
                              <>
                                {" · "}
                                <span lang="km">{linked.unit_km}</span>
                              </>
                            )}
                          </span>
                        </div>
                      )}
                      {p.taste_notes && (
                        <div className="break-words text-xs text-zinc-400">{p.taste_notes}</div>
                      )}
                      {editRowKey === key && (
                        <div className="mt-2 space-y-2 rounded-lg border border-black/[.1] bg-black/[.02] p-3 dark:border-white/[.15] dark:bg-white/[.03]">
                          <label className="block text-xs text-zinc-500">
                            Name now
                            <input
                              type="text"
                              value={editDraft.title}
                              onChange={(e) => setEditDraft((d) => ({ ...d, title: e.target.value }))}
                              className="mt-0.5 w-full rounded border border-black/[.15] bg-transparent px-2 py-1 text-sm text-foreground dark:border-white/[.2]"
                            />
                          </label>
                          <label className="block text-xs text-zinc-500">
                            Name in Khmer
                            <input
                              type="text"
                              lang="km"
                              placeholder="ឈ្មោះជាភាសាខ្មែរ"
                              value={editDraft.nameKm}
                              onChange={(e) => setEditDraft((d) => ({ ...d, nameKm: e.target.value }))}
                              className="mt-0.5 w-full rounded border border-black/[.15] bg-transparent px-2 py-1 text-sm text-foreground dark:border-white/[.2]"
                            />
                          </label>
                          <label className="block text-xs text-zinc-500">
                            Scale
                            <select
                              value={editDraft.unit}
                              onChange={(e) => setEditDraft((d) => ({ ...d, unit: e.target.value }))}
                              className="mt-0.5 w-full rounded border border-black/[.15] bg-card px-2 py-1 text-sm text-foreground dark:border-white/[.2]"
                            >
                              {[...new Set([...ENGLISH_SCALES, editDraft.unit])].map((u) => (
                                <option key={u} value={u}>
                                  {u}
                                </option>
                              ))}
                            </select>
                          </label>
                          <label className="block text-xs text-zinc-500">
                            Scale in Khmer
                            <select
                              lang="km"
                              value={editDraft.unitKm}
                              onChange={(e) => setEditDraft((d) => ({ ...d, unitKm: e.target.value }))}
                              className="mt-0.5 w-full rounded border border-black/[.15] bg-card px-2 py-1 text-sm text-foreground dark:border-white/[.2]"
                            >
                              <option value="">—</option>
                              {/* A value saved before this list existed stays selectable. */}
                              {[...new Set([...KHMER_SCALES, editDraft.unitKm].filter(Boolean))].map((u) => (
                                <option key={u} value={u}>
                                  {u}
                                </option>
                              ))}
                            </select>
                          </label>
                          <label className="block text-xs text-zinc-500">
                            Weight (grams) — lets Sales offer selling this by gram
                            <input
                              type="number"
                              min={0}
                              step="0.01"
                              placeholder="e.g. 1000 for 1kg"
                              value={editDraft.weightGrams}
                              onChange={(e) => setEditDraft((d) => ({ ...d, weightGrams: e.target.value }))}
                              className="mt-0.5 w-full rounded border border-black/[.15] bg-transparent px-2 py-1 text-sm text-foreground dark:border-white/[.2]"
                            />
                          </label>
                          <div className="block text-xs text-zinc-500">
                            Image
                            <div className="mt-0.5 flex items-center gap-3">
                              <div className="h-14 w-14 shrink-0 overflow-hidden rounded border border-black/[.1] bg-zinc-100 dark:border-white/[.15] dark:bg-zinc-800">
                                {(editImage === "" ? null : (editImage ?? imageUrl)) ? (
                                  // eslint-disable-next-line @next/next/no-img-element
                                  <img
                                    src={(editImage === "" ? null : (editImage ?? imageUrl)) as string}
                                    alt=""
                                    className="h-full w-full object-cover"
                                  />
                                ) : (
                                  <div className="flex h-full w-full items-center justify-center text-[9px] text-zinc-400">
                                    No image
                                  </div>
                                )}
                              </div>
                              <label className="cursor-pointer rounded border border-black/[.15] px-3 py-1.5 text-sm text-foreground dark:border-white/[.2]">
                                {editImageUploading
                                  ? "Uploading…"
                                  : editImage || (editImage === null && imageUrl)
                                    ? "Replace image"
                                    : "Upload image"}
                                <input
                                  type="file"
                                  accept="image/*"
                                  className="hidden"
                                  disabled={editImageUploading}
                                  onChange={(e) => {
                                    const file = e.target.files?.[0] ?? null;
                                    e.target.value = "";
                                    handleEditImagePick(file);
                                  }}
                                />
                              </label>
                            </div>
                            {/* Always shown; greyed out while there is no picture to remove. */}
                            <button
                              type="button"
                              onClick={() => setEditImage("")}
                              disabled={editImageUploading || (editImage === "" ? true : !(editImage ?? imageUrl))}
                              className="mt-1.5 block text-xs font-medium text-red-600 hover:underline disabled:cursor-not-allowed disabled:no-underline disabled:opacity-40 dark:text-red-400"
                            >
                              Remove image
                            </button>
                            {editImage && (
                              <span className="mt-1 block text-[11px] text-zinc-500">
                                New picture -- it replaces the old one when you press Save.
                              </span>
                            )}
                            {editImage === "" && (
                              <span className="mt-1 block text-[11px] text-zinc-500">
                                The picture will be removed when you press Save.
                              </span>
                            )}
                            {editImageError && <span className="mt-1 block text-red-500">{editImageError}</span>}
                          </div>
                          <div className="flex justify-end gap-2">
                            <button
                              type="button"
                              onClick={() => setEditRowKey(null)}
                              disabled={pendingId === p.id}
                              className="rounded-full border border-black/[.15] px-3 py-1 text-xs font-medium hover:bg-black/[.04] disabled:opacity-50 dark:border-white/[.2] dark:hover:bg-white/[.06]"
                            >
                              Cancel
                            </button>
                            <button
                              type="button"
                              onClick={() => saveEdit(p, v, currentPrice)}
                              disabled={pendingId === p.id}
                              className="rounded-full bg-brand px-3 py-1 text-xs font-semibold text-white disabled:opacity-50"
                            >
                              {pendingId === p.id ? "Saving…" : "Save"}
                            </button>
                          </div>
                        </div>
                      )}
                    </td>
                    <td className="bg-black/[.015] px-2 py-2 text-right dark:bg-white/[.02]">
                      <label className="inline-flex w-16 items-center gap-1 rounded-lg bg-brand/[.14] ring-1 ring-inset ring-brand/30 transition hover:bg-brand/[.22] dark:bg-brand/25 dark:ring-brand/40 dark:hover:bg-brand/25 focus-within:bg-white focus-within:ring-2 focus-within:ring-[var(--brand)] dark:focus-within:bg-zinc-900 px-2 py-1 text-sm tabular-nums">
                        <span className="select-none text-brand/70">$</span>
                        <input
                          type="number"
                          min={0}
                          step="0.01"
                          placeholder="—"
                          value={originalCostValue}
                          onChange={(e) =>
                            setCostDrafts((prev) => ({
                              ...prev,
                              [costKey]: { ...prev[costKey], original: e.target.value },
                            }))
                          }
                          onKeyDown={(e) => {
                            if (e.key === "Enter") e.currentTarget.blur();
                          }}
                          onBlur={() =>
                            saveCostField(costKey, p.id, v ? v.id : "", "original", savedCosts.originalCost)
                          }
                          className="w-full min-w-0 bg-transparent text-right outline-none"
                        />
                      </label>
                    </td>
                    <td className="bg-black/[.015] px-2 py-2 text-right dark:bg-white/[.02]">
                      <label className="inline-flex w-16 items-center gap-1 rounded-lg bg-brand/[.14] ring-1 ring-inset ring-brand/30 transition hover:bg-brand/[.22] dark:bg-brand/25 dark:ring-brand/40 dark:hover:bg-brand/25 focus-within:bg-white focus-within:ring-2 focus-within:ring-[var(--brand)] dark:focus-within:bg-zinc-900 px-2 py-1 text-sm tabular-nums">
                        <span className="select-none text-brand/70">$</span>
                        <input
                          type="number"
                          min={0}
                          step="0.01"
                          placeholder="—"
                          value={total10Value}
                          onChange={(e) =>
                            setCostDrafts((prev) => ({
                              ...prev,
                              [costKey]: { ...prev[costKey], total10: e.target.value },
                            }))
                          }
                          onKeyDown={(e) => {
                            if (e.key === "Enter") e.currentTarget.blur();
                          }}
                          onBlur={() =>
                            saveCostField(costKey, p.id, v ? v.id : "", "total10", savedCosts.totalCost10pct)
                          }
                          className="w-full min-w-0 bg-transparent text-right outline-none"
                        />
                      </label>
                    </td>
                    <td className="bg-black/[.015] px-2 py-2 text-right dark:bg-white/[.02]">
                      {/* Derived (average of the two boxes before it), so read-only -- same
                          box as its neighbours. */}
                      <div className="inline-flex min-w-16 items-center justify-between gap-1 rounded-lg bg-zinc-100 px-2 py-1 text-sm tabular-nums text-foreground/70 ring-1 ring-inset ring-black/[.06] dark:bg-muted dark:ring-border">
                        <span className="select-none text-muted-foreground">$</span>
                        <span>{purchaseCost === null ? "—" : purchaseCost.toFixed(2)}</span>
                      </div>
                    </td>
                    <td className="bg-black/[.015] px-2 py-2 text-right dark:bg-white/[.02]">
                      <label className="inline-flex w-16 items-center gap-1 rounded-lg bg-brand/[.14] ring-1 ring-inset ring-brand/30 transition hover:bg-brand/[.22] dark:bg-brand/25 dark:ring-brand/40 dark:hover:bg-brand/25 focus-within:bg-white focus-within:ring-2 focus-within:ring-[var(--brand)] dark:focus-within:bg-zinc-900 px-2 py-1 text-sm tabular-nums">
                        <span className="select-none text-brand/70">$</span>
                        <input
                          type="number"
                          min={0}
                          step="0.01"
                          placeholder="—"
                          value={extraValue}
                          onChange={(e) =>
                            setCostDrafts((prev) => ({
                              ...prev,
                              [costKey]: { ...prev[costKey], extra: e.target.value },
                            }))
                          }
                          onKeyDown={(e) => {
                            if (e.key === "Enter") e.currentTarget.blur();
                          }}
                          onBlur={() =>
                            saveCostField(costKey, p.id, v ? v.id : "", "extra", savedCosts.extraMoney)
                          }
                          className="w-full min-w-0 bg-transparent text-right outline-none"
                        />
                      </label>
                    </td>
                    <td className="border-r border-black/[.08] bg-black/[.015] px-2 py-2 text-right dark:border-white/[.145] dark:bg-white/[.02]">
                      <label
                        title="Manual override -- wins over Purchase Cost + Extra Cost, and works even when Original Cost / Total Cost 10% aren't filled in"
                        className="inline-flex w-[5.5rem] items-center gap-1 rounded-lg bg-zinc-100 ring-1 ring-inset ring-black/[.06] transition hover:bg-zinc-200/70 dark:bg-muted dark:ring-border dark:hover:bg-muted focus-within:bg-white focus-within:ring-2 focus-within:ring-[var(--brand)] dark:focus-within:bg-zinc-900 px-2 py-1 text-sm font-medium tabular-nums"
                      >
                        <span className="select-none text-muted-foreground">$</span>
                        <input
                          type="number"
                          min={0}
                          step="0.01"
                          placeholder={
                            savedCosts.totalOverride !== null
                              ? "—"
                              : (total ?? linked?.cost_price) != null
                                ? (total ?? (linked?.cost_price as number)).toFixed(2)
                                : "—"
                          }
                          value={totalValue}
                          onChange={(e) =>
                            setCostDrafts((prev) => ({
                              ...prev,
                              [costKey]: { ...prev[costKey], total: e.target.value },
                            }))
                          }
                          onKeyDown={(e) => {
                            if (e.key === "Enter") e.currentTarget.blur();
                          }}
                          onBlur={() => saveCostField(costKey, p.id, v ? v.id : "", "total", savedCosts.totalOverride)}
                          className="w-full min-w-0 bg-transparent text-right outline-none"
                        />
                      </label>
                    </td>
                    <td className="px-2 py-2 text-right">
                      <label
                        title={editTitle}
                        className="inline-flex w-20 items-center gap-1 rounded-lg bg-success-bg ring-1 ring-inset ring-success/20 transition hover:bg-success-bg dark:bg-success-bg dark:ring-success/30 dark:hover:bg-success-bg focus-within:bg-white focus-within:ring-2 focus-within:ring-[var(--brand)] dark:focus-within:bg-zinc-900 px-2 py-1 text-sm"
                      >
                        <span className="select-none text-success/70">$</span>
                        <input
                          type="number"
                          min={0}
                          step="0.01"
                          value={priceValue}
                          disabled={pendingId === editId}
                          onChange={(e) => setDraft(editId, "price", e.target.value)}
                          onBlur={(e) => {
                            const price = Number(e.target.value);
                            if (!Number.isNaN(price) && price !== currentPrice) {
                              if (v) patchVariationPrice(p, v, linked, price);
                              else patchSimpleProductPrice(p, linked, price);
                            }
                            clearDraft(editId, "price");
                          }}
                          className="w-full min-w-0 border-0 bg-transparent p-0 text-right tabular-nums outline-none"
                        />
                      </label>
                    </td>
                    <td className="px-2 py-2 text-right">
                      <label className="inline-flex w-20 items-center gap-1 rounded-lg bg-success-bg ring-1 ring-inset ring-success/20 transition hover:bg-success-bg dark:bg-success-bg dark:ring-success/30 dark:hover:bg-success-bg focus-within:bg-white focus-within:ring-2 focus-within:ring-[var(--brand)] dark:focus-within:bg-zinc-900 px-2 py-1 text-sm tabular-nums">
                        <span className="select-none text-success/70">$</span>
                        <input
                          type="number"
                          min={0}
                          step="0.01"
                          placeholder="—"
                          value={b2bValue}
                          onChange={(e) =>
                            setCostDrafts((prev) => ({
                              ...prev,
                              [costKey]: { ...prev[costKey], b2b: e.target.value },
                            }))
                          }
                          onKeyDown={(e) => {
                            if (e.key === "Enter") e.currentTarget.blur();
                          }}
                          onBlur={() => saveCostField(costKey, p.id, v ? v.id : "", "b2b", savedCosts.b2bPrice)}
                          className="w-full min-w-0 bg-transparent text-right outline-none"
                        />
                      </label>
                    </td>
                    <td className="px-2 py-2 text-right">
                      <input
                        type="text"
                        maxLength={60}
                        placeholder="—"
                        title="Minimum order quantity -- a number or words (e.g. 12, 1 carton)"
                        value={moqValue}
                        onChange={(e) =>
                          setCostDrafts((prev) => ({
                            ...prev,
                            [costKey]: { ...prev[costKey], moq: e.target.value },
                          }))
                        }
                        onKeyDown={(e) => {
                          if (e.key === "Enter") e.currentTarget.blur();
                        }}
                        onBlur={() => saveCostField(costKey, p.id, v ? v.id : "", "moq", savedCosts.moq)}
                        className="rounded border border-black/[.15] bg-transparent focus:border-black/40 dark:border-white/[.2] dark:focus:border-white/50 w-24 px-2 py-1 text-right text-sm focus:outline-none"
                      />
                    </td>
                    <td className="px-2 py-2 text-right">
                      <input
                        type="number"
                        min={0}
                        placeholder="—"
                        title={editTitle ?? "Blank = unlimited stock"}
                        value={stockValue}
                        disabled={pendingId === editId}
                        onChange={(e) => setDraft(editId, "stock", e.target.value)}
                        onBlur={(e) => {
                          const raw = e.target.value.trim();
                          const stock = raw === "" ? null : Number(raw);
                          if ((stock === null || !Number.isNaN(stock)) && stock !== currentStock) {
                            if (v) patchVariationStock(p, v, linked, stock);
                            else patchSimpleProductStock(p, linked, stock);
                          }
                          clearDraft(editId, "stock");
                        }}
                        className="rounded border border-black/[.15] bg-transparent focus:border-black/40 dark:border-white/[.2] dark:focus:border-white/50 w-16 px-2 py-1 text-right text-sm tabular-nums focus:outline-none"
                      />
                    </td>
                    <td className="px-2 py-2 text-right">
                      <input
                        type="number"
                        title={
                          currentStock === null
                            ? "Unlimited stock -- adding starts tracking it from 0"
                            : "Adds to the current stock on save -- e.g. a delivery of 2 on top of 5 becomes 7"
                        }
                        placeholder="0"
                        value={addStockDrafts[editId] ?? ""}
                        disabled={pendingId === editId}
                        onChange={(e) =>
                          setAddStockDrafts((prev) => ({ ...prev, [editId]: e.target.value }))
                        }
                        onKeyDown={(e) => {
                          if (e.key === "Enter") e.currentTarget.blur();
                        }}
                        onBlur={() => applyAddStock(editId, p, v, linked, currentStock)}
                        className="rounded border border-black/[.15] bg-transparent focus:border-black/40 dark:border-white/[.2] dark:focus:border-white/50 w-16 px-2 py-1 text-right text-sm tabular-nums focus:outline-none"
                      />
                    </td>
                    <td className="px-3 py-2">
                      {/* Colored pill; click toggles Published <-> Draft. */}
                      <button
                        type="button"
                        disabled={pendingId === p.id}
                        onClick={() => {
                          const status: WebsiteProductWrite["status"] =
                            p.status === "published" ? "draft" : "published";
                          patch(
                            p.id,
                            { status },
                            `Status set to ${status === "published" ? "Published" : "Draft"}`
                          );
                        }}
                        title="Click to toggle Published / Draft"
                        className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold transition-colors disabled:opacity-50 ${
                          p.status === "published"
                            ? "bg-emerald-500/10 text-emerald-600 hover:bg-emerald-500/20 dark:text-emerald-400"
                            : "bg-zinc-500/10 text-zinc-500 hover:bg-zinc-500/20 dark:text-zinc-400"
                        }`}
                      >
                        <span
                          className={`size-1.5 rounded-full ${
                            p.status === "published" ? "bg-emerald-500" : "bg-zinc-400"
                          }`}
                        />
                        {p.status === "published" ? "Published" : "Draft"}
                      </button>
                    </td>
                    <td className="px-3 py-2 text-right whitespace-nowrap">
                      <button
                        type="button"
                        onClick={() => (editRowKey === key ? setEditRowKey(null) : openEdit(key, p, linked))}
                        title="Edit name, Khmer name and scale"
                        aria-label="Edit"
                        aria-expanded={editRowKey === key}
                        className="mr-0.5 inline-flex size-7 items-center justify-center rounded-md text-zinc-400 transition-colors hover:bg-black/[.05] hover:text-foreground dark:hover:bg-white/[.08]"
                      >
                        <Pencil className="size-4" />
                      </button>
                      {moveTargets.length > 0 && (
                        <button
                          type="button"
                          onClick={() => setMoveTarget({ p, to: moveTargets[0].id })}
                          title="Move to another business"
                          aria-label="Move to another business"
                          className="mr-0.5 inline-flex size-7 items-center justify-center rounded-md text-zinc-400 transition-colors hover:bg-black/[.05] hover:text-foreground dark:hover:bg-white/[.08]"
                        >
                          <ArrowRightLeft className="size-4" />
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={pendingId === editId || pendingId === p.id}
                        onClick={() => remove(p, v)}
                        title="Delete product"
                        aria-label="Delete product"
                        className="inline-flex size-7 items-center justify-center rounded-md text-zinc-400 transition-colors hover:bg-red-50 hover:text-red-600 disabled:opacity-40 dark:hover:bg-red-950 dark:hover:text-red-400"
                      >
                        {pendingId === editId || pendingId === p.id ? (
                          "…"
                        ) : (
                          <Trash2 className="size-4" />
                        )}
                      </button>
                    </td>
                  </tr>
                );
              })}
              {filtered.length === 0 && !showAddonMatches && !showPosOnlyMatches && (
                <tr>
                  <td colSpan={15}className="px-6 py-8 text-center text-sm text-zinc-500">
                    {q ? "No products match your search." : "No website products yet."}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        )}
        {showAddonMatches && (
          <div className="border-t border-black/[.08] dark:border-white/[.145]">
            <WebsiteAddonsTable
            catalogId={catalogId}
            addons={filteredAddons}
            purchaseCosts={purchaseCosts}
            fallbackCosts={addonFallbackCosts}
            linkedDetails={addonLinkedDetails}
            onPreviewImage={setPreviewImage}
          />
          </div>
        )}
        {showPosOnlyMatches && (
          <div className="space-y-2 border-t border-black/[.08] px-3 py-3 sm:px-6 dark:border-white/[.145]">
            <p className="text-xs text-muted-foreground">POS only</p>
            <PosOnlyProductsTable
              brandId={brandId}
              products={filteredPosOnly}
              purchaseCosts={purchaseCosts}
              imageChoices={imageChoices}
              stockChoices={stockChoices}
              catalogId={catalogId}
            />
          </div>
        )}
        </>
        )}
      </div>

      {categoryFilter !== ADDONS_FILTER_ID && categoryFilter !== POS_ONLY_FILTER_ID && products && filtered.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-black/[.08] px-3 py-3 text-sm sm:px-6 dark:border-white/[.145]">
          <label className="flex items-center gap-2 text-xs text-zinc-500">
            Items per page
            <select
              value={pageSize}
              onChange={(e) => setPageSize(Number(e.target.value))}
              className="rounded border border-black/[.15] bg-card px-2 py-1 text-xs text-foreground dark:border-white/[.2]"
            >
              {PAGE_SIZE_OPTIONS.map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
          <div className="flex items-center gap-2">
            <button
              onClick={() => setPage(currentPage - 1)}
              disabled={currentPage <= 1}
              className="flex items-center gap-1 rounded border border-black/[.15] px-2.5 py-1 text-xs disabled:opacity-30 dark:border-white/[.2]"
            >
              <ChevronLeft className="size-3.5" />
              Prev
            </button>
            <span className="tabular-nums text-zinc-500">
              Page {currentPage} of {pageCount}
            </span>
            <button
              onClick={() => setPage(currentPage + 1)}
              disabled={currentPage >= pageCount}
              className="flex items-center gap-1 rounded border border-black/[.15] px-2.5 py-1 text-xs disabled:opacity-30 dark:border-white/[.2]"
            >
              Next
              <ChevronRight className="size-3.5" />
            </button>
          </div>
        </div>
      )}

      {toast && (
        <div className="fixed inset-x-0 bottom-4 z-50 flex justify-center px-4 sm:inset-x-auto sm:right-4 sm:justify-end">
          <div
            key={toast.id}
            role="status"
            aria-live="polite"
            onClick={() => setToast(null)}
            className="animate-toast-in flex w-full max-w-sm cursor-pointer items-start gap-3 rounded-xl border border-border bg-card px-4 py-3 shadow-lg shadow-black/[.08] dark:shadow-black/40"
          >
            <span
              className={`mt-px flex size-5 shrink-0 items-center justify-center rounded-full ${
                toast.kind === "err"
                  ? "bg-red-100 text-red-600 dark:bg-red-950 dark:text-red-400"
                  : "bg-success-bg text-success"
              }`}
            >
              {toast.kind === "err" ? (
                <TriangleAlert className="size-3" />
              ) : (
                <Check className="size-3.5" strokeWidth={3} />
              )}
            </span>
            <p className="text-sm leading-snug font-medium text-foreground">{toast.text}</p>
          </div>
        </div>
      )}

      {moveTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
          onClick={() => {
            if (!moving) setMoveTarget(null);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Move to another business"
            className="w-full max-w-sm rounded-2xl border border-border bg-card p-6 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h2 className="text-base font-semibold text-foreground">Move to another business</h2>
            <p className="mt-1.5 text-sm text-muted-foreground">
              Moves “{moveTarget.p.title}”
              {(moveTarget.p.variations?.length ?? 0) > 0 ? ` with all ${moveTarget.p.variations?.length} sizes` : ""} to
              the other business&apos;s website. Its price, stock, photos, costs and Cost Control sets go with it, and it
              is removed from this website. Past sales will count under the new business.
            </p>
            <label className="mt-4 block text-xs font-medium text-muted-foreground">
              Move to
              <select
                value={moveTarget.to}
                disabled={moving}
                onChange={(e) => setMoveTarget({ ...moveTarget, to: e.target.value as WebsiteCatalogId })}
                className="mt-1 w-full rounded-lg border border-border bg-card px-3 py-2 text-sm text-foreground"
              >
                {moveTargets.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.label}
                  </option>
                ))}
              </select>
            </label>
            <div className="mt-6 flex justify-center gap-2">
              <button
                type="button"
                disabled={moving}
                onClick={() => setMoveTarget(null)}
                className="flex-1 rounded-full border border-border px-4 py-2 text-sm font-medium transition-colors hover:bg-muted disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={moving}
                onClick={confirmMove}
                className="flex-1 rounded-full bg-brand px-4 py-2 text-sm font-medium text-white transition-colors hover:opacity-90 disabled:opacity-50"
              >
                {moving ? "Moving…" : "Move"}
              </button>
            </div>
          </div>
        </div>
      )}

      {confirmTarget &&
        (() => {
          const plan = deletePlan(confirmTarget.p, confirmTarget.v);
          const busy = pendingId === plan.pendingId;
          return (
            <div
              className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
              onClick={() => {
                if (!busy) setConfirmTarget(null);
              }}
            >
              <div
                role="alertdialog"
                aria-modal="true"
                aria-label={plan.title}
                className="w-full max-w-sm rounded-2xl border border-border bg-card p-6 text-center shadow-2xl"
                onClick={(e) => e.stopPropagation()}
              >
                <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-red-100 text-red-600 dark:bg-red-950 dark:text-red-400">
                  <TriangleAlert className="h-6 w-6" />
                </div>
                <h2 className="mt-4 text-base font-semibold text-foreground">{plan.title}</h2>
                <p className="mt-1.5 text-sm text-muted-foreground">{plan.body}</p>
                <div className="mt-6 flex justify-center gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setConfirmTarget(null)}
                    className="flex-1 rounded-full border border-border px-4 py-2 text-sm font-medium transition-colors hover:bg-muted disabled:opacity-50"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={confirmRemove}
                    className="flex-1 rounded-full bg-red-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-red-700 disabled:opacity-50"
                  >
                    {busy ? "Deleting…" : "Delete"}
                  </button>
                </div>
              </div>
            </div>
          );
        })()}

      {confirmBulkDelete && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
          onClick={() => {
            if (!bulkBusy) setConfirmBulkDelete(false);
          }}
        >
          <div
            role="alertdialog"
            aria-modal="true"
            aria-label="Delete selected products"
            className="w-full max-w-sm rounded-2xl border border-border bg-card p-6 text-center shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-red-100 text-red-600 dark:bg-red-950 dark:text-red-400">
              <TriangleAlert className="h-6 w-6" />
            </div>
            <h2 className="mt-4 text-base font-semibold text-foreground">
              Delete {selected.size} product{selected.size === 1 ? "" : "s"}?
            </h2>
            <p className="mt-1.5 text-sm text-muted-foreground">
              This removes them from the website for good. This can&apos;t be undone.
            </p>
            <div className="mt-6 flex justify-center gap-2">
              <button
                type="button"
                disabled={bulkBusy}
                onClick={() => setConfirmBulkDelete(false)}
                className="flex-1 rounded-full border border-border px-4 py-2 text-sm font-medium transition-colors hover:bg-muted disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={bulkBusy}
                onClick={bulkDelete}
                className="flex-1 rounded-full bg-red-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-red-700 disabled:opacity-50"
              >
                {bulkBusy ? "Deleting…" : "Delete all"}
              </button>
            </div>
          </div>
        </div>
      )}

      {previewImage && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
          onClick={() => setPreviewImage(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={previewImage.title}
            className="relative max-h-[85vh] max-w-[85vw]"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              onClick={() => setPreviewImage(null)}
              aria-label="Close"
              className="absolute -top-3 -right-3 flex h-8 w-8 items-center justify-center rounded-full bg-white text-black shadow-lg hover:bg-zinc-100"
            >
              <X className="h-4 w-4" />
            </button>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={previewImage.url}
              alt={previewImage.title}
              className="max-h-[85vh] max-w-[85vw] rounded-lg object-contain shadow-2xl"
            />
            <p className="mt-2 text-center text-sm font-medium text-white">{previewImage.title}</p>
          </div>
        </div>
      )}
    </div>
  );
}
