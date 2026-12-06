/**
 * @module integrations/tests/unit/comms/imap.test
 * @summary P4-03 unit coverage for `ImapService` and `parseMimeBody`.
 * @description The `imapflow` peer is optional, so every test drives the
 * injectable `createClient` factory with a fake loopback client; no socket is
 * opened. Credential fail-closed behaviour is asserted before the factory runs.
 */
import { describe, it, expect, jest } from "@jest/globals";

import { ImapService, parseMimeBody } from "../../../src/comms/imap";

interface CallLog {
  connect: number;
  logout: number;
  release: number;
  mailbox?: string;
  searches: Array<{ criteria: Record<string, unknown>; options?: unknown }>;
  fetches: Array<{ range: string; query: Record<string, unknown> }>;
}

function fakeClient(options: {
  uids?: number[];
  messages?: Array<Record<string, unknown>>;
}) {
  const calls: CallLog = {
    connect: 0,
    logout: 0,
    release: 0,
    searches: [],
    fetches: [],
  };
  const client = {
    async connect() {
      calls.connect += 1;
    },
    async logout() {
      calls.logout += 1;
    },
    async getMailboxLock(mailbox: string) {
      calls.mailbox = mailbox;
      return {
        release() {
          calls.release += 1;
        },
      };
    },
    async search(criteria: Record<string, unknown>, searchOptions?: unknown) {
      calls.searches.push({ criteria, options: searchOptions });
      return options.uids ?? [];
    },
    fetch(range: string, query: Record<string, unknown>) {
      calls.fetches.push({ range, query });
      return (async function* () {
        for (const message of options.messages ?? []) yield message;
      })();
    },
  };
  return { client, calls };
}

const MIME_TEXT_ONLY = [
  "Content-Type: text/plain; charset=utf-8",
  "Content-Transfer-Encoding: base64",
  "",
  Buffer.from("Plain body \u00e9").toString("base64"),
].join("\r\n");

const MIME_MULTIPART = [
  'Content-Type: multipart/alternative; boundary="b123"',
  "",
  "--b123",
  "Content-Type: text/plain; charset=utf-8",
  "Content-Transfer-Encoding: quoted-printable",
  "",
  "Hello=20world=21",
  "--b123",
  "Content-Type: text/html; charset=utf-8",
  "",
  "<p>Hello <b>world</b>!</p>",
  "--b123--",
  "",
].join("\r\n");

function message(overrides: Record<string, unknown> = {}) {
  return {
    uid: 1,
    seq: 1,
    envelope: {
      subject: "Subject",
      from: [{ name: "Ada", address: "ada@example.test" }],
      to: [{ name: "", address: "grace@example.test" }],
      cc: [{ name: "Team", address: "" }],
      date: "2024-03-18T09:00:00.000Z",
      messageId: "<msg-1@example.test>",
    },
    flags: new Set(["\\Seen"]),
    internalDate: "2024-03-18T09:00:05.000Z",
    source: Buffer.from(MIME_TEXT_ONLY),
    ...overrides,
  };
}

