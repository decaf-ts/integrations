import { BadRequestError } from "@decaf-ts/db-decorators";
import {
  allowPrivateEgressFromEnvironment,
  egressFetch,
} from "../../web/egress";
import { WebError } from "../../web/errors";

export interface ICalEvent {
  uid?: string;
  summary?: string;
  description?: string;
  location?: string;
  start?: string;
  end?: string;
  allDay: boolean;
  duration?: string;
  status?: string;
  organizer?: string;
  attendees: string[];
  categories: string[];
  url?: string;
  recurrenceRule?: string;
  created?: string;
  updated?: string;
}

export interface ICalCalendar {
  prodId?: string;
  version?: string;
  name?: string;
  events: ICalEvent[];
}

export interface ICalServiceConfig {
  url?: string;
  timeoutMs?: number;
  maxBytes?: number;
  headers?: Record<string, string>;
}

export interface ICalServiceOptions {
  fetch?: typeof fetch;
  allowPrivateHosts?: boolean;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;

interface Property {
  name: string;
  params: Record<string, string>;
  value: string;
}

function unfold(source: string): string[] {
  const normalized = source.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  const unfolded: string[] = [];
  for (const line of lines) {
    if ((line.startsWith(" ") || line.startsWith("\t")) && unfolded.length > 0) {
      unfolded[unfolded.length - 1] += line.slice(1);
    } else {
      unfolded.push(line);
    }
  }
  return unfolded;
}

function splitProperty(line: string): Property | undefined {
  let quote = false;
  let separator = -1;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === '"') quote = !quote;
    else if (char === ":" && !quote) {
      separator = index;
      break;
    }
  }
  if (separator < 0) return undefined;
  const head = line.slice(0, separator);
  const value = line.slice(separator + 1);
  const segments: string[] = [];
  let current = "";
  quote = false;
  for (const char of head) {
    if (char === '"') quote = !quote;
    if (char === ";" && !quote) {
      segments.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  segments.push(current);
  const name = segments.shift()?.toUpperCase() ?? "";
  const params: Record<string, string> = {};
  for (const segment of segments) {
    const equals = segment.indexOf("=");
    if (equals < 0) continue;
    const key = segment.slice(0, equals).toUpperCase();
    let paramValue = segment.slice(equals + 1);
    if (paramValue.startsWith('"') && paramValue.endsWith('"')) {
      paramValue = paramValue.slice(1, -1);
    }
    for (const [partKey, partValue] of Object.entries(
      splitListParameter(paramValue)
    )) {
      params[partKey === "" ? key : `${key}.${partKey}`] = partValue;
    }
  }
  return { name, params, value };
}

function splitListParameter(value: string): Record<string, string> {
  if (!value.includes("=")) return { "": value };
  const result: Record<string, string> = {};
  for (const segment of value.split(";")) {
    const equals = segment.indexOf("=");
    if (equals < 0) continue;
    result[segment.slice(0, equals).toUpperCase()] = segment.slice(equals + 1);
  }
  return result;
}

function unescapeText(value: string): string {
  return value.replace(/\\([\\;,nN])/g, (_match, token: string) =>
    token.toLowerCase() === "n" ? "\n" : token
  );
}

function parseDateTime(value: string, params: Record<string, string>): {
  date?: Date;
  allDay: boolean;
} {
  const raw = value.trim();
  if (/^\d{8}$/.test(raw)) {
    const date = new Date(
      Date.UTC(
        Number(raw.slice(0, 4)),
        Number(raw.slice(4, 6)) - 1,
        Number(raw.slice(6, 8))
      )
    );
    return Number.isNaN(date.getTime()) ? { allDay: true } : { date, allDay: true };
  }
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/.exec(raw);
  if (!match) return { allDay: false };
  const [, year, month, day, hour, minute, second, zulu] = match;
  const components = [
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second),
  ] as const;
  const date = zulu || params["TZID"]?.toUpperCase() === "UTC"
    ? new Date(Date.UTC(...components))
    : new Date(...components);
  return Number.isNaN(date.getTime())
    ? { allDay: false }
    : { date, allDay: false };
}

function parseDuration(value: string): number | undefined {
  const match =
    /^[+-]?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(
      value.trim()
    );
  if (!match) return undefined;
  const [, weeks, days, hours, minutes, seconds] = match;
  return (
    (Number(weeks ?? 0) * 7 +
      Number(days ?? 0)) *
      86_400_000 +
    Number(hours ?? 0) * 3_600_000 +
    Number(minutes ?? 0) * 60_000 +
    Number(seconds ?? 0) * 1_000
  );
}

export class ICalService {
  private readonly config: ICalServiceConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly injectedFetch: boolean;
  private readonly allowPrivateHosts: boolean;

  constructor(config: ICalServiceConfig = {}, options: ICalServiceOptions = {}) {
    this.config = config;
    this.injectedFetch = options.fetch !== undefined;
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.allowPrivateHosts =
      options.allowPrivateHosts === true ||
      allowPrivateEgressFromEnvironment();
  }

