import { describe, it, expect, vi } from "vitest";
import { readProxySession } from "./proxySession";

type Auth = Parameters<typeof readProxySession>[0];

function fakeAuth(opts: { sessionId?: string; claimsPartner?: boolean; user?: { partner?: boolean } | null }) {
  const state = { user: opts.user === undefined ? {} : opts.user };
  const getUser = vi.fn(async () => ({
    data: { user: state.user && { app_metadata: { portal_partner: state.user.partner } } },
  }));
  const getClaims = vi.fn(async () => ({
    data: opts.sessionId
      ? { claims: { session_id: opts.sessionId, app_metadata: { portal_partner: opts.claimsPartner } } }
      : null,
  }));
  return { auth: { getUser, getClaims } as unknown as Auth, getUser, state };
}

describe("readProxySession", () => {
  it("confirms a session with Supabase once, then trusts the signed token for a minute", async () => {
    const { auth, getUser } = fakeAuth({ sessionId: "s-once" });
    expect(await readProxySession(auth, 0)).toEqual({ portalPartner: false });
    expect(await readProxySession(auth, 59_000)).toEqual({ portalPartner: false });
    expect(getUser).toHaveBeenCalledTimes(1);
  });

  it("turns away a removed login within the minute", async () => {
    const { auth, state } = fakeAuth({ sessionId: "s-removed" });
    await readProxySession(auth, 0);
    state.user = null;
    expect(await readProxySession(auth, 60_000)).toBeNull();
    // And it is not remembered as good afterwards.
    expect(await readProxySession(auth, 60_001)).toBeNull();
  });

  it("does not let an unverifiable token use somebody's confirmation", async () => {
    const { auth, getUser } = fakeAuth({ user: null });
    expect(await readProxySession(auth, 0)).toBeNull();
    expect(getUser).toHaveBeenCalledTimes(1);
  });

  it("confines a partner whichever of the token and Supabase says so", async () => {
    const byToken = fakeAuth({ sessionId: "s-token", claimsPartner: true, user: { partner: false } });
    await readProxySession(byToken.auth, 0);
    expect(await readProxySession(byToken.auth, 1)).toEqual({ portalPartner: true });

    const bySupabase = fakeAuth({ sessionId: "s-supabase", claimsPartner: false, user: { partner: true } });
    expect(await readProxySession(bySupabase.auth, 0)).toEqual({ portalPartner: true });
    expect(await readProxySession(bySupabase.auth, 1)).toEqual({ portalPartner: true });
  });
});
