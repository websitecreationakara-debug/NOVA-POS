import type { PaymentMethod } from "@/lib/paymentMethods";
import type { OrderSource } from "@/lib/orderSource";

export type Json = string | number | boolean | null | { [key: string]: Json | undefined } | Json[];

export type StaffRole = "admin" | "sales" | "stock" | "accountance" | "marketing";

// Job-title labels shown in the UI. The stored role values above are unchanged
// (access checks, middleware, and existing accounts all key off them) -- this
// is display only.
export const STAFF_ROLE_LABELS: Record<StaffRole, string> = {
  admin: "Administration",
  sales: "Sale Customer Support",
  stock: "Stock Operation",
  accountance: "Cooperate Admin",
  marketing: "Marketing Promotion",
};

export function staffRoleLabel(role: string): string {
  return (STAFF_ROLE_LABELS as Record<string, string>)[role] ?? role;
}
// Re-exported for compatibility with existing importers -- the canonical
// definition (plus labels/checkout list) lives in @/lib/paymentMethods.
export type { PaymentMethod } from "@/lib/paymentMethods";
export type { OrderSource } from "@/lib/orderSource";
export type OrderStatus = "open" | "paid" | "voided";
export type FulfillmentStatus =
  | "pre_order"
  | "new_order"
  | "processing"
  | "delivered"
  | "cancelled"
  | "complete";
export type DiscountType = "percent" | "fixed";

export type Brand = {
  id: string;
  slug: string;
  name: string;
  logo_url: string | null;
  created_at: string;
};

// Admin-set page access per role (migration 0113); see lib/roleAccess.ts.
export type RolePermissionRow = {
  role: Exclude<StaffRole, "admin">;
  // A page key, e.g. "sales" or "marketing.product-insight" (PageKey in lib/roleAccess.ts).
  section: string;
  level: "none" | "read" | "edit";
  updated_at: string;
};

export type Profile = {
  id: string;
  full_name: string;
  role: StaffRole;
  // Staff photo (migration 0077). Optional so code written before it still compiles.
  avatar_url?: string | null;
  created_at: string;
};

export type Category = {
  id: string;
  brand_id: string;
  name: string;
  sort_order: number;
  created_at: string;
};

export type Product = {
  id: string;
  brand_id: string;
  category_id: string | null;
  sku: string | null;
  name: string;
  price: number;
  unit: string;
  image_url: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
  // Per-unit cost -- used for direct COGS when the product has no recipe.
  // null = cost not recorded yet, treated as "unknown", never as $0.
  cost_price: number | null;
  // Hides this product from the Sales checkout grid while keeping it
  // manageable in Stock -- for raw materials/packaging used only as a
  // recipe ingredient, not sold on their own.
  is_ingredient: boolean;
  // Grams one unit of this product (e.g. one "pcs") weighs -- lets Cost
  // Control Set lines convert Scale to kg/g. null = unknown.
  weight_grams: number | null;
  // The product's name in Khmer, printed under the English name on the invoice
  // (migration 0051). null = none.
  name_km: string | null;
  // The scale (unit) written in Khmer, printed with the unit on the invoice
  // (migration 0052). null = none.
  unit_km: string | null;
  // True for a product create_online_order() made on the fly because a website
  // order's item wasn't linked to any POS product (migration 0046). Shown as
  // "review me" on Stock; cleared when staff rename it. Its stock isn't
  // deducted by sales while flagged.
  auto_created: boolean;
  // Sold only at the POS, never listed on the website (migration 0083). Shown in
  // the Sales grid under "POS only".
  pos_only: boolean;
  // POS products whose stock this POS-only product follows (migration 0084), and the name shown
  // for them. null = it keeps its own stock.
  stock_source_ids: string[] | null;
  stock_source_name: string | null;
  // The POS-only product follows a website product with no stock number (migration 0085): it has
  // no stock of its own to show or run out of.
  stock_untracked: boolean;
  // How many stock units one sold unit uses (migration 0088) -- 24 for a "24can" pack, so selling
  // one takes 24 cans off the shared stock. 1 for everything else.
  stock_units_per_sale: number;
};