  parse(source: string): ICalCalendar {
    const lines = unfold(source);
    const calendar: ICalCalendar = { events: [] };
    let current: Partial<ICalEvent> | undefined;
    let pendingStart: { date?: Date; allDay: boolean } | undefined;
    let pendingDuration: string | undefined;

    for (const line of lines) {
      if (!line.trim()) continue;
      const property = splitProperty(line);
      if (!property) continue;
      if (property.name === "BEGIN") {
        if (property.value.toUpperCase() === "VEVENT") {
          current = { attendees: [], categories: [], allDay: false };
        }
        continue;
      }
      if (property.name === "END") {
        if (property.value.toUpperCase() === "VEVENT" && current) {
          const event: ICalEvent = {
            uid: current.uid,
            summary: current.summary,
            description: current.description,
            location: current.location,
            start: current.start,
            end: current.end,
            allDay: current.allDay ?? false,
            duration: current.duration,
            status: current.status,
            organizer: current.organizer,
            attendees: current.attendees ?? [],
            categories: current.categories ?? [],
            url: current.url,
            recurrenceRule: current.recurrenceRule,
            created: current.created,
            updated: current.updated,
          };
          calendar.events.push(event);
          current = undefined;
          pendingStart = undefined;
          pendingDuration = undefined;
        }
        continue;
      }
      if (!current) {
        switch (property.name) {
          case "PRODID":
            calendar.prodId = unescapeText(property.value);
            break;
          case "VERSION":
            calendar.version = property.value.trim();
            break;
          case "X-WR-CALNAME":
            calendar.name = unescapeText(property.value);
            break;
          default:
            break;
        }
        continue;
      }

      switch (property.name) {
        case "UID":
          current.uid = property.value.trim();
          break;
        case "SUMMARY":
          current.summary = unescapeText(property.value);
          break;
        case "DESCRIPTION":
          current.description = unescapeText(property.value);
          break;
        case "LOCATION":
          current.location = unescapeText(property.value);
          break;
        case "STATUS":
          current.status = property.value.trim().toUpperCase();
          break;
        case "ORGANIZER":
          current.organizer =
            property.params["CN"] ?? property.value.replace(/^mailto:/i, "");
          break;
        case "ATTENDEE":
          current.attendees?.push(
            property.params["CN"] ?? property.value.replace(/^mailto:/i, "")
          );
          break;
        case "CATEGORIES":
          current.categories?.push(
            ...property.value
              .split(",")
              .map((category) => unescapeText(category).trim())
              .filter((category) => category.length > 0)
          );
          break;
        case "URL":
          current.url = property.value.trim();
          break;
        case "RRULE":
          current.recurrenceRule = property.value.trim();
          break;
        case "CREATED":
          current.created = parseDateTime(property.value, property.params).date?.toISOString();
          break;
        case "LAST-MODIFIED":
          current.updated = parseDateTime(property.value, property.params).date?.toISOString();
          break;
        case "DTSTART": {
          pendingStart = parseDateTime(property.value, property.params);
          current.start = pendingStart.date?.toISOString();
          current.allDay = pendingStart.allDay;
          break;
        }
        case "DTEND": {
          current.end = parseDateTime(property.value, property.params).date?.toISOString();
          break;
        }
        case "DURATION": {
          pendingDuration = property.value.trim();
          current.duration = pendingDuration;
          break;
        }
        default:
          break;
      }

      if (current && !current.end && pendingStart?.date && pendingDuration) {
        const millis = parseDuration(pendingDuration);
        if (millis !== undefined) {
          current.end = new Date(pendingStart.date.getTime() + millis).toISOString();
        }
      }
    }

    return calendar;
  }

  async fetchCalendar(url?: string): Promise<ICalCalendar> {
    const target = url ?? this.config.url;
    if (!target) {
      throw new BadRequestError("iCalendar service requires a calendar URL");
    }
    let parsed: URL;
    try {
      parsed = new URL(target);
    } catch {
      throw new BadRequestError(
        `iCalendar URL '${target}' is not a valid URL`
      );
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new BadRequestError(
        `iCalendar URL must use http or https, got '${parsed.protocol}'`
      );
    }
    const timeoutMs = this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxBytes = this.config.maxBytes ?? DEFAULT_MAX_BYTES;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    try {
      const result = await egressFetch(
        parsed,
        {
          method: "GET",
          headers: {
            accept: "text/calendar, text/plain, */*",
            ...(this.config.headers ?? {}),
          },
          signal: controller.signal,
        },
        {
          ...(this.injectedFetch ? { fetchImpl: this.fetchImpl } : {}),
          allowPrivateHosts: this.allowPrivateHosts,
          maxRedirects: 5,
        }
      );
      response = result.response;
    } catch (error) {
      if (error instanceof WebError) {
        throw new BadRequestError(error.message);
      }
      throw new BadRequestError(
        `iCalendar request failed: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) {
      throw new BadRequestError(
        `iCalendar request failed with HTTP ${response.status}`
      );
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) {
      throw new BadRequestError(
        `iCalendar is ${bytes.byteLength} bytes, above the ${maxBytes}-byte limit`
      );
    }
    return this.parse(bytes.toString("utf8"));
  }
}
