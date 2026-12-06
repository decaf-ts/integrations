/**
 * @module integrations/tests/unit/triggers/file.test
 * @summary P4-03 unit coverage for `FileWatchService.waitForChange`: real temp
 * directories, create/change/unlink detection, glob matching, timeout and abort.
 */
import { describe, it, expect, afterEach } from "@jest/globals";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FileWatchService } from "../../../src/triggers/file";

const directories: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "p4-03-watch-"));
  directories.push(dir);
  return dir;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

afterEach(async () => {
  while (directories.length > 0) {
    await rm(directories.pop()!, { recursive: true, force: true });
  }
});

describe("FileWatchService.waitForChange", () => {
  it("reports a created file with its size and modification time", async () => {
    const dir = await tempDir();
    const service = new FileWatchService({
      paths: dir,
      debounceMs: 10,
    });
    const wait = service.waitForChange({ timeoutMs: 5_000 });
    await delay(40);
    await writeFile(join(dir, "created.txt"), "hello");
    const event = await wait;
    expect(event.event).toBe("change");
    expect(event.absolutePath).toBe(join(dir, "created.txt"));
    expect(event.path.endsWith("created.txt")).toBe(true);
    expect(event.size).toBe(5);
    expect(typeof event.modifiedAt).toBe("string");
  });

  it("reports a content change on an existing file", async () => {
    const dir = await tempDir();
    const target = join(dir, "existing.txt");
    await writeFile(target, "a");
    const service = new FileWatchService({ paths: dir, debounceMs: 10 });
    const wait = service.waitForChange({ timeoutMs: 5_000 });
    await delay(40);
    await appendFile(target, "bc");
    const event = await wait;
    expect(event.event).toBe("change");
    expect(event.absolutePath).toBe(target);
    expect(event.size).toBe(3);
  });

  it("reports an unlinked file as the unlink event", async () => {
    const dir = await tempDir();
    const target = join(dir, "gone.txt");
    await writeFile(target, "bye");
    const service = new FileWatchService({ paths: dir, debounceMs: 10 });
    const wait = service.waitForChange({ timeoutMs: 5_000 });
    await delay(40);
    await rm(target);
    const event = await wait;
    expect(event.event).toBe("unlink");
    expect(event.absolutePath).toBe(target);
    expect(event.size).toBeUndefined();
  });

  it("matches a `**/*.txt` glob recursively and ignores other extensions", async () => {
    const dir = await tempDir();
    await mkdir(join(dir, "nested"), { recursive: true });
    const service = new FileWatchService({
      paths: dir,
      recursive: true,
      match: "**/*.txt",
      debounceMs: 10,
    });
    const wait = service.waitForChange({ timeoutMs: 5_000 });
    await delay(40);
    await writeFile(join(dir, "ignored.log"), "noise");
    await delay(80);
    await writeFile(join(dir, "nested", "wanted.txt"), "yes");
    const event = await wait;
    expect(event.path.endsWith("wanted.txt")).toBe(true);
  });

  it("rejects when the timeout elapses without a change", async () => {
    const dir = await tempDir();
    const service = new FileWatchService({ paths: dir, debounceMs: 10 });
    await expect(
      service.waitForChange({ timeoutMs: 80 })
    ).rejects.toThrow(/timed out after 80ms/);
  });

  it("rejects when the wait is aborted", async () => {
    const dir = await tempDir();
    const controller = new AbortController();
    const service = new FileWatchService({ paths: dir, debounceMs: 10 });
    const wait = service.waitForChange({
      timeoutMs: 5_000,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 20);
    await expect(wait).rejects.toThrow(/aborted/);
  });

  it("rejects immediately when the signal is already aborted", async () => {
    const dir = await tempDir();
    const controller = new AbortController();
    controller.abort();
    const service = new FileWatchService({ paths: dir });
    await expect(
      service.waitForChange({ timeoutMs: 1_000, signal: controller.signal })
    ).rejects.toThrow(/aborted/);
  });

  it("requires at least one path and a positive timeout", async () => {
    expect(() => new FileWatchService({ paths: [] })).toThrow(
      /requires at least one path/
    );
    const dir = await tempDir();
    const service = new FileWatchService({ paths: dir });
    await expect(service.waitForChange({ timeoutMs: 0 })).rejects.toThrow(
      /positive duration/
    );
  });
});