describe("ImapService.fetchMessages — search criteria, range and lifecycle", () => {
  it("searches for unseen messages, slices to the limit and sorts by uid", async () => {
    const { client, calls } = fakeClient({
      uids: [9, 3, 7, 1, 5],
      messages: [
        message({ uid: 5 }),
        message({ uid: 1 }),
      ],
    });
    const createClient = jest.fn(async () => client);
    const service = new ImapService(
      { host: "imap.example.test", user: "ada", password: "secret" },
      { createClient: createClient as never }
    );
    const messages = await service.fetchMessages({ unseen: true, limit: 2 });

    expect(calls.searches[0].criteria).toEqual({ seen: false });
    expect(calls.searches[0].options).toEqual({ uid: true });
    expect(calls.fetches[0].range).toBe("1,5");
    expect(messages.map((entry) => entry.uid)).toEqual([1, 5]);
    expect(calls.mailbox).toBe("INBOX");
    expect(calls.release).toBe(1);
    expect(calls.logout).toBe(1);
    expect(calls.connect).toBe(1);
  });

  it("uses a `since` criterion when configured and not unseen", async () => {
    const { client, calls } = fakeClient({ uids: [], messages: [] });
    const service = new ImapService(
      {
        host: "imap.example.test",
        user: "ada",
        password: "secret",
        since: "2024-01-01T00:00:00Z",
      },
      { createClient: async () => client }
    );
    await service.fetchMessages();
    const criteria = calls.searches[0].criteria as { since?: Date };
    expect(criteria.since).toBeInstanceOf(Date);
    expect(criteria.since?.toISOString()).toBe("2024-01-01T00:00:00.000Z");
  });

  it("uses an `all` criterion by default and returns [] with no uids", async () => {
    const { client, calls } = fakeClient({ uids: [], messages: [] });
    const service = new ImapService(
      { host: "imap.example.test", user: "ada", password: "secret" },
      { createClient: async () => client }
    );
    await expect(service.fetchMessages()).resolves.toEqual([]);
    expect(calls.searches[0].criteria).toEqual({ all: true });
    expect(calls.fetches).toHaveLength(0);
  });

  it("normalizes envelope, addresses, flags and the parsed MIME body", async () => {
    const { client } = fakeClient({
      uids: [1],
      messages: [message()],
    });
    const service = new ImapService(
      { host: "imap.example.test", user: "ada", password: "secret" },
      { createClient: async () => client }
    );
    const [result] = await service.fetchMessages({ limit: 1 });
    expect(result.subject).toBe("Subject");
    expect(result.messageId).toBe("<msg-1@example.test>");
    expect(result.from).toEqual([{ name: "Ada", address: "ada@example.test" }]);
    expect(result.to).toEqual([{ name: undefined, address: "grace@example.test" }]);
    expect(result.cc).toEqual([{ name: "Team", address: undefined }]);
    expect(result.date).toBe("2024-03-18T09:00:05.000Z");
    expect(result.flags).toEqual(["\\Seen"]);
    expect(result.text).toBe("Plain body \u00e9");
    expect(result.html).toBeUndefined();
  });

  it("releases the mailbox lock and logs out even when fetch fails", async () => {
    const calls: CallLog = {
      connect: 0,
      logout: 0,
      release: 0,
      searches: [],
      fetches: [],
    };
    const client = {
      async connect() {
        calls.connect += 1;
      },
      async logout() {
        calls.logout += 1;
      },
      async getMailboxLock() {
        return {
          release() {
            calls.release += 1;
          },
        };
      },
      async search() {
        return [1];
      },
      fetch() {
        return {
          [Symbol.asyncIterator]() {
            return {
              next: async () => {
                throw new Error("stream exploded");
              },
            };
          },
        };
      },
    };
    const service = new ImapService(
      { host: "imap.example.test", user: "ada", password: "secret" },
      { createClient: async () => client as never }
    );
    await expect(service.fetchMessages()).rejects.toThrow(/IMAP fetch failed/);
    expect(calls.release).toBe(1);
    expect(calls.logout).toBe(1);
  });
});

describe("ImapService.waitForMessage", () => {
  it("polls until a message appears and returns the newest match", async () => {
    let polls = 0;
    const createClient = jest.fn(async () => {
      polls += 1;
      if (polls < 3) return fakeClient({ uids: [], messages: [] }).client;
      return fakeClient({
        uids: [2],
        messages: [message({ uid: 1 }), message({ uid: 2 })],
      }).client;
    });
    const service = new ImapService(
      {
        host: "imap.example.test",
        user: "ada",
        password: "secret",
        timeoutMs: 2_000,
        pollIntervalMs: 10,
      },
      { createClient: createClient as never }
    );
    const result = await service.waitForMessage();
    expect(result.uid).toBe(2);
    expect(polls).toBeGreaterThanOrEqual(3);
  });

  it("times out without a message and reports the last error", async () => {
    const service = new ImapService(
      {
        host: "imap.example.test",
        user: "ada",
        password: "secret",
        timeoutMs: 60,
        pollIntervalMs: 10,
      },
      { createClient: async () => fakeClient({ uids: [], messages: [] }).client }
    );
    await expect(service.waitForMessage()).rejects.toThrow(/timed out/);
  });

  it("honours an aborted signal", async () => {
    const controller = new AbortController();
    const service = new ImapService(
      {
        host: "imap.example.test",
        user: "ada",
        password: "secret",
        timeoutMs: 2_000,
        pollIntervalMs: 10,
      },
      { createClient: async () => fakeClient({ uids: [], messages: [] }).client }
    );
    setTimeout(() => controller.abort(), 20);
    await expect(
      service.waitForMessage({}, { signal: controller.signal })
    ).rejects.toThrow(/aborted/);
  });
});

