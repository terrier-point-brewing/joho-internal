import { describe, it, expect } from "vitest";
import {
  allocationView,
  batchReserve,
  planShipment,
  pickOverTarget,
  planCreditedWrites,
  completionReconciliation,
  assessWriteOff,
  isDepositBacked,
  WRITE_OFF_WARN_FRACTION,
  type AllocationInput,
  type BatchInput,
  type ShipmentWarning,
} from "./allocationReserve";

function alloc(over: Partial<AllocationInput> = {}): AllocationInput {
  return { id: "a1", batchId: "b1", channel: "contract_brewing", percentage: 75, bookedBbl: 15, exportedBbl: 0, ...over };
}
function batch(over: Partial<BatchInput> = {}): BatchInput {
  return { batchId: "b1", producedBbl: 16, totalExportedBbl: 0, status: "packaging", allocations: [], ...over };
}
function hasType(ws: ShipmentWarning[], t: ShipmentWarning["type"]) {
  return ws.some((w) => w.type === t);
}

describe("isDepositBacked", () => {
  it("only contract_brewing is deposit-backed", () => {
    expect(isDepositBacked("contract_brewing")).toBe(true);
    expect(isDepositBacked("distribution")).toBe(false);
    expect(isDepositBacked("wholesale")).toBe(false);
    expect(isDepositBacked("safety_stock")).toBe(false);
  });
});

describe("allocationView", () => {
  it("contract, incomplete batch: realizable set, final null, not fulfilled", () => {
    const v = allocationView(alloc({ exportedBbl: 0 }), batch({ producedBbl: 16, status: "packaging" }));
    expect(v.depositBacked).toBe(true);
    expect(v.realizableBbl).toBeCloseTo(12); // 75% × 16
    expect(v.finalEntitlementBbl).toBeNull();
    expect(v.fulfilled).toBe(false);
  });

  it("contract, complete batch: final set, fulfilled when exported ≥ A", () => {
    const complete = batch({ producedBbl: 16, status: "complete" });
    expect(allocationView(alloc({ exportedBbl: 12 }), complete).finalEntitlementBbl).toBeCloseTo(12);
    expect(allocationView(alloc({ exportedBbl: 12 }), complete).fulfilled).toBe(true);
    expect(allocationView(alloc({ exportedBbl: 11 }), complete).fulfilled).toBe(false);
  });

  it("soft allocation: fulfilled against realizable, no deposit backing", () => {
    const soft = alloc({ channel: "distribution", percentage: 50, bookedBbl: null, exportedBbl: 8 });
    const v = allocationView(soft, batch({ producedBbl: 16, status: "packaging" }));
    expect(v.depositBacked).toBe(false);
    expect(v.realizableBbl).toBeCloseTo(8);
    expect(v.fulfilled).toBe(true); // 8 ≥ 8
    expect(allocationView({ ...soft, exportedBbl: 7 }, batch({ producedBbl: 16 })).fulfilled).toBe(false);
  });

  it("zero produced: no NaN", () => {
    const v = allocationView(alloc(), batch({ producedBbl: 0, status: "complete" }));
    expect(v.realizableBbl).toBe(0);
    expect(v.finalEntitlementBbl).toBe(0);
  });

  it("written-off allocation is fulfilled even when under-delivered on an incomplete batch", () => {
    const v = allocationView(alloc({ exportedBbl: 2, writtenOff: true }), batch({ producedBbl: 16, status: "packaging" }));
    expect(v.writtenOff).toBe(true);
    expect(v.fulfilled).toBe(true); // forgiven → closed
  });
});

