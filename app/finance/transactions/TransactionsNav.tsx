"use client";
import SubNav from "@/app/components/SubNav";

// Review first: it is the queue of things waiting on a decision, and the tabs
// after it are the ledgers those decisions are about.
const TABS = [
  { href: "/finance/transactions/review",   label: "Review"   },
  { href: "/finance/transactions/orders",   label: "Orders"   },
  { href: "/finance/transactions/invoices", label: "Invoices" },
  { href: "/finance/transactions/expenses", label: "Expenses" },
  { href: "/finance/transactions/bank-ledger", label: "Bank Ledger" },
  { href: "/finance/transactions/manual-entries", label: "Manual Entries" },
];

export default function TransactionsNav() {
  return <SubNav entries={TABS} />;
}
