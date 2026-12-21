"use client";

import { Fragment, useState, useTransition } from "react";
import { ChevronDown } from "lucide-react";
import { staffRoleLabel } from "@/types/database";
import {
  EDITABLE_ROLES,
  GROUP_LABELS,
  PAGES,
  type AccessLevel,
  type PageGroup,
  type PageKey,
  type RolePermissions,
} from "@/lib/roleAccess";
import { setRolePermissionAction } from "./actions";

const LEVELS: { value: AccessLevel; label: string }[] = [
  { value: "none", label: "No access" },
  { value: "read", label: "Read only" },
  { value: "edit", label: "Read & edit" },
];

const TONE: Record<AccessLevel, string> = {
  none: "text-red-600 dark:text-red-400",
  read: "text-amber-600 dark:text-amber-400",
  edit: "text-green-600 dark:text-green-400",
};

// Admin sets, per page and role, whether the role can't open it, can only look, or can change
// things. Saved on each change; applies to everyone with that role.
export default function RolePermissionsPanel({ permissions }: { permissions: RolePermissions }) {
  const [perms, setPerms] = useState(permissions);
  const [error, setError] = useState<string | null>(null);
  // Groups are closed until their arrow is clicked.
  const [openGroups, setOpenGroups] = useState<Set<PageGroup>>(new Set());
  function toggleGroup(group: PageGroup) {
    setOpenGroups((prev) => {
      const next = new Set(prev);
      if (!next.delete(group)) next.add(group);
      return next;
    });
  }
  const [, startTransition] = useTransition();

  function change(role: (typeof EDITABLE_ROLES)[number], page: PageKey, level: AccessLevel) {
    const before = perms[role][page];
    setError(null);
    setPerms((p) => ({ ...p, [role]: { ...p[role], [page]: level } }));
    startTransition(async () => {
      try {
        await setRolePermissionAction(role, page, level);
      } catch (e) {
        setPerms((p) => ({ ...p, [role]: { ...p[role], [page]: before } }));
        setError(e instanceof Error ? e.message : "Couldn't save the change");
      }
    });
  }

  return (
    <section className="rounded-2xl border border-border bg-card p-4 sm:p-6">
      <h2 className="font-display font-bold">Role permissions</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        Choose, for each page and tab, what each role can do: no access (hidden), read only (can look, can&apos;t
        change), or read &amp; edit. So one role can edit Product Insight but only read CRM. Administration always
        has full access. Changes save straight away.
      </p>
      {error && <p className="mt-3 text-sm text-red-500">{error}</p>}
      <div className="mt-4 overflow-x-auto">
        <table className="w-full min-w-[40rem] text-left text-sm">
          <thead className="text-xs tracking-widest text-muted-foreground uppercase">
            <tr>
              <th className="py-2 pr-4 font-bold">Page</th>
              {EDITABLE_ROLES.map((role) => (
                <th key={role} className="px-2 py-2 font-bold">
                  {staffRoleLabel(role)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {PAGES.map((page, i) => (
              <Fragment key={page.key}>
                {(i === 0 || PAGES[i - 1].group !== page.group) && (
                  <tr className="border-b border-border bg-muted/50">
                    <td colSpan={EDITABLE_ROLES.length + 1} className="p-0">
                      <button
                        type="button"
                        onClick={() => toggleGroup(page.group)}
                        aria-expanded={openGroups.has(page.group)}
                        className="flex w-full items-center justify-between px-2 py-2 text-xs font-bold tracking-widest uppercase hover:bg-muted"
                      >
                        <span>
                          {GROUP_LABELS[page.group]}
                          <span className="ml-2 font-normal tracking-normal text-muted-foreground normal-case">
                            {PAGES.filter((x) => x.group === page.group).length > 1
                              ? `${PAGES.filter((x) => x.group === page.group).length} pages`
                              : "1 page"}
                          </span>
                        </span>
                        <ChevronDown
                          className={`size-4 transition-transform ${openGroups.has(page.group) ? "rotate-180" : ""}`}
                        />
                      </button>
                    </td>
                  </tr>
                )}
                <tr className={`border-b border-border${openGroups.has(page.group) ? "" : " hidden"}`}>
                  <td className="py-2 pr-4 pl-2 whitespace-nowrap">{page.label}</td>
                  {EDITABLE_ROLES.map((role) => (
                    <td key={role} className="px-2 py-1.5">
                      <select
                        aria-label={`${staffRoleLabel(role)} — ${page.label}`}
                        value={perms[role][page.key]}
                        onChange={(e) => change(role, page.key, e.target.value as AccessLevel)}
                        className={`w-full rounded-lg border border-border bg-transparent px-2 py-1.5 text-sm font-medium outline-none focus:border-brand ${TONE[perms[role][page.key]]}`}
                      >
                        {LEVELS.map((l) => (
                          <option key={l.value} value={l.value} className="text-foreground">
                            {l.label}
                          </option>
                        ))}
                      </select>
                    </td>
                  ))}
                </tr>
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