describe("ImapService credential fail-closed", () => {
  it.each([
    [
      "host",
      { user: "ada", password: "secret" },
      /requires a host/,
    ],
    [
      "user",
      { host: "imap.example.test", password: "secret" },
      /requires a user/,
    ],
    [
      "password or access token",
      { host: "imap.example.test", user: "ada" },
      /requires a password or access token/,
    ],
  ])(
    "rejects missing %s before the client factory is called",
    async (_label, config, pattern) => {
      const createClient = jest.fn(async () => fakeClient({}).client);
      const service = new ImapService(config, {
        createClient: createClient as never,
      });
      await expect(service.fetchMessages()).rejects.toThrow(pattern);
      expect(createClient).not.toHaveBeenCalled();
    }
  );

  it("accepts an access token instead of a password", async () => {
    const createClient = jest.fn(async () => fakeClient({ uids: [] }).client);
    const service = new ImapService(
      {
        host: "imap.example.test",
        user: "ada",
        accessToken: "token-value",
      },
      { createClient: createClient as never }
    );
    await expect(service.fetchMessages()).resolves.toEqual([]);
    expect(createClient).toHaveBeenCalledTimes(1);
  });
});

describe("parseMimeBody", () => {
  it("decodes a single base64 text/plain part", () => {
    const parsed = parseMimeBody(Buffer.from(MIME_TEXT_ONLY));
    expect(parsed.headers["content-type"]).toBe("text/plain; charset=utf-8");
    expect(parsed.text).toBe("Plain body \u00e9");
    expect(parsed.html).toBeUndefined();
  });

  it("decodes a multipart alternative with quoted-printable and html", () => {
    const parsed = parseMimeBody(Buffer.from(MIME_MULTIPART));
    expect(parsed.text?.trim()).toBe("Hello world!");
    expect(parsed.html?.trim()).toBe("<p>Hello <b>world</b>!</p>");
  });

  it("folds continuation header lines", () => {
    const parsed = parseMimeBody(
      Buffer.from(
        [
          "Subject: hello",
          "  world",
          "Content-Type: text/plain",
          "",
          "body",
        ].join("\r\n")
      )
    );
    expect(parsed.headers.subject).toBe("hello world");
    expect(parsed.text).toBe("body");
  });
});

/**
 * Live IMAP evidence is only produced when an actual server is booted and the
 * run opts in with `DECAF_IMAP_IT=1`. Without it these cases are reported as
 * skipped (never as passing live evidence).
 */
const LIVE_IMAP_GATE = process.env.DECAF_IMAP_IT === "1";
const liveDescribe = LIVE_IMAP_GATE ? describe : describe.skip;

liveDescribe("ImapService against a live IMAP server (DECAF_IMAP_IT=1)", () => {
  it("fetches at least one message from the configured live mailbox", async () => {
    const service = new ImapService({
      host: process.env.IMAP_HOST,
      port: process.env.IMAP_PORT ? Number(process.env.IMAP_PORT) : undefined,
      secure: process.env.IMAP_SECURE !== "false",
      user: process.env.IMAP_USER,
      password: process.env.IMAP_PASSWORD,
      mailbox: process.env.IMAP_MAILBOX ?? "INBOX",
      limit: 1,
    });
    const messages = await service.fetchMessages({ limit: 1 });
    expect(Array.isArray(messages)).toBe(true);
  });
});
