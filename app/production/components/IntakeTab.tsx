"use client";

import { useState } from "react";
import Link from "next/link";
import PlanTab from "./intake/PlanTab";
import CommitmentsTab from "./intake/CommitmentsTab";
import PartnerRequestsTab from "./intake/PartnerRequestsTab";
import ScheduleBatchModal from "./intake/ScheduleBatchModal";
import type { CommittedBatch } from "./intake/ScheduleBatchForm";
import Banner from "@/app/components/ui/Banner";
import { usePermissions } from "@/lib/hooks/useUserRole";
import { CAP } from "@/lib/auth/capabilities";
import { fmtDateLong } from "@/lib/utils/formatting";
import { useRecipesQuery, useContractPartnersQuery } from "../hooks/queries";
import type { IntakeSubtab } from "../intake/page";

export default function IntakeTab({ sub }: { sub: IntakeSubtab }) {
  const { data: recipes = [] }  = useRecipesQuery();
  const { data: partners = [] } = useContractPartnersQuery();

  // One schedule form for the whole section: a Plan row and a commitment both open it.
  // undefined = closed, null = open with no beer picked yet.
  const [scheduling, setScheduling] = useState<string | null | undefined>(undefined);
  const [committed, setCommitted] = useState<CommittedBatch | null>(null);
  // A contract deal just booked with no batch yet: the deposit is priced from
  // the batch, so scheduling is the next step toward invoicing it.
  const [booked, setBooked] = useState<string | null>(null);
  const canSchedule = usePermissions().can(CAP.brewingOperate);
  const openSchedule = (recipeId: string | null) => { setCommitted(null); setScheduling(recipeId); };
  const contractBooked = (recipeId: string) => { setCommitted(null); setBooked(recipeId); };

  return (
    <>
      {committed && (
        <Banner tone="success" className="mb-4">
          Batch {committed.batch_number ? `#${committed.batch_number} ` : ""}scheduled — {committed.style}, brewing {fmtDateLong(committed.brew_date)}.{" "}
          <Link href="/production/brewing/batch-log" className="underline">Open in Batch Log →</Link>
        </Banner>
      )}

      {booked && (
        <Banner tone="accent" className="mb-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>{recipes.find((r) => r.id === booked)?.beer_name ?? "Contract deal"} booked. Next: schedule its batch, then invoice the deposit.</span>
            <span className="flex gap-2">
              {canSchedule && <button type="button" className="btn-primary btn-xxs" onClick={() => openSchedule(booked)}>Schedule</button>}
              <button type="button" className="btn-secondary btn-xxs" onClick={() => setBooked(null)}>Dismiss</button>
            </span>
          </div>
        </Banner>
      )}

      {sub === "plan" && <PlanTab onSchedule={openSchedule} />}
      {sub === "commitments" && (
        <>
          <PartnerRequestsTab recipes={recipes} onContractBooked={contractBooked} />
          <CommitmentsTab recipes={recipes} partners={partners} onSchedule={openSchedule} onContractBooked={contractBooked} />
        </>
      )}

      {scheduling !== undefined && (
        <ScheduleBatchModal
          recipeId={scheduling}
          onClose={() => setScheduling(undefined)}
          onCommitted={(batch) => { setCommitted(batch); setBooked(null); setScheduling(undefined); }}
        />
      )}
    </>
  );
}