describe("batchReserve", () => {
  it("reserves the contract owed, computes on-hand and free-to-ship", () => {
    const b = batch({
      producedBbl: 16,
      totalExportedBbl: 4,
      allocations: [
        alloc({ id: "c", channel: "contract_brewing", percentage: 75, bookedBbl: 15, exportedBbl: 3 }),
        alloc({ id: "s", channel: "distribution", percentage: 25, bookedBbl: null, exportedBbl: 1 }),
      ],
    });
    const r = batchReserve(b);
    expect(r.reservedForContractBbl).toBeCloseTo(9);  // 0.75×16 − 3
    expect(r.onHandBbl).toBeCloseTo(12);              // 16 − 4
    expect(r.freeToShipBbl).toBeCloseTo(3);           // 12 − 9
    expect(r.underCovered).toBe(false);               // on-hand 12 ≥ reserve 9
  });

  it("underCovered when a COMPLETE batch can no longer cover what it still owes", () => {
    const b = batch({
      producedBbl: 12,
      totalExportedBbl: 11, // most of it went elsewhere
      status: "complete",
      allocations: [alloc({ channel: "contract_brewing", percentage: 75, bookedBbl: 15, exportedBbl: 2 })],
    });
    // owes 0.75×12 − 2 = 7, holds 12 − 11 = 1
    expect(batchReserve(b).underCovered).toBe(true);
  });

  it("NOT underCovered when a complete batch merely yielded below its booked estimate", () => {
    // Shrinkage is borne pro-rata by the partner: delivering their share of the
    // ACTUAL produced fully settles the deposit, even though 12 < booked 15.
    const b = batch({
      producedBbl: 12,
      totalExportedBbl: 9,
      status: "complete",
      allocations: [alloc({ channel: "contract_brewing", percentage: 75, bookedBbl: 15, exportedBbl: 9 })],
    });
    expect(batchReserve(b).underCovered).toBe(false);
  });

  it("NOT underCovered before the batch is complete (production still climbing)", () => {
    // A batch that hasn't finished packaging (or hasn't started) is expected to
    // sit below its guaranteed total — that is not a shortfall, so no badge.
    expect(batchReserve(batch({ producedBbl: 0, status: "planning",
      allocations: [alloc({ channel: "contract_brewing", percentage: 75, bookedBbl: 15 })] })).underCovered).toBe(false);
    expect(batchReserve(batch({ producedBbl: 8, status: "packaging",
      allocations: [alloc({ channel: "contract_brewing", percentage: 75, bookedBbl: 15 })] })).underCovered).toBe(false);
  });

  it("a written-off contract allocation releases its reserve and clears under-coverage", () => {
    const b = batch({
      producedBbl: 12,
      status: "complete",
      allocations: [alloc({ channel: "contract_brewing", percentage: 75, bookedBbl: 15, exportedBbl: 3, writtenOff: true })],
    });
    const r = batchReserve(b);
    expect(r.reservedForContractBbl).toBe(0); // written off → nothing reserved
    expect(r.underCovered).toBe(false);        // written off → no longer counts toward guarantee
  });

  it("soft-only batch has zero contract reserve", () => {
    const b = batch({ producedBbl: 10, allocations: [alloc({ channel: "wholesale", bookedBbl: null })] });
    const r = batchReserve(b);
    expect(r.reservedForContractBbl).toBe(0);
    expect(r.freeToShipBbl).toBeCloseTo(10);
    expect(r.underCovered).toBe(false);
  });
});

describe("completionReconciliation", () => {
  it("returns null for soft channels (no deposit)", () => {
    const soft = alloc({ channel: "distribution", bookedBbl: null });
    expect(completionReconciliation(soft, batch({ status: "complete" }))).toBeNull();
  });

  it("returns null before the batch is complete", () => {
    expect(completionReconciliation(alloc(), batch({ status: "packaging" }))).toBeNull();
  });

  it("delivering the full share of actual yield satisfies the deposit — NO refund", () => {
    // booked 15 (75% of a planned 20); shrinkage leaves 17 produced → A = 75% × 17 = 12.75.
    // Shipping exactly 12.75 fully settles the deposit; the partner shoulders the
    // shrinkage, so there is no over/under delivery and (crucially) no refund field.
    const complete = batch({ producedBbl: 17, status: "complete" });
    expect(completionReconciliation(alloc({ exportedBbl: 12.75 }), complete)).toEqual({
      finalEntitlementBbl: 12.75,
      overDeliveredBbl: 0,
      underDeliveredBbl: 0,
    });
  });

  it("flags over- and under-delivery against the final entitlement", () => {
    const complete = batch({ producedBbl: 16, status: "complete" }); // A = 75% × 16 = 12
    expect(completionReconciliation(alloc({ exportedBbl: 13 }), complete)).toEqual({
      finalEntitlementBbl: 12, overDeliveredBbl: 1, underDeliveredBbl: 0,
    });
    expect(completionReconciliation(alloc({ exportedBbl: 10 }), complete)).toEqual({
      finalEntitlementBbl: 12, overDeliveredBbl: 0, underDeliveredBbl: 2,
    });
  });
});

