export interface MimeAddress {
  name?: string;
  address?: string;
}

export interface ParsedMime {
  headers: Record<string, string>;
  text?: string;
  html?: string;
}

interface MimeEntity {
  headers: Record<string, string>;
  body: Buffer;
  parts: MimeEntity[];
}

function splitHeadersAndBody(raw: Buffer): { head: string; body: Buffer } {
  const crlf = raw.indexOf("\r\n\r\n");
  const lf = raw.indexOf("\n\n");
  let index = -1;
  let length = 0;
  if (crlf >= 0 && (lf < 0 || crlf < lf)) {
    index = crlf;
    length = 4;
  } else if (lf >= 0) {
    index = lf;
    length = 2;
  }
  if (index < 0) return { head: raw.toString("utf8"), body: Buffer.alloc(0) };
  return {
    head: raw.toString("utf8", 0, index),
    body: raw.subarray(index + length),
  };
}

function parseHeaders(head: string): Record<string, string> {
  const headers: Record<string, string> = {};
  const lines = head.replace(/\r\n/g, "\n").split("\n");
  let current = "";
  for (const line of lines) {
    if (/^[ \t]/.test(line) && current) {
      headers[current] += ` ${line.trim()}`;
      continue;
    }
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    current = line.slice(0, colon).trim().toLowerCase();
    headers[current] = line.slice(colon + 1).trim();
  }
  return headers;
}

function decodeTransfer(body: Buffer, encoding: string | undefined): Buffer {
  const normalized = (encoding ?? "7bit").toLowerCase();
  if (normalized === "base64") {
    const compact = body.toString("ascii").replace(/\s+/g, "");
    return Buffer.from(compact, "base64");
  }
  if (normalized === "quoted-printable") {
    const text = body.toString("latin1").replace(/=\r?\n/g, "");
    const bytes: number[] = [];
    for (let index = 0; index < text.length; index += 1) {
      const char = text[index];
      if (char === "=" && /^[0-9a-fA-F]{2}$/.test(text.slice(index + 1, index + 3))) {
        bytes.push(Number.parseInt(text.slice(index + 1, index + 3), 16));
        index += 2;
      } else {
        bytes.push(text.charCodeAt(index) & 0xff);
      }
    }
    return Buffer.from(bytes);
  }
  return body;
}

function splitMultipart(body: Buffer, boundary: string): Buffer[] {
  const delimiter = Buffer.from(`--${boundary}`);
  const parts: Buffer[] = [];
  let cursor = body.indexOf(delimiter);
  while (cursor >= 0) {
    let start = cursor + delimiter.length;
    if (body[start] === 0x0d && body[start + 1] === 0x0a) start += 2;
    else if (body[start] === 0x0a) start += 1;
    const next = body.indexOf(delimiter, start);
    const end = next < 0 ? body.length : next;
    if (end > start) parts.push(body.subarray(start, end));
    cursor = next;
  }
  return parts;
}

function parseEntity(raw: Buffer): MimeEntity {
  const { head, body } = splitHeadersAndBody(raw);
  const headers = parseHeaders(head);
  const entity: MimeEntity = { headers, body, parts: [] };
  const contentType = headers["content-type"] ?? "";
  if (contentType.toLowerCase().startsWith("multipart/")) {
    const boundary = /boundary="?([^";]+)"?/i.exec(contentType)?.[1];
    if (boundary) {
      entity.parts = splitMultipart(body, boundary).map(parseEntity);
    }
  }
  return entity;
}

function findEntity(
  entity: MimeEntity,
  predicate: (type: string) => boolean
): MimeEntity | undefined {
  const type = (entity.headers["content-type"] ?? "text/plain").toLowerCase();
  if (predicate(type)) return entity;
  for (const part of entity.parts) {
    const found = findEntity(part, predicate);
    if (found) return found;
  }
  return undefined;
}

function decodeEntity(entity: MimeEntity): string {
  const charset =
    /charset="?([^";]+)"?/i.exec(entity.headers["content-type"] ?? "")?.[1] ??
    "utf8";
  const bytes = decodeTransfer(
    entity.body,
    entity.headers["content-transfer-encoding"]
  );
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return bytes.toString("utf8");
  }
}

export function parseMimeBody(source: Buffer | string): ParsedMime {
  const raw = Buffer.isBuffer(source) ? source : Buffer.from(source, "utf8");
  const root = parseEntity(raw);
  const textEntity = findEntity(root, (type) => type.startsWith("text/plain"));
  const htmlEntity = findEntity(root, (type) => type.startsWith("text/html"));
  return {
    headers: root.headers,
    text: textEntity ? decodeEntity(textEntity) : undefined,
    html: htmlEntity ? decodeEntity(htmlEntity) : undefined,
  };
}
