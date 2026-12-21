-- MOQ can be a number or words ("12", "1 carton", "12 boxes"), so it becomes text.
-- Existing numbers are kept as their text form. Safe whether or not 0115 ran first.
alter table website_product_purchase_costs
  alter column moq type text using moq::text;

comment on column website_product_purchase_costs.moq is
  'Minimum order quantity for B2B buyers, free text (a number or words). null = not entered.';
