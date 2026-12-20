import { requirePage, CAP } from "@/lib/auth";
import SubNav from "@/app/components/SubNav";
import PageHeader from "@/app/components/PageHeader";
import StickyHeader from "@/app/components/StickyHeader";
import { TAPROOM_NAV } from "@/app/taproom/nav-config";

/** The cash deposit log. Gated on the payroll scope — see CAP.cashDepositsRead. */
export default async function CashLayout({ children }: { children: React.ReactNode }) {
  await requirePage(CAP.cashDepositsRead);
  return (
    <main className="px-4 sm:px-6">
      <StickyHeader divider>
        <SubNav entries={TAPROOM_NAV} mobile />
        <PageHeader title="Cash" description="Cash counted out of the drawer and deposited at the bank, every two weeks" />
      </StickyHeader>
      <div className="mt-4 pb-4 sm:pb-8">{children}</div>
    </main>
  );
}
