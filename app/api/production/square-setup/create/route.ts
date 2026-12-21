import { NextRequest, NextResponse } from "next/server";
import { revalidateTag } from "next/cache";
import { requirePermission, CAP } from "@/lib/auth";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { CreateRefused, createInSquare, previewCreateInSquare } from "@/lib/square/catalogCreate.server";
import { SquareApiError } from "@/lib/square/client";

export const dynamic = "force-dynamic";

/**
 * POST /api/production/square-setup/create
 *
 *   { recipe_id, prices?, dry_run: true }            what would be created
 *   { recipe_id, prices?, idempotency_key }          create it, and link it
 *
 * `prices` is `{ "<packaging>:<variation name>": cents }`; anything left out
 * takes the price most existing items charge for that variation.
 *
 * Same gate as linking a Square item by hand. The live half additionally needs
 * CREATE_IN_SQUARE_ENABLED (lib/square/createGate.ts), which ships shut.
 */
export async function POST(req: NextRequest) {
  try { await requirePermission(CAP.catalogOperate); } catch (res) { return res as Response; }

  const body = (await req.json().catch(() => ({}))) as {
    recipe_id?: unknown; prices?: unknown; dry_run?: unknown; idempotency_key?: unknown;
  };
  if (typeof body.recipe_id !== "string" || !body.recipe_id) {
    return NextResponse.json({ error: "recipe_id is required" }, { status: 400 });
  }
  const prices: Record<string, number> = {};
  if (body.prices && typeof body.prices === "object") {
    for (const [k, v] of Object.entries(body.prices as Record<string, unknown>)) {
      if (typeof v !== "number" || !Number.isInteger(v) || v <= 0) {
        return NextResponse.json({ error: `The price for ${k.split(":")[1] ?? k} must be more than zero.` }, { status: 400 });
      }
      prices[k] = v;
    }
  }

  // The service client: the plan reads the mapping grid and, when live, writes
  // the catalog mirror, which staff sessions cannot.
  const db = createSupabaseAdminClient();
  try {
    if (body.dry_run === true) {
      return NextResponse.json(await previewCreateInSquare(db, body.recipe_id, prices));
    }
    if (typeof body.idempotency_key !== "string" || body.idempotency_key.length < 8) {
      return NextResponse.json({ error: "idempotency_key is required" }, { status: 400 });
    }
    const result = await createInSquare(db, body.recipe_id, prices, body.idempotency_key);
    revalidateTag("square-catalog", "max");
    return NextResponse.json(result, { status: 201 });
  } catch (e) {
    if (e instanceof CreateRefused) return NextResponse.json({ error: e.message }, { status: e.status });
    if (e instanceof SquareApiError) return NextResponse.json({ error: `Square refused: ${e.message}` }, { status: 502 });
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
  }
}
