// Inbox publication under a folder that changes while a save is in flight.
// `node:fs` is wrapped so a test can act at the two moments that matter: after the verified bytes
// are on disk (fsync) and at publication (link).
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const hooks = vi.hoisted(() => ({
  afterWrite: null as (() => void) | null,
  link: null as ((from: string, to: string) => void) | null,
  afterLink: null as ((from: string, to: string) => void) | null,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    fsyncSync: (fd: number) => {
      actual.fsyncSync(fd);
      const hook = hooks.afterWrite;
      hooks.afterWrite = null;
      hook?.();
    },
    linkSync: (from: string, to: string) => {
      const hook = hooks.link;
      hooks.link = null;
      hook?.(from, to);
      actual.linkSync(from, to);
      const after = hooks.afterLink;
      hooks.afterLink = null;
      after?.(from, to);
    },
  };
});

const { ArtifactError, writeInboxFile } = await import("../src/artifacts.js");

const bases: string[] = [];
afterEach(() => {
  hooks.afterWrite = null;
  hooks.link = null;
  hooks.afterLink = null;
  for (const base of bases.splice(0)) {
    rmSync(base, { recursive: true, force: true });
  }
});

function makeInbox(): { base: string; inbox: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "chnl-pub-")));
  bases.push(base);
  const inbox = join(base, "inbox");
  mkdirSync(inbox, { mode: 0o700 });
  return { base, inbox };
}

function saveCode(inbox: string, text: string): string {
  try {
    return writeInboxFile(inbox, "txt", new TextEncoder().encode(text));
  } catch (err) {
    return err instanceof ArtifactError ? err.code : `threw:${(err as Error).message}`;
  }
}

const published = (dir: string) => readdirSync(dir).filter((name) => name.startsWith("chnl-"));
const parts = (dir: string) => readdirSync(dir).filter((name) => name.endsWith(".part"));
const leftoverBytes = (dir: string) =>
  readdirSync(dir).reduce((sum, name) => sum + readFileSync(join(dir, name)).length, 0);

describe("v1.0.0 review: inbox publication is bound to the verified file", () => {
  it("publishes nothing when the temporary entry is replaced before publication", () => {
    const { inbox } = makeInbox();
    hooks.afterWrite = () => {
      const [part] = parts(inbox);
      unlinkSync(join(inbox, part!));
      writeFileSync(join(inbox, part!), "SWAPPED-CONTENT", { mode: 0o600 });
    };
    expect(saveCode(inbox, "verified\n")).toBe("save_failed");
    expect(published(inbox)).toEqual([]);
    // The entry now at the temporary name is not the file this call created: it is left alone.
    expect(parts(inbox)).toHaveLength(1);
    expect(readFileSync(join(inbox, parts(inbox)[0]!), "utf8")).toBe("SWAPPED-CONTENT");
  });

  it("fails, keeps no received bytes, and deletes nothing foreign when an entry is replaced around publication", () => {
    // Replaced just before the link: what gets linked is the other file, not the verified one.
    const before = makeInbox();
    hooks.link = (from) => {
      unlinkSync(from);
      writeFileSync(from, "SWAPPED-CONTENT", { mode: 0o600 });
    };
    expect(saveCode(before.inbox, "verified\n")).toBe("save_failed");
    // Replaced just after the link: the published name now points somewhere else.
    const after = makeInbox();
    hooks.afterLink = (_from, to) => {
      unlinkSync(to);
      writeFileSync(to, "REPLACED-CONTENT", { mode: 0o600 });
    };
    expect(saveCode(after.inbox, "verified\n")).toBe("save_failed");

    for (const [dir, foreign] of [[before.inbox, "SWAPPED-CONTENT"], [after.inbox, "REPLACED-CONTENT"]] as const) {
      const contents = readdirSync(dir).map((name) => readFileSync(join(dir, name), "utf8"));
      // The save reported failure and returned no path. Whatever is left is the other party's own
      // content, untouched; the received bytes are nowhere.
      expect(contents.length).toBeGreaterThan(0);
      expect(contents.every((text) => text === foreign)).toBe(true);
    }
    // In the second case the save's own temporary file is gone and only the replacement remains.
    expect(readdirSync(after.inbox)).toHaveLength(1);
    expect(published(after.inbox)).toHaveLength(1);
  });

  it("publishes nothing into another folder when the inbox is replaced by a link", () => {
    const { base, inbox } = makeInbox();
    const elsewhere = join(base, "elsewhere");
    mkdirSync(elsewhere, { mode: 0o700 });
    hooks.afterWrite = () => {
      renameSync(inbox, join(base, "moved"));
      symlinkSync(elsewhere, inbox);
    };
    expect(saveCode(inbox, "verified\n")).toBe("save_failed");
    expect(readdirSync(elsewhere)).toEqual([]);
    expect(published(join(base, "moved"))).toEqual([]);
    // The verified bytes do not stay behind in the folder that was moved away.
    expect(leftoverBytes(join(base, "moved"))).toBe(0);

    // Swapped exactly at publication: the link lands in the other folder and is taken back.
    const second = makeInbox();
    const other = join(second.base, "other");
    mkdirSync(other, { mode: 0o700 });
    hooks.link = (from) => {
      const name = from.slice(from.lastIndexOf("/") + 1);
      writeFileSync(join(other, name), "DECOY", { mode: 0o600 });
      renameSync(second.inbox, join(second.base, "moved"));
      symlinkSync(other, second.inbox);
    };
    expect(saveCode(second.inbox, "verified\n")).toBe("save_failed");
    expect(published(join(second.base, "moved"))).toEqual([]);
    // Cleanup is bound to the created file: the other folder's own entry survives untouched and
    // the received bytes are emptied where the original file now sits. What the link call made in
    // the other folder is a second name for that folder's own file, never the received bytes.
    const names = readdirSync(other);
    expect(names.some((name) => name.endsWith(".part"))).toBe(true);
    expect(names.map((name) => readFileSync(join(other, name), "utf8")).every((text) => text === "DECOY")).toBe(true);
    expect(leftoverBytes(join(second.base, "moved"))).toBe(0);
  });

  it("never replaces an existing file: a name collision is retried under a new name", () => {
    const { inbox } = makeInbox();
    let taken = "";
    hooks.link = (_from, to) => {
      taken = to;
      writeFileSync(to, "ALREADY-THERE", { mode: 0o600 });
    };
    const path = saveCode(inbox, "verified\n");
    expect(path).not.toBe(taken);
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path, "utf8")).toBe("verified\n");
    expect(readFileSync(taken, "utf8")).toBe("ALREADY-THERE");
    expect(published(inbox)).toHaveLength(2);
    expect(parts(inbox)).toEqual([]);
  });
});
