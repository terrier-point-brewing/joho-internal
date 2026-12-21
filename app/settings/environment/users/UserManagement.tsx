"use client";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { fetchJson } from "@/app/production/hooks/queries";
import SettingsHeader from "@/app/settings/SettingsHeader";
import Banner from "@/app/components/ui/Banner";
import Badge from "@/app/components/ui/Badge";
import Card from "@/app/components/ui/Card";
import ListTable from "@/app/components/ui/ListTable";
import { Plus, Trash2 } from "lucide-react";
import { Modal, Field, ModalActions } from "@/app/components/ui/Modal";
import GrantMatrix from "./GrantMatrix";
import type { UserRole } from "@/lib/auth";
import ToggleChip from "@/app/components/ui/ToggleChip";
import { CHECKLISTS, CHECKLIST_KEYS, type ChecklistKey } from "@/lib/alerts/checklists";

/** Chip labels for the Checklists column, short so three fit on one line; the hover text carries the name. */
const CHECKLIST_SHORT: Record<ChecklistKey, string> = {
  finance_controller: "FC",
  general_manager: "GM",
  taproom_manager: "TM",
};

interface Profile {
  id: string;
  email: string;
  role: UserRole;
  /** The company an external partner login belongs to; null for staff. */
  partner_id: string | null;
  /** Gets the morning alert digest (lib/cron/jobs/alertDigest.ts). Never true for a partner. */
  alert_emails_enabled: boolean;
  /** Standing checklists Home leads with for this person (lib/alerts/checklists.ts). Confers no access. */
  checklists: ChecklistKey[];
  created_at: string;
  email_confirmed: boolean;
}

// `partner` is an EXTERNAL login (the partner portal) and always carries a
// company; choosing it reveals the company picker beside the role.
const ROLES: UserRole[] = ["viewer", "brewer", "manager", "finance", "admin", "custom", "partner"];

interface PartnerOption { id: string; company_name: string }

/**
 * Preset bundles that can be edited here. `admin` is deliberately absent — it
 * is the recovery path, and an admin who strips ROOT from it locks every admin
 * out with no way back but raw SQL. `custom` is per-user by definition and is
 * edited through the per-user Grants button instead. The API enforces the same
 * list; this only decides what gets rendered.
 */
type EditableRole = "viewer" | "brewer" | "manager" | "finance";
const EDITABLE_ROLES: EditableRole[] = ["viewer", "brewer", "manager", "finance"];

const QUERY_KEY = ["admin", "users"] as const;