export type RecipeItem = {
  id: string;
  product_id: string;
  ingredient_product_id: string;
  quantity: number;
  created_at: string;
};

// Snapshot of one ingredient's consumption (and cost) for one order line --
// see order_item_ingredients in migration 0026. Lets a cancelled/deleted
// order restore ingredient stock precisely even if the recipe has since
// changed.
export type OrderItemIngredient = {
  id: string;
  order_item_id: string;
  ingredient_product_id: string;
  quantity: number;
  unit_cost: number | null;
  created_at: string;
};

export type Customer = {
  id: string;
  name: string;
  phone: string | null;
  second_phone: string | null;
  email: string | null;
  notes: string | null;
  photo_url: string | null;
  address: string | null;
  customer_since: string | null;
  first_name: string | null;
  last_name: string | null;
  page_uid: string | null;
  source: string | null;
  label: string | null;
  capital: string | null;
  state: string | null;
  dob: string | null;
  yob: number | null;
  age: string | null;
  gender: string | null;
  nationality: string | null;
  follow_up: string | null;
  meta_sync_status: "connected" | "failed" | null;
  meta_synced_at: string | null;
  created_at: string;
};

export type StockLevel = {
  product_id: string;
  quantity: number;
  low_stock_threshold: number;
  updated_at: string;
};

export type ProductSiteLink = {
  id: string;
  product_id: string;
  site: "bosba-premium-foods" | "bosba-drink-snack" | "sora-sake";
  site_product_id: string;
  // "" for a simple site product. For a "variable" site product, the
  // specific variation this row links -- see migration 0018.
  variation_id: string;
  matched_name: string | null;
  match_confidence: "exact" | "loose";
  created_at: string;
};

// Manually-entered purchase-cost breakdown for one storefront item (Stock >
// Website product table), independent of whether it has a linked POS
// product yet -- see migration 0027. Purchase Cost is derived in the app
// (never stored): Purchase Cost = (original_cost + total_cost_10pct) / 2.
// Total is derived too (Purchase Cost + extra_money) unless total_override
// is set, in which case it wins outright -- see migration 0032.
export type WebsiteProductPurchaseCost = {
  id: string;
  site: "bosba-premium-foods" | "bosba-drink-snack" | "sora-sake";
  site_product_id: string;
  // "" for a simple site product; a variation's own id for one size/flavor
  // of a "variable" product -- mirrors product_site_links.variation_id.
  variation_id: string;
  original_cost: number | null;
  total_cost_10pct: number | null;
  extra_money: number | null;
  total_override: number | null;
  // Wholesale price + minimum order quantity -- plain inputs, see migration 0115.
  b2b_price: number | null;
  moq: string | null; // free text -- a number or words, see migration 0116
  sku: string | null; // free text, see migration 0117
  updated_at: string;
};

// Marketing > Cost Control: a bundle of existing Stock products sold/costed
// as one unit (e.g. a gift box). Total Cost and Margin % are always derived
// from `SetItem`s + suggested_sell_price -- never stored -- see
// lib/costControl.ts.
export type SetStatus = "draft" | "active";

export type ProductSet = {
  id: string;
  brand_id: string;
  code: string;
  name: string;
  suggested_sell_price: number | null;
  status: SetStatus;
  created_at: string;
  updated_at: string;
  // Pricing model manual inputs -- see lib/costControl.ts for the derived
  // fields (After MU$, Cost/Purchase, Total Cost, Recommend, Sale Price,
  // %Off, Mark Up%, Gross Profit, Profit Status) computed from these plus
  // the set's ingredient Set Cost (computeSetTotalCost).
  target_markup_pct: number | null;
  labor_cost: number | null;
  competitor_name: string | null;
  competitor_base_price: number | null;
  // Free-text note, edited from the note icon in the Cost Control list (migration 0094).
  note: string | null;
  // The `products` row this Set is sellable as once Active -- see
  // activateSetListing in costControlActions.ts. null until first activated.
  linked_product_id: string | null;
};

