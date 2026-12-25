import {
  DEFAULT_BRAND_SLUG,
  getBrands,
  getCatalogForBrand,
  getCatalogForBrandSlug,
  getInvoice,
} from "@/lib/supabase/queries";
import { catalogForBrandSlug } from "@/lib/websiteProducts/catalogs";
import {
  ADDON_CATEGORY_ID,
  listSellableWebsiteProducts,
  listWebsiteCategories,
} from "@/lib/websiteProducts/client";
import type { WebsiteCatalogId, WebsiteProduct } from "@/lib/websiteProducts/types";
import { listPosOnlyAsWebsiteProducts } from "@/lib/posOnlyProducts";
import { POS_ONLY_CATEGORY_ID } from "@/lib/posOnlyEntry";
import SalesClient, { type EditOrderSeed } from "./SalesClient";
import { getSessionUser } from "@/lib/supabase/auth-server";
import { accessForRole, levelForPage } from "@/lib/roleAccess";
import { getRolePermissions } from "@/lib/rolePermissions";

export type SalesWebsiteCatalog = {
  id: WebsiteCatalogId;
  label: string;
  products: WebsiteProduct[] | null;
  error: string | null;
  // Category filter chips for this storefront (see CATALOGS in
  // lib/websiteProducts/catalogs).
  categories: { id: string; label: string }[];
};

// What the page knows at once (static config); the products and live category
// list stream in after, see websiteCatalogPromise.
export type SalesWebsiteMeta = { id: WebsiteCatalogId; label: string };

