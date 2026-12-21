import { redirect } from "next/navigation";

// Duplicates is a queue under Review now. Kept so old links and bookmarks land.
export default function DuplicatesPage() {
  redirect("/finance/transactions/review?view=duplicates");
}
