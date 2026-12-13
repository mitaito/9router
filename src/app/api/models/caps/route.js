import { NextResponse } from "next/server";
import { getCapabilitiesForModel } from "open-sse/providers/capabilities.js";
import { ALIAS_TO_ID } from "@/shared/constants/providers";

export const dynamic = "force-dynamic";

// Cap the request so a runaway caller cannot ask the server to resolve an
// unbounded number of models. A combos page references at most a few hundred.
const MAX_IDS = 2000;

// Resolve capabilities for a "provider/model" or bare model id. Runs on the
// server, where instrumentation.js has installed the synced models.dev catalog
// (setCatalogSource → globalThis). A browser-side call to getCapabilitiesForModel
// cannot see that catalog, so catalog-only limits would fall back to the 128k
// floor; resolving here keeps the client's numbers correct without shipping the
// whole 1.5k-model list to the page.
function resolveCaps(fullId) {
  if (!fullId || typeof fullId !== "string") return null;
  const slash = fullId.indexOf("/");
  const alias = slash === -1 ? null : fullId.slice(0, slash);
  const model = slash === -1 ? fullId : fullId.slice(slash + 1);
  const provider = alias ? (ALIAS_TO_ID[alias] || alias) : null;
  return getCapabilitiesForModel(provider, model);
}

// POST /api/models/caps - Resolve capabilities for a caller-supplied set of ids.
export async function POST(request) {
  try {
    const body = await request.json();
    const ids = Array.isArray(body?.ids) ? body.ids : [];
    if (ids.length > MAX_IDS) {
      return NextResponse.json({ error: `Too many ids (max ${MAX_IDS})` }, { status: 400 });
    }

    // Null-prototype maps: ids are caller-supplied, and a key like "__proto__"
    // must not reach the Object.prototype setter instead of becoming a plain entry.
    const caps = Object.create(null);
    const limits = Object.create(null);
    for (const id of ids) {
      if (typeof id !== "string" || !id) continue;
      const c = resolveCaps(id);
      if (!c) continue;
      caps[id] = {
        vision: c.vision,
        search: c.search,
        reasoning: c.reasoning,
        contextWindow: c.contextWindow,
        maxOutput: c.maxOutput,
      };
      limits[id] = { contextWindow: c.contextWindow, maxOutput: c.maxOutput };
    }

    return NextResponse.json({ caps, limits });
  } catch (error) {
    console.log("Error resolving model caps:", error);
    return NextResponse.json({ error: "Failed to resolve model caps" }, { status: 500 });
  }
}
