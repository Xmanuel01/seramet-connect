import { useEffect, useRef, useState } from "react";
import { RoleAccessEditor } from "@/components/app/RoleAccessEditor";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { PermissionCode } from "@/platform/types";
import type { EmployeeAccess } from "@/server/employee-extra-permissions";

/** Permissions for one person, added to what their role gives. */
export function EmployeeExtraPermissions({
  employee,
  roleName,
  editorPermissions,
  showHeadOffice,
  headers,
  onClose,
  onSaved,
}: {
  employee: { id: string; name: string };
  roleName: string | undefined;
  editorPermissions: string[];
  showHeadOffice: boolean;
  headers: () => HeadersInit;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [access, setAccess] = useState<EmployeeAccess | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const pending = useRef(false);
  const requestHeaders = useRef(headers);
  const url = `/api/seramet/employees/${encodeURIComponent(employee.id)}/extra-permissions`;

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch(url, {
          headers: requestHeaders.current(),
          signal: controller.signal,
        });
        const body = (await response.json().catch(() => ({}))) as {
          access?: EmployeeAccess;
          message?: string;
        };
        if (!response.ok || !body.access)
          throw new Error(body.message ?? "Couldn't load this person's access.");
        setAccess(body.access);
      } catch (cause) {
        if (!controller.signal.aborted)
          setError(cause instanceof Error ? cause.message : "Couldn't load this person's access.");
      }
    })();
    return () => controller.abort();
  }, [url]);

  const close = () => {
    if (saving) return;
    if (pending.current && !window.confirm("Close without saving these permissions?")) return;
    onClose();
  };
  const save = async (permissions: string[], reason: string) => {
    if (!access) return false;
    setSaving(true);
    setError("");
    try {
      const response = await fetch(url, {
        method: "PUT",
        headers: headers(),
        body: JSON.stringify({
          permissions: permissions.filter((code) => !access.rolePermissions.includes(code)),
          basePermissions: access.extraPermissions,
          reason,
        }),
        signal: AbortSignal.timeout(15000),
      });
      const body = (await response.json().catch(() => ({}))) as { message?: string };
      if (!response.ok) throw new Error(body.message ?? "Couldn't save this person's access.");
      onSaved();
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Couldn't save this person's access.");
      return false;
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogContent className="max-h-[90dvh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Extra permissions for {employee.name}</DialogTitle>
          <DialogDescription>
            Only {employee.name} gets what you add here. Access from their role
            {roleName ? `, ${roleName},` : ""} stays on and is changed in Settings.
          </DialogDescription>
        </DialogHeader>
        {error && (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        )}
        {access ? (
          <RoleAccessEditor
            role={{
              id: employee.id,
              name: employee.name,
              permissions: [...new Set([...access.rolePermissions, ...access.extraPermissions])],
            }}
            locked={access.rolePermissions as PermissionCode[]}
            editorPermissions={editorPermissions}
            editorCanDelegateAll={false}
            showHeadOffice={showHeadOffice}
            disabled={false}
            saving={saving}
            onSave={save}
            onPendingChange={(value) => {
              pending.current = value;
            }}
          />
        ) : error ? null : (
          <p role="status" className="text-sm text-muted-foreground">
            Loading…
          </p>
        )}
      </DialogContent>
    </Dialog>
  );
}