describe("assessWriteOff", () => {
  it("contract, incomplete batch: entitlement is the booked deposit", () => {
    const a = assessWriteOff({ depositBacked: true, bookedBbl: 15, finalEntitlementBbl: null, realizableBbl: 12, exportedBbl: 10 });
    expect(a.entitlementBbl).toBe(15);
    expect(a.remainingBbl).toBe(5);
    expect(a.fraction).toBeCloseTo(5 / 15);
    expect(a.exceedsTolerance).toBe(true); // 33% > 10%
    expect(a.fullyDelivered).toBe(false);
  });

  it("contract, complete batch: entitlement is the final actual (A), not the booked estimate", () => {
    // booked 15, but produced only yielded A = 12.75; shipped 12.5 → owed 0.25.
    const a = assessWriteOff({ depositBacked: true, bookedBbl: 15, finalEntitlementBbl: 12.75, realizableBbl: 12.75, exportedBbl: 12.5 });
    expect(a.entitlementBbl).toBe(12.75);
    expect(a.remainingBbl).toBe(0.25);
    expect(a.exceedsTolerance).toBe(false); // 0.25/12.75 ≈ 2% < 10%
  });

  it("warns exactly at the boundary above the tolerance", () => {
    // remaining 1.5 of 10 = 15% > 10% → warn
    const warn = assessWriteOff({ depositBacked: true, bookedBbl: 10, finalEntitlementBbl: 10, realizableBbl: 10, exportedBbl: 8.5 });
    expect(warn.exceedsTolerance).toBe(true);
    // remaining 1.0 of 10 = 10% → NOT above tolerance
    const ok = assessWriteOff({ depositBacked: true, bookedBbl: 10, finalEntitlementBbl: 10, realizableBbl: 10, exportedBbl: 9 });
    expect(ok.exceedsTolerance).toBe(false);
    expect(ok.warnFraction).toBe(WRITE_OFF_WARN_FRACTION);
  });

  it("soft channel: entitlement is the produced-so-far share", () => {
    const a = assessWriteOff({ depositBacked: false, bookedBbl: null, finalEntitlementBbl: null, realizableBbl: 8, exportedBbl: 6 });
    expect(a.entitlementBbl).toBe(8);
    expect(a.remainingBbl).toBe(2);
  });

  it("nothing left to forgive when already fully delivered", () => {
    const a = assessWriteOff({ depositBacked: true, bookedBbl: 15, finalEntitlementBbl: 12, realizableBbl: 12, exportedBbl: 12 });
    expect(a.remainingBbl).toBe(0);
    expect(a.fullyDelivered).toBe(true);
    expect(a.exceedsTolerance).toBe(false);
  });

  it("zero entitlement does not divide by zero", () => {
    const a = assessWriteOff({ depositBacked: false, bookedBbl: null, finalEntitlementBbl: null, realizableBbl: 0, exportedBbl: 0 });
    expect(a.fraction).toBe(0);
    expect(a.remainingBbl).toBe(0);
    expect(a.fullyDelivered).toBe(true);
  });
});

