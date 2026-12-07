"use client";

import type { ReactNode } from "react";
import { Modal } from "@/app/components/ui/Modal";
import Banner from "@/app/components/ui/Banner";

/** A button's name, drawn like the button so it can be matched to the card by eye. */
function Btn({ children }: { children: ReactNode }) {
  return (
    <span className="inline-block rounded border border-line-strong bg-surface px-1.5 py-0.5 text-xs font-medium text-strong whitespace-nowrap">
      {children}
    </span>
  );
}

/** One action: the button, when to reach for it, then the steps. */
function Action({
  button,
  when,
  steps,
  note,
}: {
  button: string;
  when: string;
  steps: ReactNode[];
  note?: ReactNode;
}) {
  return (
    <section className="rounded-lg border border-line bg-surface/40 p-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Btn>{button}</Btn>
        <p className="text-sm font-medium text-strong">{when}</p>
      </div>
      <ol className="mt-3 ml-5 list-decimal space-y-1.5 text-sm text-body leading-relaxed marker:text-faint">
        {steps.map((step, i) => <li key={i}>{step}</li>)}
      </ol>
      {note && <p className="mt-3 text-xs text-muted leading-relaxed">{note}</p>}
    </section>
  );
}

/**
 * How-to for the tap cards. Written for whoever is running the taproom that
 * day, so it names the button, when to press it, and what to do in Square —
 * not how the booking works underneath. One card per button, steps only.
 */
