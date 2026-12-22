import type { SearchOptions } from '../config/types.js';

/** Gives equal text one spelling. The dot that lowercasing `İ` leaves behind is dropped. */
export function normalizeText(text: string): string {
  return text.normalize('NFC').replace(/i\u0307/g, 'i');
}

/** Folds normalized text for matching without regard to case. Keeps the length of the text. */
export function foldCase(text: string): string {
  return text.replace(/İ/g, 'i').toLowerCase().replace(/ς/g, 'σ');
}

/** Lists frontmatter values as text. Values other than text and numbers are skipped. */
function textValues(value: unknown): string[] {
  return [value]
    .flat()
    .filter((item) => typeof item === 'string' || typeof item === 'number')
    .map(String);
}

function toKey(text: string): string {
  return foldCase(normalizeText(text)).trim();
}

/** Lists a page's tags. Tags may be a list or a comma-separated string. */
export function listTags(tags: unknown): string[] {
  return typeof tags === 'string' ? tags.split(',') : textValues(tags);
}

/** Returns a page's type as text, or undefined when it is missing or not a single value. */
export function readType(type: unknown): string | undefined {
  return Array.isArray(type) ? undefined : textValues(type)[0];
}

/** Checks that a page has the wanted type and all wanted tags, ignoring case. */
export function matchesFilters(
  data: Record<string, unknown>,
  { tags = [], type }: Pick<SearchOptions, 'tags' | 'type'>,
): boolean {
  const pageTags = new Set(listTags(data.tags).map(toKey));
  const pageType = readType(data.type);
  return (
    tags.every((tag) => pageTags.has(toKey(tag))) &&
    (type === undefined || (pageType !== undefined && toKey(pageType) === toKey(type)))
  );
}