describe("planShipment", () => {
  const contractBatch = (): BatchInput =>
    batch({
      batchId: "b1",
      producedBbl: 16,
      totalExportedBbl: 0,
      allocations: [
        alloc({ id: "A", channel: "contract_brewing", percentage: 75, bookedBbl: 15, exportedBbl: 0 }),
        alloc({ id: "S", channel: "distribution", percentage: 25, bookedBbl: null, exportedBbl: 0 }),
      ],
    });

  it("soft ship within free-to-ship raises no warning", () => {
    const plan = planShipment({
      requestedBbl: 3,
      candidates: [{ allocationId: "S", batchId: "b1", channel: "distribution", bookedRemainingBbl: null }],
      perBatchDrawBbl: [{ batchId: "b1", drawBbl: 3 }],
      batches: [contractBatch()],
    });
    expect(plan.warnings).toHaveLength(0);
    expect(plan.credits).toEqual([{ allocationId: "S", bbl: 3, overAllocation: false }]);
  });

  it("a soft allocation behind a commitment stops at its booking: the rest needs a home", () => {
    // A 4 bbl claim sitting on a share worth more; shipping 5 credits 4.
    const plan = planShipment({
      requestedBbl: 5,
      candidates: [{ allocationId: "S", batchId: "b1", channel: "distribution", bookedRemainingBbl: 4, realizableRemainingBbl: 5.8 }],
      perBatchDrawBbl: [{ batchId: "b1", drawBbl: 5 }],
      batches: [batch({ batchId: "b1", producedBbl: 29, totalExportedBbl: 0, allocations: [] })],
    });
    expect(plan.credits).toEqual([
      { allocationId: "S", bbl: 4, overAllocation: false },
      { allocationId: null, bbl: 1, overAllocation: true },
    ]);
  });

  it("soft ship dipping into contract reserve warns guarantee_coverage", () => {
    const plan = planShipment({
      requestedBbl: 6, // free-to-ship is only 4 (16 onHand − 12 reserved)
      candidates: [{ allocationId: "S", batchId: "b1", channel: "distribution", bookedRemainingBbl: null }],
      perBatchDrawBbl: [{ batchId: "b1", drawBbl: 6 }],
      batches: [contractBatch()],
    });
    expect(hasType(plan.warnings, "guarantee_coverage")).toBe(true);
    expect(hasType(plan.warnings, "over_booked")).toBe(false);
    const w = plan.warnings.find((x) => x.type === "guarantee_coverage")!;
    expect(w).toMatchObject({ batchId: "b1", reservedBbl: 12, onHandAfterBbl: 10, drawBbl: 6 });
  });

  it("contract ship beyond booked with no soft → over_booked + over-delivery credit", () => {
    const b = batch({
      batchId: "b1",
      producedBbl: 16,
      allocations: [alloc({ id: "A", channel: "contract_brewing", percentage: 75, bookedBbl: 15, exportedBbl: 0 })],
    });
    const plan = planShipment({
      requestedBbl: 16,
      candidates: [{ allocationId: "A", batchId: "b1", channel: "contract_brewing", bookedRemainingBbl: 15 }],
      perBatchDrawBbl: [{ batchId: "b1", drawBbl: 16 }],
      batches: [b],
    });
    expect(plan.credits).toEqual([
      { allocationId: "A", bbl: 15, overAllocation: false },
      { allocationId: null, bbl: 1, overAllocation: true },
    ]);
    const w = plan.warnings.find((x) => x.type === "over_booked")!;
    expect(w).toMatchObject({ type: "over_booked", overBbl: 1 });
  });

  it("float dust beyond the last cap rides on that credit instead of becoming an over-delivery row", () => {
    // B-058: 35 cases against a share that missed the request by 0.0002 bbl
    // wrote a 34.9979-case credit plus a 0.0021-case "over-delivery" that sat
    // under the partner as 0.00 bbl needing a home.
    const plan = planShipment({
      requestedBbl: 13.5517,
      candidates: [{ allocationId: "A", batchId: "b1", channel: "contract_brewing", bookedRemainingBbl: 20, realizableRemainingBbl: 13.5515 }],
      perBatchDrawBbl: [{ batchId: "b1", drawBbl: 13.5517 }],
      batches: [contractBatch()],
    });
    expect(plan.credits).toEqual([{ allocationId: "A", bbl: 13.5517, overAllocation: false }]);
    expect(hasType(plan.warnings, "over_booked")).toBe(false);
  });

  it("soft allocation absorbs the remainder → no over_booked", () => {
    const plan = planShipment({
      requestedBbl: 16,
      candidates: [
        { allocationId: "A", batchId: "b1", channel: "contract_brewing", bookedRemainingBbl: 15 },
        { allocationId: "S", batchId: "b1", channel: "distribution", bookedRemainingBbl: null },
      ],
      perBatchDrawBbl: [{ batchId: "b1", drawBbl: 16 }],
      batches: [contractBatch()],
    });
    expect(hasType(plan.warnings, "over_booked")).toBe(false);
    expect(plan.credits).toEqual([
      { allocationId: "A", bbl: 15, overAllocation: false },
      { allocationId: "S", bbl: 1, overAllocation: false },
    ]);
  });

  it("soft allocation is held to its realizable share → over_booked beyond it", () => {
    // Fortnight on B-027: 12.5% of 36.34 produced = 4.54 bbl share. A 6.5 bbl
    // shipment must not park the extra 1.96 on the allocation uncapped.
    const plan = planShipment({
      requestedBbl: 6.5,
      candidates: [{ allocationId: "S", batchId: "b1", channel: "distribution", bookedRemainingBbl: null, realizableRemainingBbl: 4.54 }],
      perBatchDrawBbl: [{ batchId: "b1", drawBbl: 6.5 }],
      batches: [contractBatch()],
    });
    expect(plan.credits).toEqual([
      { allocationId: "S", bbl: 4.54, overAllocation: false },
      { allocationId: null, bbl: 1.96, overAllocation: true },
    ]);
    expect(plan.warnings.find((x) => x.type === "over_booked")).toMatchObject({ overBbl: 1.96 });
  });

  it("a deposit holder consuming its own reserve does not warn", () => {
    const b = batch({
      batchId: "b1",
      producedBbl: 16,
      allocations: [alloc({ id: "A", channel: "contract_brewing", percentage: 75, bookedBbl: 15, exportedBbl: 0 })],
    });
    const plan = planShipment({
      requestedBbl: 12, // exactly A's realizable share
      candidates: [{ allocationId: "A", batchId: "b1", channel: "contract_brewing", bookedRemainingBbl: 15 }],
      perBatchDrawBbl: [{ batchId: "b1", drawBbl: 12 }],
      batches: [b],
    });
    expect(plan.warnings).toHaveLength(0);
  });

  it("COMPLETE batch that can't cover its remaining reserve warns reserve_shortfall", () => {
    const b = batch({
      batchId: "b1",
      producedBbl: 12,
      totalExportedBbl: 11,
      status: "complete",
      allocations: [alloc({ id: "A", channel: "contract_brewing", percentage: 75, bookedBbl: 15, exportedBbl: 2 })],
    });
    const plan = planShipment({
      requestedBbl: 1,
      candidates: [{ allocationId: "A", batchId: "b1", channel: "contract_brewing", bookedRemainingBbl: 13 }],
      perBatchDrawBbl: [{ batchId: "b1", drawBbl: 1 }],
      batches: [b],
    });
    const w = plan.warnings.find((x) => x.type === "reserve_shortfall")!;
    expect(w).toMatchObject({ batchId: "b1", onHandBbl: 1, owedBbl: 7 });
  });

  it("does NOT warn reserve_shortfall while a batch is still packaging", () => {
    const b = batch({
      batchId: "b1",
      producedBbl: 12,
      status: "packaging", // final yield unknown — sub-guarantee is expected, not a shortfall
      allocations: [alloc({ id: "A", channel: "contract_brewing", percentage: 75, bookedBbl: 15, exportedBbl: 0 })],
    });
    const plan = planShipment({
      requestedBbl: 1,
      candidates: [{ allocationId: "A", batchId: "b1", channel: "contract_brewing", bookedRemainingBbl: 15 }],
      perBatchDrawBbl: [{ batchId: "b1", drawBbl: 1 }],
      batches: [b],
    });
    expect(hasType(plan.warnings, "reserve_shortfall")).toBe(false);
  });

  it("multi-batch FIFO: soft draw strands an older batch's deposit", () => {
    const b1 = batch({
      batchId: "b1",
      producedBbl: 8,
      status: "complete",
      totalExportedBbl: 0,
      allocations: [alloc({ id: "C1", channel: "contract_brewing", percentage: 100, bookedBbl: 10, exportedBbl: 0 })],
    });
    const b2 = batch({ batchId: "b2", producedBbl: 10, totalExportedBbl: 0, allocations: [] });
    const plan = planShipment({
      requestedBbl: 12,
      candidates: [{ allocationId: "S", batchId: "b2", channel: "distribution", bookedRemainingBbl: null }],
      perBatchDrawBbl: [
        { batchId: "b1", drawBbl: 8 }, // FIFO drains the older, deposit-guaranteed batch first
        { batchId: "b2", drawBbl: 4 },
      ],
      batches: [b1, b2],
    });
    const cov = plan.warnings.filter((w) => w.type === "guarantee_coverage");
    expect(cov).toHaveLength(1);
    expect(cov[0]).toMatchObject({ batchId: "b1" });
    // b1 still HOLDS everything it owes (8 on hand, 8 reserved) — the draw is
    // what would strand it, which is the guarantee_coverage warning above.
    expect(hasType(plan.warnings, "reserve_shortfall")).toBe(false);
  });

  it("a fully-delivered batch cannot absorb a younger batch's beer (B-041/B-054)", () => {
    // B-041: booked 20, produced 17.0963 after shrinkage, all 17.0963 shipped.
    // Its booked remainder (2.9037) is pure shrinkage — crediting against it once
    // let a later B-054 shipment be logged as B-041 delivery.
    const b1 = batch({
      batchId: "b1",
      producedBbl: 17.0963,
      totalExportedBbl: 17.0963,
      status: "complete",
      allocations: [alloc({ id: "A1", channel: "contract_brewing", percentage: 100, bookedBbl: 20, exportedBbl: 17.0963 })],
    });
    const b2 = batch({
      batchId: "b2",
      producedBbl: 16.2588,
      totalExportedBbl: 7.0968,
      status: "complete",
      allocations: [alloc({ id: "A2", channel: "contract_brewing", percentage: 100, bookedBbl: 20, exportedBbl: 7.0968 })],
    });
    const plan = planShipment({
      requestedBbl: 8.9955, // 54 sixtels, physically drawn from b2
      candidates: [
        { allocationId: "A1", batchId: "b1", channel: "contract_brewing", bookedRemainingBbl: 2.9037, realizableRemainingBbl: 0 },
        { allocationId: "A2", batchId: "b2", channel: "contract_brewing", bookedRemainingBbl: 12.9032, realizableRemainingBbl: 9.162 },
      ],
      perBatchDrawBbl: [{ batchId: "b2", drawBbl: 8.9955 }],
      batches: [b1, b2],
    });
    expect(plan.credits).toEqual([{ allocationId: "A2", bbl: 8.9955, overAllocation: false }]);
  });

  it("soft channel never emits over_booked even when requesting far more", () => {
    const plan = planShipment({
      requestedBbl: 100,
      candidates: [{ allocationId: "S", batchId: "b1", channel: "wholesale", bookedRemainingBbl: null }],
      perBatchDrawBbl: [{ batchId: "b1", drawBbl: 100 }],
      batches: [batch({ batchId: "b1", producedBbl: 100, allocations: [] })],
    });
    expect(hasType(plan.warnings, "over_booked")).toBe(false);
    expect(plan.credits).toEqual([{ allocationId: "S", bbl: 100, overAllocation: false }]);
  });

  it("zero-produced batch in the draw does not throw or NaN", () => {
    const plan = planShipment({
      requestedBbl: 0,
      candidates: [],
      perBatchDrawBbl: [{ batchId: "b1", drawBbl: 0 }],
      batches: [batch({ batchId: "b1", producedBbl: 0, allocations: [] })],
    });
    expect(plan.warnings).toHaveLength(0);
    expect(plan.credits).toHaveLength(0);
  });
});

