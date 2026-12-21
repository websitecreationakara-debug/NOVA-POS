import { NextRequest, NextResponse } from "next/server";
import { getCatalogForBrandSlug } from "@/lib/supabase/queries";

const VALID_BRANDS = ["bosba-premium-foods", "bosba-drink-snack", "sora-sake"] as const;
type ValidBrand = (typeof VALID_BRANDS)[number];

// Read-only catalog search for the MetaTelegramBot chatbot. Reads NOVA POS's
// own (periodically synced) copy of each storefront's products and stock, so
// the chatbot never has to call the live storefront directly -- Cloudflare's
// Bot Fight Mode blocks those calls from Vercel's IPs (see
// D:\System\ChatBot\MetaTelegramBot\lib\catalogs.js for the caller).
//
// GET /api/product-search?brand=<slug>&q=<query>
// Response shape matches what lib/catalogs.js already expects from the
// storefronts' own product-search endpoints, so the chatbot needed no code
// changes -- only a config/businesses.json baseUrl/secretEnv update.
export async function GET(request: NextRequest) {
  const secret = process.env.CHATBOT_API_KEY;
  const auth = request.headers.get("authorization");
  if (!secret || auth !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { searchParams } = new URL(request.url);
  const brand = searchParams.get("brand");
  const q = (searchParams.get("q") ?? "").trim().toLowerCase();

  if (!brand || !VALID_BRANDS.includes(brand as ValidBrand)) {
    return NextResponse.json({ error: "Invalid or missing brand" }, { status: 400 });
  }

  const { products } = await getCatalogForBrandSlug(brand);

  const matched = q
    ? products.filter(
        (p) => p.name.toLowerCase().includes(q) || (p.sku ?? "").toLowerCase().includes(q)
      )
    : products;

  return NextResponse.json({
    products: matched.slice(0, 10).map((p) => ({
      id: p.id,
      title: p.name,
      description: null,
      price: p.price,
      sale_price: null,
      stock: p.stock_quantity,
      image_url: p.image_url,
      weight: p.unit,
      pcs: null,
      type: "simple",
      taste_notes: null,
      flavor: null,
    })),
  });
}
