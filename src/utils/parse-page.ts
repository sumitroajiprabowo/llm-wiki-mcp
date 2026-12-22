import matter from 'gray-matter';

/**
 * gray-matter picks a parser from the text after the opening `---`, and its JavaScript
 * parser runs the frontmatter as code. Pages are untrusted, so only YAML is allowed.
 */
const yamlOnly = {
  parse: (): never => {
    throw new Error('only YAML is supported');
  },
};
const OPTIONS = { engines: { javascript: yamlOnly, json: yamlOnly } };

/** A page split into frontmatter and body. */
export interface ParsedPage {
  data: Record<string, unknown>;
  /** Frontmatter title as text, since YAML reads a title such as `2026` as a number. */
  title?: string;
  body: string;
  /** Set when the frontmatter is not valid YAML. `data` is then empty and `body` is the raw text. */
  error?: string;
}

/** Estimate the expanded size before coercing titles or serializing shared YAML nodes. */
function checkAliases(data: unknown, source: string): void {
  if (!source?.includes('*')) return;
  const limit = Math.max(64 * 1024, source.length * 16);
  const sizes = new WeakMap<object, number>();
  function size(value: unknown): number {
    if (typeof value === 'string') return value.length + 2;
    if (value === null || typeof value !== 'object') return 8;
    const cached = sizes.get(value);
    if (cached !== undefined) return cached;

    // A reference back to an unfinished node is a cycle.
    sizes.set(value, Infinity);
    let total = 2;
    for (const [key, child] of Object.entries(value)) {
      total += key.length + 4 + size(child);
      if (total > limit) throw new Error('YAML alias expansion exceeds the allowed size');
    }
    sizes.set(value, total);
    return total;
  }
  size(data);
}

/** Parses a page without throwing, so one damaged page cannot break the whole wiki. */
export function parsePage(raw: string): ParsedPage {
  try {
    // Passing options turns off gray-matter's cache, which hides an error on the second read
    const { data, content, matter: source } = matter(raw, OPTIONS);
    checkAliases(data, source);
    return { data, title: data.title == null ? undefined : String(data.title), body: content };
  } catch (err) {
    return { data: {}, body: raw, error: (err as Error).message };
  }
}

/** Parses content that is about to be saved, and throws if its frontmatter is invalid. */
export function parseNewPage(raw: string): ParsedPage {
  const page = parsePage(raw);
  if (page.error) throw new Error(`Invalid frontmatter: ${page.error}`);
  for (const key of ['type', 'title']) {
    const value = page.data[key];
    if (value == null || typeof value === 'string') continue;
    if (typeof value !== 'number' && !(value instanceof Date)) {
      throw new Error(`Invalid frontmatter: ${key} must be a string, number or date`);
    }
  }
  if (page.title !== undefined && !page.title.trim()) {
    throw new Error('Invalid frontmatter: title must be a non-empty string');
  }
  return page;
}
