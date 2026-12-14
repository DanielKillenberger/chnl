const ADJECTIVES = [
  "amber", "azure", "brisk", "calm", "cedar", "clear", "coral", "crisp",
  "dawn", "dusk", "ember", "fern", "flint", "frost", "glade", "gold",
  "hazel", "ivory", "jade", "kind", "larch", "light", "lilac", "lush",
  "maple", "misty", "mossy", "noble", "north", "ochre", "olive", "opal",
  "peach", "pearl", "pine", "plum", "quiet", "rapid", "river", "rosy",
  "rusty", "sable", "sage", "sandy", "sharp", "sierra", "silk", "slate",
  "solar", "south", "spark", "spruce", "still", "stone", "sunny", "swift",
  "tidal", "topaz", "umber", "velvet", "vivid", "warm", "west", "wild",
] as const;

const NOUNS = [
  "acorn", "alder", "aspen", "badger", "bison", "brook", "canyon", "cedar",
  "cloud", "comet", "crane", "creek", "delta", "dolphin", "eagle", "falcon",
  "field", "finch", "fjord", "flame", "forest", "fox", "glacier", "grove",
  "harbor", "hawk", "heron", "island", "jasper", "kestrel", "lagoon", "lark",
  "laurel", "lynx", "meadow", "mesa", "nebula", "orca", "osprey", "otter",
  "panda", "pebble", "pelican", "petal", "plover", "prairie", "prism", "puma",
  "quartz", "quail", "raven", "reef", "ridge", "robin", "salmon", "sequoia",
  "sparrow", "summit", "swift", "thistle", "timber", "valley", "willow", "wren",
] as const;

const EMOJI = [
  "🦊", "🌿", "🔥", "🌊", "⚡", "🌙", "☀️", "🍀",
  "🦉", "🐝", "🐬", "🦋", "🌲", "🍄", "🌻", "🏔️",
  "🧭", "🪁", "🔔", "💎", "🪶", "🐚", "🍊", "🫐",
  "🦚", "🐢", "🐙", "🦩", "🌵", "🌈", "⭐", "🪐",
] as const;

export interface SasFingerprint {
  readonly words: string;
  readonly emoji: string;
  readonly display: string;
  readonly hex: string;
}

export function formatSas(sasBytes: Uint8Array): SasFingerprint {
  if (sasBytes.length < 8) {
    throw new RangeError("SAS requires 8 bytes");
  }
  const view = new DataView(sasBytes.buffer, sasBytes.byteOffset, 8);
  const bits = view.getBigUint64(0, false);

  const adjIdx = Number((bits >> 58n) & 0x3fn);
  const nounIdx = Number((bits >> 52n) & 0x3fn);
  const e0 = Number((bits >> 47n) & 0x1fn);
  const e1 = Number((bits >> 42n) & 0x1fn);
  const e2 = Number((bits >> 37n) & 0x1fn);
  const e3 = Number((bits >> 32n) & 0x1fn);

  const words = `${ADJECTIVES[adjIdx]!}-${NOUNS[nounIdx]!}`;
  const emoji = `${EMOJI[e0]!}${EMOJI[e1]!}${EMOJI[e2]!}${EMOJI[e3]!}`;

  let hex = "";
  for (let i = 0; i < 8; i++) {
    hex += sasBytes[i]!.toString(16).padStart(2, "0");
  }

  return {
    words,
    emoji,
    display: `${words} ${emoji}`,
    hex,
  };
}
