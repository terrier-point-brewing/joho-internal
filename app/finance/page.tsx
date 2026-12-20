import { redirectToFirstReachable } from "@/lib/auth/requirePage";
import { FINANCE_NAV } from "./nav-config";

/**
 * /finance has no screen of its own; it forwards to the first tab this person
 * can open. A fixed forward to Financials bounced anyone who holds only part
 * of Finance — someone who files the taxes and nothing else, for one — out to
 * Settings, with the Tax tab they came for never shown.
 */
export default async function FinancePage() {
  await redirectToFirstReachable(
    FINANCE_NAV.filter((entry) => entry.requires).map((entry) => ({ href: entry.href, cap: entry.requires! })),
  );
}
