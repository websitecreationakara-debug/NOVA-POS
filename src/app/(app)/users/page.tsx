import { listStaffAction } from "./actions";
import { getSessionUser } from "@/lib/supabase/auth-server";
import { getRolePermissions } from "@/lib/rolePermissions";
import UsersClient from "./UsersClient";

export default async function UsersPage() {
  const [staff, user, permissions] = await Promise.all([listStaffAction(), getSessionUser(), getRolePermissions()]);
  return <UsersClient staff={staff} currentUserId={user?.id ?? ""} permissions={permissions} />;
}