describe("planShipment — purchased (guest) beer", () => {
  const guest = (): BatchInput => batch({ batchId: "g", producedBbl: 0, totalExportedBbl: 0, status: "complete", allocations: [], purchased: true });

  it("is a plain sale: no over-delivery, no warnings, nothing to home", () => {
    // Fortnight, 2026-12-02: 20 sixtels + 5 halves of CBC-bought Vienna Lager.
    // The placeholder batch has no yield, so the modal asked for share that
    // could not exist and the shipment could not be submitted.
    const plan = planShipment({
      requestedBbl: 5.83,
      candidates: [{ allocationId: "old", batchId: "b27", channel: "distribution", bookedRemainingBbl: 0, realizableRemainingBbl: 0 }],
      perBatchDrawBbl: [{ batchId: "g", drawBbl: 5.83 }],
      batches: [guest()],
    });
    expect(plan.warnings).toHaveLength(0);
    expect(plan.credits).toEqual([{ allocationId: null, bbl: 5.83, overAllocation: false, purchased: true, batchIds: ["g"] }]);
  });

  it("mixed with a brewed lot: only the brewed beer past the share is over-delivery, on the brewed batch", () => {
    const plan = planShipment({
      requestedBbl: 5,
      candidates: [{ allocationId: "S", batchId: "b1", channel: "distribution", bookedRemainingBbl: null, realizableRemainingBbl: 1 }],
      perBatchDrawBbl: [{ batchId: "b1", drawBbl: 2 }, { batchId: "g", drawBbl: 3 }],
      batches: [batch({ batchId: "b1", producedBbl: 10, totalExportedBbl: 0, allocations: [] }), guest()],
    });
    expect(plan.credits).toEqual([
      { allocationId: "S", bbl: 1, overAllocation: false },
      { allocationId: null, bbl: 3, overAllocation: false, purchased: true, batchIds: ["g"] },
      { allocationId: null, bbl: 1, overAllocation: true, batchIds: ["b1"] },
    ]);
    const writes = planCreditedWrites(plan, {
      candidates: [{ allocationId: "S", batchId: "b1", channel: "contract_brewing", bookedRemainingBbl: null }],
      depleted: [{ batchId: "b1", depletedQty: 2 }, { batchId: "g", depletedQty: 3 }],
      quantity: 5, overDeliveryChannel: "contract_brewing", purchasedChannel: "distribution",
    });
    expect(writes.map((w) => [w.batchId, w.allocationId, w.channel, w.bbl, w.overAllocation])).toEqual([
      ["b1", "S", "contract_brewing", 1, false],
      ["g", null, "distribution", 3, false],
      ["b1", null, "contract_brewing", 1, true],
    ]);
  });
});

