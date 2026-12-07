import { CalendarService } from "../../../src/calendar/CalendarService";
import { CalendarReminderOptions } from "../../../src/calendar/types";

const base: CalendarReminderOptions = {
  title: "Aspirin",
  cron: "0 0,8,16 * * *",
  timezone: "Europe/Lisbon",
  start: new Date("2027-03-25T08:00:00Z"),
  until: new Date("2027-04-04T07:59:00Z"),
};

const generate = async (options: Partial<CalendarReminderOptions> = {}) =>
  (await new CalendarService().createMedicationReminder({ ...base, ...options }))
    .content;

describe("CalendarService", () => {
  it("emits one daily event per time of day, without BYHOUR", async () => {
    const ics = await generate();
    expect(ics.match(/BEGIN:VEVENT/g)).toHaveLength(3);
    expect(ics).not.toContain("BYHOUR");
    expect(ics).toContain("RRULE:FREQ=DAILY;UNTIL=20270404T075900Z");
  });

  it("keeps the dose that falls exactly on start", async () => {
    expect(await generate()).toContain(
      "DTSTART;TZID=Europe/Lisbon:20270325T080000"
    );
  });

  it("declares the timezone with its DST transition", async () => {
    const ics = await generate();
    expect(ics).toContain("BEGIN:VTIMEZONE\r\nTZID:Europe/Lisbon");
    expect(ics).toContain(
      "BEGIN:DAYLIGHT\r\nDTSTART:20270328T010000\r\nTZOFFSETFROM:+0000\r\nTZOFFSETTO:+0100"
    );
  });

  it("accepts several expressions", async () => {
    const ics = await generate({ cron: ["0 8 * * *", "48 12 * * 1"] });
    expect(ics.match(/BEGIN:VEVENT/g)).toHaveLength(2);
    expect(ics).toContain("RRULE:FREQ=WEEKLY;BYDAY=MO");
  });
});
