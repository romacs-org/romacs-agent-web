// The live tool preview omits trailing newlines, but they become interior
// blank lines if a later packet adds text. Only the last five can matter.
export const OUTPUT_LINES = 5;

export function appendOutput(previous, chunk) {
  const count = (previous?.count ?? 1) + chunk.split("\n").length - 1;
  const combined = (previous?.text ?? "") + "\n".repeat(previous?.breaks ?? 0) + chunk;
  let end = combined.length;
  while (end && combined[end - 1] === "\n") end--;
  const text = combined.slice(0, end).split("\n").slice(-OUTPUT_LINES).join("\n");
  return {count, text, breaks: Math.min(OUTPUT_LINES, combined.length - end)};
}
