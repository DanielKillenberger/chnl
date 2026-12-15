import { accessSync, constants, lstatSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PACKAGE_VERSION } from "./config.js";

export interface PlatformP2pPackageSpec {
  readonly pkg: string;
  readonly bin: string;
}

export const PLATFORM_P2P_PACKAGES: Readonly<Record<string, PlatformP2pPackageSpec>> = {
  "linux-x64": { pkg: "chnl-dev-linux-x64", bin: "bin/chnl-p2p" },
  "linux-arm64": { pkg: "chnl-dev-linux-arm64", bin: "bin/chnl-p2p" },
  "darwin-arm64": { pkg: "chnl-dev-darwin-arm64", bin: "bin/chnl-p2p" },
  "darwin-x64": { pkg: "chnl-dev-darwin-x64", bin: "bin/chnl-p2p" },
  "win32-x64": { pkg: "chnl-dev-windows-x64", bin: "bin/chnl-p2p.exe" },
};

let testBinaryOverride: string | null = null;

/**
 * Explicit programmatic test-only override hook for local cargo-built integration tests.
 * Production resolution never reads cwd, PATH, NODE_PATH, or environment variables.
 */
export function setP2pBinaryOverrideForTests(binaryPath: string | null): void {
  testBinaryOverride = binaryPath;
}

export function getP2pBinaryOverrideForTests(): string | null {
  return testBinaryOverride;
}

function isPathInside(rootDir: string, candidatePath: string): boolean {
  const rel = relative(rootDir, candidatePath);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * Computes the exact `node_modules` directories anchored to the installed CLI module path
 * (both logical and realpath ancestors), strictly excluding `NODE_PATH`, global home folders,
 * and `process.cwd()`.
 */
function getAnchoredNodeModulesRoots(anchorFilePath: string): {
  searchPaths: string[];
  allowedRealRoots: string[];
} {
  const searchPaths: string[] = [];
  const allowedRealRoots: string[] = [];
  const seenSearch = new Set<string>();
  const seenReal = new Set<string>();

  const seedDirs = [dirname(anchorFilePath)];
  try {
    const realAnchorDir = dirname(realpathSync(anchorFilePath));
    if (realAnchorDir !== seedDirs[0]) {
      seedDirs.push(realAnchorDir);
    }
  } catch {
    // Ignore realpath failure on anchor
  }

  for (const startDir of seedDirs) {
    let cur = resolve(startDir);
    while (true) {
      if (!seenSearch.has(cur)) {
        seenSearch.add(cur);
        searchPaths.push(cur);
      }
      const nm = resolve(cur, "node_modules");
      try {
        const st = lstatSync(nm);
        if (st.isDirectory()) {
          const realNm = realpathSync(nm);
          if (!seenReal.has(realNm)) {
            seenReal.add(realNm);
            allowedRealRoots.push(realNm);
          }
        }
      } catch {
        // node_modules does not exist at this ancestor level
      }
      const parent = dirname(cur);
      if (parent === cur) {
        break;
      }
      cur = parent;
    }
  }

  return { searchPaths, allowedRealRoots };
}

/**
 * Validates that a candidate helper binary exists as a regular non-symlink file,
 * is not world-writable, resides in a non-symlink non-world-writable directory,
 * and is executable on POSIX platforms.
 */
export function validateP2pBinaryFile(
  candidatePath: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (!candidatePath || !isAbsolute(candidatePath)) {
    return null;
  }
  try {
    const dir = dirname(candidatePath);
    const dirStat = lstatSync(dir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return null;
    }
    const fileStat = lstatSync(candidatePath);
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      return null;
    }
    if (platform !== "win32") {
      if ((dirStat.mode & 0o002) !== 0 || (fileStat.mode & 0o002) !== 0) {
        return null;
      }
      if ((fileStat.mode & 0o111) === 0) {
        return null;
      }
      accessSync(candidatePath, constants.X_OK);
    }
    return candidatePath;
  } catch {
    return null;
  }
}

export interface ResolveP2pBinaryOptions {
  readonly explicitOverridePath?: string | null;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly requireFn?: NodeRequire;
}

/**
 * Safely resolves the platform `chnl-p2p` helper binary exclusively from the installed
 * `optionalDependencies` package anchored to `import.meta.url` (or an explicit programmatic
 * test override). Never searches `process.cwd()`, `process.env.PATH`, or `NODE_PATH`.
 */
export function resolveP2pBinary(options: ResolveP2pBinaryOptions = {}): string | null {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;

  if (options.explicitOverridePath !== undefined) {
    if (options.explicitOverridePath === null) {
      return null;
    }
    return validateP2pBinaryFile(options.explicitOverridePath, platform);
  }

  if (testBinaryOverride !== null) {
    return validateP2pBinaryFile(testBinaryOverride, platform);
  }

  const key = `${platform}-${arch}`;
  const spec = PLATFORM_P2P_PACKAGES[key];
  if (!spec) {
    return null;
  }

  try {
    const usingCustomRequire = options.requireFn !== undefined;
    const req = options.requireFn ?? createRequire(import.meta.url);
    let pkgJsonPath: string;

    if (usingCustomRequire) {
      pkgJsonPath = req.resolve(`${spec.pkg}/package.json`);
    } else {
      const anchorPath = fileURLToPath(import.meta.url);
      const { searchPaths, allowedRealRoots } = getAnchoredNodeModulesRoots(anchorPath);
      if (allowedRealRoots.length === 0) {
        return null;
      }
      // Passing explicit `paths` excludes NODE_PATH and global folders in Node's resolver.
      pkgJsonPath = req.resolve(`${spec.pkg}/package.json`, { paths: searchPaths });
      const realPkgJsonPath = realpathSync(pkgJsonPath);
      if (!allowedRealRoots.some((root) => isPathInside(root, realPkgJsonPath))) {
        return null;
      }
    }

    const pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as {
      name?: unknown;
      version?: unknown;
    };
    if (pkgJson.name !== spec.pkg || pkgJson.version !== PACKAGE_VERSION) {
      return null;
    }

    const pkgDir = dirname(pkgJsonPath);
    const binPath = resolve(pkgDir, spec.bin);
    if (!isPathInside(pkgDir, binPath)) {
      return null;
    }

    return validateP2pBinaryFile(binPath, platform);
  } catch {
    return null;
  }
}
