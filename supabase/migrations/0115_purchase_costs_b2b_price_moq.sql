-- Stock > Website products table: "B2B Price" and "MOQ" (minimum order
-- quantity) columns -- plain manual inputs stored next to the purchase costs,
-- never sent to the storefront (see purchaseCosts.ts).
alter table website_product_purchase_costs
  add column b2b_price numeric(12, 2),
  add column moq integer;

comment on column website_product_purchase_costs.b2b_price is
  'Wholesale (B2B) selling price for this item. null = not entered.';
comment on column website_product_purchase_costs.moq is
  'Minimum order quantity for B2B buyers. null = not entered.';