export default function DraftStatsHelp({
  onClose,
  canSetUpTaps,
}: {
  onClose: () => void;
  canSetUpTaps: boolean;
}) {
  return (
    <Modal title="How to use Draft Stats" onClose={onClose} wide>
      <div className="space-y-3">
        <Banner tone="info">
          <p className="font-semibold">Nothing changes until Draft Restock is rung.</p>
          <p className="mt-1">
            Every button below only saves a change. It takes effect the next time Draft Restock is rung for that
            tap in Square — so ring it every time a keg goes on, including the first. Assigning a beer to a tap on
            its own books no inventory.
          </p>
        </Banner>

        {/* The mechanism, in one place — the cards and modals only state outcomes. */}
        <details className="rounded-lg border border-line bg-surface/40 px-4 py-3 text-sm text-body">
          <summary className="cursor-pointer font-medium text-strong select-none">What a ring does</summary>
          <ul className="mt-2 ml-5 list-disc space-y-1.5 leading-relaxed marker:text-faint">
            <li>Pulls one keg of the tap&rsquo;s set size out of cold storage and onto the excise record.</li>
            <li>Writes off whatever was left of the old keg as loss (same beer, new size: nothing is written off).</li>
            <li>Recounts the tap&rsquo;s draft item in Square to the new keg&rsquo;s full volume — the fl oz shown next to each keg size.</li>
            <li>Retiring a beer only stops it being suggested for brewing. Putting it back on a tap un-retires it.</li>
          </ul>
        </details>

        <Action
          button="Mark Retired"
          when="We're done brewing this beer for now"
          steps={[
            <>Press <Btn>Mark Retired</Btn> on the tap.</>,
            "The tap keeps pouring. The beer just stops being suggested for brewing.",
          ]}
          note={<>Undo with <Btn>Unretire</Btn>. Putting the beer back on a tap also un-retires it.</>}
        />

        <Action
          button="Swap beer"
          when="A different beer is going on this tap"
          steps={[
            <>Press <Btn>Swap beer</Btn>, then pick the new beer and its keg size.</>,
            "Change the keg.",
            <>Ring <span className="font-medium">Draft Restock</span> for that tap in Square.</>,
            <><span className="font-medium">Rename that tap&rsquo;s Draft Restock line in Square</span> to the new beer.</>,
          ]}
          note="Until the restock is rung the card still shows the old beer."
        />

        <Action
          button="Change keg size"
          when="Same beer, but the next keg is a different size"
          steps={[
            <>Press <Btn>Change keg size</Btn> and pick the new size.</>,
            "Change the keg.",
            <>Ring <span className="font-medium">Draft Restock</span> for that tap in Square.</>,
          ]}
          note="Each card shows the keg size the tap is set to right now."
        />

        <Action
          button="Set beer"
          when="Putting a beer on an empty tap"
          steps={[
            <>Press <Btn>Set beer</Btn>, then pick the beer and its keg size.</>,
            "Put the keg on.",
            <>Ring <span className="font-medium">Draft Restock</span> for that tap in Square.</>,
          ]}
          note="The tap shows as empty until the restock is rung."
        />

        <Action
          button="Trade taps"
          when="A keg that's already pouring moves to a different tap"
          steps={[
            <>Press <Btn>Trade taps</Btn> on either tap and pick the other one. An empty tap works too.</>,
            <><span className="font-medium">Rename both taps&rsquo; Draft Restock lines in Square</span> to match.</>,
          ]}
          note="Works right away. Do not ring Draft Restock — no new keg went on, and nothing is written off."
        />

        <Action
          button="Cancel"
          when="Queued the wrong thing"
          steps={[
            <>Press <Btn>Cancel</Btn> next to the queued beer on the card.</>,
          ]}
          note="Only works before the restock is rung. Nothing has moved yet, so there is nothing else to undo."
        />

        {/* A new beer crosses two jobs. Named here so nobody waits on the other. */}
        <section className="rounded-lg border border-line bg-surface/40 p-4">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <Btn>New recipe</Btn>
            <p className="text-sm font-medium text-strong">A beer we haven&rsquo;t sold before is going on tap</p>
          </div>
          <p className="mt-2 text-sm text-body leading-relaxed">
            The brewer makes the recipe and the stock. The taproom manager makes it sellable. Until both are done the
            beer cannot be set on a tap.
          </p>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <div className="rounded-md border border-line/60 p-3">
              <p className="text-xs font-semibold uppercase tracking-wide text-muted">Brewer</p>
              <ol className="mt-2 ml-5 list-decimal space-y-1.5 text-sm text-body leading-relaxed marker:text-faint">
                <li>Create the recipe in Production, with its keg sizes.</li>
                <li>Brew and package it so kegs are in stock.</li>
              </ol>
            </div>
            <div className="rounded-md border border-line/60 p-3">
              <p className="text-xs font-semibold uppercase tracking-wide text-muted">Taproom manager</p>
              <ol className="mt-2 ml-5 list-decimal space-y-1.5 text-sm text-body leading-relaxed marker:text-faint">
                <li>In Square, add the beer&rsquo;s draft item and its keg variations.</li>
                <li>
                  Open <span className="font-medium">Settings &rsaquo; Catalog</span>, find the recipe, and link each
                  packaging to its Square item. Accept the suggestion if it is right.
                </li>
                <li>Come back here and <Btn>Set beer</Btn> or <Btn>Swap beer</Btn> as usual.</li>
              </ol>
            </div>
          </div>
          <p className="mt-3 text-xs text-muted leading-relaxed">
            Without the Square link the keg cannot be booked or recounted when Draft Restock is rung. Reach the
            taproom manager, not the brewer, if a new beer is missing from a tap&rsquo;s picker.
          </p>
        </section>

        {/* Hidden from whoever can't do it — nothing to ask an admin for. */}
        {canSetUpTaps && (
          <section className="rounded-lg border border-dashed border-line-strong p-4">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <Btn>Configure Taps</Btn>
              <p className="text-sm font-medium text-strong">Tap setup</p>
            </div>
            <p className="mt-2 text-sm text-body leading-relaxed">
              Number of taps, each tap&rsquo;s Square Draft Restock line and its keg size. A wrong setting here
              stops kegs being booked.
            </p>
          </section>
        )}

        <div className="flex justify-end pt-1">
          <button type="button" onClick={onClose} className="btn-primary">Got it</button>
        </div>
      </div>
    </Modal>
  );
}
