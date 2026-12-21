-- Stock > Website products table: an editable "SKU" box between the English and
-- Khmer product names. Plain free text stored next to the purchase costs, never
-- sent to the storefront (see purchaseCosts.ts).
alter table website_product_purchase_costs
  add column sku text;

comment on column website_product_purchase_costs.sku is
  'Stock keeping unit code for this item, free text. null = not entered.';
