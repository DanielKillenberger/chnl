import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ArtifactError,
  decodeArtifactText,
  parseOutboxFilename,
  readOutboxSnapshot,
  resolveArtifactDirs,
  SECRET_LINK_HINT,
  writeInboxFile,
} from "../src/index.js";
import {
  choose,
  createLocalMockRelay,
  makeRoots,
  openWatchStream,
  startAgent,
  type TestAgent,
  until,
} from "./harness.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await Promise.resolve(cleanups.pop()!()).catch(() => {});
  }
});

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    return err instanceof ArtifactError ? err.code : `threw:${(err as Error).message}`;
  }
  return "ok";
}

const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

interface View {
  artifact_id: string;
  direction: string;
  state: string;
  name: string;
  size: number;
  sha256_prefix: string;
  source?: string;
  reason?: string;
  blocked?: boolean;
  path?: string;
  decision?: string;
  error?: string;
}

/** A (export dir) opens, B (import dir) joins, over the local 1:1 relay. */
async function pair(
  optionsA: Parameters<typeof startAgent>[0] = {},
  optionsB: Parameters<typeof startAgent>[0] = {},
) {
  const relay = await createLocalMockRelay();
  const rootsA = makeRoots();
  const rootsB = makeRoots();
  const a = await startAgent({ relayUrl: relay.origin, exportDir: rootsA.exportDir, name: "a", ...optionsA });
  const b = await startAgent({ relayUrl: relay.origin, importDir: rootsB.importDir, name: "b", ...optionsB });
  cleanups.push(() => a.close(), () => b.close(), () => relay.close(), rootsA.cleanup, rootsB.cleanup);
  a.respond(choose("approve"));
  b.respond(choose("approve"));
  const open = await a.call<{ channel_id: string; url: string; watch_url?: string }>("channel_open", {});
  await b.call("channel_join", { url: open.url, initial_wait_ms: 50 });
  await a.call("channel_recv", { channel_id: open.channel_id, timeout_seconds: 5, return_on_peer_join: true });
  const channelId = open.channel_id;
  return { relay, rootsA, rootsB, a, b, channelId, open };
}

async function nextArtifacts(agent: TestAgent, channelId: string): Promise<View[]> {
  const res = await agent.call<{ artifacts?: View[] }>("channel_recv", {
    channel_id: channelId,
    timeout_seconds: 5,
  });
  return res.artifacts ?? [];
}

