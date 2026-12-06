import { BadRequestError } from "@decaf-ts/db-decorators";
import { parseMimeBody, type MimeAddress } from "./mime";

export interface ImapServiceConfig {
  host?: string;
  port?: number;
  secure?: boolean;
  user?: string;
  username?: string;
  password?: string;
  accessToken?: string;
  mailbox?: string;
  limit?: number;
  unseen?: boolean;
  since?: string | Date;
  markSeen?: boolean;
  timeoutMs?: number;
  pollIntervalMs?: number;
  tlsRejectUnauthorized?: boolean;
}

export interface ImapMessage {
  uid: number;
  seq?: number;
  subject?: string;
  from: MimeAddress[];
  to: MimeAddress[];
  cc: MimeAddress[];
  date?: string;
  messageId?: string;
  flags: string[];
  text?: string;
  html?: string;
}

export interface ImapQuery {
  mailbox?: string;
  limit?: number;
  unseen?: boolean;
  since?: string | Date;
}

interface ImapLock {
  release(): void;
}

interface ImapFetchedMessage {
  uid?: number;
  seq?: number;
  envelope?: {
    subject?: string;
    from?: MimeAddress[];
    to?: MimeAddress[];
    cc?: MimeAddress[];
    date?: string | Date;
    messageId?: string;
  };
  flags?: Set<string> | string[];
  internalDate?: string | Date;
  source?: Buffer;
}

interface ImapClient {
  connect(): Promise<void>;
  logout(): Promise<void>;
  getMailboxLock(mailbox: string): Promise<ImapLock>;
  search(
    criteria: Record<string, unknown>,
    options?: { uid?: boolean }
  ): Promise<number[]>;
  fetch(
    range: string,
    query: Record<string, unknown>,
    options?: Record<string, unknown>
  ): AsyncIterable<ImapFetchedMessage>;
}

export interface ImapServiceOptions {
  createClient?: (
    config: RequiredImapConfig
  ) => Promise<ImapClient> | ImapClient;
}

export interface RequiredImapConfig {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  password?: string;
  accessToken?: string;
  rejectUnauthorized: boolean;
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined;
}

function normalizeAddresses(
  addresses: MimeAddress[] | undefined
): MimeAddress[] {
  if (!Array.isArray(addresses)) return [];
  return addresses
    .map((entry) => ({
      name: nonEmpty(entry?.name),
      address: nonEmpty(entry?.address),
    }))
    .filter((entry) => entry.address || entry.name);
}

