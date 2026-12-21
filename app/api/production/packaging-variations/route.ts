import { NextRequest, NextResponse } from "next/server";
import { requirePermission, CAP } from "@/lib/auth";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { PACKAGING_VARIATION_SELECT, validateFormat, validateBreaksInto, computeTotalVolumeFlOz, resolveVariationName } from "@/lib/production/packagingVariations";

export const dynamic = "force-dynamic";

export async function GET() {
  const supabase = await createSupabaseServerClient();

  const { data, error } = await supabase
    .from("packaging_variations")
    .select(PACKAGING_VARIATION_SELECT)
    .order("name");
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json(data);
}

export async function POST(req: NextRequest) {
  try { await requirePermission(CAP.recipesOperate); } catch (res) { return res as Response; }

  const supabase = await createSupabaseServerClient();
  const body = await req.json();
  // `name` is not read from the body: a variation's name is derived from its
  // container, label and format (lib/production/variationNaming.ts).
  const { container_id, format, lid_id, paktech_id, tray_id, label_id, partner_id, breaks_into_variation_id } = body;

  if (!container_id || !format) {
    return NextResponse.json({ error: "container_id and format are required" }, { status: 400 });
  }

  const formatError = validateFormat(format, paktech_id || null, tray_id || null);
  if (formatError) return NextResponse.json({ error: formatError }, { status: 400 });

  let breaksIntoTarget = null;
  if (breaks_into_variation_id) {
    const { data } = await supabase
      .from("packaging_variations")
      .select("format, container_id, lid_id, label_id, partner_id")
      .eq("id", breaks_into_variation_id)
      .single();
    breaksIntoTarget = data ?? null;
  }
  const breaksIntoError = validateBreaksInto(format, breaks_into_variation_id || null, breaksIntoTarget, {
    container_id, lid_id: lid_id || null, label_id: label_id || null, partner_id: partner_id || null,
  });
  if (breaksIntoError) return NextResponse.json({ error: breaksIntoError }, { status: 400 });

  const { data: container } = await supabase
    .from("packaging_items")
    .select("type")
    .eq("id", container_id)
    .single();
  if (!container || (container.type !== "keg" && container.type !== "can")) {
    return NextResponse.json({ error: "container_id must reference a packaging_items row of type keg or can" }, { status: 400 });
  }

  if (container.type === "can" && !lid_id) {
    return NextResponse.json({ error: "lid_id is required for can packaging variations" }, { status: 400 });
  }

  const total_volume_fl_oz = await computeTotalVolumeFlOz(supabase, {
    container_id, format, tray_id: tray_id || null, paktech_id: paktech_id || null,
  });

  const name = await resolveVariationName(supabase, { container_id, label_id: label_id || null, format });
  if (!name) return NextResponse.json({ error: "Could not name this variation: its container was not found" }, { status: 400 });

  const { data, error } = await supabase
    .from("packaging_variations")
    .insert({
      container_id,
      format,
      lid_id: lid_id || null,
      paktech_id: paktech_id || null,
      tray_id: tray_id || null,
      label_id: label_id || null,
      partner_id: partner_id || null,
      breaks_into_variation_id: breaks_into_variation_id || null,
      name,
      total_volume_fl_oz,
    })
    .select(PACKAGING_VARIATION_SELECT)
    .single();

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json(data, { status: 201 });
}
