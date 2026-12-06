/** The preview world: the keeper routes and the browser each build it from the clock, so both must agree about the preview wallet's strikes. */
import { expect, test } from "./helpers";
import { world } from "../../lib/fixture/world";

const strikes = async (t: number) => (await world(t)).positions.map((p) => p.strikeIdx);

test("preview_positions_follow_the_clock_hour_and_are_stable_inside_it", async () => {
  const t = Date.UTC(2026, 11, 6, 0, 30) / 1000;
  const first = await strikes(t);
  // inside the hour: the same book, whichever side asks first
  expect(await strikes(t + 60)).toEqual(first);
  expect(await strikes(t + 1_700)).toEqual(first);
  // a later hour prices the book on that hour's closes: a world cached past the hour would still say `first`, and the
  // keeper route and the browser (each with its own cache) would then disagree about which positions exist
  expect(await strikes(t + 3_600)).not.toEqual(first);
});
