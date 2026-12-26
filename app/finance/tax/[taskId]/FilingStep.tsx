// One numbered step of filing a return.
//
// Every step has the same parts in the same place — its number, what it is,
// where it stands — so the page reads top to bottom as a list of things to do. The
// shape follows the month-end close's `CloseStep`, as a card because each step
// here carries its own controls.

import { type ReactNode } from "react";
import Card from "@/app/components/ui/Card";
import Badge from "@/app/components/ui/Badge";
import type { Tone } from "@/app/components/ui/tone";

export type FilingStepStatus = "done" | "todo" | "attention" | "working" | "locked";

const STATUS: Record<FilingStepStatus, { label: string; tone: Tone }> = {
  done: { label: "Done", tone: "success" },
  todo: { label: "To do", tone: "accent" },
  attention: { label: "Needs attention", tone: "danger" },
  working: { label: "Working…", tone: "neutral" },
  locked: { label: "Finish step 1 first", tone: "neutral" },
};

export default function FilingStep({
  n,
  title,
  status,
  lockedLabel,
  children,
}: {
  n: number;
  title: string;
  status: FilingStepStatus;
  /** What a locked step is waiting for, when that is not step 1. */
  lockedLabel?: string;
  children?: ReactNode;
}) {
  const s = STATUS[status];
  return (
    <Card className="flex flex-col gap-3">
      <div className="flex items-center gap-2 flex-wrap">
        <span className="text-sm text-faint font-mono tabular-nums">{n}.</span>
        <h3 className="text-sm font-semibold text-strong">{title}</h3>
        <Badge tone={s.tone}>{(status === "locked" && lockedLabel) || s.label}</Badge>
      </div>
      {status !== "locked" && children}
    </Card>
  );
}

/** The step's instructions, numbered so they can be followed with a finger. */
export function HowTo({ steps }: { steps: string[] }) {
  return (
    <ol className="list-decimal pl-5 space-y-1 text-sm text-body max-w-prose">
      {steps.map((s, i) => (
        <li key={i}>{s}</li>
      ))}
    </ol>
  );
}
