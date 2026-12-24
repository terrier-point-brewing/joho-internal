/**
 * The proxy's "is anyone signed in?" check, without a trip to Supabase every
 * time.
 *
 * proxy.ts runs on every request, in the region nearest the person rather than
 * the one nearest the database. Asking Supabase who they are from there cost
 * about half a second per request for someone in Asia, before the route had
 * even started.
 *
 * The access token is signed, so its signature and expiry are checked here with
 * the project's public key (getClaims). A signature cannot say that the session
 * was ended since, and a number of API routes rely on the proxy as their only
 * sign-in check, so each session is still confirmed with Supabase once a
 * minute. That minute is the longest a removed login keeps working.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

const CONFIRM_EVERY_MS = 60_000;
/** Cleared outright past this many, so a long-lived instance cannot grow forever. */
const MAX_REMEMBERED = 1_000;

export interface ProxySession {
  /** app_metadata.portal_partner: an external partner login, confined to the portal. */
  portalPartner: boolean;
}

type AuthReader = Pick<SupabaseClient["auth"], "getClaims" | "getUser">;

const confirmed = new Map<string, { at: number; portalPartner: boolean }>();

export async function readProxySession(auth: AuthReader, now: number = Date.now()): Promise<ProxySession | null> {
  const { data } = await auth.getClaims();
  const claims = data?.claims;
  const sessionId = claims?.session_id;

  if (claims && sessionId) {
    const known = confirmed.get(sessionId);
    if (known && now - known.at < CONFIRM_EVERY_MS) {
      // Either answer confines: the token may be newer than the last
      // confirmation, or the confirmation newer than the token.
      return { portalPartner: known.portalPartner || claims.app_metadata?.portal_partner === true };
    }
  }

  const { data: { user } } = await auth.getUser();
  if (!user) {
    if (sessionId) confirmed.delete(sessionId);
    return null;
  }
  const portalPartner = user.app_metadata?.portal_partner === true;
  if (sessionId) {
    if (confirmed.size >= MAX_REMEMBERED) confirmed.clear();
    confirmed.set(sessionId, { at: now, portalPartner });
  }
  return { portalPartner };
}
