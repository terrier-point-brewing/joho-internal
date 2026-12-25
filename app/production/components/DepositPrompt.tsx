"use client";

import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import Banner from "@/app/components/ui/Banner";
import { Modal } from "@/app/components/ui/Modal";
import { usePermissions } from "@/lib/hooks/useUserRole";
import { CAP } from "@/lib/auth/capabilities";
import { queryKeys } from "@/lib/query-keys";
import { fetchJson } from "../hooks/queries";
import type { BatchAllocation } from "../types";
import { useDepositInvoiceActions } from "./useDepositInvoiceActions";

/**
 * "This deal is on a batch now — invoice its deposit?" Shown the moment a
 * contract deal lands on a batch, which is the first point the deposit can be
 * priced. One deal goes straight to the invoice preview; several get a list.
 * Always skippable: a deposit left for later stays flagged under Partner deals.
 */
export default function DepositPrompt({ batchId, allocationId, onDone }: {
  batchId: string;
  /** Only this share (a claim just approved). Omit for every contract share on the batch. */
  allocationId?: string;
  onDone: () => void;
}) {
  const { can } = usePermissions();
  const canInvoice = can(CAP.exportOperate);
  const qc = useQueryClient();
  const { data, error, isFetching } = useQuery({
    queryKey: queryKeys.production.allocationsByBatch(batchId),
    queryFn: () => fetchJson<BatchAllocation[]>(`/api/production/allocations?batch_id=${batchId}`),
    enabled: canInvoice,
  });
  const shares = data?.filter((a) => a.channel === "contract_brewing" && (!allocationId || a.id === allocationId));
  const only = shares?.length === 1 ? shares[0] : null;

  // The list shows for several deals, or once the single deal's preview has
  // ended in something worth reading: a draft to send, or why it can't be priced.
  const [showList, setShowList] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const invoice = useDepositInvoiceActions(
    async () => {
      setShowList(true);
      await Promise.all([
        qc.invalidateQueries({ queryKey: queryKeys.production.allocations() }),
        qc.invalidateQueries({ queryKey: queryKeys.production.commitments() }),
      ]);
    },
    {
      dismissLabel: "Later",
      onDismiss: () => { if (only && !showList) onDone(); },
      onPreviewError: (message) => { setProblem(message); setShowList(true); },
    },
  );

  const { openPreview } = invoice;
  const opened = useRef(false);
  useEffect(() => {
    if (!only || opened.current) return;
    opened.current = true;
    void openPreview(only);
  }, [only, openPreview]);

  if (only && !showList && invoice.modal) return invoice.modal;

  return (
    <>
      <Modal title="Deposit invoice" onClose={onDone}>
        <div className="space-y-4">
          {!canInvoice ? (
            <p className="text-sm text-body">Booked. The deposit still needs invoicing — ask someone who handles invoices to generate it under Commitments.</p>
          ) : error ? (
            <Banner>Couldn&apos;t load the deposit: {error.message}. You can generate it under Commitments.</Banner>
          ) : !shares || (shares.length === 0 && isFetching) || (only && !showList) ? (
            <p className="text-sm text-faint text-center py-4">Loading…</p>
          ) : shares.length === 0 ? (
            <p className="text-sm text-body">Nothing to invoice on this batch.</p>
          ) : (
            <>
              {problem && <Banner>{problem}</Banner>}
              <ul className="divide-y divide-line">
                {shares.map((a) => (
                  <li key={a.id} className="flex items-center justify-between gap-3 py-2">
                    <div className="min-w-0">
                      <div className="text-sm text-primary">{a.contract_brewing_partners?.company_name ?? "Contract partner"}</div>
                      <div className="text-xs text-muted">
                        {Number(a.percentage).toFixed(1)}% of the batch ·{" "}
                        {a.invoice_paid_at ? "Deposit paid"
                          : a.deposit_backcharged_invoice_id ? "On export invoice"
                          : a.invoice_sent_at ? "Invoice sent"
                          : a.invoice_generated_at ? "Draft created, not sent"
                          : "Deposit not invoiced"}
                      </div>
                    </div>
                    {!a.invoice_paid_at && !a.invoice_sent_at && !a.deposit_backcharged_invoice_id && (
                      <button
                        type="button"
                        className="btn-primary btn-xxs shrink-0"
                        disabled={invoice.actionLoading === a.id}
                        onClick={() => { setProblem(null); void (a.invoice_generated_at ? invoice.send(a.id) : openPreview(a)); }}
                      >
                        {a.invoice_generated_at
                          ? invoice.actionLoading === a.id ? "Sending…" : "Send Invoice"
                          : "Generate Invoice"}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
              <p className="text-xs text-muted">Anything you leave can be done later under Commitments.</p>
            </>
          )}
          <div className="flex justify-end pt-2 border-t border-line">
            <button type="button" className="btn-secondary" onClick={onDone}>Done</button>
          </div>
        </div>
      </Modal>
      {invoice.modal}
    </>
  );
}
