"use client";
/**
 * The landing's event wording, from the keeper's own series list instead of typed copy: an event horizon is named
 * (and dated) only while the keeper has one open, and otherwise the page says "an event" without a date. The first
 * paint (server and first client render) is the generic wording, so nothing here can be stale.
 */
import { useNow, useSeriesList } from "@/lib/data";
import { eventName, fmtLongDay, nextEventSeries } from "@/lib/horizon";
import { utcHm } from "@/lib/format";

function useNextEvent() {
  const { data } = useSeriesList();
  const now = useNow(30_000);
  return nextEventSeries(data, now);
}

/** "…the weekend, or through an event." / "…or through FOMC." */
export function EventInSentence() {
  const ev = useNextEvent();
  return <span data-testid="event-sentence">{ev ? eventName(ev.label) : "a scheduled event"}</span>;
}

/** The ticket's fourth horizon chip: "Event" until the keeper has one open, then its name. */
export function EventChip() {
  const ev = useNextEvent();
  return <span data-testid="event-chip">{ev ? eventName(ev.label) : "Event"}</span>;
}

/** The markets card: the event's day and expiry, or what an event horizon is when none is scheduled. */
export function EventCardLine() {
  const ev = useNextEvent();
  return (
    <p data-testid="event-card">
      {ev
        ? `Through ${eventName(ev.label)} on ${fmtLongDay(ev.eventTs || ev.expiryTs)}, expiry ${utcHm(ev.expiryTs)} UTC.`
        : "Through a scheduled release or announcement, expiring an hour after it. None is open right now."}
    </p>
  );
}
