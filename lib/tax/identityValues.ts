/**
 * The filer's plain details, keyed by what they are, for a filing guide to
 * quote (`GuideContext.identity`). Shared by the task screen and the general
 * manager's report so both list the same thing. Masked values never enter it.
 */
import { registrationKindKey, type ResolvedRequiredRegistration } from "./registrations";

export function buildIdentityValues(
  entity: Record<string, string> | undefined,
  representative: Record<string, string> | undefined,
  registrations: ResolvedRequiredRegistration[],
): Record<string, string> {
  const values: Record<string, string> = {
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
  for (const req of registrations) {
    if (!req.sensitive && req.number) values[`reg:${registrationKindKey(req.authorityKey, req.registrationKey)}`] = req.number;
  }
  return values;
}
