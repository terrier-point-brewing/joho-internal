// The box-by-box list for step 2: what the portal or form calls each box, the
// value to put in it, and a Copy button that puts the bare number on the
// clipboard — so a figure is never retyped, and never pasted with a "$" the
// portal would reject.

import type { GuideEntryGroup } from "@/lib/tax/filingGuide";
import { CopyButton } from "./FilingIdentity";

export default function EntryList({ groups }: { groups: GuideEntryGroup[] }) {
  return (
    <div className="flex flex-col gap-4">
      {groups.map((group, gi) => (
        <div key={gi}>
          {group.title && (
            <p className="text-xs font-semibold uppercase tracking-wide text-faint mb-1">{group.title}</p>
          )}
          {group.entries.length === 0 ? (
            <p className="text-sm text-secondary">{group.emptyText ?? "Nothing to enter."}</p>
          ) : (
            <table className="w-full text-sm border-collapse">
              <thead>
                <tr className="text-left text-xs text-faint border-b border-line">
                  <th className="py-1.5 pr-2 font-medium">Box</th>
                  <th className="py-1.5 px-2 font-medium text-right">Enter</th>
                  <th className="py-1.5 pl-2 font-medium w-px" aria-label="Copy" />
                </tr>
              </thead>
              <tbody>
                {group.entries.map((entry, i) => (
                  <tr key={i} className="border-b border-line/60 align-top">
                    <td className="py-1.5 pr-2 text-body">{entry.box}</td>
                    <td className="py-1.5 px-2 text-right tabular-nums font-medium text-strong break-words">
                      {entry.value}
                    </td>
                    <td className="py-1.5 pl-2 text-right">
                      {entry.copy != null && entry.copy !== "—" && <CopyButton text={entry.copy} />}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      ))}
    </div>
  );
}