export default function UserManagement() {
  const qc = useQueryClient();

  const { data: users = [], isLoading, error } = useQuery({
    queryKey: QUERY_KEY,
    queryFn: () => fetchJson<Profile[]>("/api/admin/users"),
  });

  const { data: partners = [] } = useQuery({
    queryKey: ["partners", "contract-brewing", "options"],
    queryFn: () => fetchJson<PartnerOption[]>("/api/partners/contract-brewing"),
  });

  const [apiError, setApiError] = useState<string | null>(null);
  // Rows switched to "partner" that still need a company before anything is
  // saved — a partner login with no company is refused by the API and the DB.
  const [awaitingCompany, setAwaitingCompany] = useState<Set<string>>(new Set());

  // Grant matrix modal state (custom-role users only)
  const [grantsUserId, setGrantsUserId] = useState<string | null>(null);
  const [grantsRole, setGrantsRole] = useState<EditableRole | null>(null);

  // Set password modal state
  const [pwUserId, setPwUserId] = useState<string | null>(null);
  const [pwValue, setPwValue] = useState("");
  const [pwError, setPwError] = useState<string | null>(null);
  const [pwSaving, setPwSaving] = useState(false);

  // Create user modal state
  const [showCreate, setShowCreate] = useState(false);
  const [createForm, setCreateForm] = useState({ email: "", password: "", role: "viewer" as UserRole, partner_id: "" });
  const [createError, setCreateError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  async function handleSetPassword(e: React.FormEvent) {
    e.preventDefault();
    setPwError(null);
    if (pwValue.length < 8) { setPwError("Password must be at least 8 characters"); return; }
    setPwSaving(true);
    const res = await fetch(`/api/admin/users/${pwUserId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: pwValue }),
    });
    setPwSaving(false);
    if (res.ok) {
      setPwUserId(null);
      setPwValue("");
    } else {
      const data = await res.json().catch(() => ({}));
      setPwError(data.error ?? "Failed to set password");
    }
  }

  async function handleRoleChange(userId: string, role: UserRole, partnerId: string | null = null) {
    if (role === "partner" && !partnerId) {
      // Nothing to save yet — wait for the company.
      setAwaitingCompany((s) => new Set(s).add(userId));
      return;
    }
    setAwaitingCompany((s) => { const n = new Set(s); n.delete(userId); return n; });
    // Optimistic update
    qc.setQueryData<Profile[]>(QUERY_KEY, (prev) =>
      prev?.map((u) => (u.id === userId ? { ...u, role, partner_id: partnerId } : u))
    );
    const res = await fetch(`/api/admin/users/${userId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role, partner_id: partnerId }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setApiError(data.error ?? "Failed to change role");
      qc.invalidateQueries({ queryKey: QUERY_KEY });
    }
  }

  async function handleConfirmEmail(userId: string) {
    const res = await fetch(`/api/admin/users/${userId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email_confirm: true }),
    });
    if (res.ok) {
      qc.setQueryData<Profile[]>(QUERY_KEY, (prev) =>
        prev?.map((u) => (u.id === userId ? { ...u, email_confirmed: true } : u))
      );
    }
  }

  async function handleAlertEmails(userId: string, enabled: boolean) {
    setApiError(null);
    qc.setQueryData<Profile[]>(QUERY_KEY, (prev) =>
      prev?.map((u) => (u.id === userId ? { ...u, alert_emails_enabled: enabled } : u))
    );
    const res = await fetch(`/api/admin/users/${userId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ alert_emails_enabled: enabled }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setApiError(data.error ?? "Failed to change alert emails");
      qc.invalidateQueries({ queryKey: QUERY_KEY });
    }
  }

  async function handleChecklist(userId: string, key: ChecklistKey, on: boolean) {
    setApiError(null);
    const current = users.find((u) => u.id === userId)?.checklists ?? [];
    const next = on ? [...current.filter((k) => k !== key), key] : current.filter((k) => k !== key);
    qc.setQueryData<Profile[]>(QUERY_KEY, (prev) =>
      prev?.map((u) => (u.id === userId ? { ...u, checklists: next } : u))
    );
    const res = await fetch(`/api/admin/users/${userId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ checklists: next }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setApiError(data.error ?? "Failed to change checklists");
      qc.invalidateQueries({ queryKey: QUERY_KEY });
    }
  }

  async function handleDeleteUser(userId: string) {
    if (!confirm("Delete this user? This cannot be undone.")) return;
    const res = await fetch(`/api/admin/users/${userId}`, { method: "DELETE" });
    if (res.ok) {
      qc.setQueryData<Profile[]>(QUERY_KEY, (prev) => prev?.filter((u) => u.id !== userId));
    }
  }

  async function handleCreateUser(e: React.FormEvent) {
    e.preventDefault();
    setCreateError(null);
    setCreating(true);
    const res = await fetch("/api/admin/users", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...createForm, partner_id: createForm.role === "partner" ? createForm.partner_id : null }),
    });
    const data = await res.json();
    if (!res.ok) {
      setCreateError(data.error ?? "Failed to create user");
      setCreating(false);
      return;
    }
    setShowCreate(false);
    setCreateForm({ email: "", password: "", role: "viewer", partner_id: "" });
    setCreating(false);
    qc.invalidateQueries({ queryKey: QUERY_KEY });
  }

  const displayError = apiError ?? (error as Error)?.message ?? null;

  return (
    <div className="pane px-4 sm:px-6">
      <SettingsHeader title="Users" />
      <div className="pb-4 sm:pb-8">
      {isLoading && <p className="text-sm text-muted">Loading…</p>}
      {displayError && (
        <Banner tone="danger" className="mb-4">{displayError}</Banner>
      )}

      {!isLoading && (
        <>
          <div className="flex justify-end mb-4 mt-4">
            <button
              onClick={() => setShowCreate(true)}
              className="btn-primary flex items-center gap-1.5"
            >
              <Plus aria-hidden className="size-3.5" />
              New user
            </button>
          </div>

          <ListTable<Profile>
            rows={users}
            rowKey={(u) => u.id}
            foldBelow="lg"
            zebra={false}
            empty="No users yet"
            cols={[
              { key: "email", header: "Email", role: "label", className: "!font-normal !text-strong", cell: (u) => <span className="break-all">{u.email}</span> },
              {
                key: "role", header: "Role", foldBlock: true,
                cell: (u) => (
                  <div className="flex flex-wrap gap-2 items-center max-lg:mt-1.5">
                    <select
                      value={awaitingCompany.has(u.id) ? "partner" : u.role}
                      onChange={(e) => handleRoleChange(u.id, e.target.value as UserRole)}
                      className="inp-sm w-auto"
                      aria-label={`Role for ${u.email}`}
                    >
                      {ROLES.map((r) => (
                        <option key={r} value={r}>
                          {r}
                        </option>
                      ))}
                    </select>
                    {(u.role === "partner" || awaitingCompany.has(u.id)) && (
                      <select
                        value={awaitingCompany.has(u.id) ? "" : (u.partner_id ?? "")}
                        onChange={(e) => e.target.value && handleRoleChange(u.id, "partner", e.target.value)}
                        className="inp-sm w-auto max-w-full"
                        aria-label="Partner company"
                      >
                        <option value="">Choose company…</option>
                        {partners.map((p) => (
                          <option key={p.id} value={p.id}>{p.company_name}</option>
                        ))}
                      </select>
                    )}
                    {!(u.role === "partner" || awaitingCompany.has(u.id)) && (
                      <div
                        className="flex items-center gap-1 basis-full"
                        title="The standing to-do list Home leads with for this person. It grants no access: what they can open is still their role."
                      >
                        <span className="text-xs text-muted mr-1">Checklists</span>
                        {CHECKLIST_KEYS.map((k) => (
                          <span key={k} title={`${CHECKLISTS[k].label} checklist`}>
                            <ToggleChip
                              active={(u.checklists ?? []).includes(k)}
                              onClick={() => handleChecklist(u.id, k, !(u.checklists ?? []).includes(k))}
                            >
                              {CHECKLIST_SHORT[k]}
                            </ToggleChip>
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                ),
              },
              {
                key: "confirmed", header: "Confirmed",
                cell: (u) => u.email_confirmed ? (
                  <Badge tone="success">Confirmed</Badge>
                ) : (
                  <button onClick={() => handleConfirmEmail(u.id)} className="btn-primary btn-xxs">
                    Confirm
                  </button>
                ),
              },
              {
                key: "alerts",
                header: <span title="A morning email listing everything on the Home alert center this person can act on.">Alert emails</span>,
                foldLabel: "Alert emails",
                cell: (u) => !(u.role === "partner" || awaitingCompany.has(u.id)) && (
                  <label className="inline-flex items-center gap-2 text-xs text-secondary cursor-pointer">
                    <input
                      type="checkbox"
                      checked={u.alert_emails_enabled}
                      onChange={(e) => handleAlertEmails(u.id, e.target.checked)}
                      className="accent-[var(--color-accent-emphasis)]"
                      aria-label={`Alert emails for ${u.email}`}
                    />
                    {u.alert_emails_enabled ? "Daily" : "Off"}
                  </label>
                ),
              },
              { key: "joined", header: "Joined", foldLabel: "Joined", className: "text-muted whitespace-nowrap", cell: (u) => new Date(u.created_at).toLocaleDateString() },
              {
                key: "actions", role: "action",
                cell: (u) => (
                  <>
                    {u.role === "custom" && (
                      <button onClick={() => setGrantsUserId(u.id)} className="btn-secondary" title="Edit grants">
                        Grants
                      </button>
                    )}
                    <button
                      onClick={() => { setPwUserId(u.id); setPwValue(""); setPwError(null); setApiError(null); }}
                      className="btn-secondary whitespace-nowrap"
                    >
                      Set password
                    </button>
                    <button onClick={() => handleDeleteUser(u.id)} className="btn-danger inline-flex items-center gap-1" title="Delete user" aria-label={`Delete ${u.email}`}>
                      <Trash2 aria-hidden className="size-3.5" />
                      <span className="lg:hidden">Delete</span>
                    </button>
                  </>
                ),
              },
            ]}
          />

          <Card className="mt-6">
            <h2 className="text-sm font-semibold text-strong">Preset roles</h2>
            <p className="text-xs text-secondary mt-1 mb-3">
              What every user of a role can reach. Editing a bundle changes access for
              everyone holding that role — take effect within 30 seconds.
            </p>
            <div className="flex flex-wrap gap-2">
              {EDITABLE_ROLES.map((role) => (
                <button
                  key={role}
                  type="button"
                  onClick={() => setGrantsRole(role)}
                  className="btn-secondary capitalize"
                >
                  {role}
                </button>
              ))}
            </div>
          </Card>
        </>
      )}

      {/* Grant matrix modal */}
      {grantsUserId && (
        <GrantMatrix
          endpoint={`/api/admin/users/${grantsUserId}/grants`}
          title={`Grants — ${users.find((u) => u.id === grantsUserId)?.email ?? ""}`}
          onClose={() => setGrantsUserId(null)}
        />
      )}

      {grantsRole && (
        <GrantMatrix
          endpoint={`/api/admin/roles/${grantsRole}/grants`}
          title={`Role bundle — ${grantsRole}`}
          onClose={() => setGrantsRole(null)}
        />
      )}

      {/* Set password modal */}
      {pwUserId && (
        <Modal title="Set password" onClose={() => { setPwUserId(null); setPwValue(""); setPwError(null); }}>
          <p className="text-sm text-muted mb-4">
            Set a new password for{" "}
            <span className="text-body">{users.find((u) => u.id === pwUserId)?.email}</span>.
          </p>

          {pwError && <Banner tone="danger" className="mb-4">{pwError}</Banner>}

          <form onSubmit={handleSetPassword} className="flex flex-col gap-3">
            <Field label="New password" required>
              <input
                type="password"
                required
                minLength={8}
                value={pwValue}
                onChange={(e) => setPwValue(e.target.value)}
                autoFocus
                className="inp w-full"
              />
            </Field>
            <ModalActions
              submitting={pwSaving}
              onCancel={() => { setPwUserId(null); setPwValue(""); setPwError(null); }}
              label="Set password"
            />
          </form>
        </Modal>
      )}

      {/* Create user modal */}
      {showCreate && (
        <Modal title="Create user" onClose={() => { setShowCreate(false); setCreateError(null); }}>
          {createError && <Banner tone="danger" className="mb-4">{createError}</Banner>}

          <form onSubmit={handleCreateUser} className="flex flex-col gap-3">
            <Field label="Email" required>
              <input
                type="email"
                required
                value={createForm.email}
                onChange={(e) => setCreateForm((f) => ({ ...f, email: e.target.value }))}
                className="inp w-full"
              />
            </Field>
            <Field label="Password" required>
              <input
                type="password"
                required
                minLength={8}
                value={createForm.password}
                onChange={(e) => setCreateForm((f) => ({ ...f, password: e.target.value }))}
                className="inp w-full"
              />
            </Field>
            <Field label="Role" required>
              <select
                value={createForm.role}
                onChange={(e) => setCreateForm((f) => ({ ...f, role: e.target.value as UserRole }))}
                className="inp w-full"
              >
                {ROLES.map((r) => (
                  <option key={r} value={r}>{r}</option>
                ))}
              </select>
            </Field>
            {createForm.role === "partner" && (
              <Field label="Partner company" required>
                <select
                  required
                  value={createForm.partner_id}
                  onChange={(e) => setCreateForm((f) => ({ ...f, partner_id: e.target.value }))}
                  className="inp w-full"
                >
                  <option value="">Choose company…</option>
                  {partners.map((p) => (
                    <option key={p.id} value={p.id}>{p.company_name}</option>
                  ))}
                </select>
                <p className="text-xs text-muted mt-1">
                  An external login. They see the partner portal for this company and nothing else.
                </p>
              </Field>
            )}
            <ModalActions
              submitting={creating}
              onCancel={() => { setShowCreate(false); setCreateError(null); }}
              label="Create"
            />
          </form>
        </Modal>
      )}
      </div>
    </div>
  );
}