describe("artifact filesystem containment (artifacts.ts)", () => {
  it("resolves separate roots and refuses unsafe configurations at startup", () => {
    const roots = makeRoots();
    cleanups.push(roots.cleanup);
    expect(resolveArtifactDirs({})).toEqual({ exportDir: null, importDir: null });
    expect(resolveArtifactDirs(roots)).toEqual({
      exportDir: roots.exportDir,
      importDir: roots.importDir,
    });

    const base = dirname(roots.exportDir);
    const nested = join(roots.exportDir, "nested");
    mkdirSync(nested, { mode: 0o700 });
    const file = join(base, "plain.txt");
    writeFileSync(file, "x");
    const open = join(base, "open");
    mkdirSync(open);
    chmodSync(open, 0o777);
    const groupWritable = join(base, "group");
    mkdirSync(groupWritable);
    chmodSync(groupWritable, 0o770);
    const alias = join(base, "alias");
    symlinkSync(roots.exportDir, alias);

    const fails = (opts: { exportDir?: string; importDir?: string }) =>
      expect(() => resolveArtifactDirs(opts)).toThrow();
    fails({ exportDir: join(base, "missing") });
    fails({ importDir: file });
    fails({ exportDir: "" });
    fails({ exportDir: roots.exportDir, importDir: roots.exportDir });
    fails({ exportDir: roots.exportDir, importDir: nested });
    fails({ exportDir: nested, importDir: roots.exportDir });
    // A symlink to the outbox is the outbox: still overlapping.
    fails({ exportDir: roots.exportDir, importDir: alias });
    fails({ importDir: open });
    fails({ exportDir: groupWritable });
  });

  it("v1.0.0 review: refuses the working directory, home, a folder above them, and a repository as a root", () => {
    const roots = makeRoots();
    cleanups.push(roots.cleanup);
    const dedicated = /must be a dedicated folder/;
    for (const dir of [process.cwd(), dirname(process.cwd()), homedir(), dirname(homedir())]) {
      expect(() => resolveArtifactDirs({ exportDir: dir }), dir).toThrow();
      expect(() => resolveArtifactDirs({ importDir: dir }), dir).toThrow();
    }
    expect(() => resolveArtifactDirs({ exportDir: process.cwd() })).toThrow(dedicated);
    expect(() => resolveArtifactDirs({ importDir: "." })).toThrow(dedicated);
    expect(() => resolveArtifactDirs({ exportDir: homedir() })).toThrow(dedicated);

    const repo = join(dirname(roots.exportDir), "repo");
    mkdirSync(join(repo, ".git"), { recursive: true, mode: 0o700 });
    chmodSync(repo, 0o700);
    expect(() => resolveArtifactDirs({ exportDir: repo })).toThrow(/not a repository/);
    expect(() => resolveArtifactDirs({ importDir: repo })).toThrow(/not a repository/);
    // A folder inside a project or home is fine: only the directory itself is off limits.
    expect(resolveArtifactDirs(roots)).toEqual({ exportDir: roots.exportDir, importDir: roots.importDir });
  });

  it("v1.0.0 review: a nested inbox whose name starts with two dots is still nested", () => {
    const roots = makeRoots();
    cleanups.push(roots.cleanup);
    const nested = join(roots.exportDir, "..inbox");
    mkdirSync(nested, { mode: 0o700 });
    chmodSync(nested, 0o700);
    const separate = /must be separate/;
    expect(() => resolveArtifactDirs({ exportDir: roots.exportDir, importDir: nested })).toThrow(separate);
    expect(() => resolveArtifactDirs({ exportDir: nested, importDir: roots.exportDir })).toThrow(separate);
    // A sibling with the same odd name is a separate folder.
    const sibling = join(dirname(roots.exportDir), "..inbox");
    mkdirSync(sibling, { mode: 0o700 });
    chmodSync(sibling, 0o700);
    expect(resolveArtifactDirs({ exportDir: roots.exportDir, importDir: sibling }).importDir).toBe(sibling);
  });

  it("reads launch configuration from the environment only when no option is given", () => {
    const roots = makeRoots();
    cleanups.push(roots.cleanup, () => {
      delete process.env.CHNL_EXPORT_DIR;
      delete process.env.CHNL_IMPORT_DIR;
    });
    process.env.CHNL_EXPORT_DIR = roots.exportDir;
    process.env.CHNL_IMPORT_DIR = roots.importDir;
    expect(resolveArtifactDirs()).toEqual({ exportDir: roots.exportDir, importDir: roots.importDir });
    process.env.CHNL_IMPORT_DIR = roots.exportDir;
    expect(() => resolveArtifactDirs()).toThrow();
  });

  it("accepts only flat allowlisted outbox names", () => {
    for (const ok of ["trace.txt", "a.log", "Report_2-final.json", "data.csv", "notes.md", "fix.diff", "fix.patch"]) {
      expect(code(() => parseOutboxFilename(ok))).toBe("ok");
    }
    for (const bad of [
      "../trace.txt",
      "dir/trace.txt",
      "dir\\trace.txt",
      "/etc/passwd",
      ".env",
      ".hidden.txt",
      "trace",
      "trace.txt.",
      "trace..txt",
      "trace.txt\u0000.md",
      "trace.tx t",
      "tr ace.txt",
      "trace.txt\n",
      "-rf.txt",
      "_x.txt",
      "‮txt.exe",
      "тrace.txt",
      `${"a".repeat(65)}.txt`,
      "",
    ]) {
      expect(code(() => parseOutboxFilename(bad)), bad).toBe("unsafe_path");
    }
    for (const type of ["run.sh", "a.exe", "a.html", "a.pdf", "a.TXT", "archive.zip", "key.pem"]) {
      expect(code(() => parseOutboxFilename(type)), type).toBe("unsupported_file_type");
    }
    for (const reserved of ["con.txt", "NUL.log", "com1.txt", "lpt9.md", "credentials.json", "id_rsa.txt", "Secrets.md", "token.txt", "env.txt", "passwords.csv"]) {
      expect(code(() => parseOutboxFilename(reserved)), reserved).toBe("unsafe_path");
    }
  });

  it("reads only a single-link regular file directly inside the outbox", () => {
    const roots = makeRoots();
    cleanups.push(roots.cleanup);
    const out = roots.exportDir;
    const outside = join(dirname(out), "outside.txt");
    writeFileSync(outside, "outside secret");
    writeFileSync(join(out, "ok.txt"), "hello");
    expect(readOutboxSnapshot(out, "ok.txt").toString()).toBe("hello");

    expect(code(() => readOutboxSnapshot(out, "missing.txt"))).toBe("artifact_not_found");

    symlinkSync(outside, join(out, "link.txt"));
    expect(code(() => readOutboxSnapshot(out, "link.txt"))).toBe("unsafe_path");
    symlinkSync(join(out, "ok.txt"), join(out, "inner.txt"));
    expect(code(() => readOutboxSnapshot(out, "inner.txt"))).toBe("unsafe_path");

    linkSync(outside, join(out, "hard.txt"));
    expect(code(() => readOutboxSnapshot(out, "hard.txt"))).toBe("unsafe_path");

    mkdirSync(join(out, "dir.txt"));
    expect(code(() => readOutboxSnapshot(out, "dir.txt"))).toBe("unsafe_path");

    execFileSync("mkfifo", [join(out, "pipe.txt")]);
    expect(code(() => readOutboxSnapshot(out, "pipe.txt"))).toBe("unsafe_path");

    writeFileSync(join(out, "empty.txt"), "");
    expect(code(() => readOutboxSnapshot(out, "empty.txt"))).toBe("unsupported_file_type");
    writeFileSync(join(out, "max.txt"), "a".repeat(65_536));
    expect(readOutboxSnapshot(out, "max.txt").length).toBe(65_536);
    writeFileSync(join(out, "big.txt"), "a".repeat(65_537));
    expect(code(() => readOutboxSnapshot(out, "big.txt"))).toBe("artifact_too_large");

    expect(code(() => readOutboxSnapshot(out, "../outside.txt"))).toBe("unsafe_path");
    // A root that is itself swapped for a symlink after startup is refused.
    const alias = join(dirname(out), "alias");
    symlinkSync(out, alias);
    expect(code(() => readOutboxSnapshot(alias, "ok.txt"))).toBe("unsafe_path");
  });

  it("accepts plain UTF-8 text only", () => {
    const enc = (s: string) => new TextEncoder().encode(s);
    expect(decodeArtifactText(enc("line 1\n\tline 2\r\nümlaut ✓ 日本語\n"))).toContain("ümlaut");
    const rejected: Array<[string, Uint8Array]> = [
      ["nul", enc("a\u0000b")],
      ["escape", enc("a\u001b[31mred")],
      ["bell", enc("a\u0007")],
      ["c1", enc("a\u0085b")],
      ["bidi override", enc("abc‮def")],
      ["bidi isolate", enc("abc⁦def")],
      ["line separator", enc("a b")],
      ["zero width", enc("pass​word")],
      ["tag chars", enc("a\u{E0041}b")],
      ["invalid utf8", Uint8Array.from([0x61, 0xff, 0xfe, 0x62])],
      ["truncated utf8", Uint8Array.from([0x61, 0xe2, 0x82])],
      ["utf16 bom", Uint8Array.from([0xff, 0xfe, 0x61, 0x00])],
      ["pdf", enc("%PDF-1.7\n")],
      ["zip", Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0x61])],
      ["gzip", Uint8Array.from([0x1f, 0x8b, 0x08])],
      ["png", Uint8Array.from([0x89, 0x50, 0x4e, 0x47])],
      ["elf", Uint8Array.from([0x7f, 0x45, 0x4c, 0x46])],
      ["empty", new Uint8Array(0)],
      ["oversize", new Uint8Array(65_537).fill(0x61)],
    ];
    for (const [label, bytes] of rejected) {
      expect(code(() => decodeArtifactText(bytes)), label).toBe("unsupported_file_type");
    }
  });

  it("writes a new 0600 file with a generated name and never replaces one", () => {
    const roots = makeRoots();
    cleanups.push(roots.cleanup);
    const bytes = new TextEncoder().encode("saved\n");
    const first = writeInboxFile(roots.importDir, "md", bytes);
    const second = writeInboxFile(roots.importDir, "md", bytes);
    expect(first).not.toBe(second);
    for (const path of [first, second]) {
      expect(dirname(path)).toBe(roots.importDir);
      expect(basename(path)).toMatch(/^chnl-[0-9a-f]{16}\.md$/);
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(readFileSync(path, "utf8")).toBe("saved\n");
    }
    // An unknown extension can never choose the file type on disk.
    expect(basename(writeInboxFile(roots.importDir, "sh", bytes))).toMatch(/\.txt$/);
    expect(readdirSync(roots.importDir).filter((n) => n.endsWith(".part"))).toEqual([]);

    chmodSync(roots.importDir, 0o500);
    cleanups.push(() => chmodSync(roots.importDir, 0o700));
    expect(code(() => writeInboxFile(roots.importDir, "md", bytes))).toBe("save_failed");
  });
});

