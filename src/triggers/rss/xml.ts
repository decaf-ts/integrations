export interface XmlNode {
  name: string;
  attributes: Record<string, string>;
  children: XmlNode[];
  text: string;
}

function decodeEntities(value: string): string {
  return value.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (match, entity: string) => {
    if (entity[0] === "#") {
      const code =
        entity[1] === "x" || entity[1] === "X"
          ? Number.parseInt(entity.slice(2), 16)
          : Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    switch (entity) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      default:
        return match;
    }
  });
}

class XmlReader {
  private cursor = 0;

  constructor(private readonly source: string) {}

  get done(): boolean {
    return this.cursor >= this.source.length;
  }

  peek(prefix: string): boolean {
    return this.source.startsWith(prefix, this.cursor);
  }

  skipWhitespace(): void {
    while (!this.done && /\s/.test(this.source[this.cursor])) this.cursor += 1;
  }

  skipPast(terminator: string): void {
    const index = this.source.indexOf(terminator, this.cursor);
    this.cursor = index < 0 ? this.source.length : index + terminator.length;
  }

  skipComment(): void {
    this.skipPast("-->");
  }

  skipCData(): string {
    const start = this.cursor + "<![CDATA[".length;
    const end = this.source.indexOf("]]>", start);
    if (end < 0) throw new Error("Unterminated CDATA section");
    this.cursor = end + 3;
    return this.source.slice(start, end);
  }

  skipDoctype(): void {
    let depth = 0;
    while (!this.done) {
      const char = this.source[this.cursor];
      if (char === "[") depth += 1;
      else if (char === "]") depth -= 1;
      else if (char === ">" && depth <= 0) {
        this.cursor += 1;
        return;
      }
      this.cursor += 1;
    }
  }

  readName(): string {
    const start = this.cursor;
    while (!this.done && /[^\s/>=]/.test(this.source[this.cursor])) {
      this.cursor += 1;
    }
    return this.source.slice(start, this.cursor);
  }

  readAttributes(): Record<string, string> {
    const attributes: Record<string, string> = {};
    for (;;) {
      this.skipWhitespace();
      if (this.done || this.peek(">") || this.peek("/>")) break;
      const name = this.readName();
      if (!name) break;
      this.skipWhitespace();
      let value = "";
      if (this.peek("=")) {
        this.cursor += 1;
        this.skipWhitespace();
        const quote = this.source[this.cursor];
        if (quote === '"' || quote === "'") {
          this.cursor += 1;
          const end = this.source.indexOf(quote, this.cursor);
          if (end < 0) throw new Error("Unterminated XML attribute");
          value = this.source.slice(this.cursor, end);
          this.cursor = end + 1;
        } else {
          const start = this.cursor;
          while (!this.done && /[^\s>]/.test(this.source[this.cursor])) {
            this.cursor += 1;
          }
          value = this.source.slice(start, this.cursor);
        }
      }
      attributes[name] = decodeEntities(value);
    }
    return attributes;
  }

  readText(): string {
    const start = this.cursor;
    while (!this.done && this.source[this.cursor] !== "<") this.cursor += 1;
    return decodeEntities(this.source.slice(start, this.cursor));
  }

  readElement(): XmlNode {
    if (!this.peek("<")) throw new Error("Expected an XML element");
    this.cursor += 1;
    const name = this.readName();
    if (!name) throw new Error("XML element is missing a name");
    const attributes = this.readAttributes();
    const node: XmlNode = { name, attributes, children: [], text: "" };
    if (this.peek("/>")) {
      this.cursor += 2;
      return node;
    }
    if (!this.peek(">")) throw new Error(`Unterminated XML element <${name}>`);
    this.cursor += 1;
    const textParts: string[] = [];
    while (!this.done) {
      if (this.peek("</")) {
        this.cursor += 2;
        const closing = this.readName();
        if (closing !== name) {
          throw new Error(`Mismatched XML closing tag </${closing}> for <${name}>`);
        }
        this.skipWhitespace();
        if (!this.peek(">")) throw new Error(`Unterminated XML closing tag </${closing}>`);
        this.cursor += 1;
        break;
      }
      if (this.peek("<!--")) {
        this.skipComment();
        continue;
      }
      if (this.peek("<![CDATA[")) {
        textParts.push(this.skipCData());
        continue;
      }
      if (this.peek("<?")) {
        this.skipPast("?>");
        continue;
      }
      if (this.peek("<!DOCTYPE")) {
        this.skipDoctype();
        continue;
      }
      if (this.peek("<")) {
        node.children.push(this.readElement());
        continue;
      }
      textParts.push(this.readText());
    }
    node.text = textParts.join("").trim();
    return node;
  }
}

export function parseXml(source: string): XmlNode {
  const reader = new XmlReader(source);
  for (;;) {
    reader.skipWhitespace();
    if (reader.done) throw new Error("XML document has no root element");
    if (reader.peek("<?")) {
      reader.skipPast("?>");
      continue;
    }
    if (reader.peek("<!--")) {
      reader.skipComment();
      continue;
    }
    if (reader.peek("<!DOCTYPE")) {
      reader.skipDoctype();
      continue;
    }
    return reader.readElement();
  }
}
