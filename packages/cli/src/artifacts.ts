// Filesystem containment and content rules for opt-in text file transfer.
// Roots come only from launch-time operator configuration; no MCP tool argument reaches them.

import { ARTIFACT_EXTENSIONS, MAX_ARTIFACT_BYTES } from "@agentchannel/protocol";
import { randomBytes } from "node:crypto";
import {
  type BigIntStats,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  ftruncateSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { sanitizeInboundText } from "./hygiene.js";

export type ArtifactErrorCode =
  | "artifact_unsupported"
  | "artifact_disabled"
  | "artifact_not_found"
  | "artifact_expired"
  | "artifact_busy"
  | "unsafe_path"
  | "unsupported_file_type"
  | "artifact_too_large"
  | "secret_detected"
  | "approval_denied"
  | "integrity_failed"
  | "recipient_disconnected"
  | "save_failed";

export class ArtifactError extends Error {
  readonly code: ArtifactErrorCode;

  constructor(code: ArtifactErrorCode, message: string) {
    super(message);
    this.name = "ArtifactError";
    this.code = code;
  }
}

export interface ArtifactDirs {
  readonly exportDir: string | null;
  readonly importDir: string | null;
}

const OUTBOX_NAME_RE = /^([A-Za-z0-9][A-Za-z0-9_-]{0,63})\.([A-Za-z0-9]{1,16})$/;
const RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/;
const SENSITIVE_STEMS: ReadonlySet<string> = new Set([
  "api_key",
  "api-key",
  "apikey",
  "authorized_keys",
  "credential",
  "credentials",
  "dotenv",
  "env",
  "htpasswd",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "id_rsa",
  "key",
  "keys",
  "known_hosts",
  "kubeconfig",
  "netrc",
  "npmrc",
  "passwd",
  "password",
  "passwords",
  "private",
  "private_key",
  "private-key",
  "privatekey",
  "secret",
  "secrets",
  "shadow",
  "token",
  "tokens",
]);

// Containers and binary formats whose header can pass a text decoder.
const BINARY_MAGICS: readonly Uint8Array[] = [
  "%PDF-",
  "%!PS",
  "PK\u0003\u0004",
  "\u001f\u008b",
  "\u0089PNG",
  "GIF87a",
  "GIF89a",
  "\xff\xd8\xff",
  "\u007fELF",
  "{\\rtf",
  "BZh",
  "7z\xbc\xaf",
  "Rar!",
  "\xfd7zXZ",
].map((magic) => Uint8Array.from(magic, (ch) => ch.charCodeAt(0)));

// C0 except TAB/LF/CR, DEL, C1, bidi marks and embeddings, line/paragraph separators.
const DISALLOWED_TEXT_RE =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/;

const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = fsConstants.O_NONBLOCK ?? 0;

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  // Only the path component `..` leaves the parent; a folder named `..inbox` does not.
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** A transfer root is a dedicated folder: it is never one of these, and never contains one. */
function protectedDirs(): Array<{ readonly path: string; readonly what: string }> {
  const out: Array<{ path: string; what: string }> = [];
  const candidates: Array<[() => string, string]> = [
    [() => process.cwd(), "the working directory"],
    [() => homedir(), "your home directory"],
  ];
  for (const [get, what] of candidates) {
    try {
      out.push({ path: realpathSync(get()), what });
    } catch {
      // A directory that cannot be resolved cannot be the root either.
    }
  }
  return out;
}

function resolveRoot(raw: string, label: string): string {
  if (raw.trim() === "") {
    throw new Error(`${label} must not be empty`);
  }
  let real: string;
  try {
    real = realpathSync(resolve(raw));
  } catch {
    throw new Error(`${label} does not exist. Create it first, for example: mkdir -m 700 <dir>`);
  }
  const st = statSync(real);
  if (!st.isDirectory()) {
    throw new Error(`${label} is not a directory`);
  }
  if (typeof process.getuid === "function") {
    if (st.uid !== process.getuid()) {
      throw new Error(`${label} must be owned by the current user`);
    }
    if ((st.mode & 0o022) !== 0) {
      throw new Error(`${label} must not be group- or world-writable (chmod 700 <dir>)`);
    }
  }
  for (const dir of protectedDirs()) {
    if (isInside(real, dir.path)) {
      throw new Error(
        `${label} must be a dedicated folder: it cannot be ${dir.what} or a folder above it`,
      );
    }
  }
  if (existsSync(join(real, ".git"))) {
    throw new Error(`${label} must be a dedicated folder, not a repository`);
  }
  return real;
}

/** Resolve the outbox and inbox once at startup. Throws on any unsafe configuration. */
export function resolveArtifactDirs(options: { exportDir?: string; importDir?: string } = {}): ArtifactDirs {
  const rawExport = options.exportDir ?? process.env.CHNL_EXPORT_DIR;
  const rawImport = options.importDir ?? process.env.CHNL_IMPORT_DIR;
  const exportDir = rawExport !== undefined ? resolveRoot(rawExport, "Export directory") : null;
  const importDir = rawImport !== undefined ? resolveRoot(rawImport, "Import directory") : null;
  if (exportDir !== null && importDir !== null) {
    if (isInside(exportDir, importDir) || isInside(importDir, exportDir)) {
      throw new Error("Export and import directories must be separate and must not contain each other");
    }
  }
  return { exportDir, importDir };
}

/** Syntax-only check of an outbox filename. Touches no filesystem. */
export function parseOutboxFilename(name: string): { readonly ext: string } {
  const match = OUTBOX_NAME_RE.exec(name);
  if (!match) {
    throw new ArtifactError(
      "unsafe_path",
      "Use a plain file name from the export directory, such as trace.txt (letters, digits, '-' and '_' only; no folders).",
    );
  }
  const stem = match[1]!.toLowerCase();
  const ext = match[2]!;
  if (!(ARTIFACT_EXTENSIONS as readonly string[]).includes(ext)) {
    throw new ArtifactError(
      "unsupported_file_type",
      `Only ${ARTIFACT_EXTENSIONS.map((e) => `.${e}`).join(", ")} text files can be shared.`,
    );
  }
  if (RESERVED_DEVICE_RE.test(stem) || SENSITIVE_STEMS.has(stem)) {
    throw new ArtifactError("unsafe_path", "That file name is reserved or names a credential file.");
  }
  return { ext };
}

/**
 * Read one outbox file into RAM. Call only after the human approved reading it.
 * The file is opened once and never reopened.
 */
export function readOutboxSnapshot(root: string, filename: string): Buffer {
  parseOutboxFilename(filename);
  const full = join(root, filename);
  let fd: number | undefined;
  try {
    if (realpathSync(root) !== root) {
      throw new ArtifactError("unsafe_path", "The export directory changed since startup.");
    }
    let pre;
    try {
      pre = lstatSync(full, { bigint: true });
    } catch {
      throw new ArtifactError("artifact_not_found", "No such file in the export directory.");
    }
    if (!pre.isFile()) {
      throw new ArtifactError("unsafe_path", "Only regular files can be shared.");
    }
    try {
      fd = openSync(full, fsConstants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    } catch {
      throw new ArtifactError("unsafe_path", "The file could not be opened safely.");
    }
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile() || st.nlink !== 1n || st.dev !== pre.dev || st.ino !== pre.ino) {
      throw new ArtifactError("unsafe_path", "Only regular files with a single link can be shared.");
    }
    if (realpathSync(full) !== full) {
      throw new ArtifactError("unsafe_path", "The file is not directly inside the export directory.");
    }
    if (st.size > BigInt(MAX_ARTIFACT_BYTES)) {
      throw new ArtifactError("artifact_too_large", `Files are limited to ${MAX_ARTIFACT_BYTES} bytes.`);
    }
    const buf = Buffer.alloc(MAX_ARTIFACT_BYTES + 1);
    let total = 0;
    while (total < buf.length) {
      const n = readSync(fd, buf, total, buf.length - total, null);
      if (n === 0) break;
      total += n;
    }
    if (total > MAX_ARTIFACT_BYTES) {
      buf.fill(0);
      throw new ArtifactError("artifact_too_large", `Files are limited to ${MAX_ARTIFACT_BYTES} bytes.`);
    }
    if (total === 0) {
      throw new ArtifactError("unsupported_file_type", "The file is empty.");
    }
    const snapshot = Buffer.from(buf.subarray(0, total));
    buf.fill(0);
    return snapshot;
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
  }
}

/** Strict text check shared by sender and receiver. Returns the decoded text. */
export function decodeArtifactText(bytes: Uint8Array): string {
  if (bytes.length === 0 || bytes.length > MAX_ARTIFACT_BYTES) {
    throw new ArtifactError("unsupported_file_type", "The file is empty or too large.");
  }
  for (const magic of BINARY_MAGICS) {
    if (bytes.length >= magic.length && magic.every((b, i) => bytes[i] === b)) {
      throw new ArtifactError("unsupported_file_type", "The file is not plain text.");
    }
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new ArtifactError("unsupported_file_type", "The file is not valid UTF-8 text.");
  }
  if (DISALLOWED_TEXT_RE.test(text) || sanitizeInboundText(text).sanitized_hidden_chars > 0) {
    throw new ArtifactError(
      "unsupported_file_type",
      "The file contains control, bidirectional, or invisible characters.",
    );
  }
  return text;
}

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/** Remove `path` only while it still names the file behind `mine`: never an entry this call did not create. */
function removeIfMine(path: string, mine: BigIntStats): void {
  try {
    if (sameFile(lstatSync(path, { bigint: true }), mine)) {
      unlinkSync(path);
    }
  } catch {
    // Already gone, or no longer reachable under this name.
  }
}

/**
 * Write received bytes to a new file with a locally generated name. Never replaces a file.
 * Returns the final path.
 *
 * The descriptor stays open until the file is published, and both the temporary name and the
 * published name are checked against it. If the folder or either entry was swapped meanwhile the
 * save fails and this call undoes exactly what it did: the content is emptied through the
 * descriptor (wherever the file now sits), the published name is removed if this call's own link
 * created it, and the temporary name is removed only while it still points at the created file.
 * An entry this call did not create is never deleted.
 */
export function writeInboxFile(root: string, ext: string, bytes: Uint8Array): string {
  const safeExt = (ARTIFACT_EXTENSIONS as readonly string[]).includes(ext) ? ext : "txt";
  for (let attempt = 0; attempt < 4; attempt++) {
    const id = randomBytes(8).toString("hex");
    const temp = join(root, `.chnl-${id}.part`);
    const final = join(root, `chnl-${id}.${safeExt}`);
    let fd: number | undefined;
    let mine: BigIntStats | undefined;
    let published = false;
    let saved = false;
    try {
      if (realpathSync(root) !== root) {
        throw new Error("import directory changed");
      }
      fd = openSync(
        temp,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW,
        0o600,
      );
      mine = fstatSync(fd, { bigint: true });
      let written = 0;
      while (written < bytes.length) {
        written += writeSync(fd, bytes, written, bytes.length - written);
      }
      fsyncSync(fd);
      if (
        realpathSync(temp) !== temp ||
        !sameFile(lstatSync(temp, { bigint: true }), mine) ||
        fstatSync(fd, { bigint: true }).nlink !== 1n
      ) {
        throw new Error("temporary file changed");
      }
      try {
        // link() fails with EEXIST instead of replacing, unlike rename().
        linkSync(temp, final);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") {
          continue;
        }
        throw err;
      }
      published = true;
      if (realpathSync(final) !== final || !sameFile(lstatSync(final, { bigint: true }), mine)) {
        throw new Error("published file is not the verified file");
      }
      saved = true;
      return final;
    } catch {
      throw new ArtifactError("save_failed", "The file could not be saved to the import directory.");
    } finally {
      if (fd !== undefined) {
        if (mine !== undefined) {
          if (!saved) {
            try {
              ftruncateSync(fd, 0);
            } catch {
              // Best effort: the names are still removed below.
            }
            if (published) {
              try {
                unlinkSync(final);
              } catch {
                // Already gone.
              }
            }
          }
          removeIfMine(temp, mine);
        }
        try {
          closeSync(fd);
        } catch {
          // Already closed.
        }
      }
    }
  }
  throw new ArtifactError("save_failed", "The file could not be saved to the import directory.");
}
