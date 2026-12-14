import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import type { StaffRole } from "@/types/database";
import { accessForRole, firstVisibleHref, groupForPath, levelForUrl } from "@/lib/roleAccess";
import { getRolePermissions } from "@/lib/rolePermissions";

const ROLE_HOME: Record<StaffRole, string> = {
  admin: "/",
  sales: "/sales",
  stock: "/stock",
  accountance: "/accountance",
  marketing: "/marketing",
};

// Which pages each role may open (and whether it may change anything there) is set by an admin
// on Staff Accounts -- see lib/roleAccess.ts and lib/rolePermissions.ts. Changes are blocked in
// the Server Actions (requireEdit); here a role only needs to be able to open the page.

export async function updateSession(request: NextRequest) {
  let response = NextResponse.next({ request });

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
          response = NextResponse.next({ request });
          cookiesToSet.forEach(({ name, value, options }) =>
            response.cookies.set(name, value, options)
          );
        },
      },
    }
  );

  const { pathname } = request.nextUrl;

  // This client-side page reads the recovery tokens out of the URL hash
  // fragment (never sent to the server) and calls setSession() itself --
  // there's no cookie session yet when it first loads, so let it through
  // unconditionally; it redirects to /reset-password once setSession() succeeds.
  if (pathname.startsWith("/auth/callback")) {
    return response;
  }

  const {
    data: { user },
  } = await supabase.auth.getUser();

  const isLoginPage = pathname === "/login";
  const isResetPasswordPage = pathname === "/reset-password";

  if (!user) {
    if (isLoginPage) return response;
    const url = request.nextUrl.clone();
    url.pathname = "/login";
    return NextResponse.redirect(url);
  }

  // Reachable by any authenticated user regardless of role, since a
  // just-created account may not have finished setting its password yet.
  if (isResetPasswordPage) return response;

  const role = user.user_metadata?.role as StaffRole | undefined;

  if (!role || !(role in ROLE_HOME)) {
    if (isLoginPage) return response;
    const url = request.nextUrl.clone();
    url.pathname = "/login";
    url.searchParams.set("error", "no-role");
    return NextResponse.redirect(url);
  }

  const access = accessForRole(await getRolePermissions(), role);
  const tab = request.nextUrl.searchParams.get("tab");
  if (isLoginPage || levelForUrl(role, access, pathname, tab) === "none") {
    // Another page of the same section the role can open, else the role's own page, else the
    // dashboard (always open) -- never a page the admin has taken away, so it can't loop.
    const group = isLoginPage ? null : groupForPath(pathname);
    const sibling = group ? firstVisibleHref(role, access, group) : null;
    const home = levelForUrl(role, access, ROLE_HOME[role], null) === "none" ? "/" : ROLE_HOME[role];
    return NextResponse.redirect(new URL(sibling ?? home, request.url));
  }

  return response;
}