// One line item (an existing product + amount) inside a Set. unit/unit_cost
// are a snapshot from the product at add-time (or last refresh), editable
// independently so a later catalog change doesn't silently reprice an
// already-built set.
export type SetItem = {
  id: string;
  set_id: string;
  product_id: string;
  amount: number;
  unit: string;
  unit_cost: number | null;
  sort_order: number;
  created_at: string;
};

export type StockAdjustmentCategory = "waste" | "promotion" | "other";

export type StockAdjustment = {
  id: string;
  product_id: string;
  delta: number;
  reason: string;
  created_by: string | null;
  created_at: string;
  category: StockAdjustmentCategory;
  // Cost of stock that left uncompensated (waste/promo), snapshotted from
  // the product's cost_price at adjustment time. null if no cost price was
  // set, or the adjustment added stock back (positive delta).
  cost_impact: number | null;
};

// One logged change of a product's stock quantity (migration 0074): written by a trigger on
// stock_levels, never by the app.
export type StockMovement = {
  id: number;
  product_id: string;
  delta: number;
  quantity_after: number;
  kind: "baseline" | "change";
  created_at: string;
};

// A value typed into the Stock > Daily Ledger (migration 0089), shown in place of the worked-out number.
export type DailyLedgerHidden = {
  product_id: string;
  hidden_at: string;
};

export type DailyLedgerEntry = {
  product_id: string;
  month: string;
  field: string;
  value: string;
  updated_at: string;
};

// A product added from the Daily Ledger itself (migration 0091): in the ledger only, not in Stock.
export type DailyLedgerProduct = {
  id: string;
  brand_id: string;
  name: string;
  unit: string;
  unit_price: number;
  // Migration 0092; null = "Added in ledger".
  category: string | null;
  // Migration 0093: not listed in months before this one; null = every month.
  first_month: string | null;
  // Migration 0100: the Stock product this is the same as (named differently); null = not linked.
  stock_product_id: string | null;
  created_at: string;
};

export type Promotion = {
  id: string;
  brand_id: string | null;
  code: string;
  description: string | null;
  discount_type: DiscountType;
  discount_value: number;
  starts_at: string | null;
  ends_at: string | null;
  is_active: boolean;
  created_at: string;
};

export type Order = {
  id: string;
  brand_id: string;
  customer_id: string | null;
  status: OrderStatus;
  fulfillment_status: FulfillmentStatus;
  subtotal: number;
  discount: number;
  tax: number;
  total: number;
  delivery_fee: number;
  payment_method: PaymentMethod | null;
  payment_reference: string | null;
  created_by: string | null;
  // Who last edited the invoice (migration 0105).
  updated_by?: string | null;
  created_at: string;
  paid_at: string | null;
  // When a Pre-Order was moved to Delivered / Complete / Cancelled (migration 0055).
  settled_at?: string | null;
  // The day the Orders list files the order under -- settled_at, else paid_at (migration 0062).
  list_at?: string | null;
  // Flagged "Unpaid" from the Orders list (migration 0059); the order still counts.
  is_unpaid?: boolean;
  // Customer-requested delivery date & time (ISO); null = ASAP / same day.
  delivery_at: string | null;
  invoice_number: string | null;
  // Invoice number typed in by hand; shown instead of the automatic YYYYMM-N one (migration 0087).
  custom_invoice_number?: string | null;
  customer_name: string | null;
  customer_phone: string | null;
  customer_email: string | null;
  // Customer-requested delivery date (no time); null = ASAP / same day.
  delivery_date: string | null;
  // Free-text note / description for the order (migration 0021).
  note: string | null;
  // "pos" (default, staff-charged) | "online" (created by a storefront via
  // create_online_order() -- see the "online_order_sync" migration, which
  // added this and the two columns below). site/site_order_id are only set
  // for "online" orders -- together they're how /api/order-sync,
  // /api/order-status-sync, and create_online_order() itself find/dedupe a
  // given storefront order.
  channel: string;
  site: string | null;
  site_order_id: string | null;
  // How a "pos" order was placed -- in_store, telegram, meta, tiktok or pickup (migrations
  // 0037, 0095). Not meaningful for "online" orders (those show their site instead).
  order_source: OrderSource;
  // Meta's click-id cookie (_fbc) for this order's storefront session, forwarded verbatim to
  // Meta's Conversions API by metaConversions.ts (migration 0111). Only set for "online" orders.
  fbc?: string | null;
};

