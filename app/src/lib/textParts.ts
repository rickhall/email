// Plain text as people and Claude write it: the parts of an answer fenced as code, and which
// words typed or pasted in the composer become links.

/** Whether `line` starts a code block (``` alone, or with a language's name, as ```sh), or ends
 *  the one it's `inCode` (``` alone). With other words on it it's text (```ls``` on one
 *  line, words typed after the closing ```), so none is lost. */
export const isFence = (line: string, inCode: boolean): boolean => (inCode ? /^\s*```\s*$/ : /^\s*```[\p{L}\p{N}+\-_.#]*\s*$/u).test(line);

/** Text in parts: what's between ``` fence lines is code, the rest is text. A fence not closed
 *  yet (an answer still coming in) runs to the end. The blank line next to a fence goes with
 *  it, since the code block is set apart already. */
export function fencedParts(text: string): { code: boolean; text: string }[] {
  const parts: { code: boolean; text: string }[] = [];
  let code = false;
  let lines: string[] = [];
  const flush = () => {
    let t = lines.join('\n');
    if (!code) t = t.replace(/^\n+|\n+$/g, '');
    if (t || code) parts.push({ code, text: t });
    lines = [];
  };
  for (const line of text.split('\n')) {
    if (isFence(line, code)) {
      flush();
      code = !code;
      continue;
    }
    lines.push(line);
  }
  flush();
  return parts;
}

/** Whether the end of `before` (the box's text up to the caret) is in a code block: a ``` line
 *  opened it and none closed it yet (as `fencedParts` reads fences), so Enter there is a new
 *  line, not a send. */
export function inCodeBlock(before: string): boolean {
  let code = false;
  for (const l of before.split('\n')) if (isFence(l, code)) code = !code;
  return code;
}

/** Whether a link found in typed or pasted text is made one: not an address whose name has a
 *  `=` in it (`smtp.mailfrom=ann@example.com`, `header.i=@example.com`), which is a header's
 *  text, not an address. */
export const autoLinks = (url: string): boolean => !/^(mailto:)?[^/@:]*=[^/@]*@/i.test(url);
