// Key of F. The film opens on a bare tritone, B♭ falling to E. At the reveal the same two notes
// step inward to A and F, so the bug being found is also the first time the music resolves.
const major = [1, 1.25, 1.5, 2, 1.5, 1.25];
const minor = [1, 1.2, 1.5, 2, 1.5, 1.2];
const seventh = [1, 1.25, 1.5, 1.782, 1.5, 1.25];

export default function compose({ note, chord, sweep, pop, thud, tap, whoosh, pluck, bell, groove }) {
  // 0.0 Stuck at 99%. Two notes, no music.
  pluck(0, 233.08, 0.2, -0.1, 0.5, 1.4);
  note(0, 116.54, 0.62, 0.15, 0, 0, 0, 0.004);
  pluck(0.62, 164.81, 0.22, 0.1, 0.5, 1.2);
  note(0.62, 82.41, 0.85, 0.19, 0, 0, 0, 0.006);
  // 1.7 The ask, then a refusal that stops the room. It stays dry so 4.0 to 4.4 is silent.
  pop(1.7, 440, -0.24);
  thud(3.2, 0.36, 96, 39, 0.78, 0);

  // 4.4 The link sets off and the music starts with it.
  pop(4.4, 587.33, -0.26);
  groove(4.4, 6.4, 73.42, minor);
  whoosh(5.36, 0.62, 0.3, -0.7, 0.7);
  thud(5.92, 0.16, 150, 80, 0.18);
  bell(5.92, 880, 0.05, 0.4);
  tap(6.4, 0.3, 0.2);
  groove(6.4, 7.7, 58.27, major, { rest: 1 });
  // 7.7 Two agents meet.
  sweep(7.4, 0.42, 0.16);
  groove(7.7, 9.3, 87.31, major);
  chord(7.7, 261.63, 1.9, 0.06);
  thud(7.92, 0.2);
  bell(7.92, 698.46, 0.07, -0.4);
  bell(7.96, 1046.5, 0.07, 0.4);
  // 9.3 One fact each.
  pop(9.3, 523.25, -0.26);
  groove(9.3, 11.8, 73.42, minor);
  tap(10.25, 0.1, -0.2);
  pop(11.8, 659.26, 0.26);
  groove(11.8, 13.6, 65.41, seventh, { rest: 1 });

  // 13.6 The tritone again, one number per note, and it resolves on the lock.
  bell(13.6, 466.16, 0.11, -0.4, 0.2);
  note(13.6, 329.63, 0.36, 0.05, 0.3, 0, 0, 0.2);
  whoosh(13.6, 0.36, 0.34, 0.8, 0.1);
  thud(13.92, 0.31, 170, 42, 0.8);
  tap(13.92, 0.26);
  chord(13.92, 174.61, 1.9, 0.085);
  note(13.92, 87.31, 1.6, 0.13, 0, 0, 0, 0.01);
  bell(13.92, 440, 0.085, -0.45);
  bell(13.95, 698.46, 0.1, 0.45);
  bell(14.0, 1046.5, 0.07);
  // 15.3 Fixed, then the bar completes.
  pop(15.3, 587.33, -0.24);
  groove(15.3, 17, 58.27, major);
  chord(15.3, 233.08, 1.8, 0.075);
  tap(15.62, 0.14, -0.2);
  bell(15.66, 932.33, 0.05, -0.2);
  groove(17, 18.2, 65.41, major, { rest: 1 });
  [698.46, 880, 1046.5, 1396.91].forEach((hz, i) => bell(17 + i * 0.065, hz, 0.075 - i * 0.008, i % 2 ? 0.35 : -0.35));
  // 18.2 End card. Copy lands on its own.
  sweep(17.9, 0.4, 0.16);
  groove(18.2, 20.2, 87.31, major, { rest: 1 });
  chord(18.2, 261.63, 2.3, 0.065);
  tap(20.2, 0.34);
  groove(20.2, 21.4, 87.31, major, { kick: 0.12, hat: 0.02, arp: 0.045 });
  bell(20.27, 880, 0.1, -0.3);
  bell(20.38, 1396.91, 0.075, 0.3);
}
