import Sidebar from "@/components/Sidebar";
import ScrollRestorer from "@/components/ScrollRestorer";
import TopBar from "@/components/TopBar";
import ReadOnlyNotice from "@/components/ReadOnlyNotice";
import { accessForRole } from "@/lib/roleAccess";
import { getRolePermissions } from "@/lib/rolePermissions";
import { getSessionUser } from "@/lib/supabase/auth-server";
import { supabaseAdmin } from "@/lib/supabase/server";

// The logged-in staff member's photo (migration 0077), for the top bar. `*`
// rather than naming avatar_url so the app still loads if that migration isn't
// applied yet; a failed lookup just means the initials show.
async function getAvatarUrl(userId: string): Promise<string | null> {
  const { data } = await supabaseAdmin.from("profiles").select("*").eq("id", userId).maybeSingle();
  return data?.avatar_url ?? null;
}

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  // Middleware already guarantees a valid session with a role for every
  // route under this group -- if getSessionUser() ever returns null here,
  // something's wrong with the cookie/session sync, not a normal "logged
  // out" state, so it's fine to just render with an empty fallback rather
  // than redirect again.
  const user = await getSessionUser();
  const avatarUrl = user ? await getAvatarUrl(user.id) : null;
  const access = user ? accessForRole(await getRolePermissions(), user.role) : undefined;

  return (
    // print:* unwinds the app shell when printing -- a scroll container
    // (overflow-y-auto) makes Chrome drop the forced page break between the
    // two invoice copies, collapsing the PDF to a single page.
    //
    // overflow-hidden here (undone for print) is what actually keeps
    // scrolling confined to #app-scroll-area below: h-full alone doesn't
    // clip a taller-than-viewport descendant, so without this the window
    // itself grows a second, outer scrollbar alongside that container's own.
    <div className="flex h-full overflow-hidden print:block print:h-auto print:overflow-visible">
      <ScrollRestorer />
      <Sidebar role={user?.role ?? ""} access={access} />
      <div className="flex min-h-0 min-w-0 flex-1 flex-col print:block print:min-h-0">
        <TopBar fullName={user?.fullName ?? ""} role={user?.role ?? ""} avatarUrl={avatarUrl} />
        <div
          id="app-scroll-area"
          className="min-h-0 flex-1 overflow-y-auto print:overflow-visible print:flex-none"
        >
          <ReadOnlyNotice role={user?.role ?? ""} access={access} />
          {children}
        </div>
      </div>
    </div>
  );
}
