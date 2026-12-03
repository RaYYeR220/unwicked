import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { frameAncestors } from "@unwicked/widget/protocol";

/**
 * Who may frame /widget: the origins in `?origin=` (the same list the widget talks to), nobody when it is
 * missing or invalid. `WIDGET_FRAME_ANCESTORS` (space or comma separated origins) narrows that further.
 */
export function proxy(request: NextRequest) {
  const res = NextResponse.next();
  res.headers.set("Content-Security-Policy", frameAncestors(request.nextUrl.searchParams.get("origin"), process.env.WIDGET_FRAME_ANCESTORS));
  return res;
}

export const config = { matcher: "/widget" };
