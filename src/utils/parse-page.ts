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

/** Parses a page without throwing, so one damaged page cannot break the whole wiki. */
export function parsePage(raw: string): ParsedPage {
  try {
    // Passing options turns off gray-matter's cache, which hides an error on the second read
    const { data, content } = matter(raw, OPTIONS);
    return { data, title: data.title == null ? undefined : String(data.title), body: content };
  } catch (err) {
    return { data: {}, body: raw, error: (err as Error).message };
  }
}

/** Parses content that is about to be saved, and throws if its frontmatter is invalid. */
export function parseNewPage(raw: string): ParsedPage {
  const page = parsePage(raw);
  if (page.error) throw new Error(`Invalid frontmatter: ${page.error}`);
  return page;
}