describe("planCreditedWrites", () => {
  it("attributes an allocation credit to its batch and assigns full quantity", () => {
    const candidates = [{ allocationId: "A", batchId: "b1", channel: "contract_brewing" as const, bookedRemainingBbl: 15 }];
    const plan = { credits: [{ allocationId: "A", bbl: 12, overAllocation: false, shippedBeforeDeposit: false }], warnings: [] };
    const writes = planCreditedWrites(plan, {
      candidates,
      depleted: [{ batchId: "b1", depletedQty: 12 }],
      quantity: 12,
      overDeliveryChannel: "distribution",
    });
    expect(writes).toEqual([
      { batchId: "b1", allocationId: "A", channel: "contract_brewing", bbl: 12, qty: 12, overAllocation: false, shippedBeforeDeposit: false },
    ]);
  });

  it("splits over-delivery across drawn batches, flags it, and quantities sum to the shipment", () => {
    const candidates = [{ allocationId: "A", batchId: "b1", channel: "contract_brewing" as const, bookedRemainingBbl: 15 }];
    const plan = {
      credits: [
        { allocationId: "A", bbl: 15, overAllocation: false },
        { allocationId: null, bbl: 5, overAllocation: true },
      ],
      warnings: [],
    };
    const writes = planCreditedWrites(plan, {
      candidates,
      depleted: [{ batchId: "b1", depletedQty: 10 }, { batchId: "b2", depletedQty: 10 }],
      quantity: 20,
      overDeliveryChannel: "distribution",
    });
    expect(writes.map((w) => ({ b: w.batchId, a: w.allocationId, bbl: w.bbl, over: w.overAllocation }))).toEqual([
      { b: "b1", a: "A", bbl: 15, over: false },
      { b: "b1", a: null, bbl: 2.5, over: true },
      { b: "b2", a: null, bbl: 2.5, over: true },
    ]);
    expect(writes.reduce((s, w) => s + w.qty, 0)).toBeCloseTo(20);
  });
});

