/**
 * Slash-command argument parsing shared by `/gwdg-transcribe` and
 * `/gwdg-image`.
 *
 * pi hands a command handler the raw remainder of the line, so the extension has
 * to split it itself. Splitting on whitespace alone breaks `--terms="KISSKI,
 * GWDG"` and every prompt with spaces, hence quote awareness.
 *
 * There is no escape character: a quote cannot appear inside a quoted value.
 * Nothing here needs one, and guessing would be worse than the limitation.
 */
export function splitCommandArgs(args: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (const char of args) {
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (current) tokens.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  if (current) tokens.push(current);
  if (quote) throw new Error(`Unclosed ${quote} in the arguments`);
  return tokens;
}
