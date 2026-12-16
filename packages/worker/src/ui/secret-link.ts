// The link half of live secret links: the 256-bit key and its #fragment form. No crypto here, so
// both /s pages bundle it inline and can read a link before the crypto asset has loaded.

export const SECRET_KEY_BYTES = 32;
export const MAX_SECRET_BYTES = 32 * 1024;

export const utf8 = new TextEncoder();

export function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** The 32 key bytes of a link fragment, or null unless it is exactly 43 canonical base64url characters. */
export function keyFromFragment(fragment: string): Uint8Array | null {
  if (!/^[\w-]{43}$/.test(fragment)) return null;
  const bytes = Uint8Array.from(atob(fragment.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  return toBase64Url(bytes) === fragment ? bytes : null;
}