describe("channel_share / channel_receive over a 1:1 channel", () => {
  it("offers, approves, transfers, verifies, and saves a text file with metadata-only surfaces", async () => {
    const { relay, rootsA, rootsB, a, b, channelId, open } = await pair(
      { enableWatchHttp: true },
      {},
    );
    const content = "trace line 1\ntrace line 2 ✓\n";
    writeFileSync(join(rootsA.exportDir, "trace.log"), content);
    const watch = await openWatchStream(open.watch_url!);
    cleanups.push(() => watch.close());

    // v1.0.0 review: a `to` that names nobody present is refused in a 1:1 channel too, unasked.
    const promptsBefore = a.prompts.length;
    for (const to of ["p9", "somebody-else"]) {
      const wrong = await a.call<View>("channel_share", { channel_id: channelId, path: "trace.log", to });
      expect(wrong.error).toBe("Unknown or disconnected recipient");
      expect(wrong.state).toBeUndefined();
    }
    expect(a.prompts.length).toBe(promptsBefore);
    expect(a.runtime.getRetainedArtifactBytes()).toBe(0);

    const offered = await a.call<View & { to: { peer_id: string } }>("channel_share", {
      channel_id: channelId,
      path: "trace.log",
      to: "p2",
    });
    expect(offered.state).toBe("offered");
    expect(offered.direction).toBe("outbound");
    expect(offered.size).toBe(Buffer.byteLength(content));
    expect(offered.sha256_prefix).toBe(sha256(content).slice(0, 16));
    expect(offered.name).toBe(`file-${sha256(content).slice(0, 8)}.log`);
    expect(offered.to.peer_id).toBe("p2");
    // The read permission prompt names the file and is asked before anything is read.
    expect(a.prompts.at(-1)?.message).toContain("File: trace.log");
    expect(a.prompts.at(-1)?.message).toContain("Nothing has been read yet");
    expect(a.runtime.getRetainedArtifactBytes()).toBe(Buffer.byteLength(content));

    const [incoming] = await nextArtifacts(b, channelId);
    expect(incoming).toMatchObject({
      direction: "inbound",
      state: "offered",
      name: offered.name,
      size: offered.size,
      sha256_prefix: offered.sha256_prefix,
      source: "external_peer",
    });
    // The receiver's handle is local: the peer never chooses text the agent reads.
    expect(incoming!.artifact_id).toMatch(/^[0-9a-f]{16}$/);
    expect(incoming!.artifact_id).not.toBe(offered.artifact_id);

    const saved = await b.call<View>("channel_receive", {
      channel_id: channelId,
      artifact_id: incoming!.artifact_id,
      action: "save",
    });
    expect(saved.state).toBe("saved");
    expect(dirname(saved.path!)).toBe(rootsB.importDir);
    expect(basename(saved.path!)).toMatch(/^chnl-[0-9a-f]{16}\.log$/);
    expect(readFileSync(saved.path!, "utf8")).toBe(content);
    expect(statSync(saved.path!).mode & 0o777).toBe(0o600);
    expect(b.prompts.at(-1)?.message).toContain(`File: ${offered.name}`);
    expect(b.prompts.at(-1)?.message).not.toContain("trace.log");

    // Sender learns the outcome through channel_recv, and its buffer is zeroed and released.
    const states = new Set<string>();
    const senderEvents: View[] = [];
    await until(async () => {
      for (const ev of await nextArtifacts(a, channelId)) {
        states.add(ev.state);
        senderEvents.push(ev);
      }
      return states.has("saved");
    });
    expect(states.has("saved")).toBe(true);
    // R20: every state change listed by channel_recv carries its provenance, on the sender's side too.
    expect(senderEvents.every((ev) => ev.source === "external_peer" && ev.direction === "outbound")).toBe(true);
    expect(a.runtime.getRetainedArtifactBytes()).toBe(0);

    // Watch: one card that moved Offered -> Sending -> Saved, metadata only.
    const savedCard = await watch.next((e) => e.type === "artifact" && e.state === "Saved");
    expect(savedCard).toMatchObject({
      id: offered.artifact_id,
      direction: "out",
      name: offered.name,
      size: offered.size,
      sha256_prefix: offered.sha256_prefix,
    });
    const cardStates = watch.all.filter((e) => e.type === "artifact").map((e) => e.state);
    expect(cardStates).toEqual(["Offered", "Sending", "Saved"]);
    const everything = JSON.stringify([
      watch.all,
      offered,
      incoming,
      await a.call("channel_recv", { channel_id: channelId, timeout_seconds: 0 }),
    ]);
    for (const leak of ["trace line", "trace.log", rootsA.exportDir, rootsB.importDir, Buffer.from(content).toString("base64url")]) {
      expect(everything).not.toContain(leak);
    }
    // The relay forwarded only ciphertext and never saw the name or a path.
    const wire = Buffer.concat(relay.frames).toString("latin1") + relay.http.join("\n");
    for (const leak of ["trace line", "trace.log", offered.name, Buffer.from(content).toString("base64url")]) {
      expect(wire).not.toContain(leak);
    }
  });

  it("declines without asking the human and frees the sender's buffer", async () => {
    const { rootsA, a, b, channelId } = await pair();
    writeFileSync(join(rootsA.exportDir, "notes.md"), "# notes\n");
    await a.call("channel_share", { channel_id: channelId, path: "notes.md" });
    const [incoming] = await nextArtifacts(b, channelId);
    const promptsBefore = b.prompts.length;
    const declined = await b.call<View>("channel_receive", {
      channel_id: channelId,
      artifact_id: incoming!.artifact_id,
      action: "decline",
    });
    expect(declined.state).toBe("declined");
    expect(b.prompts.length).toBe(promptsBefore);
    const events = await nextArtifacts(a, channelId);
    expect(events.map((e) => e.state)).toContain("declined");
    expect(a.runtime.getRetainedArtifactBytes()).toBe(0);
    // A second answer to the same handle finds nothing.
    const again = await b.call<View>("channel_receive", {
      channel_id: channelId,
      artifact_id: incoming!.artifact_id,
      action: "save",
    });
    expect(again).toMatchObject({ blocked: true, reason: "artifact_not_found" });
  });

  it("saves nothing when the receiving human does not approve, and keeps the offer pending", async () => {
    const { rootsA, rootsB, a, b, channelId } = await pair();
    writeFileSync(join(rootsA.exportDir, "data.csv"), "a,b\n1,2\n");
    await a.call("channel_share", { channel_id: channelId, path: "data.csv" });
    const [incoming] = await nextArtifacts(b, channelId);
    for (const reply of [
      () => ({ action: "decline" as const }),
      () => ({ action: "cancel" as const }),
      choose("cancel"),
      choose("save"),
      () => ({ action: "accept" as const, content: {} }),
    ]) {
      b.respond(reply);
      const res = await b.call<View>("channel_receive", {
        channel_id: channelId,
        artifact_id: incoming!.artifact_id,
        action: "save",
      });
      expect(res).toMatchObject({ blocked: true, reason: "approval_denied" });
    }
    expect(readdirSync(rootsB.importDir)).toEqual([]);
    b.respond(choose("approve"));
    const saved = await b.call<View>("channel_receive", {
      channel_id: channelId,
      artifact_id: incoming!.artifact_id,
      action: "save",
    });
    expect(saved.state).toBe("saved");
  });

  it("returns artifact_disabled or artifact_unsupported and touches nothing when a side is not configured", async () => {
    const relay = await createLocalMockRelay();
    const roots = makeRoots();
    const plain = await startAgent({ relayUrl: relay.origin, name: "plain" });
    const sender = await startAgent({ relayUrl: relay.origin, exportDir: roots.exportDir, name: "sender" });
    cleanups.push(() => plain.close(), () => sender.close(), () => relay.close(), roots.cleanup);
    writeFileSync(join(roots.exportDir, "trace.txt"), "hello");
    sender.respond(choose("approve"));
    const open = await sender.call<{ channel_id: string; url: string }>("channel_open", {});
    await plain.call("channel_join", { url: open.url, initial_wait_ms: 50 });
    await sender.call("channel_recv", { channel_id: open.channel_id, timeout_seconds: 5, return_on_peer_join: true });

    // The peer never advertised: nothing is asked, read, or sent.
    const unsupported = await sender.call<View>("channel_share", { channel_id: open.channel_id, path: "trace.txt" });
    expect(unsupported).toMatchObject({ blocked: true, reason: "artifact_unsupported" });
    expect(sender.prompts.length).toBe(0);

    const disabledShare = await plain.call<View>("channel_share", { channel_id: open.channel_id, path: "trace.txt" });
    expect(disabledShare).toMatchObject({ blocked: true, reason: "artifact_disabled" });
    const disabledReceive = await plain.call<View>("channel_receive", {
      channel_id: open.channel_id,
      artifact_id: "0123456789abcdef",
      action: "decline",
    });
    expect(disabledReceive).toMatchObject({ blocked: true, reason: "artifact_disabled" });
    const senderReceive = await sender.call<View>("channel_receive", {
      channel_id: open.channel_id,
      artifact_id: "0123456789abcdef",
      action: "save",
    });
    expect(senderReceive).toMatchObject({ blocked: true, reason: "artifact_disabled" });
  });

  it("does not advertise receiving without form elicitation, so nothing can be saved unapproved", async () => {
    const { rootsA, a, channelId } = await pair({}, { elicitation: false });
    writeFileSync(join(rootsA.exportDir, "trace.txt"), "hello");
    const res = await a.call<View>("channel_share", { channel_id: channelId, path: "trace.txt" });
    expect(res).toMatchObject({ blocked: true, reason: "artifact_unsupported" });
  });

  it("gives no file-existence oracle before the human approves", async () => {
    const { rootsA, a, channelId } = await pair();
    writeFileSync(join(rootsA.exportDir, "exists.txt"), "hello");
    a.respond(choose("cancel"));
    const denied = [];
    for (const path of ["exists.txt", "missing.txt"]) {
      const res = await a.call<View>("channel_share", { channel_id: channelId, path });
      denied.push({ ...res });
    }
    expect(denied[0]).toEqual(denied[1]);
    expect(denied[0]).toMatchObject({ blocked: true, reason: "approval_denied", decision: "cancel" });
    // The two prompts differ only in the name the agent itself supplied.
    const [p1, p2] = a.prompts.slice(-2).map((p) => p.message);
    expect(p1!.replace("exists.txt", "X")).toBe(p2!.replace("missing.txt", "X"));
    // Syntax errors are reported without any prompt and without touching the filesystem.
    const before = a.prompts.length;
    expect(await a.call<View>("channel_share", { channel_id: channelId, path: "../exists.txt" })).toMatchObject({
      blocked: true,
      reason: "unsafe_path",
    });
    expect(a.prompts.length).toBe(before);
    a.respond(choose("approve"));
    expect(await a.call<View>("channel_share", { channel_id: channelId, path: "missing.txt" })).toMatchObject({
      blocked: true,
      reason: "artifact_not_found",
    });
  });

  it("hard-blocks a file with a detected secret on the sender: no override, no offer, no bytes", async () => {
    const { relay, rootsA, a, b, channelId, open } = await pair({ enableWatchHttp: true });
    const canary = ["sk-ant-api03-", "9aK3mP7xQ2vR8nL4wB6yF1zH5cT0dE3mX7kN2qR8vT5wB1yF4zH6cJ0sW9a2f"].join("");
    writeFileSync(join(rootsA.exportDir, "debug.log"), `request failed\nauthorization: ${canary}\n`);
    const watch = await openWatchStream(open.watch_url!);
    cleanups.push(() => watch.close());
    const framesBefore = relay.frames.length;
    a.respond(choose("allow_once"));
    const denied = await a.call<View>("channel_share", { channel_id: channelId, path: "debug.log" });
    expect(denied).toMatchObject({ blocked: true, reason: "approval_denied" });
    a.respond(choose("approve"));
    const blocked = await a.call<View & { findings: Array<Record<string, string>> }>("channel_share", {
      channel_id: channelId,
      path: "debug.log",
    });
    expect(blocked).toMatchObject({ blocked: true, reason: "secret_detected", secret_link_hint: SECRET_LINK_HINT });
    expect(blocked.findings[0]).toEqual({
      rule_id: "anthropic-api-key",
      category: expect.any(String),
      label: expect.any(String),
    });
    // Exactly one prompt (read permission): a finding never reaches a second, overridable prompt.
    expect(a.prompts.length).toBe(2);
    await watch.next((e) => e.type === "notice" && e.kind === "blocked" && String(e.text).includes("detected secret"));
    expect(relay.frames.length).toBe(framesBefore);
    expect(a.runtime.getRetainedArtifactBytes()).toBe(0);
    const recv = await b.call<{ artifacts?: View[] }>("channel_recv", { channel_id: channelId, timeout_seconds: 0 });
    expect(recv.artifacts).toBeUndefined();
    expect(JSON.stringify([blocked, watch.all, a.prompts])).not.toContain(canary);
  });

  it("adds a content approval in Strict mode and with review: true, and sends the approved snapshot only", async () => {
    const { rootsA, rootsB, a, b, channelId } = await pair();
    const original = "approved content\n";
    const file = join(rootsA.exportDir, "review.txt");
    writeFileSync(file, original);

    // The human cancels at the content step: nothing is offered and the buffer is dropped.
    a.respond((prompt) =>
      prompt.message.includes("Approve file content") ? choose("cancel")(prompt) : choose("approve")(prompt),
    );
    const denied = await a.call<View>("channel_share", { channel_id: channelId, path: "review.txt", review: true });
    expect(denied).toMatchObject({ blocked: true, reason: "approval_denied", decision: "cancel" });
    expect(a.runtime.getRetainedArtifactBytes()).toBe(0);
    const contentPrompt = a.prompts.at(-1)!;
    expect(contentPrompt.message).toContain("Full content:");
    expect(contentPrompt.message).toContain(original);
    expect(contentPrompt.message).toContain(`SHA-256: ${sha256(original)}`);
    expect(contentPrompt.properties.decision?.enum).toEqual(["cancel", "approve"]);

    // The source changes while the human is reading the content prompt: the approved bytes are sent.
    a.respond((prompt) => {
      if (prompt.message.includes("Approve file content")) {
        writeFileSync(file, "SWAPPED after approval\n");
      }
      return choose("approve")(prompt);
    });
    const offered = await a.call<View>("channel_share", { channel_id: channelId, path: "review.txt", review: true });
    expect(offered.sha256_prefix).toBe(sha256(original).slice(0, 16));
    const [incoming] = await nextArtifacts(b, channelId);
    const saved = await b.call<View>("channel_receive", {
      channel_id: channelId,
      artifact_id: incoming!.artifact_id,
      action: "save",
    });
    expect(readFileSync(saved.path!, "utf8")).toBe(original);
    expect(readdirSync(rootsB.importDir)).toHaveLength(1);
  });

  it("labels a long file as a partial preview and needs the explicit approve_full_file choice", async () => {
    const { rootsA, a, channelId } = await pair({ defaultGuard: "strict" });
    const long = `${"line of text\n".repeat(400)}TAIL-MARKER\n`;
    writeFileSync(join(rootsA.exportDir, "long.txt"), long);
    // Strict: the open itself, then read permission, then the content prompt.
    a.respond(choose("approve"));
    const wrongChoice = await a.call<View>("channel_share", { channel_id: channelId, path: "long.txt" });
    const partial = a.prompts.at(-1)!;
    expect(partial.message).toContain("PARTIAL PREVIEW: showing only the first 2000 of");
    expect(partial.message).not.toContain("TAIL-MARKER");
    expect(partial.properties.decision?.enum).toEqual(["cancel", "approve_full_file"]);
    // "approve" is not a listed choice here, so it cannot approve content the human did not see.
    expect(wrongChoice).toMatchObject({ blocked: true, reason: "approval_denied" });
    a.respond((prompt) =>
      choose(prompt.properties.decision?.enum?.includes("approve_full_file") ? "approve_full_file" : "approve")(prompt),
    );
    const offered = await a.call<View>("channel_share", { channel_id: channelId, path: "long.txt" });
    expect(offered.state).toBe("offered");
    expect(offered.size).toBe(Buffer.byteLength(long));
  });

  it("keeps file bytes out of the inbox until the receiver's own checks pass", async () => {
    const { rootsA, rootsB, a, b, channelId } = await pair();
    writeFileSync(join(rootsA.exportDir, "one.txt"), "one");
    writeFileSync(join(rootsA.exportDir, "two.txt"), "two");
    await a.call("channel_share", { channel_id: channelId, path: "one.txt" });
    await a.call("channel_share", { channel_id: channelId, path: "two.txt" });
    // Two pending offers to one peer is the per-peer limit.
    writeFileSync(join(rootsA.exportDir, "three.txt"), "three");
    const promptsBefore = a.prompts.length;
    expect(await a.call<View>("channel_share", { channel_id: channelId, path: "three.txt" })).toMatchObject({
      blocked: true,
      reason: "artifact_busy",
    });
    expect(a.prompts.length).toBe(promptsBefore);
    const incoming = await nextArtifacts(b, channelId);
    expect(incoming.map((e) => e.state)).toEqual(["offered", "offered"]);
    expect(existsSync(rootsB.importDir) && readdirSync(rootsB.importDir)).toEqual([]);
    for (const offer of incoming) {
      await b.call("channel_receive", { channel_id: channelId, artifact_id: offer.artifact_id, action: "save" });
    }
    expect(readdirSync(rootsB.importDir).map((n) => readFileSync(join(rootsB.importDir, n), "utf8")).sort()).toEqual([
      "one",
      "two",
    ]);
  });
});
