// lib/square/createGate.ts
//
// Whether the app may create items in the live Square catalog.
//
// SHUT. The owner decided on 2026-12-21 that the app may create items in
// Square, create-only. What has not happened yet is the first real one: the
// request this builds has been checked field by field against items that
// already exist, but nothing has ever been sent. Until one beer has been
// created with a person watching, "Create in Square" shows exactly what it
// would send and stops there.
//
// Opening this is a decision, not a code tidy-up. Before flipping it:
//   1. Pick one beer and read its preview on Settings -> Catalog.
//   2. Shut the inventory push (PUSH_TO_SQUARE_ENABLED in pushGate.ts) for the
//      trial, so a brand-new item's count is not written in the same hour.
//   3. Flip this, create that one beer, and look at it in the Square Dashboard:
//      category, taxes, prices, and that selling a pour takes stock from Draft.
//   4. Re-open the push the way pushGate.ts describes.
// TRIAL 2026-12-21: open for the one approved trial (Oatmeal Stout draft).
export const CREATE_IN_SQUARE_ENABLED = true;
