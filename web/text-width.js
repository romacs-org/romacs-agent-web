// Emacs-compatible display column width, truncation, and whitespace trimming.
// Pure ES module, no dependencies, no DOM.

function isEmacsSpace(code) {
  return code === 0x20 || code === 0x09 || code === 0x0A || code === 0x0D;
}

export function emacsTrim(text) {
  let start = 0;
  let end = text.length;
  while (start < end && isEmacsSpace(text.charCodeAt(start))) start++;
  while (end > start && isEmacsSpace(text.charCodeAt(end - 1))) end--;
  return (start === 0 && end === text.length) ? text : text.slice(start, end);
}

export function emacsTrimRight(text) {
  let end = text.length;
  while (end > 0 && isEmacsSpace(text.charCodeAt(end - 1))) end--;
  return end === text.length ? text : text.slice(0, end);
}

function isZeroWidth(cp) {
  return (
    cp === 0x200B || cp === 0x200C || cp === 0x200D || cp === 0xFEFF ||
    (cp >= 0x0300 && cp <= 0x036F) ||
    (cp >= 0x1AB0 && cp <= 0x1AFF) ||
    (cp >= 0x1DC0 && cp <= 0x1DFF) ||
    (cp >= 0x20D0 && cp <= 0x20FF) ||
    (cp >= 0xFE00 && cp <= 0xFE0F) ||
    (cp >= 0xFE20 && cp <= 0xFE2F) ||
    (cp >= 0xE0100 && cp <= 0xE01EF)
  );
}

function isWideChar(cp) {
  return (
    cp >= 0x1100 && (
      cp <= 0x115F ||
      cp === 0x2329 || cp === 0x232A ||
      (cp >= 0x2E80 && cp <= 0x303E) ||
      (cp >= 0x3040 && cp <= 0xA4CF) ||
      (cp >= 0xAC00 && cp <= 0xD7A3) ||
      (cp >= 0xF900 && cp <= 0xFAFF) ||
      (cp >= 0xFE10 && cp <= 0xFE19) ||
      (cp >= 0xFE30 && cp <= 0xFE6F) ||
      (cp >= 0xFF00 && cp <= 0xFF60) ||
      (cp >= 0xFFE0 && cp <= 0xFFE6) ||
      (cp >= 0x1F300 && cp <= 0x1FAFF) ||
      (cp >= 0x20000 && cp <= 0x3FFFD)
    )
  );
}

function charWidth(cp) {
  if (cp === 0x09) return 8;
  if (cp < 0x20 || cp === 0x7F) return 2; // Emacs ^X control char display width
  if (isZeroWidth(cp)) return 0;
  if (isWideChar(cp)) return 2;
  return 1;
}

export function exceedsWidth(str, limit) {
  let width = 0;
  for (const ch of str) {
    width += charWidth(ch.codePointAt(0));
    if (width > limit) return true;
  }
  return false;
}

export function truncateToWidth(str, limit) {
  if (!exceedsWidth(str, limit)) return str;
  let width = 0, end = 0;
  for (const ch of str) {
    if (width >= limit - 1) break;
    width += charWidth(ch.codePointAt(0));
    if (width > limit - 1) break;
    end += ch.length;
  }
  return str.slice(0, end) + "…";
}
