import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { once } from "node:events";
import { pipeline } from "node:stream/promises";
import { synth, auditAudio } from "./audio.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { out: { type: "string" }, "stills-dir": { type: "string" }, "check-only": { type: "boolean" } },
});
assert.equal(
  positionals.length,
  1,
  "Usage: render.mjs <episode-dir> [--out file.mp4] [--stills-dir dir] [--check-only]",
);
const episode = resolve(positionals[0]);
const url = (name) => pathToFileURL(join(episode, name));
const { duration, stills } = JSON.parse(readFileSync(url("manifest.json")));
const frames = duration * 60;
assert(Number.isInteger(frames) && frames > 0);
assert(Array.isArray(stills) && stills.length === 16);
const selected = stills.map((s) => Math.round(s * 60));
assert(selected.every((n, i) => n >= 0 && n < frames && (!i || n > selected[i - 1])));
const name = "chnl-promo-" + basename(episode);
const out = resolve(values.out ?? join(homedir(), "Videos", name + "-1080p60.mp4"));
const dest = resolve(values["stills-dir"] ?? join(dirname(out), name + "-stills"));
const common = ["-n", "10", "ffmpeg", "-hide_banner", "-nostdin", "-filter_threads", "2", "-threads", "2"];
function ffmpeg(args, input) {
  const result = spawnSync("nice", [...common, ...args], { input, maxBuffer: 32 * 1024 * 1024 });
  if (result.status !== 0) throw result.error ?? Error(result.stderr.toString());
  return { stdout: result.stdout, stderr: result.stderr.toString() };
}
async function capture(wav, mp4) {
  const browser = await chromium.launch({ executablePath: "/usr/bin/chromium" });
  try {
    const page = await browser.newPage({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("requestfailed", (r) => errors.push(r.url()));
    page.on("console", (m) => {
      if (m.type() === "error") errors.push(m.text());
    });
    await page.goto(url("scene.html").href + "?render=1");
    await page.evaluate(() => document.fonts.ready);
    const cdp = await page.context().newCDPSession(page);
    async function* screenshots() {
      for (let i = 0; i < frames; i++) {
        if (values["check-only"] && !selected.includes(i)) continue;
        await page.evaluate((n) => {
          window.__renderAt(n / 60);
          if (!document.querySelector("#stage text")) throw Error("Empty frame " + n);
        }, i);
        const { data } = await cdp.send("Page.captureScreenshot", { format: "png", optimizeForSpeed: true });
        assert.deepEqual(errors, []);
        if (i % 120 === 0) console.log("Frame", i, "/", frames);
        yield Buffer.from(data, "base64");
      }
    }
    if (values["check-only"]) {
      for await (const png of screenshots()) assert(png.length > 0);
      console.log("16 scene captures passed");
      return;
    }
    const encoder = spawn(
      "nice",
      [
        ...common,
        "-loglevel",
        "error",
        "-f",
        "image2pipe",
        "-framerate",
        "60",
        "-c:v",
        "png",
        "-i",
        "pipe:0",
        "-i",
        wav,
        "-c:v",
        "libx264",
        "-threads",
        "2",
        "-pix_fmt",
        "yuv420p",
        "-preset",
        "medium",
        "-crf",
        "17",
        "-movflags",
        "+faststart",
        "-c:a",
        "aac",
        "-b:a",
        "192k",
        "-ar",
        "48000",
        "-ac",
        "2",
        mp4,
      ],
      { stdio: ["pipe", "inherit", "inherit"] },
    );
    const completion = once(encoder, "close");
    try {
      await pipeline(screenshots(), encoder.stdin);
    } finally {
      assert.equal((await completion)[0], 0, "Encoding failed");
    }
  } finally {
    await browser.close();
  }
}
function verify(mp4) {
  const { streams, format } = JSON.parse(
    execFileSync("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", mp4]),
  );
  const [video, audio] = streams;
  const actual = [
    video.codec_name,
    video.pix_fmt,
    video.width,
    video.height,
    video.avg_frame_rate,
    video.r_frame_rate,
    +video.nb_frames,
    audio.codec_name,
    +audio.sample_rate,
    audio.channels,
    +video.duration,
    +audio.duration,
    +format.duration,
  ];
  console.log("ffprobe", actual);
  assert.deepEqual(actual, [
    "h264",
    "yuv420p",
    1920,
    1080,
    "60/1",
    "60/1",
    frames,
    "aac",
    48000,
    2,
    duration,
    duration,
    duration,
  ]);
  auditAudio(ffmpeg, mp4, duration);
}
function extract(mp4, stage) {
  const pattern = join(stage, "%02d.png");
  const filter = selected.map((n) => "eq(n\\," + n + ")").join("+");
  ffmpeg(["-i", mp4, "-vf", "select=" + filter, "-fps_mode", "vfr", "-threads", "2", pattern]);
  const sheet = "contact-sheet.jpg";
  ffmpeg([
    "-i",
    pattern,
    "-vf",
    "scale=640:360:flags=lanczos,tile=4x4",
    "-frames:v",
    "1",
    "-threads",
    "2",
    "-q:v",
    "2",
    join(stage, sheet),
  ]);

  for (const file of [...selected.map((_, i) => String(i + 1).padStart(2, "0") + ".png"), sheet]) {
    assert(resolve(dest, file) !== out);
    renameSync(join(stage, file), join(dest, file));
  }
}
mkdirSync(dirname(out), { recursive: true });
const stage = mkdtempSync(join(dirname(out), ".chnl-"));
try {
  const wav = join(stage, "master.wav"),
    mp4 = join(stage, "promo.mp4");
  const { default: compose } = await import(url("audio.mjs"));
  const samples = synth(duration, compose);
  ffmpeg(
    ["-f", "f32le", "-ar", "48000", "-ac", "2", "-i", "pipe:0", "-c:a", "pcm_f32le", wav],
    Buffer.from(samples.buffer),
  );
  auditAudio(ffmpeg, wav, duration);
  await capture(wav, mp4);
  if (!values["check-only"]) {
    verify(mp4);
    mkdirSync(dest, { recursive: true });
    const stillStage = mkdtempSync(join(dest, ".stills-"));
    try {
      extract(mp4, stillStage);
    } finally {
      rmSync(stillStage, { recursive: true, force: true });
    }
    renameSync(mp4, out);
    console.log("Exported", out, dest);
  }
} finally {
  rmSync(stage, { recursive: true, force: true });
}
