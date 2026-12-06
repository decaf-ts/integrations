/**
 * Small, dependency-free ANSI screen emulator.
 *
 * The persistent PTY seam must be able to replay a usable screen on reconnect
 * without pulling a native terminal emulator into the harness. This emulator
 * applies the control sequences interactive programs actually emit (carriage
 * return, backspace, tab, cursor movement, erase-in-line/display, and ignored
 * SGR/OSC/private modes) and renders trimmed logical lines. It intentionally
 * treats one Unicode code point as one column; wide-character cell widths are
 * a presentation concern above this seam.
 */

const ESC = "\x1b";

/** Default emulated terminal column count. */
export const DEFAULT_PTY_COLS = 160;
/** Default emulated terminal row count. */
export const DEFAULT_PTY_ROWS = 40;
/** Default retained rendered lines. */
export const DEFAULT_SCREEN_SCROLLBACK = 10_000;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function parseIntParam(value: string | undefined, fallback: number): number {
  if (value === undefined || value.length === 0) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export class AnsiScreen {
  private cols: number;
  private rows: number;
  private readonly maxLines: number;
  private buffer: string[][] = [[]];
  private cursorRow = 0;
  private cursorCol = 0;
  private escape: string | undefined;

  constructor(
    cols = DEFAULT_PTY_COLS,
    rows = DEFAULT_PTY_ROWS,
    maxLines = DEFAULT_SCREEN_SCROLLBACK
  ) {
    this.cols = AnsiScreen.positive(cols, "cols", 2);
    this.rows = AnsiScreen.positive(rows, "rows", 1);
    this.maxLines = AnsiScreen.positive(maxLines, "maxLines", 1);
  }

  private static positive(value: number, name: string, min: number): number {
    if (!Number.isSafeInteger(value) || value < min) {
      throw new RangeError(
        `screen ${name} must be a safe integer >= ${min}`
      );
    }
    return value;
  }

  get columnCount(): number {
    return this.cols;
  }

  get rowCount(): number {
    return this.rows;
  }

  resize(cols: number, rows: number): void {
    this.cols = AnsiScreen.positive(cols, "cols", 2);
    this.rows = AnsiScreen.positive(rows, "rows", 1);
    this.cursorCol = Math.min(this.cursorCol, this.cols);
  }

  /** Apply a chunk of terminal output. */
  write(chunk: string): void {
    if (chunk.length === 0) return;
    for (const char of chunk) {
      if (this.escape !== undefined) {
        this.escape += char;
        if (this.escapeComplete(this.escape)) {
          this.applyEscape(this.escape);
          this.escape = undefined;
        }
        continue;
      }
      if (char === ESC) {
        this.escape = ESC;
        continue;
      }
      this.control(char);
    }
    this.trimBuffer();
  }

  private escapeComplete(sequence: string): boolean {
    if (sequence.length < 2) return false;
    const kind = sequence[1];
    if (kind === "[") {
      if (sequence.length < 3) return false;
      const final = sequence.charCodeAt(sequence.length - 1);
      return final >= 0x40 && final <= 0x7e;
    }
    if (kind === "]") {
      return sequence.endsWith("\x07") || sequence.endsWith(`${ESC}\\`);
    }
    if ("()*+#%".includes(kind)) return sequence.length >= 3;
    return sequence.length >= 2;
  }

  private control(char: string): void {
    switch (char) {
      case "\r":
        this.cursorCol = 0;
        return;
      case "\n":
        this.cursorRow += 1;
        this.cursorCol = 0;
        this.ensureRow(this.cursorRow);
        return;
      case "\b":
        if (this.cursorCol > 0) this.cursorCol -= 1;
        return;
      case "\t": {
        const next = this.cursorCol + 8 - (this.cursorCol % 8);
        this.ensureColumns(this.cursorRow, next);
        this.cursorCol = next;
        return;
      }
      case "\x07":
      case "\x00":
      case "\x0b":
      case "\x0c":
        return;
      default:
        if (char < " ") return;
        this.put(char);
    }
  }

  private put(char: string): void {
    this.ensureRow(this.cursorRow);
    this.ensureColumns(this.cursorRow, this.cursorCol + 1);
    this.buffer[this.cursorRow][this.cursorCol] = char;
    this.cursorCol += 1;
  }

  private applyEscape(sequence: string): void {
    const kind = sequence[1];
    if (kind === "]") return; // OSC title/hyperlink payload: not screen content.
    if (kind !== "[") return; // Charset selection and single-char modes.
    const body = sequence.slice(2, sequence.length - 1);
    const final = sequence[sequence.length - 1];
    const privates = /^[?>!<=]+/.exec(body)?.[0] ?? "";
    const params = body
      .slice(privates.length)
      .split(";")
      .map((part) => part);
    const n = (index: number, fallback = 1): number =>
      parseIntParam(params[index], fallback);
    switch (final) {
      case "A":
        this.cursorRow = clamp(this.cursorRow - n(0), 0, this.buffer.length - 1);
        return;
      case "B":
        this.cursorRow += n(0);
        this.ensureRow(this.cursorRow);
        return;
      case "C":
        this.cursorCol += n(0);
        return;
      case "D":
        this.cursorCol = Math.max(0, this.cursorCol - n(0));
        return;
      case "E":
        this.cursorRow += n(0);
        this.cursorCol = 0;
        this.ensureRow(this.cursorRow);
        return;
      case "F":
        this.cursorRow = Math.max(0, this.cursorRow - n(0));
        this.cursorCol = 0;
        return;
      case "G":
        this.cursorCol = Math.max(0, n(0) - 1);
        return;
      case "d":
        this.cursorRow = Math.max(0, n(0) - 1);
        this.ensureRow(this.cursorRow);
        return;
      case "H":
      case "f": {
        const row = Math.max(0, n(0) - 1);
        const col = Math.max(0, n(1) - 1);
        this.cursorRow = row;
        this.cursorCol = col;
        this.ensureRow(row);
        return;
      }
      case "J":
        this.eraseDisplay(n(0, 0));
        return;
      case "K":
        this.eraseLine(n(0, 0));
        return;
      case "X":
        this.eraseChars(n(0));
        return;
      case "m":
      case "h":
      case "l":
      case "r":
      case "s":
      case "u":
      default:
        return;
    }
  }

  private eraseLine(mode: number): void {
    this.ensureRow(this.cursorRow);
    const row = this.buffer[this.cursorRow];
    if (mode === 2) {
      this.buffer[this.cursorRow] = [];
      return;
    }
    if (mode === 0) {
      row.length = Math.min(row.length, this.cursorCol);
      return;
    }
    if (mode === 1) {
      const end = Math.min(row.length, this.cursorCol + 1);
      for (let index = 0; index < end; index += 1) row[index] = " ";
    }
  }

  private eraseDisplay(mode: number): void {
    if (mode === 2) {
      this.buffer = [[]];
      this.cursorRow = 0;
      this.cursorCol = 0;
      return;
    }
    if (mode === 0) {
      this.eraseLine(0);
      this.buffer.length = this.cursorRow + 1;
      return;
    }
    if (mode === 1) {
      this.eraseLine(1);
      for (let row = 0; row < this.cursorRow; row += 1) {
        this.buffer[row] = [];
      }
    }
  }

  private eraseChars(count: number): void {
    this.ensureRow(this.cursorRow);
    const row = this.buffer[this.cursorRow];
    const end = Math.min(row.length, this.cursorCol + count);
    for (let index = this.cursorCol; index < end; index += 1) row[index] = " ";
  }

  private ensureRow(row: number): void {
    while (this.buffer.length <= row) this.buffer.push([]);
  }

  private ensureColumns(row: number, columns: number): void {
    this.ensureRow(row);
    const cells = this.buffer[row];
    while (cells.length < columns) cells.push(" ");
  }

  private trimBuffer(): void {
    if (this.buffer.length <= this.maxLines) return;
    const drop = this.buffer.length - this.maxLines;
    this.buffer.splice(0, drop);
    this.cursorRow = Math.max(0, this.cursorRow - drop);
  }

  private lineText(row: number): string {
    return this.buffer[row].join("").replace(/\s+$/u, "");
  }

  /** Rendered logical lines with trailing padding and blank screen lines removed. */
  lines(): string[] {
    let last = this.cursorRow;
    for (let row = this.buffer.length - 1; row > last; row -= 1) {
      if (this.lineText(row).length > 0) {
        last = row;
        break;
      }
    }
    const rendered: string[] = [];
    for (let row = 0; row <= last && row < this.buffer.length; row += 1) {
      rendered.push(this.lineText(row));
    }
    while (rendered.length > 0 && rendered[rendered.length - 1].length === 0) {
      rendered.pop();
    }
    return rendered;
  }

  /** Rendered screen text. */
  text(): string {
    return this.lines().join("\n");
  }
}
