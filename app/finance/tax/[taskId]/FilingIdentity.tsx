"use client";

/**
 * "Who is filing" — the account numbers, PINs, business details and bank
 * account a portal or paper form asks for, read from the shared Tax Profile.
 *
 * The task screen shows each group where it is USED rather than in one
 * collapsed block: the registrations beside "file it" (they are the login),
 * the bank account beside "pay", and the business details behind a
 * disclosure, since most portals already know them.
 *
 * Sensitive values (a portal PIN, the bank numbers) arrive masked as
 * "present"/"absent" and are fetched on demand by the Unmask control, from
 * routes gated on `taxCredentialReveal`. The representative's SSN is never
 * shown here at all.
 */
import { useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { queryKeys } from "@/lib/query-keys";
import { fetchJson } from "@/app/production/hooks/queries";
import type { TaxTask } from "@/lib/tax/types";
import { registrationKindKey } from "@/lib/tax/registrations";
import { bankAccountTypeLabel } from "@/lib/tax/bankAccount";
import {
  useEntityProfileQuery,
  useLegalRepresentativeQuery,
  useBankAccountQuery,
  type TaxPartyMeta,
} from "../hooks/useTaxData";

function formatEntityAddress(entity: Record<string, string>): string {
  const street = [entity.address_line1, entity.address_line2].filter(Boolean).join(", ");
  const cityStateZip = [[entity.city, entity.state].filter(Boolean).join(", "), entity.postal_code]
    .filter(Boolean)
    .join(" ");
  return [street, cityStateZip].filter(Boolean).join(" · ") || "—";
}

function formatPremisesAddress(entity: Record<string, string>): string {
  const street = [entity.premises_address_line1, entity.premises_address_line2].filter(Boolean).join(", ");
  const cityCountyState = [entity.premises_city, entity.premises_county && `${entity.premises_county} County`, entity.premises_state]
    .filter(Boolean)
    .join(", ");
  return [street, [cityCountyState, entity.premises_postal_code].filter(Boolean).join(" ")].filter(Boolean).join(" · ") || "—";
}


/** One `<dt>/<dd>` pair in the Filing Identity header. `value` is a node so a
 * row can render its own control (see the bank numbers' Unmask). */
export type IdentityRow = { label: string; value: ReactNode };

export interface FilingIdentity {
  isLoading: boolean;
  /** Account numbers, permits and PINs — what a portal login asks for. */
  registrations: IdentityRow[];
  business: IdentityRow[];
  representative: IdentityRow[];
  bank: IdentityRow[];
  /** The party's own extra settings (Square mappings) — setup, not filing data. */
  settings: IdentityRow[];
  /** Plain values keyed by what they are, for a filing guide to quote (never a masked one). */
  values: Record<string, string>;
}

export function useFilingIdentity(task: TaxTask | undefined, party: TaxPartyMeta | undefined): FilingIdentity {
  const partyKey = task?.filing_key ?? "";
  const profileQuery = useQuery({
    queryKey: queryKeys.tax.profile(partyKey),
    queryFn: () => fetchJson<Record<string, string>>(`/api/tax/profiles/${partyKey}`),
    enabled: !!partyKey,
  });
  const { data: entity, isLoading: entityLoading } = useEntityProfileQuery();
  const { data: representative, isLoading: representativeLoading } = useLegalRepresentativeQuery();
  const { data: bankAccount, isLoading: bankLoading } = useBankAccountQuery();
  const values = profileQuery.data;
  const schema = party?.settingsSchema ?? [];
  const requiredRegistrations = party?.requiredRegistrations ?? [];

  // "Registrations" is one order space shared by the resolved registrations
  // and any settings field declaring `identityGroup: "registrations"` (Wake
  // County's filing PIN sits between the account number and the ABC permit).
  // Entries without an `identityOrder` keep declaration order at the end —
  // that's how the universal FEIN row stays last.
  const registrationGroupRows: (IdentityRow & { order: number })[] = [
    ...requiredRegistrations.map((req) => ({
      label: req.label,
      value: req.sensitive ? (
        <SensitiveValueCell
          revealEndpoint="/api/tax/registrations/reveal"
          fieldKey={registrationKindKey(req.authorityKey, req.registrationKey)}
          onFile={req.number === "present"}
        />
      ) : (
        <CopyText text={req.number} />
      ),
      order: req.identityOrder ?? Number.POSITIVE_INFINITY,
    })),
    ...schema
      .filter((field) => field.identityGroup === "registrations")
      .map((field) => ({
        label: field.label,
        value: field.sensitive ? (
          <SensitiveValueCell
            revealEndpoint={`/api/tax/profiles/${partyKey}/reveal`}
            fieldKey={field.key}
            onFile={values?.[field.key] === "present"}
          />
        ) : (
          <CopyText text={values?.[field.key]} />
        ),
        order: field.identityOrder ?? Number.POSITIVE_INFINITY,
      })),
  ];
  const registrations: IdentityRow[] = registrationGroupRows
    .map((row, index) => ({ row, index }))
    .sort((a, b) => a.row.order - b.row.order || a.index - b.index)
    .map(({ row }) => row);

  const business: IdentityRow[] = entity
    ? [
        { label: "Legal Entity Name", value: entity.legal_name || "—" },
        { label: "Trade Name", value: entity.trade_name || "—" },
        { label: "Address", value: formatEntityAddress(entity) },
        { label: "Brewery Premises Address", value: formatPremisesAddress(entity) },
        { label: "Phone Number", value: entity.contact_phone || "—" },
        { label: "Fax Number", value: entity.fax_number || "—" },
      ]
    : [];

  const representativeRows: IdentityRow[] = representative
    ? [
        { label: "Name of Contact Person", value: representative.name || "—" },
        { label: "Contact Email", value: representative.email || "—" },
        { label: "Contact Phone", value: representative.phone || "—" },
        { label: "State of Domicile", value: representative.state || "—" },
      ]
    : [];

  const bankNumbersOnFile =
    bankAccount?.routing_number === "present" && bankAccount?.account_number === "present";
  const bank: IdentityRow[] = bankAccount
    ? [
        { label: "Name of Account", value: bankAccount.account_name || "—" },
        { label: "Account Type", value: bankAccountTypeLabel(bankAccount.account_type) },
        { label: "Account Holder", value: bankAccount.account_holder || "—" },
        { label: "Routing / Account Number", value: <BankNumbersCell onFile={bankNumbersOnFile} /> },
      ]
    : [];

  const settings: IdentityRow[] = schema
    .filter((field) => field.identityGroup !== "registrations")
    .map((field) => ({ label: field.label, value: values?.[field.key] || "—" }));

  const plain: Record<string, string> = {
    legal_name: entity?.legal_name ?? "",
    premises_street: [entity?.premises_address_line1, entity?.premises_address_line2].filter(Boolean).join(", "),
    premises_city_line: [
      [entity?.premises_city, entity?.premises_county && `${entity.premises_county} County`, entity?.premises_state]
        .filter(Boolean)
        .join(", "),
      entity?.premises_postal_code,
    ]
      .filter(Boolean)
      .join(" "),
    contact_name: representative?.name ?? "",
    contact_phone: representative?.phone ?? "",
    contact_email: representative?.email ?? "",
  };
  for (const req of requiredRegistrations) {
    if (!req.sensitive && req.number) plain[`reg:${registrationKindKey(req.authorityKey, req.registrationKey)}`] = req.number;
  }

  return {
    isLoading: profileQuery.isLoading || entityLoading || representativeLoading || bankLoading,
    registrations,
    business,
    representative: representativeRows,
    bank,
    settings,
    values: plain,
  };
}

/** A grid of label/value pairs. Renders nothing for an empty list. */
export function IdentityRows({ rows }: { rows: IdentityRow[] }) {
  if (rows.length === 0) return null;
  return (
    <dl className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-x-4 gap-y-2 text-sm">
      {rows.map((row) => (
        <div key={row.label} className="min-w-0">
          <dt className="text-xs text-faint">{row.label}</dt>
          <dd className={`text-body ${typeof row.value === "string" ? "truncate" : "min-w-0"}`}>{row.value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** A value with a Copy button beside it; "—" (and no button) when there is nothing to copy. */
export function CopyText({ text }: { text: string | null | undefined }) {
  if (!text) return <span>—</span>;
  return (
    <span className="flex items-center gap-2 min-w-0">
      <span className="truncate tabular-nums">{text}</span>
      <CopyButton text={text} />
    </span>
  );
}

export function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard blocked (insecure context, denied permission): the value is
      // on screen to type by hand, so there is nothing to recover.
    }
  }
  return (
    <button type="button" className="btn-secondary btn-xxs shrink-0" onClick={handleCopy} aria-label={`Copy ${text}`}>
      {copied ? "Copied" : "Copy"}
    </button>
  );
}

/**
 * The Filing Identity header's routing/account-number cell.
 *
 * Defaults to the same "On file" / "Not on file" status the masked
 * `GET /api/tax/bank-account` can prove, and never pre-loads the digits.
 * "Unmask" fetches them once from `/api/tax/bank-account/reveal` (`taxCredentialReveal`) and toggles them in the clear; "Hide" only flips visibility,
 * so re-showing costs no second request. A caller without the capability gets
 * the API's own error text inline — this control never widens who may see the
 * numbers, it just saves a trip to Tax Profile for whoever already may.
 */
function BankNumbersCell({ onFile }: { onFile: boolean }) {
  const [revealed, setRevealed] = useState<{ routing_number?: string; account_number?: string } | null>(null);
  const [visible, setVisible] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleToggle() {
    if (revealed) {
      setVisible((v) => !v);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const values = await fetchJson<{ routing_number?: string; account_number?: string }>(
        "/api/tax/bank-account/reveal",
      );
      setRevealed(values);
      setVisible(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to reveal the account numbers.");
    } finally {
      setLoading(false);
    }
  }

  if (!onFile) return <span>Not on file</span>;

  return (
    <div className="flex flex-col gap-0.5">
      <div className="flex items-center gap-2 min-w-0">
        <span className="truncate tabular-nums">
          {visible && revealed
            ? `${revealed.routing_number || "—"} / ${revealed.account_number || "—"}`
            : "On file"}
        </span>
        <button type="button" className="btn-secondary btn-xxs shrink-0" onClick={handleToggle} disabled={loading}>
          {loading ? "Loading…" : visible ? "Hide" : "Unmask"}
        </button>
      </div>
      {error && <span className="text-xs text-danger">{error}</span>}
    </div>
  );
}

/**
 * Any `sensitive` value rendered in the Filing Identity header — a party
 * settings field (`/api/tax/profiles/[party]/reveal`) or a registration
 * credential like Wake County's gross receipts PIN
 * (`/api/tax/registrations/reveal`). Same contract as `BankNumbersCell`: the
 * masked GET only proves "present"/"absent", so the cell shows "On file" until
 * the user asks, then fetches the real value once from the `taxCredentialReveal` reveal route and toggles visibility locally. A caller
 * without the capability just gets the API's error text inline.
 */
function SensitiveValueCell({
  revealEndpoint,
  fieldKey,
  onFile,
}: {
  revealEndpoint: string;
  fieldKey: string;
  onFile: boolean;
}) {
  const [revealed, setRevealed] = useState<string | null>(null);
  const [visible, setVisible] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleToggle() {
    if (revealed != null) {
      setVisible((v) => !v);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const values = await fetchJson<Record<string, string>>(revealEndpoint);
      setRevealed(values[fieldKey] ?? "");
      setVisible(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to reveal the value.");
    } finally {
      setLoading(false);
    }
  }

  if (!onFile) return <span>Not on file</span>;

  return (
    <div className="flex flex-col gap-0.5">
      <div className="flex items-center gap-2 min-w-0">
        <span className="truncate tabular-nums">{visible && revealed != null ? revealed || "—" : "On file"}</span>
        <button type="button" className="btn-secondary btn-xxs shrink-0" onClick={handleToggle} disabled={loading}>
          {loading ? "Loading…" : visible ? "Hide" : "Unmask"}
        </button>
      </div>
      {error && <span className="text-xs text-danger">{error}</span>}
    </div>
  );
}
