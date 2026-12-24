// A caller's words on their way to GitHub. An agent reads letters, mail and
// web pages, so what it says is data: GitHub acts on text (a mention calls on
// someone, "#12" points at an issue, a closing word closes it, "[skip ci]" in
// a commit message skips the checks), and none of that may come from a
// caller. The servers that open pull requests (fixes.mjs, recipes.mjs) put a
// caller's words through here.

/** `text` cut to `max` characters, never through the middle of one. */
export const cutTo = (text, max) => [...text].slice(0, max).join('');

/**
 * Someone else's words as one plain line: no line break and no control or
 * invisible character, no @ that could call on someone, and no # that could
 * point at an issue.
 */
export const plain = (text, max) => cutTo(String(text ?? '').toWellFormed().replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').replaceAll('@', '(at)').replaceAll('#', '(#)').trim(), max).trim();

/** `text` in lines of at most `width`, broken at spaces. */
export function wrap(text, width) {
  const lines = [''];
  for (const part of text.split(' ')) {
    if (lines.at(-1) && lines.at(-1).length + part.length + 1 > width) lines.push(part);
    else lines[lines.length - 1] += `${lines.at(-1) ? ' ' : ''}${part}`;
  }
  return lines.join('\n');
}

/**
 * `text` as a block GitHub shows letter for letter: nothing in it is
 * Markdown, a link, a picture or a mention. The fence is longer than any run
 * of tildes in the text, so the text cannot close it.
 */
export function fenced(text) {
  const longest = Math.max(2, ...[...text.matchAll(/~+/g)].map(m => m[0].length));
  const fence = '~'.repeat(longest + 1);
  return `${fence}text\n${wrap(text, 100)}\n${fence}`;
}
