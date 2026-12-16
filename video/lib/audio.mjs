// The master is interleaved stereo at 48 kHz, shared by WAV and Web Audio.
export function synth(duration, compose) {
  const rate = 48000,
    frames = duration * rate,
    out = new Float32Array(frames * 2);
  let seed = 91;
  // Two-pole Butterworth filter. Each voice and stereo channel has independent history.
  function lowPass(hz) {
    const k = Math.tan((Math.PI * hz) / rate);
    const norm = 1 / (1 + Math.SQRT2 * k + k * k);
    const b = k * k * norm;
    const a1 = 2 * (k * k - 1) * norm;
    const a2 = (1 - Math.SQRT2 * k + k * k) * norm;
    let z1 = 0,
      z2 = 0;
    return (sample) => {
      const y = b * sample + z1;
      z1 = 2 * b * sample - a1 * y + z2;
      z2 = b * sample - a2 * y;
      return y;
    };
  }
  function note(start, hz, duration, level, pan = 0, sweep = 0, noise = 0, attack = 0.018) {
    const offset = Math.round(start * rate);
    const soften = lowPass(1350);
    let phase = 0;
    for (let i = 0; i < duration * rate && offset + i < frames; i++) {
      const time = i / rate,
        u = time / duration;
      phase += (2 * Math.PI * (hz + sweep * Math.exp(-9 * u))) / rate;
      const rise = Math.min(1, time / attack);
      const envelope = rise * rise * (3 - 2 * rise) * (1 - u) ** 2;
      const tone = Math.sin(phase) + 0.075 * Math.exp(-9 * u) * Math.sin(2 * phase);
      let voice = tone;
      if (noise) {
        seed = (1664525 * seed + 1013904223) >>> 0;
        voice = soften((1 - noise) * tone + noise * (seed / 2147483648 - 1));
      }
      const sample = level * envelope * voice;
      out[(offset + i) * 2] += sample * (1 - pan);
      out[(offset + i) * 2 + 1] += sample * (1 + pan);
    }
  }
  function chime(at, f, amp, pan = 0) {
    note(at, f, 0.83, amp, pan, 4);
    note(at + 0.006, f * 2.005, 0.28, amp * 0.055, -pan);
    note(at + 0.082, f, 1.05, amp * 0.14, -pan);
  }
  function sweep(at, len, amp) {
    note(at, 0, len, amp, -0.18, 0, 1, len * 0.32);
    note(at + 0.04, 0, len, amp, 0.25, 0, 1, len * 0.38);
  }
  function chord(at, root, len, amp) {
    [1, 1.25, 1.5, 1.875, 2.25].forEach((ratio, i) => {
      const gain = amp * Math.exp(-0.32 * i);
      const pan = i % 2 ? 0.23 : -0.23;
      note(at + i * 0.023, root * ratio, len, gain, pan, 0, 0, 0.025);
      note(at + i * 0.023, root * ratio * 1.003, len, gain * 0.27, -pan, 0, 0, 0.025);
    });
  }
  function bed(sections, roots, airyAt) {
    roots.forEach((f, i) => {
      const at = sections[i],
        span = sections[i + 1] - at;
      const airy = airyAt(i);
      const beats = Math.round(span / 0.44);
      for (let j = 0; j < beats; j++) {
        const a = at + (span * j) / beats;
        note(a, f * 0.75, 0.52, j % 2 ? 0.046 : 0.085, 0, 8, 0, 0.043);
        note(a + 0.04, f * [2, 3, 4, 3][j % 4], 0.68, 0.032, j % 2 ? 0.3 : -0.3, 0, 0, 0.066);
        if (j % 2) sweep(a + 0.17, 0.16, 0.04);
      }
      for (const [v, r] of (airy ? [1, 1.5, 2, 2.5, 3, 3.75, 4.5] : [1, 1.5, 2, 3, 4.5]).entries()) {
        const pan = v % 2 ? 0.29 : -0.29;
        note(at, f * r, span + 1, 0.083 / (1 + 0.21 * v), pan, 0, 0, 0.31);
        note(at, f * r * 1.003, span + 0.8, 0.042 / (1 + 0.21 * v), -pan, 0, 0, 0.43);
      }
    });
  }
  function pop(at, f, pan) {
    note(at, f * 0.65, 0.21, 0.124, pan, -80, 0.08, 0.01);
    note(at + 0.042, f, 0.37, 0.081, pan, -32);
  }
  function shield(at) {
    note(at, 86, 0.8, 0.198, 0, 119);
    sweep(at, 0.38, 0.24);
    chime(at + 0.07, 349, 0.091);
  }
  function click(at) {
    note(at, 325, 0.135, 0.148, 0, 112, 0.32, 0.008);
  }
  function check(at) {
    click(at);
    chime(at + 0.042, 659, 0.105, -0.12);
    chime(at + 0.151, 988, 0.071, 0.15);
  }
  compose({ bed, note, chime, chord, sweep, pop, shield, click, check });
  const left = lowPass(3700),
    right = lowPass(3700);
  let peak = 0;
  for (let i = 0; i < out.length; i += 2) {
    const fade = Math.min(1, (frames - i / 2) / (0.6 * rate));
    out[i] = left(out[i]) * fade;
    out[i + 1] = right(out[i + 1]) * fade;
    peak = Math.max(peak, Math.abs(out[i]), Math.abs(out[i + 1]));
  }
  // One gain across the entire mix, no limiter or saturation.
  const gain = 10 ** (-2.4 / 20) / peak;
  return out.map((x) => x * gain);
}

export function webAudioBuffer(context, samples) {
  const buffer = context.createBuffer(2, samples.length / 2, 48000);
  for (let side = 0; side < 2; side++) {
    const data = buffer.getChannelData(side);
    for (let i = 0; i < data.length; i++) data[i] = samples[2 * i + side];
  }
  return buffer;
}

// FFmpeg loudnorm reports oversampled input true peak and integrated LUFS.
// Meter the untouched decode separately, before any conversion to 16-bit.
export function auditAudio(ffmpeg, file, duration) {
  const { stderr } = ffmpeg(["-i", file, "-vn", "-af", "volumedetect", "-f", "null", "-"]);
  const volume = stderr.match(/max_volume: ([-.\d]+) dB/)?.[1];
  const { stderr: metrics } = ffmpeg(["-i", file, "-vn", "-af", "loudnorm=print_format=json", "-f", "null", "-"]);
  const meter = JSON.parse(metrics.slice(metrics.lastIndexOf("{"), metrics.lastIndexOf("}") + 1));
  const { stdout } = ffmpeg(["-i", file, "-vn", "-f", "f32le", "-"]);
  const pcm = new Float32Array(stdout.buffer, stdout.byteOffset, stdout.length / 4);
  let clips = 0,
    peak = 0;
  for (const sample of pcm) {
    if (Math.abs(sample) >= 1) clips++;
    peak = Math.max(peak, Math.abs(sample));
  }
  const truePeak = Number(meter.input_tp),
    lufs = Number(meter.input_i);
  console.log(file, { samples: pcm.length, volumeDb: Number(volume), peak, truePeak, lufs, clips });
  if (
    !Number.isFinite(Number(volume)) ||
    !(truePeak >= -4 && truePeak <= -1.5) ||
    !Number.isFinite(lufs) ||
    !(peak > 0 && peak <= 10 ** (-1.5 / 20)) ||
    clips ||
    pcm.length < duration * 96000
  )
    throw Error("Audio gate failed: " + file);
}
