/** Either replaces `old_text` with `new_text`, or adds `append` at the end. */
export interface PageEdit {
  old_text?: string;
  new_text?: string;
  append?: string;
}

// One character per byte, so bytes that are not valid UTF-8 survive the edit
const toBytes = (text: string) => Buffer.from(text).toString('latin1');

const toLf = (text: string) => text.replaceAll('\r\n', '\n');

/** Finds `search`, which must occur exactly once. A line ending in it matches LF and CRLF. */
function findOnce(text: string, search: string): { start: number; end: number } {
  const haystack = toLf(text);
  const needle = toLf(search);
  const index = haystack.indexOf(needle);
  if (index === -1) throw new Error('old_text was not found in the page');
  if (haystack.indexOf(needle, index + 1) !== -1) {
    throw new Error('old_text occurs more than once in the page. Include more text around it');
  }

  // Translate the position back to the text that still has its CRLFs
  const skip = (from: number, length: number) => {
    let at = from;
    for (let i = 0; i < length; i++) at += text.startsWith('\r\n', at) ? 2 : 1;
    return at;
  };
  const start = skip(0, index);
  return { start, end: skip(start, needle.length) };
}

/** Applies an edit to the bytes of a page. New text gets the line endings used around it. */
export function applyEdit(content: Buffer, edit: PageEdit): Buffer {
  const { old_text, new_text, append } = edit;
  const replacing = old_text !== undefined && new_text !== undefined;
  const partial = old_text !== undefined || new_text !== undefined;
  if (append === undefined ? !replacing : partial) {
    throw new Error('Give either old_text and new_text, or append');
  }
  if (old_text === '' || append === '') throw new Error('old_text and append must not be empty');
  // Encoding would turn a lone surrogate into U+FFFD, which could match a real one
  if ([old_text, new_text, append].some((value) => value?.isWellFormed() === false)) {
    throw new Error('The edit contains invalid Unicode (a lone surrogate)');
  }

  const text = content.toString('latin1');
  const { start, end } =
    old_text === undefined
      ? { start: text.length, end: text.length }
      : findOnce(text, toBytes(old_text));
  // The first line ending from the edit on, or else the last one before it
  const next = text.indexOf('\n', start);
  const lineEnd = next === -1 ? text.lastIndexOf('\n') : next;
  const eol = text[lineEnd - 1] === '\r' ? '\r\n' : '\n';

  const separator = append !== undefined && text && !text.endsWith('\n') ? '\n' : '';
  const added = toLf(separator + toBytes(append ?? new_text ?? '')).replaceAll('\n', eol);
  return Buffer.from(text.slice(0, start) + added + text.slice(end), 'latin1');
}
