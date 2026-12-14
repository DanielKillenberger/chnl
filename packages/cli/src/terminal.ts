// Terminal presentation boundary sanitizer (M6).
// Escapes C0/C1 control characters (including ANSI/OSC ESC sequences), DEL,
// embedded line breaks (CR/LF/LS/PS), tabs, and Unicode bidi overrides while
// leaving normal printable UTF-8 text and emoji intact.

const CONTROL_CHAR_RE =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

export function sanitizeTerminalText(input: string): string {
  return input.replace(CONTROL_CHAR_RE, (ch) => {
    const code = ch.charCodeAt(0);
    if (code === 0x0a) return "\\n";
    if (code === 0x0d) return "\\r";
    if (code === 0x09) return "\\t";
    if (code <= 0xff) {
      return `\\x${code.toString(16).padStart(2, "0")}`;
    }
    return `\\u${code.toString(16).padStart(4, "0")}`;
  });
}
