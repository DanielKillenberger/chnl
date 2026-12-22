// The master is interleaved stereo at 48 kHz, shared by WAV and Web Audio.
export function synth(duration, compose) {
  const rate = 48000,
    frames = duration * rate,
    out = new Float32Array(frames * 2),
    room = new Float32Array(frames * 2);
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
  // The voices below carry the crisp half of the palette. Each one places its own share in the room.
  function place(at, duration, pan, send, voice) {
    const offset = Math.round(at * rate);
    for (let i = 0; i < duration * rate && offset + i < frames; i++) {
      const time = i / rate,
        u = time / duration;
      const sample = voice(time, u) * Math.min(1, (1 - u) * 12);
      const angle = typeof pan === "function" ? pan(u) : pan;
      const j = (offset + i) * 2;
      out[j] += sample * (1 - angle);
      out[j + 1] += sample * (1 + angle);
      room[j] += sample * send * (1 - angle);
      room[j + 1] += sample * send * (1 + angle);
    }
  }
  function hiss() {
    seed = (1664525 * seed + 1013904223) >>> 0;
    return seed / 2147483648 - 1;
  }
  // State-variable band pass with a moving center.
  function bandPass(q) {
    let low = 0,
      band = 0;
    return (sample, hz) => {
      const f = 2 * Math.sin((Math.PI * hz) / rate);
      low += f * band;
      band += f * (sample - low - band / q);
      return band / q;
    };
  }
  const TAU = 2 * Math.PI;
  // Low body that falls in pitch, with a short knuckle on top.
  function thud(at, level, from = 118, to = 44, duration = 0.75, send = 0.12) {
    const knock = bandPass(1.1);
    let phase = 0;
    place(at, duration, 0, send, (time, u) => {
      phase += (TAU * (to + (from - to) * Math.exp(-time * 26))) / rate;
      const body = Math.sin(phase) * Math.min(1, time / 0.003) * (1 - u) ** 2.4;
      return level * (body + 1.5 * knock(hiss(), 1500) * Math.exp(-time * 170));
    });
  }
  // Fingertip on a real button: press, then a lighter release.
  function tap(at, level, pan = 0) {
    for (const [delay, hz, gain] of [
      [0, 2300, 1],
      [0.075, 3400, 0.42],
    ]) {
      const snap = bandPass(2.2);
      place(at + delay, 0.07, pan, 0.1, (time) => {
        const body = 0.5 * Math.sin(TAU * hz * 0.09 * time) * Math.exp(-time * 80);
        return level * gain * (body + 3 * snap(hiss(), hz) * Math.exp(-time * 260)) * Math.min(1, time / 0.0008);
      });
    }
  }
  // Air that crosses the stage with the object it belongs to.
  function whoosh(at, duration, level, from, to) {
    const air = bandPass(1.6);
    place(
      at,
      duration,
      (u) => from + (to - from) * u,
      0.25,
      (_, u) => level * 2 * air(hiss(), 420 + 2400 * Math.sin(Math.PI * u) ** 2) * Math.sin(Math.PI * u) ** 2,
    );
  }
  function pluck(at, hz, level, pan = 0, send = 0.22, duration = 0.9) {
    place(at, duration, pan, send, (time) => {
      let sample = 0;
      for (let h = 1; h <= 6 && h * hz < 9000; h++)
        sample += (Math.sin(TAU * hz * h * time) * Math.exp(-time * (4 + 5 * h))) / h ** 1.1;
      return level * sample * Math.min(1, time / 0.003);
    });
  }
  function bell(at, hz, level, pan = 0, send = 0.4) {
    place(at, 1.7, pan, send, (time) => {
      const ping = 1.5 * Math.exp(-time * 11) * Math.sin(TAU * hz * 2.004 * time);
      return level * Math.sin(TAU * hz * time + ping) * Math.exp(-time * 3.4) * Math.min(1, time / 0.002);
    });
  }
  function groove(at, end, root, tones, { kick = 0.16, hat = 0.05, arp = 0.062, rest = 0 } = {}) {
    const steps = 2 * Math.round((end - at) / 0.4),
      step = (end - at) / steps;
    for (let i = 0; i < steps - rest; i++) {
      const beat = at + i * step;
      if (i % 2 === 0) {
        thud(beat, kick, 105, 50, 0.2);
        note(beat, root * 2, step * 2.3, kick * 0.75, 0, 0, 0, 0.012);
      } else {
        const tick = bandPass(1.4);
        place(
          beat,
          0.05,
          i % 4 === 1 ? 0.28 : -0.28,
          0.1,
          (time) => hat * 3 * tick(hiss(), 6200) * Math.exp(-time * 95),
        );
      }
      pluck(beat, root * 4 * tones[(i * 2) % tones.length], arp, i % 2 ? 0.42 : -0.42);
      pluck(beat + step / 2, root * 4 * tones[(i * 2 + 1) % tones.length], arp * 0.62, i % 2 ? -0.3 : 0.3);
    }
    [...new Set(tones)].forEach((ratio, i) =>
      note(at, root * 2 * ratio, end - at + 0.7, 0.062, i % 2 ? 0.35 : -0.35, 0, 0, 0.09),
    );
  }
  // Four damped combs and two all-pass stages per side. Offset delays keep the tail wide.
  function reverberate() {
    for (const side of [0, 1]) {
      const line = (length) => ({ data: new Float32Array(length + side * 31), i: 0, damp: 0 });
      const combs = [1687, 1931, 2203, 2447].map(line),
        diffusers = [347, 113].map(line);
      for (let i = side; i < room.length; i += 2) {
        let wet = 0;
        for (const comb of combs) {
          const echo = comb.data[comb.i];
          comb.damp += 0.55 * (echo - comb.damp);
          comb.data[comb.i] = room[i] + 0.76 * comb.damp;
          comb.i = (comb.i + 1) % comb.data.length;
          wet += echo / 4;
        }
        for (const pass of diffusers) {
          const echo = pass.data[pass.i];
          pass.data[pass.i] = wet + 0.5 * echo;
          wet = echo - 0.5 * pass.data[pass.i];
          pass.i = (pass.i + 1) % pass.data.length;
        }
        out[i] += wet;
      }
    }
  }
  compose({ bed, note, chime, chord, sweep, pop, shield, click, check, thud, tap, whoosh, pluck, bell, groove });
  reverberate();
  const left = lowPass(11000),
    right = lowPass(11000);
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