function toIso(value: string | Date | undefined): string | undefined {
  if (!value) return undefined;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function flagsOf(flags: Set<string> | string[] | undefined): string[] {
  if (!flags) return [];
  return [...flags];
}

export class ImapService {
  private config: ImapServiceConfig;
  private readonly createClient: (
    config: RequiredImapConfig
  ) => Promise<ImapClient> | ImapClient;

  constructor(config: ImapServiceConfig = {}, options: ImapServiceOptions = {}) {
    this.config = config;
    this.createClient =
      options.createClient ?? ((resolved) => this.defaultCreateClient(resolved));
  }

  private resolveConfig(): RequiredImapConfig {
    const host = nonEmpty(this.config.host);
    const user = nonEmpty(this.config.user ?? this.config.username);
    const password = nonEmpty(this.config.password);
    const accessToken = nonEmpty(this.config.accessToken);
    if (!host) {
      throw new BadRequestError(
        "IMAP service requires a host (IMAP_HOST or the imap credential 'host')"
      );
    }
    if (!user) {
      throw new BadRequestError(
        "IMAP service requires a user (IMAP_USER or the imap credential 'user')"
      );
    }
    if (!password && !accessToken) {
      throw new BadRequestError(
        "IMAP service requires a password or access token; refusing to connect without credentials"
      );
    }
    return {
      host,
      port: this.config.port ?? 993,
      secure: this.config.secure !== false,
      user,
      password,
      accessToken,
      rejectUnauthorized: this.config.tlsRejectUnauthorized !== false,
    };
  }

  private async defaultCreateClient(
    resolved: RequiredImapConfig
  ): Promise<ImapClient> {
    let module: unknown;
    try {
      module = await import("imapflow");
    } catch (error) {
      throw new BadRequestError(
        `IMAP client is unavailable: install the optional 'imapflow' package to use the IMAP service (${
          error instanceof Error ? error.message : String(error)
        })`
      );
    }
    const record = module as Record<string, unknown>;
    const candidate =
      record["ImapFlow"] ??
      (record["default"] as Record<string, unknown> | undefined)?.["ImapFlow"] ??
      record["default"];
    if (typeof candidate !== "function") {
      throw new BadRequestError(
        "IMAP client is unavailable: 'imapflow' did not export ImapFlow"
      );
    }
    const Constructor = candidate as new (options: Record<string, unknown>) => ImapClient;
    return new Constructor({
      host: resolved.host,
      port: resolved.port,
      secure: resolved.secure,
      auth: resolved.accessToken
        ? { user: resolved.user, accessToken: resolved.accessToken }
        : { user: resolved.user, pass: resolved.password },
      tls: { rejectUnauthorized: resolved.rejectUnauthorized },
      logger: false,
    });
  }

  async fetchMessages(query: ImapQuery = {}): Promise<ImapMessage[]> {
    const resolved = this.resolveConfig();
    const mailbox = nonEmpty(query.mailbox ?? this.config.mailbox) ?? "INBOX";
    const limit = Math.max(1, Math.floor(query.limit ?? this.config.limit ?? 10));
    const unseen = query.unseen ?? this.config.unseen ?? false;
    const since = query.since ?? this.config.since;

    const client = await this.createClient(resolved);
    let lock: ImapLock | undefined;
    try {
      await client.connect();
      lock = await client.getMailboxLock(mailbox);
      const criteria: Record<string, unknown> = unseen
        ? { seen: false }
        : since
          ? { since: since instanceof Date ? since : new Date(since) }
          : { all: true };
      const uids = await client.search(criteria, { uid: true });
      if (!Array.isArray(uids) || uids.length === 0) return [];
      const range = uids.slice(-limit).join(",");
      const messages: ImapMessage[] = [];
      for await (const message of client.fetch(range, {
        envelope: true,
        flags: true,
        internalDate: true,
        source: true,
        uid: true,
      })) {
        const envelope = message.envelope ?? {};
        const body = message.source
          ? parseMimeBody(Buffer.from(message.source))
          : undefined;
        messages.push({
          uid: message.uid ?? 0,
          seq: message.seq,
          subject: nonEmpty(envelope.subject),
          from: normalizeAddresses(envelope.from),
          to: normalizeAddresses(envelope.to),
          cc: normalizeAddresses(envelope.cc),
          date: toIso(message.internalDate ?? envelope.date),
          messageId: nonEmpty(envelope.messageId),
          flags: flagsOf(message.flags),
          text: body?.text,
          html: body?.html,
        });
      }
      return messages.sort((left, right) => left.uid - right.uid);
    } catch (error) {
      if (error instanceof BadRequestError) throw error;
      throw new BadRequestError(
        `IMAP fetch failed: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    } finally {
      try {
        lock?.release();
      } catch {
        // best-effort release
      }
      try {
        await client.logout();
      } catch {
        // best-effort teardown
      }
    }
  }

  async waitForMessage(
    query: ImapQuery & { timeoutMs?: number; pollIntervalMs?: number } = {},
    options: { signal?: AbortSignal } = {}
  ): Promise<ImapMessage> {
    const timeoutMs = Math.max(1, query.timeoutMs ?? this.config.timeoutMs ?? 30_000);
    const pollIntervalMs = Math.max(
      10,
      query.pollIntervalMs ?? this.config.pollIntervalMs ?? 2_000
    );
    const deadline = Date.now() + timeoutMs;
    let lastError: unknown;
    for (;;) {
      if (options.signal?.aborted) {
        throw new BadRequestError("IMAP wait was aborted");
      }
      try {
        const messages = await this.fetchMessages(query);
        if (messages.length > 0) return messages[messages.length - 1];
      } catch (error) {
        lastError = error;
      }
      if (Date.now() >= deadline) {
        throw new BadRequestError(
          `IMAP wait timed out after ${timeoutMs}ms without a matching message${
            lastError instanceof Error ? ` (last error: ${lastError.message})` : ""
          }`
        );
      }
      await new Promise<void>((resolve) => setTimeout(resolve, pollIntervalMs));
    }
  }
}