export default async function SalesPage({
  searchParams,
}: {
  searchParams: Promise<{ brand?: string; q?: string; editOrder?: string }>;
}) {
  const { brand: brandIdParam, q, editOrder: editOrderId } = await searchParams;

  // "Add product" on an existing order lands here with ?editOrder=<id>: load
  // that order so the checkout can open with its cart, customer and totals
  // already filled in, and charge back an update instead of a new sale.
  const editInvoice = editOrderId ? await getInvoice(editOrderId) : null;
  // When editing, the order's own brand is the starting catalog; ?brand= lets
  // staff browse another business's catalog to add its products.
  const effectiveBrandId = brandIdParam ?? editInvoice?.order.brand_id;

  // Start the (expensive, catalogs run into the hundreds of products) catalog
  // fetch immediately instead of waiting for getBrands() to resolve first --
  // that serial wait was doubling the round trip on every navigation. If
  // ?brand= is set (switching brands), fetch straight by id; otherwise (e.g.
  // clicking Sales/Stock in the sidebar, which carries no ?brand=) fetch by
  // the known default brand's slug so it doesn't need getBrands() to resolve
  // an id first. Either way, only falls back to a second fetch below if the
  // guess turns out to be wrong/stale.
  //
  // The brand's storefront catalog, pulled live from its own products API (same
  // source the Stock > Website tab uses). Failures here never block the sale
  // screen -- they surface inside the grid. Add-ons (if this storefront has that
  // endpoint configured) ride along as their own sellable entries under a
  // synthetic "Addon" chip -- a failure fetching those alone never blocks
  // regular products, it just means no add-ons show up this load. It is NOT
  // awaited here: the page streams it in (see SalesClient) so the rest of the
  // screen doesn't wait on the live storefront.
  const loadWebsiteCatalog = (
    catalog: ReturnType<typeof catalogForBrandSlug>
  ): Promise<SalesWebsiteCatalog | null> => {
    // Same "prefer the storefront's own live category list, fall back to the
    // hand-maintained one in catalogs.ts" rule Stock's Website tab already
    // uses (see WebsiteProductsPanel's categoryOptions) -- without this, Sales
    // was stuck on the old hardcoded list even after categories were
    // added/renamed/removed on the live site.
    const liveCategoriesPromise = catalog ? listWebsiteCategories(catalog.id).catch(() => []) : Promise.resolve([]);
    return catalog
      ? Promise.all([
          listSellableWebsiteProducts(catalog.id),
          liveCategoriesPromise,
          listPosOnlyAsWebsiteProducts(catalog.brandSlug),
        ])
          .then(([{ products: siteProducts, addonCount }, liveCategories, posOnly]) => {
            // Categories hidden on the storefront aren't sold here either.
            const hidden = new Set(liveCategories.filter((c) => c.hidden).map((c) => c.id));
            const shown = siteProducts.filter((p) => !p.category_id || !hidden.has(p.category_id));
            // Products sold only at the POS ride along as their own "POS only" chip.
            const products = [...shown, ...posOnly];
            const baseCategories =
              liveCategories.length > 0
                ? liveCategories.filter((c) => !c.hidden).map((c) => ({ id: c.id, label: c.name }))
                : (catalog.categories ?? []);
            return {
              id: catalog.id,
              label: catalog.label,
              products,
              error: null,
              categories: [
                ...baseCategories,
                ...(addonCount > 0 ? [{ id: ADDON_CATEGORY_ID, label: "Addon" }] : []),
                ...(posOnly.length > 0 ? [{ id: POS_ONLY_CATEGORY_ID, label: "POS only" }] : []),
              ],
            };
          })
          .catch((e) => ({
            id: catalog.id,
            label: catalog.label,
            products: null,
            error: e instanceof Error ? e.message : "Failed to load",
            categories: catalog.categories ?? [],
          }))
      : Promise.resolve(null);
  };
  // The usual visit (sidebar link, no ?brand=) sells from the default brand: start its
  // storefront fetch now, alongside getBrands(), instead of after it.
  const earlyWebsiteCatalog = !effectiveBrandId
    ? loadWebsiteCatalog(catalogForBrandSlug(DEFAULT_BRAND_SLUG))
    : null;
  const brandsPromise = getBrands();
  const optimisticCatalogPromise = effectiveBrandId
    ? getCatalogForBrand(effectiveBrandId)
    : getCatalogForBrandSlug(DEFAULT_BRAND_SLUG);

  const brands = await brandsPromise;

  if (brands.length === 0) {
    return (
      <main className="p-8">
        <h1 className="text-2xl font-semibold">Sales</h1>
        <p className="mt-2 text-zinc-500">No brands configured yet.</p>
      </main>
    );
  }

  const currentBrand = effectiveBrandId
    ? (brands.find((b) => b.id === effectiveBrandId) ?? brands[0])
    : (brands.find((b) => b.slug === DEFAULT_BRAND_SLUG) ?? brands[0]);
  const optimisticIsValid = effectiveBrandId
    ? currentBrand.id === effectiveBrandId
    : currentBrand.slug === DEFAULT_BRAND_SLUG;

  const catalog = catalogForBrandSlug(currentBrand.slug);
  // Reuse the early start when the guess (default brand, no ?brand=) was right.
  const websiteCatalogPromise =
    earlyWebsiteCatalog && !effectiveBrandId && currentBrand.slug === DEFAULT_BRAND_SLUG
      ? earlyWebsiteCatalog
      : loadWebsiteCatalog(catalog);

  const { categories, products: allProducts } = optimisticIsValid
    ? await optimisticCatalogPromise
    : await getCatalogForBrand(currentBrand.id);
  // Ingredients (recipe components/packaging) are managed in Stock but
  // aren't sold on their own -- keep them out of the checkout grid.
  const products = allProducts.filter((p) => !p.is_ingredient);

  const editOrder: EditOrderSeed | null = editInvoice
    ? {
        orderId: editInvoice.order.id,
        invoiceNumber: editInvoice.invoiceNumber,
        brandId: editInvoice.order.brand_id,
        customerId: editInvoice.order.customer_id,
        customerName: editInvoice.order.customer_name ?? "",
        customerPhone: editInvoice.order.customer_phone ?? "",
        customerAddress: editInvoice.customerAddress ?? "",
        discount: editInvoice.order.discount,
        deliveryFee: editInvoice.order.delivery_fee,
        paymentMethod: editInvoice.order.payment_method,
        // Raw ISO -- SalesClient converts to a local datetime-local value so
        // the timezone maths happens in the browser, not on the server.
        deliveryAt: editInvoice.order.delivery_at ?? "",
        note: editInvoice.order.note ?? "",
        orderSource: editInvoice.order.order_source ?? "in_store",
        lines: editInvoice.items.map((i) => ({
          productId: i.productId,
          name: i.name,
          unitPrice: i.unitPrice,
          quantity: i.quantity,
          sizeLabel: i.sizeLabel,
          nameKm: i.nameKm,
          unit: i.unit,
          unitKm: i.unitKm,
          weightLabel: i.weightLabel,
        })),
      }
    : null;

  const [sessionUser, perms] = await Promise.all([getSessionUser(), getRolePermissions()]);

  return (
    <SalesClient
      key={`${q ?? ""}:${editOrderId ?? ""}`}
      brands={brands}
      currentBrand={currentBrand}
      categories={categories}
      products={products}
      websiteCatalog={catalog ? { id: catalog.id, label: catalog.label } : null}
      websiteCatalogPromise={websiteCatalogPromise}
      initialSearch={q ?? ""}
      editOrder={editOrder}
      readOnly={
        !sessionUser ||
        levelForPage(sessionUser.role, accessForRole(perms, sessionUser.role), "sales") !== "edit"
      }
    />
  );
}
