/**
 * @module integrations/tests/unit/triggers/ical.test
 * @summary P4-03 unit coverage for `ICalService`: RFC5545 unfolding, DATE vs
 * DATE-TIME, Z/floating/TZID=UTC, DURATION-to-end, escaped text, and the guarded
 * `fetchCalendar` transport.
 */
import { describe, it, expect, jest } from "@jest/globals";

import { ICalService } from "../../../src/triggers/ical";

function fetchReturning(
  body: string,
  init: { status?: number; headers?: Record<string, string> } = {}
): typeof fetch {
  return jest.fn(
    async () =>
      new Response(body, {
        status: init.status ?? 200,
        headers: init.headers,
      })
  ) as unknown as typeof fetch;
}

describe("ICalService.parse — dates and times", () => {
  const service = new ICalService();
  const calendar = service.parse(
    [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//P4-03//iCal//EN",
      "X-WR-CALNAME:Engineering calendar",
      "BEGIN:VEVENT",
      "UID:all-day",
      "SUMMARY:All day",
      "DTSTART;VALUE=DATE:20240315",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:zulu",
      "SUMMARY:UTC timestamp",
      "DTSTART:20240315T120000Z",
      "DTEND:20240315T130000Z",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:floating",
      "SUMMARY:Floating timestamp",
      "DTSTART:20240315T120000",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:tzid-utc",
      "SUMMARY:TZID UTC",
      "DTSTART;TZID=UTC:20240315T140000",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n")
  );

  it("parses calendar-level metadata", () => {
    expect(calendar.version).toBe("2.0");
    expect(calendar.prodId).toBe("-//P4-03//iCal//EN");
    expect(calendar.name).toBe("Engineering calendar");
    expect(calendar.events).toHaveLength(4);
  });

  it("treats DATE values as all-day UTC midnights", () => {
    const event = calendar.events.find((entry) => entry.uid === "all-day")!;
    expect(event.allDay).toBe(true);
    expect(event.start).toBe("2024-03-15T00:00:00.000Z");
  });

  it("parses Z-suffixed DATE-TIME as UTC with an explicit end", () => {
    const event = calendar.events.find((entry) => entry.uid === "zulu")!;
    expect(event.allDay).toBe(false);
    expect(event.start).toBe("2024-03-15T12:00:00.000Z");
    expect(event.end).toBe("2024-03-15T13:00:00.000Z");
  });

  it("parses floating DATE-TIME as a local time (not all-day)", () => {
    const event = calendar.events.find((entry) => entry.uid === "floating")!;
    expect(event.allDay).toBe(false);
    expect(event.start).toBeDefined();
    expect(Number.isNaN(Date.parse(event.start!))).toBe(false);
  });

  it("honours TZID=UTC as UTC", () => {
    const event = calendar.events.find((entry) => entry.uid === "tzid-utc")!;
    expect(event.start).toBe("2024-03-15T14:00:00.000Z");
  });
});

describe("ICalService.parse — folding, escaping and duration", () => {
  const service = new ICalService();

  it("unfolds folded lines and unescapes text", () => {
    const calendar = service.parse(
      [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "BEGIN:VEVENT",
        "UID:folded",
        "SUMMARY:Team\\, sync and",
        "  planning\\nQ1",
        "LOCATION:Room 1\\; Floor 2",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n")
    );
    const event = calendar.events[0];
    expect(event.summary).toBe("Team, sync and planning\nQ1");
    expect(event.location).toBe("Room 1; Floor 2");
  });

  it("derives the end from DURATION", () => {
    const calendar = service.parse(
      [
        "BEGIN:VCALENDAR",
        "BEGIN:VEVENT",
        "UID:duration",
        "DTSTART:20240101T090000Z",
        "DURATION:PT1H30M",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n")
    );
    expect(calendar.events[0].duration).toBe("PT1H30M");
    expect(calendar.events[0].end).toBe("2024-01-01T10:30:00.000Z");
  });

  it("collects organizer, attendees, categories and status", () => {
    const calendar = service.parse(
      [
        "BEGIN:VCALENDAR",
        "BEGIN:VEVENT",
        "UID:meta",
        "STATUS:CONFIRMED",
        "ORGANIZER;CN=Ada:mailto:ada@example.test",
        "ATTENDEE;CN=Grace:mailto:grace@example.test",
        "CATEGORIES:one,two",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n")
    );
    const event = calendar.events[0];
    expect(event.status).toBe("CONFIRMED");
    expect(event.organizer).toBe("Ada");
    expect(event.attendees).toEqual(["Grace"]);
    expect(event.categories).toEqual(["one", "two"]);
  });
});

describe("ICalService.fetchCalendar — guarded transport", () => {
  const ICS =
    "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:x\r\nSUMMARY:X\r\nEND:VEVENT\r\nEND:VCALENDAR";

  it("downloads and parses a calendar with an injected fetch", async () => {
    const fetchImpl = fetchReturning(ICS);
    const service = new ICalService({}, { fetch: fetchImpl });
    const calendar = await service.fetchCalendar(
      "https://example.test/calendar.ics"
    );
    expect(calendar.events).toHaveLength(1);
    expect(calendar.events[0].summary).toBe("X");
  });

  it("requires a URL", async () => {
    await expect(new ICalService().fetchCalendar()).rejects.toThrow(
      /requires a calendar URL/
    );
  });

  it("rejects non-http(s) schemes before fetching", async () => {
    const fetchImpl = jest.fn() as unknown as typeof fetch;
    const service = new ICalService({}, { fetch: fetchImpl });
    await expect(service.fetchCalendar("webcal://example.test/c.ics")).rejects.toThrow(
      /must use http or https/
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects a non-2xx response", async () => {
    const service = new ICalService(
      {},
      { fetch: fetchReturning("nope", { status: 500 }) }
    );
    await expect(
      service.fetchCalendar("https://example.test/calendar.ics")
    ).rejects.toThrow(/HTTP 500/);
  });

  it("enforces the size cap", async () => {
    const service = new ICalService(
      { maxBytes: 8 },
      { fetch: fetchReturning(ICS) }
    );
    await expect(
      service.fetchCalendar("https://example.test/calendar.ics")
    ).rejects.toThrow(/above the 8-byte limit/);
  });

  it("blocks a literal metadata/loopback calendar URL before any fetch", async () => {
    for (const url of [
      "http://169.254.169.254/latest/meta-data/",
      "http://127.0.0.1:8080/calendar.ics",
      "http://[::1]/calendar.ics",
      "http://10.0.0.1/calendar.ics",
    ]) {
      const fetchImpl = jest.fn() as unknown as typeof fetch;
      const service = new ICalService({}, { fetch: fetchImpl });
      await expect(service.fetchCalendar(url)).rejects.toThrow(
        /private|loopback|metadata|blocked/i
      );
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it("re-validates a redirect hop and blocks a pivot to a metadata host", async () => {
    const fetchImpl = jest.fn(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: "http://169.254.169.254/latest/meta-data/" },
        })
    ) as unknown as typeof fetch;
    const service = new ICalService({}, { fetch: fetchImpl });
    await expect(
      service.fetchCalendar("https://example.test/calendar.ics")
    ).rejects.toThrow(/private|loopback|metadata|blocked/i);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("follows a same-host redirect to a validated destination", async () => {
    let calls = 0;
    const fetchImpl = jest.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(null, {
          status: 302,
          headers: { location: "/calendar.ics" },
        });
      }
      return new Response(ICS, { status: 200 });
    }) as unknown as typeof fetch;
    const service = new ICalService({}, { fetch: fetchImpl });
    const calendar = await service.fetchCalendar(
      "https://example.test/calendar.ics"
    );
    expect(calendar.events).toHaveLength(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});
