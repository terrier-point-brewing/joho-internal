import { redirect } from "next/navigation";
import { CAP, can, getSessionUser } from "@/lib/auth";

/**
 * The general manager's screens for tax returns. They live under Home,
 * not Finance: the person who reads them holds nothing in finance, and its
 * layout would turn them away. Whoever does the taxes may read them too.
 */
export default async function TaxReviewsLayout({ children }: { children: React.ReactNode }) {
  const session = await getSessionUser();
  if (!session) redirect("/login");
  const allowed = [CAP.taxSignoffRead, CAP.taxRead].some((cap) => can(session.grants, cap.scope, cap.level));
  if (!allowed) redirect("/home");
  return <>{children}</>;
}
