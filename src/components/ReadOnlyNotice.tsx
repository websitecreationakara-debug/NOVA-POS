"use client";

import { usePathname, useSearchParams } from "next/navigation";
import { Eye } from "lucide-react";
import { levelForUrl, type PageAccess } from "@/lib/roleAccess";

// Shown above a page the admin has given this role read-only access to. The changes themselves
// are refused by the Server Actions (requireEdit); this just tells the person why.
export default function ReadOnlyNotice({ role, access }: { role: string; access: PageAccess | undefined }) {
  const pathname = usePathname();
  const tab = useSearchParams().get("tab");
  if (levelForUrl(role, access, pathname, tab) !== "read") return null;
  return (
    <div className="flex items-center gap-2 border-b border-amber-300 bg-amber-50 px-4 py-2 text-sm text-amber-800 dark:border-amber-900 dark:bg-amber-950/60 dark:text-amber-300 print:hidden">
      <Eye className="size-4 shrink-0" />
      <span>View only — you can look at this page but can&apos;t make changes. Ask an admin if you need edit access.</span>
    </div>
  );
}
