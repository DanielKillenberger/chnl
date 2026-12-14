import { build } from "esbuild";
import { chmodSync, copyFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");

const shared = {
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  sourcemap: true,
  // Keep published npm runtime dependencies external; inline @agentchannel/protocol and @noble/*
  // so the packed CLI artifact has zero private workspace dependencies.
  external: ["@modelcontextprotocol/sdk", "@modelcontextprotocol/sdk/*", "ws", "zod"],
};

await build({
  ...shared,
  entryPoints: [resolve(root, "src/index.ts")],
  outfile: resolve(root, "dist/index.js"),
});

await build({
  ...shared,
  entryPoints: [resolve(root, "src/bin.ts")],
  outfile: resolve(root, "dist/bin.js"),
});

chmodSync(resolve(root, "dist/bin.js"), 0o755);
copyFileSync(resolve(root, "../../README.md"), resolve(root, "README.md"));
copyFileSync(resolve(root, "../../LICENSE"), resolve(root, "LICENSE"));