export type OrderItem = {
  id: string;
  order_id: string;
  product_id: string;
  quantity: number;
  unit_price: number;
  line_total: number;
  // Cost snapshot taken at sale time (see migration 0026) -- read back for
  // margin reporting, never recomputed from the product's current
  // cost_price, so editing a cost price today can't rewrite past COGS.
  // Both null when the cost was unknown at sale time.
  unit_cost: number | null;
  cogs: number | null;
  cost_source: "direct" | "recipe" | "report" | null;
  // Custom size sold on this line, e.g. "100g" of a 350g pack (migration 0050).
  size_label: string | null;
};

// One business on an order and the fraction (0..1) of the order it accounts
// for -- shares of one order add up to 1 (migration 0058).
export type OrderBrand = {
  order_id: string;
  brand_id: string;
  share: number;
};

export type Expense = {
  id: string;
  // null = All Businesses (migration 0057).
  brand_id: string | null;
  description: string;
  amount: number;
  category: string | null;
  expense_date: string;
  created_by: string | null;
  created_at: string;
};

// Expense Ads typed against a product for one month in the Margin Report (migration 0102).
export type ProductAdsExpense = {
  product_id: string;
  month: string;
  amount: number;
  updated_at: string;
};

export type CashReconciliation = {
  id: string;
  brand_id: string;
  reconciliation_date: string;
  expected_cash: number;
  expected_bank_qr: number;
  counted_cash: number;
  variance: number;
  notes: string | null;
  created_by: string | null;
  created_at: string;
};

// Stock > Supplier Invoices (migration 0096).
export type SupplierInvoice = {
  id: string;
  brand_id: string;
  supplier_name: string;
  invoice_number: string | null;
  invoice_date: string;
  total: number;
  paid: boolean;
  note: string | null;
  // Riel per $1 as printed on the invoice (migration 0097).
  exchange_rate: number | null;
  created_by: string | null;
  created_at: string;
};

export type SupplierInvoiceItem = {
  id: string;
  invoice_id: string;
  // null for a line that is not a product of the business: only `description` is kept (migration 0098).
  product_id: string | null;
  quantity: number;
  unit_cost: number;
  // As printed on the invoice line (migration 0097).
  sku: string | null;
  packing: string | null;
  unit: string | null;
  description: string | null;
  // The product's cost before the invoice set it; only meaningful when cost_recorded (migration 0099).
  previous_cost: number | null;
  cost_recorded: boolean;
};

type Table<Row, Insert, Relationships extends readonly unknown[] = []> = {
  Row: Row;
  Insert: Insert;
  Update: Partial<Insert>;
  Relationships: Relationships;
};