describe("owed is capped at booked on an over-yielding batch (the #542 rule)", () => {
  // The B-022 shape: 40 bbl batch over-yields to 29.10 produced; Argus booked
  // 15 at 75%. Share = 21.83, but crediting stops at booked — 15 shipped IS
  // the whole deal, and must read fulfilled.
  it("allocationView: fulfilled once exported reaches min(share, booked)", () => {
    const a = alloc({ percentage: 75, bookedBbl: 15, exportedBbl: 15 });
    const b = batch({ producedBbl: 29.1, status: "complete", allocations: [a] });
    expect(allocationView(a, b).fulfilled).toBe(true);
  });

  it("batchReserve: the surplus above booked is free to ship, not reserved", () => {
    const a = alloc({ percentage: 75, bookedBbl: 15, exportedBbl: 15 });
    const b = batch({ producedBbl: 29.1, totalExportedBbl: 19, status: "complete", allocations: [a] });
    const r = batchReserve(b);
    expect(r.reservedForContractBbl).toBeCloseTo(0);
    expect(r.underCovered).toBe(false);
  });

  it("completionReconciliation: no phantom under-delivery beyond booked", () => {
    const a = alloc({ percentage: 75, bookedBbl: 15, exportedBbl: 15 });
    const b = batch({ producedBbl: 29.1, status: "complete", allocations: [a] });
    const rec = completionReconciliation(a, b)!;
    expect(rec.finalEntitlementBbl).toBeCloseTo(15);
    expect(rec.underDeliveredBbl).toBeCloseTo(0);
    expect(rec.overDeliveredBbl).toBeCloseTo(0);
  });

  // The Wiggo! shape: under-yield — booked 10, share 7.45. The cap must NOT
  // bind; owed stays the share and the partner bears pro-rata shrinkage.
  it("under-yield unchanged: owed = share, 0.48 still due at 6.97 shipped", () => {
    const a = alloc({ percentage: 50, bookedBbl: 10, exportedBbl: 6.97 });
    const b = batch({ producedBbl: 14.9, status: "complete", allocations: [a] });
    expect(allocationView(a, b).fulfilled).toBe(false);
    const rec = completionReconciliation(a, b)!;
    expect(rec.finalEntitlementBbl).toBeCloseTo(7.45);
    expect(rec.underDeliveredBbl).toBeCloseTo(0.48);
  });
});

