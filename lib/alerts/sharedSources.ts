/**
 * One run of each alert source, shared by everyone who asks for it at about the
 * same time.
 *
 * The checklist dock reads the whole list on every screen, for every person,
 * once a minute and after every save. That is about 60 queries each time, for
 * answers that are the same whoever asks: a source reads with the service role
 * and never sees the caller. Which sources a person may open is still decided
 * per person, in collectAlerts, before any of this is reached.
 *
 * Held in this server instance's memory only. `fresh` is for the read that
 * follows a save: it must not be handed an answer worked out before it.
 */
import type { AlertItem, AlertSource } from "./types";

/** Matches the browser's own staleTime for the list (useHomeAlerts). */
const SHARE_FOR_MS = 15_000;

interface Shared {
  today: string;
  startedAt: number;
  items: Promise<AlertItem[]>;
}

export function createSourceSharer() {
  const runs = new Map<string, Shared>();

  return function share(sources: AlertSource[], { fresh = false }: { fresh?: boolean } = {}): AlertSource[] {
    return sources.map((source) => ({
      ...source,
      load(admin, ctx) {
        const known = runs.get(source.key);
        if (!fresh && known && known.today === ctx.today && Date.now() - known.startedAt < SHARE_FOR_MS) {
          return known.items;
        }
        const run: Shared = { today: ctx.today, startedAt: Date.now(), items: source.load(admin, ctx) };
        runs.set(source.key, run);
        // A failure is this caller's to report and nobody else's to inherit.
        run.items.catch(() => {
          if (runs.get(source.key) === run) runs.delete(source.key);
        });
        return run.items;
      },
    }));
  };
}

export const shareSources = createSourceSharer();