export type Database = {
  public: {
    Tables: {
      brands: Table<Brand, Omit<Brand, "id" | "created_at"> & Partial<Pick<Brand, "id">>>;
      profiles: Table<Profile, Omit<Profile, "created_at">>;
      role_permissions: Table<RolePermissionRow, Omit<RolePermissionRow, "updated_at"> & { updated_at?: string }>;
      categories: Table<
        Category,
        Omit<Category, "id" | "created_at"> & Partial<Pick<Category, "id" | "sort_order">>,
        [
          {
            foreignKeyName: "categories_brand_id_fkey";
            columns: ["brand_id"];
            isOneToOne: false;
            referencedRelation: "brands";
            referencedColumns: ["id"];
          },
        ]
      >;
      products: Table<
        Product,
        Omit<Product, "id" | "created_at" | "updated_at" | "cost_price" | "is_ingredient" | "weight_grams" | "auto_created" | "name_km" | "unit_km" | "pos_only" | "stock_source_ids" | "stock_source_name" | "stock_untracked" | "stock_units_per_sale"> &
          Partial<Pick<Product, "id" | "cost_price" | "is_ingredient" | "weight_grams" | "auto_created" | "name_km" | "unit_km" | "pos_only" | "stock_source_ids" | "stock_source_name" | "stock_untracked" | "stock_units_per_sale">>,
        [
          {
            foreignKeyName: "products_brand_id_fkey";
            columns: ["brand_id"];
            isOneToOne: false;
            referencedRelation: "brands";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "products_category_id_fkey";
            columns: ["category_id"];
            isOneToOne: false;
            referencedRelation: "categories";
            referencedColumns: ["id"];
          },
        ]
      >;
      customers: Table<
        Customer,
        Partial<Omit<Customer, "id" | "created_at" | "name">> &
          Pick<Customer, "name"> &
          Partial<Pick<Customer, "id">>
      >;
      stock_levels: Table<
        StockLevel,
        StockLevel,
        [
          {
            foreignKeyName: "stock_levels_product_id_fkey";
            columns: ["product_id"];
            isOneToOne: true;
            referencedRelation: "products";
            referencedColumns: ["id"];
          },
        ]
      >;
      stock_adjustments: Table<
        StockAdjustment,
        Omit<StockAdjustment, "id" | "created_at" | "category" | "cost_impact"> &
          Partial<Pick<StockAdjustment, "id" | "category" | "cost_impact">>,
        [
          {
            foreignKeyName: "stock_adjustments_product_id_fkey";
            columns: ["product_id"];
            isOneToOne: false;
            referencedRelation: "products";
            referencedColumns: ["id"];
          },
        ]
      >;
      daily_ledger_entries: Table<
        DailyLedgerEntry,
        Omit<DailyLedgerEntry, "updated_at"> & Partial<Pick<DailyLedgerEntry, "updated_at">>,
        [
          {
            foreignKeyName: "daily_ledger_entries_product_id_fkey";
            columns: ["product_id"];
            isOneToOne: false;
            referencedRelation: "products";
            referencedColumns: ["id"];
          },
        ]
      >;
      daily_ledger_products: Table<
        DailyLedgerProduct,
        Omit<DailyLedgerProduct, "id" | "created_at" | "unit" | "unit_price" | "category" | "first_month" | "stock_product_id"> &
          Partial<Pick<DailyLedgerProduct, "id" | "created_at" | "unit" | "unit_price" | "category" | "first_month" | "stock_product_id">>,
        [
          {
            foreignKeyName: "daily_ledger_products_brand_id_fkey";
            columns: ["brand_id"];
            isOneToOne: false;
            referencedRelation: "brands";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "daily_ledger_products_stock_product_id_fkey";
            columns: ["stock_product_id"];
            isOneToOne: false;
            referencedRelation: "products";
            referencedColumns: ["id"];
          },
        ]
      >;
      daily_ledger_product_entries: Table<
        DailyLedgerEntry,
        Omit<DailyLedgerEntry, "updated_at"> & Partial<Pick<DailyLedgerEntry, "updated_at">>,
        [
          {
            foreignKeyName: "daily_ledger_product_entries_product_id_fkey";
            columns: ["product_id"];
            isOneToOne: false;
            referencedRelation: "daily_ledger_products";
            referencedColumns: ["id"];
          },
        ]
      >;
      daily_ledger_hidden: Table<
        DailyLedgerHidden,
        Omit<DailyLedgerHidden, "hidden_at"> & Partial<Pick<DailyLedgerHidden, "hidden_at">>,
        [
          {
            foreignKeyName: "daily_ledger_hidden_product_id_fkey";
            columns: ["product_id"];
            isOneToOne: true;
            referencedRelation: "products";
            referencedColumns: ["id"];
          },
        ]
      >;
      supplier_invoices: Table<
        SupplierInvoice,
        Omit<
          SupplierInvoice,
          "id" | "created_at" | "invoice_date" | "total" | "paid" | "note" | "invoice_number" | "created_by" | "exchange_rate"
        > &
          Partial<
            Pick<
              SupplierInvoice,
              "id" | "created_at" | "invoice_date" | "total" | "paid" | "note" | "invoice_number" | "created_by" | "exchange_rate"
            >
          >,
        [
          {
            foreignKeyName: "supplier_invoices_brand_id_fkey";
            columns: ["brand_id"];
            isOneToOne: false;
            referencedRelation: "brands";
            referencedColumns: ["id"];
          },
        ]
      >;
      supplier_invoice_items: Table<
        SupplierInvoiceItem,
        Omit<SupplierInvoiceItem, "id" | "sku" | "packing" | "unit" | "description" | "previous_cost" | "cost_recorded"> &
          Partial<Pick<SupplierInvoiceItem, "id" | "sku" | "packing" | "unit" | "description" | "previous_cost" | "cost_recorded">>,
        [
          {
            foreignKeyName: "supplier_invoice_items_invoice_id_fkey";
            columns: ["invoice_id"];
            isOneToOne: false;
            referencedRelation: "supplier_invoices";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "supplier_invoice_items_product_id_fkey";
            columns: ["product_id"];
            isOneToOne: false;
            referencedRelation: "products";
            referencedColumns: ["id"];
          },
        ]
      >;
      stock_movements: Table<
        StockMovement,
        Omit<StockMovement, "id" | "created_at" | "kind"> & Partial<Pick<StockMovement, "id" | "created_at" | "kind">>,
        [
          {
            foreignKeyName: "stock_movements_product_id_fkey";
            columns: ["product_id"];
            isOneToOne: false;
            referencedRelation: "products";
            referencedColumns: ["id"];
          },
        ]
      >;
      recipe_items: Table<
        RecipeItem,
        Omit<RecipeItem, "id" | "created_at"> & Partial<Pick<RecipeItem, "id">>,
        [
          {
            foreignKeyName: "recipe_items_product_id_fkey";
            columns: ["product_id"];
            isOneToOne: false;
            referencedRelation: "products";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "recipe_items_ingredient_product_id_fkey";
            columns: ["ingredient_product_id"];
            isOneToOne: false;
            referencedRelation: "products";
            referencedColumns: ["id"];
          },
        ]
      >;
      order_item_ingredients: Table<
        OrderItemIngredient,
        Omit<OrderItemIngredient, "id" | "created_at"> & Partial<Pick<OrderItemIngredient, "id">>,
        [
          {
            foreignKeyName: "order_item_ingredients_order_item_id_fkey";
            columns: ["order_item_id"];
            isOneToOne: false;
            referencedRelation: "order_items";
            referencedColumns: ["id"];
          },
        ]
      >;
      product_site_links: Table<
        ProductSiteLink,
        Omit<ProductSiteLink, "id" | "created_at"> & Partial<Pick<ProductSiteLink, "id">>,
        [
          {
            foreignKeyName: "product_site_links_product_id_fkey";
            columns: ["product_id"];
            isOneToOne: false;
            referencedRelation: "products";
            referencedColumns: ["id"];
          },
        ]
      >;
      website_product_purchase_costs: Table<
        WebsiteProductPurchaseCost,
        Omit<
          WebsiteProductPurchaseCost,
          "id" | "updated_at" | "original_cost" | "total_cost_10pct" | "extra_money" | "total_override" | "b2b_price" | "moq" | "sku"
        > &
          Partial<
            Pick<
              WebsiteProductPurchaseCost,
              "id" | "updated_at" | "original_cost" | "total_cost_10pct" | "extra_money" | "total_override" | "b2b_price" | "moq" | "sku"
            >
          >
      >;
      sets: Table<
        ProductSet,
        Omit<
          ProductSet,
          | "id"
          | "created_at"
          | "updated_at"
          | "status"
          | "suggested_sell_price"
          | "target_markup_pct"
          | "labor_cost"
          | "competitor_name"
          | "competitor_base_price"
          | "note"
          | "linked_product_id"
        > &
          Partial<
            Pick<
              ProductSet,
              | "id"
              | "created_at"
              | "updated_at"
              | "status"
              | "suggested_sell_price"
              | "target_markup_pct"
              | "labor_cost"
              | "competitor_name"
              | "competitor_base_price"
              | "note"
              | "linked_product_id"
            >
          >,
        [
          {
            foreignKeyName: "sets_brand_id_fkey";
            columns: ["brand_id"];
            isOneToOne: false;
            referencedRelation: "brands";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "sets_linked_product_id_fkey";
            columns: ["linked_product_id"];
            isOneToOne: false;
            referencedRelation: "products";
            referencedColumns: ["id"];
          },
        ]
      >;
      set_items: Table<
        SetItem,
        Omit<SetItem, "id" | "created_at" | "sort_order" | "unit_cost"> &
          Partial<Pick<SetItem, "id" | "created_at" | "sort_order" | "unit_cost">>,
        [
          {
            foreignKeyName: "set_items_set_id_fkey";
            columns: ["set_id"];
            isOneToOne: false;
            referencedRelation: "sets";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "set_items_product_id_fkey";
            columns: ["product_id"];
            isOneToOne: false;
            referencedRelation: "products";
            referencedColumns: ["id"];
          },
        ]
      >;
      promotions: Table<
        Promotion,
        Omit<Promotion, "id" | "created_at"> & Partial<Pick<Promotion, "id">>
      >;
      orders: Table<
        Order,
        Omit<Order, "id" | "created_at"> & Partial<Pick<Order, "id">>,
        [
          {
            foreignKeyName: "orders_brand_id_fkey";
            columns: ["brand_id"];
            isOneToOne: false;
            referencedRelation: "brands";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "orders_customer_id_fkey";
            columns: ["customer_id"];
            isOneToOne: false;
            referencedRelation: "customers";
            referencedColumns: ["id"];
          },
        ]
      >;
      order_items: Table<
        OrderItem,
        Omit<OrderItem, "id" | "unit_cost" | "cogs" | "cost_source" | "size_label"> &
          Partial<Pick<OrderItem, "id" | "unit_cost" | "cogs" | "cost_source" | "size_label">>,
        [
          {
            foreignKeyName: "order_items_product_id_fkey";
            columns: ["product_id"];
            isOneToOne: false;
            referencedRelation: "products";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "order_items_order_id_fkey";
            columns: ["order_id"];
            isOneToOne: false;
            referencedRelation: "orders";
            referencedColumns: ["id"];
          },
        ]
      >;
      expenses: Table<
        Expense,
        Omit<Expense, "id" | "created_at"> & Partial<Pick<Expense, "id" | "expense_date">>
      >;
      product_ads_expenses: Table<ProductAdsExpense, Omit<ProductAdsExpense, "updated_at"> & Partial<Pick<ProductAdsExpense, "updated_at">>>;
      cash_reconciliations: Table<
        CashReconciliation,
        Omit<CashReconciliation, "id" | "created_at"> & Partial<Pick<CashReconciliation, "id">>
      >;
      // Every business on an order and its share of it (migration 0058).
      order_brands: Table<
        OrderBrand,
        OrderBrand,
        [
          {
            foreignKeyName: "order_brands_order_id_fkey";
            columns: ["order_id"];
            isOneToOne: false;
            referencedRelation: "orders";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "order_brands_brand_id_fkey";
            columns: ["brand_id"];
            isOneToOne: false;
            referencedRelation: "brands";
            referencedColumns: ["id"];
          },
        ]
      >;
    };
    Views: Record<string, never>;
    Functions: {
      dashboard_order_days: {
        Args: { p_statuses: string[]; p_brand_id: string | null };
        Returns: {
          brand_id: string;
          brand_name: string;
          day: string;
          revenue: number;
          orders: number;
          delivery_fees: number;
          // Sum of the order shares: counts a mixed order once across businesses.
          order_share?: number;
        }[];
      };
      // Every Dashboard figure in one jsonb document (migration 0071); the shape
      // is DashboardStatsRow in lib/supabase/queries.ts.
      dashboard_stats: {
        Args: {
          p_statuses: string[];
          p_brand_id: string | null;
          p_from: string;
          p_to: string;
          p_from_day: string;
          p_to_day: string;
          p_min_price: number;
        };
        Returns: unknown;
      };
      // Marketing > CRM customer list: filters + "top buying" ranking (migration 0064).
      marketing_customers: {
        Args: {
          p_search?: string | null;
          p_state?: string | null;
          p_gender?: string | null;
          p_age?: string | null;
          p_since_from?: string | null;
          p_since_to?: string | null;
          p_sort?: string;
          p_limit?: number;
          p_offset?: number;
          p_bought_from?: string | null;
          p_bought_to?: string | null;
        };
        Returns: {
          customer: Json;
          total_count: number;
          orders_count: number;
          units: number;
          spent: number;
        }[];
      };
      // Product Insight overview, added up in the database (migration 0070).
      product_insight: {
        Args: { p_from: string | null; p_to: string; p_brand?: string | null };
        Returns: Json;
      };
      // COGS / waste / promotion totals for the Accounting page (migration 0073).
      cogs_summary: {
        Args: { p_statuses: string[]; p_brand_id: string | null; p_from: string; p_to: string };
        Returns: Json;
      };
      // Margin Report lines grouped per product and unit cost (migration 0075).
      margin_report: {
        Args: { p_statuses: string[]; p_brand_id: string | null; p_from: string; p_to: string };
        Returns: Json;
      };
      // Position of each order among its Phnom Penh month's paid orders, for invoice numbers (migration 0076).
      invoice_sequence: {
        Args: { p_order_ids: string[] };
        Returns: Json;
      };
      // A POS-only product starts following other products' stock (migration 0084); returns its new stock.
      link_pos_only_stock: {
        Args: { p_product_id: string; p_source_ids: string[]; p_name: string };
        Returns: number;
      };
      // A POS-only product follows a product with no stock number: it is not counted either (migration 0086).
      set_pos_only_untracked: {
        Args: { p_product_id: string; p_name: string };
        Returns: undefined;
      };
      // Units on hand at the start and end of a range, from the stock history (migration 0074).
      stock_units_between: {
        Args: { p_brand_id: string | null; p_from: string; p_to: string };
        Returns: Json;
      };
      // Insight by Quantity / Price: one row per product with its 12 months (migration 0072).
      product_monthly: {
        Args: { p_year: number; p_brand?: string | null };
        Returns: Json;
      };
      marketing_customer_filter_options: {
        Args: Record<string, never>;
        Returns: { kind: string; value: string; n: number }[];
      };
      live_change_stamp: {
        Args: Record<string, never>;
        Returns: string;
      };
      charge_order: {
        Args: {
          p_brand_id: string;
          p_customer_id: string | null;
          p_created_by: string | null;
          p_payment_method: PaymentMethod;
          p_payment_reference: string | null;
          p_items: Json;
          p_customer_name?: string | null;
          p_customer_phone?: string | null;
          p_discount?: number;
          p_delivery_fee?: number;
        };
        Returns: string;
      };
      adjust_stock: {
        Args: {
          p_product_id: string;
          p_delta: number;
          p_reason: string | null;
          p_created_by: string | null;
          p_category?: StockAdjustmentCategory;
        };
        Returns: number;
      };
      delete_order: {
        Args: {
          p_order_id: string;
        };
        Returns: string[];
      };
      set_order_fulfillment_status: {
        Args: {
          p_order_id: string;
          p_status: FulfillmentStatus;
        };
        Returns: string[];
      };
      create_online_order: {
        Args: {
          p_brand_id: string;
          p_site: string;
          p_site_order_id: string;
          p_items: Json;
          p_customer_name?: string | null;
          p_customer_phone?: string | null;
          p_customer_email?: string | null;
          p_subtotal?: number | null;
          p_discount?: number;
          p_delivery_fee?: number;
          p_total?: number | null;
          p_payment_method?: PaymentMethod | null;
          p_delivery_at?: string | null;
          p_customer_address?: string | null;
        };
        Returns: string;
      };
    };
    Enums: Record<string, never>;
    CompositeTypes: Record<string, never>;
  };
};