// B-034: two batches of one recipe, same distributor on both. Oldest-first with
// an uncapped soft channel put every keg on the older batch, so the newer
// batch's commitment could never close.
describe("planShipment — back-to-back batches of one recipe", () => {
  const older = { allocationId: "old", batchId: "b29", channel: "distribution" as const, bookedRemainingBbl: null, realizableRemainingBbl: 0 };
  const newer = { allocationId: "new", batchId: "b34", channel: "distribution" as const, bookedRemainingBbl: null, realizableRemainingBbl: 3.26 };

  it("credits the batch the beer is drawn from before an older one", () => {
    const plan = planShipment({
      requestedBbl: 3,
      candidates: [{ ...older, realizableRemainingBbl: 3.15 }, newer],
      perBatchDrawBbl: [{ batchId: "b34", drawBbl: 3 }],
      batches: [],
    });
    expect(plan.credits).toEqual([{ allocationId: "new", bbl: 3, overAllocation: false }]);
  });

  it("fills each soft share, drawn batch first; the rest is over-delivery that needs a home", () => {
    // Parking the overflow on the drawn allocation uncapped let Fortnight's
    // 12.5% of B-027 carry 52% of the batch with the breakdown unchanged.
    const plan = planShipment({
      requestedBbl: 7.33,
      candidates: [{ ...older, realizableRemainingBbl: 1 }, newer],
      perBatchDrawBbl: [{ batchId: "b34", drawBbl: 7.33 }],
      batches: [],
    });
    // The older batch was not drawn, so its leftover share cannot absorb
    // any of this beer either: everything past the drawn share needs a home.
    expect(plan.credits).toEqual([
      { allocationId: "new", bbl: 3.26, overAllocation: false },
      { allocationId: null, bbl: 4.07, overAllocation: true },
    ]);
    expect(plan.warnings.find((x) => x.type === "over_booked")).toMatchObject({ overBbl: 4.07 });
  });

  it("a filled older soft allocation no longer absorbs the shipment", () => {
    const plan = planShipment({
      requestedBbl: 2,
      candidates: [older, newer],
      perBatchDrawBbl: [],
      batches: [],
    });
    expect(plan.credits).toEqual([{ allocationId: "new", bbl: 2, overAllocation: false }]);
  });

  it("a contract allocation on a batch that was not drawn is never credited", () => {
    const plan = planShipment({
      requestedBbl: 2,
      candidates: [
        { allocationId: "C", batchId: "b29", channel: "contract_brewing", bookedRemainingBbl: 5, realizableRemainingBbl: 5 },
        newer,
      ],
      perBatchDrawBbl: [{ batchId: "b34", drawBbl: 2 }],
      batches: [],
    });
    expect(plan.credits).toEqual([{ allocationId: "new", bbl: 2, overAllocation: false }]);
  });

  it("contract still outranks soft when both sit on the drawn batch", () => {
    const plan = planShipment({
      requestedBbl: 2,
      candidates: [
        newer,
        { allocationId: "C", batchId: "b34", channel: "contract_brewing", bookedRemainingBbl: 5, realizableRemainingBbl: 5 },
      ],
      perBatchDrawBbl: [{ batchId: "b34", drawBbl: 2 }],
      batches: [],
    });
    expect(plan.credits).toEqual([{ allocationId: "C", bbl: 2, overAllocation: false }]);
  });

  it("Argus B-059 kegs (Oct 24): the spent drawn share does not spill onto a fermenting batch", () => {
    const plan = planShipment({
      requestedBbl: 5.9979,
      candidates: [
        { allocationId: "b032", batchId: "b32", channel: "contract_brewing", bookedRemainingBbl: 6.0025, realizableRemainingBbl: 0.0007 },
        { allocationId: "b059", batchId: "b59", channel: "contract_brewing", bookedRemainingBbl: 6.8026, realizableRemainingBbl: 3.9715 },
        { allocationId: "b075", batchId: "b75", channel: "contract_brewing", bookedRemainingBbl: 20, realizableRemainingBbl: 20 },
      ],
      perBatchDrawBbl: [{ batchId: "b59", drawBbl: 5.9979 }],
      batches: [],
    });
    expect(plan.credits).toEqual([
      { allocationId: "b059", bbl: 3.9715, overAllocation: false },
      { allocationId: null, bbl: 2.0264, overAllocation: true },
    ]);
  });
});

describe("pickOverTarget", () => {
  const draw = [{ batchId: "B-062", drawBbl: 7.33 }];
  it("grows the partner's contract allocation on the drawn batch first", () => {
    const t = pickOverTarget(
      [
        { allocationId: "dist-062", batchId: "B-062", channel: "distribution" },
        { allocationId: "ctr-062", batchId: "B-062", channel: "contract_brewing" },
      ],
      draw,
      [],
    );
    expect(t).toEqual({ allocationId: "ctr-062", batchId: "B-062" });
  });
  it("never homes the extra on an allocation of another batch", () => {
    // Fortnight's Epic Hazy kegs were all B-062; its only allocations with
    // credit left sat on B-029, a batch already credited past what it packaged.
    const t = pickOverTarget(
      [{ allocationId: "dist-029", batchId: "B-029", channel: "distribution" }],
      draw,
      [],
    );
    expect(t).toBeNull();
  });
  it("falls back to a fully credited allocation on the drawn batch", () => {
    const t = pickOverTarget(
      [{ allocationId: "dist-029", batchId: "B-029", channel: "distribution" }],
      draw,
      [{ allocationId: "spent-062", batchId: "B-062" }, { allocationId: "ctr-029", batchId: "B-029" }],
    );
    expect(t).toEqual({ allocationId: "spent-062", batchId: "B-062" });
  });
});
