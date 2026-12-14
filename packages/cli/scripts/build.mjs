import { build } from "esbuild";
import { chmodSync, copyFileSync, readFileSync, writeFileSync } from "node:fs";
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
const readme = readFileSync(resolve(root, "../../README.md"), "utf8").replaceAll(
  "](docs/hero.png)",
  "](https://raw.githubusercontent.com/DanielKillenberger/chnl/main/docs/hero.png)",
);
writeFileSync(resolve(root, "README.md"), readme, "utf8");
copyFileSync(resolve(root, "../../LICENSE"), resolve(root, "LICENSE"));
