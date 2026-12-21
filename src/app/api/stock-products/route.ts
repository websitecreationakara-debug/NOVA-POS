import { NextRequest, NextResponse } from "next/server";
import { getCatalogForBrandSlug } from "@/lib/supabase/queries";
import { catalogForBrandSlug } from "@/lib/websiteProducts/catalogs";
import { listWebsiteCategories, listWebsiteProducts } from "@/lib/websiteProducts/client";
import {
  derivePurchaseCost,
  EMPTY_PURCHASE_COSTS,
  getWebsitePurchaseCosts,
  purchaseCostKey,
  type PurchaseCostFields,
} from "@/lib/websiteProducts/purchaseCosts";
import type { ProductSiteLink } from "@/types/database";

const VALID_SITES: ProductSiteLink["site"][] = ["bosba-premium-foods", "bosba-drink-snack", "sora-sake"];

// Read-only list of the products in Stock's website products table (one row per
// simple product, or per size of a variable product), with the same price / stock
// the table shows. Accepts STOCK_SYNC_SECRET (other /api sync routes) or the
// dedicated CHATBOT_API_KEY (MetaTelegramBot) -- kept separate so revoking the
// chatbot's access never touches the storefront sync flows.
//
//   GET /api/stock-products                                  all 3 businesses
//   GET /api/stock-products?site=all                         same
//   GET /api/stock-products?site=bosba-premium-foods         one business
//   add &include=costs to get the cost columns too
//   add &q=<text> to filter by title/description/tasteNotes (chatbot catalog search)
//   add &source=pos to skip the live storefront call entirely and read only
//   POS's own synced data -- no description/tasteNotes/b2bPrice/moq in this
//   mode, but immune to the storefront's Cloudflare Bot Fight Mode (which
//   has intermittently blocked the live merge below; see sora-proxy's
//   README). Used by the MetaTelegramBot chatbot.
//
// Costs are staff-only purchasing data, so they are left out unless asked for.
export async function GET(request: NextRequest) {
  const accepted = [process.env.STOCK_SYNC_SECRET, process.env.CHATBOT_API_KEY].filter(
    (t): t is string => typeof t === "string" && t.length > 0
  );
  const presented = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
  if (accepted.length === 0 || !presented || !accepted.includes(presented)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const siteParam = request.nextUrl.searchParams.get("site");
  const includeCosts = request.nextUrl.searchParams.get("include") === "costs";
  const posOnly = request.nextUrl.searchParams.get("source") === "pos";
  // A chatbot's q is a full customer message ("do you have yuzu sake?"), not a
  // keyword -- matching it as one literal substring almost never hits a title.
  // Tokenize and match on any significant word instead.
  const QUERY_STOPWORDS = new Set([
    "do", "does", "did", "you", "your", "have", "has", "had", "is", "are", "was", "were",
    "the", "a", "an", "to", "of", "for", "in", "on", "at", "with", "and", "or", "i", "we",
    "want", "need", "can", "could", "please", "me", "my", "any", "some", "get", "give",
  ]);
  const q = request.nextUrl.searchParams.get("q")?.trim().toLowerCase() || null;
  const qTokens = q
    ? q
        .split(/[^a-z0-9]+/)
        .filter((t) => t.length > 1 && !QUERY_STOPWORDS.has(t))
    : [];
  const matchesQuery = (p: { title: string; description: string | null; tasteNotes: string | null }) => {
    if (!q || qTokens.length === 0) return true;
    const haystack = `${p.title} ${p.description ?? ""} ${p.tasteNotes ?? ""}`.toLowerCase();
    return qTokens.some((t) => haystack.includes(t));
  };

  // One business: same shape as before.
  if (siteParam && siteParam !== "all") {
    const site = siteParam as ProductSiteLink["site"];
    if (!VALID_SITES.includes(site)) {
      return NextResponse.json({ error: `site must be "all" or one of: ${VALID_SITES.join(", ")}` }, { status: 400 });
    }
    if (!catalogForBrandSlug(site)) {
      return NextResponse.json({ error: "This site's catalog isn't connected" }, { status: 404 });
    }
    try {
      const [allProducts, categories] = await Promise.all([
        loadSiteProducts(site, includeCosts, posOnly),
        loadSiteCategories(site),
      ]);
      const products = allProducts.filter(matchesQuery);
      return NextResponse.json({ site, count: products.length, categories, products });
    } catch (e) {
      return NextResponse.json({ error: e instanceof Error ? e.message : "Failed to load products" }, { status: 500 });
    }
  }

  // All businesses. One that is down or not connected is reported under `errors`
  // instead of failing the other two.
  type SiteProducts = Awaited<ReturnType<typeof loadSiteProducts>>;
  type SiteCategories = Awaited<ReturnType<typeof loadSiteCategories>>;
  const results = await Promise.all(
    VALID_SITES.map(async (site): Promise<{ site: string; products?: SiteProducts; categories?: SiteCategories; error?: string }> => {
      if (!catalogForBrandSlug(site)) return { site, error: "catalog isn't connected" };
      try {
        const [allProducts, categories] = await Promise.all([
          loadSiteProducts(site, includeCosts, posOnly),
          loadSiteCategories(site),
        ]);
        const products = allProducts.filter(matchesQuery);
        return { site, products, categories };
      } catch (e) {
        return { site, error: e instanceof Error ? e.message : "Failed to load products" };
      }
    })
  );

  const sites: Record<string, { count: number; categories: SiteCategories; products: SiteProducts }> = {};
  const errors: Record<string, string> = {};
  for (const r of results) {
    if (r.products) sites[r.site] = { count: r.products.length, categories: r.categories ?? [], products: r.products };
    else errors[r.site] = r.error ?? "Failed to load products";
  }
  const count = Object.values(sites).reduce((n, s) => n + s.count, 0);
  return NextResponse.json({ count, sites, ...(Object.keys(errors).length > 0 ? { errors } : {}) });
}

// The business's categories, the same list Stock's category chips use: the
// storefront's live list (with parent/child links) when its categories endpoint
// is set up, else the hand-maintained labels in catalogs.ts (flat, no parents).
// Never fails the whole request -- worst case the list is empty.
async function loadSiteCategories(site: ProductSiteLink["site"]) {
  const catalog = catalogForBrandSlug(site);
  if (!catalog) return [];
  try {
    const live = await listWebsiteCategories(catalog.id);
    if (live.length > 0) return live.map((c) => ({ id: c.id, name: c.name, parentId: c.parent_id }));
  } catch {
    // fall through to the hardcoded labels
  }
  return (catalog.categories ?? []).map((c) => ({ id: c.id, name: c.label, parentId: null as string | null }));
}

type SiteProductRow = {
  id: string;
  variationId: string | null;
  title: string;
  categoryId: string | null;
  titleKm: string | null;
  description: string | null;
  tasteNotes: string | null;
  weight: string | null;
  unit: string | null;
  imageUrl: string | null;
  status: string;
  price: number;
  b2bPrice: number | null;
  moq: string | null;
  sku: string | null;
  stock: number | null;
  originalCost?: number | null;
  totalCost10pct?: number | null;
  purchaseCost?: number | null;
  extraCost?: number | null;
  total?: number | null;
};

async function loadSiteProducts(
  site: ProductSiteLink["site"],
  includeCosts: boolean,
  posOnly: boolean
): Promise<SiteProductRow[]> {
  const catalog = catalogForBrandSlug(site);
  if (!catalog) throw new Error("catalog isn't connected");

  if (posOnly) {
    const { products: posProducts } = await getCatalogForBrandSlug(site);
    return posProducts.map(
      (p): SiteProductRow => ({
        id: p.id,
        variationId: null,
        title: p.name,
        categoryId: p.category_id,
        titleKm: p.name_km,
        description: null,
        tasteNotes: null,
        weight: p.weight_grams != null ? `${p.weight_grams}g` : null,
        unit: p.unit,
        imageUrl: p.image_url,
        status: p.is_active ? "published" : "draft",
        price: p.price,
        b2bPrice: null,
        moq: null,
        sku: p.sku,
        stock: p.stock_quantity,
        ...(includeCosts
          ? { originalCost: null, totalCost10pct: null, purchaseCost: null, extraCost: null, total: null }
          : {}),
      })
    );
  }

  const [websiteProducts, { products: posProducts }, purchaseCosts] = await Promise.all([
    listWebsiteProducts(catalog.id),
    getCatalogForBrandSlug(site),
    getWebsitePurchaseCosts(site).catch(() => ({}) as Record<string, PurchaseCostFields>),
  ]);

  const posByKey = new Map<string, (typeof posProducts)[number]>();
  for (const p of posProducts) {
    if (p.site_link) posByKey.set(purchaseCostKey(p.site_link.site_product_id, p.site_link.variation_id), p);
  }

  return websiteProducts.flatMap((p) => {
    // Same rule as Stock's table (toEntries in WebsiteProductsPanel.tsx): sizes only count for a
    // "variable"/"variant" product. A product that was switched to a simple one can still carry
    // old sizes; Stock shows it as one row and saves its B2B price / MOQ under the product alone,
    // so reading them per size here would return stale values.
    const isVariable = p.type === "variable" || p.type === "variant";
    const sizes = isVariable && p.variations && p.variations.length > 0 ? p.variations : [null];
    return sizes.map((v): SiteProductRow => {
      const key = purchaseCostKey(p.id, v ? v.id : "");
      const linked = posByKey.get(key) ?? null;
      const saved = purchaseCosts[key] ?? EMPTY_PURCHASE_COSTS;
      const siteStock = v ? v.stock : p.stock;
      const { purchaseCost, total } = derivePurchaseCost(saved);
      return {
        id: p.id,
        variationId: v ? v.id : null,
        title: p.title,
        categoryId: p.category_id ?? null,
        titleKm: linked?.name_km ?? null,
        // Storefront text, same for every size of a variable product.
        description: p.description ?? null,
        tasteNotes: p.taste_notes ?? null,
        weight: v?.weight ?? p.weight,
        unit: linked?.unit ?? null,
        imageUrl: v?.image_url ?? p.image_url,
        status: p.status,
        price: linked?.price ?? (v ? v.price : p.price),
        b2bPrice: saved.b2bPrice,
        moq: saved.moq,
        sku: saved.sku,
        // null = unlimited, same as the table's blank Stock box.
        stock: siteStock === null ? null : (linked?.stock_quantity ?? siteStock),
        ...(includeCosts
          ? {
              originalCost: saved.originalCost,
              totalCost10pct: saved.totalCost10pct,
              purchaseCost,
              extraCost: saved.extraMoney,
              total,
            }
          : {}),
      };
    });
  });
}
