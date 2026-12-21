import { cache } from "react";
import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";
import { accessForRole, levelForPage, type PageKey } from "@/lib/roleAccess";
import { getRolePermissions } from "@/lib/rolePermissions";

export async function createAuthClient() {
  const cookieStore = await cookies();

  return createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return cookieStore.getAll();
        },
        setAll(cookiesToSet) {
          try {
            cookiesToSet.forEach(({ name, value, options }) =>
              cookieStore.set(name, value, options)
            );
          } catch {
            // Called from a Server Component render, not an action/route --
            // middleware already refreshes the session cookie, so this is safe to ignore.
          }
        },
      },
    }
  );
}

export type SessionUser = {
  id: string;
  email: string | null;
  fullName: string;
  role: string;
};

// `supabase.auth.getUser()` makes a network call to the Supabase Auth server to
// validate the token. A single page render can call this several times (the app
// layout, plus every Server Action it invokes re-checks the role) -- `cache()`
// dedupes them to one round-trip per request.
export const getSessionUser = cache(async (): Promise<SessionUser | null> => {
  const supabase = await createAuthClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) return null;

  return {
    id: user.id,
    email: user.email ?? null,
    fullName: (user.user_metadata?.full_name as string | undefined) ?? user.email ?? "Staff",
    role: (user.user_metadata?.role as string | undefined) ?? "",
  };
});

// For Server Actions on one page (e.g. "sales", "marketing.cost-control"): checks what the admin
// has given the caller's role there. "read" lets view-only actions through; "edit" is needed for
// anything that changes data, so a role with read-only access (or none) is turned away.
export async function requireAccess(page: PageKey, need: "read" | "edit"): Promise<SessionUser> {
  const user = await getSessionUser();
  if (!user) throw new Error("Not signed in");
  const level = levelForPage(user.role, accessForRole(await getRolePermissions(), user.role), page);
  if (level === "none") throw new Error("You don't have access to this page");
  if (need === "edit" && level !== "edit") throw new Error("You have read-only access here and can't make changes");
  return user;
}

export const requireEdit = (page: PageKey) => requireAccess(page, "edit");
