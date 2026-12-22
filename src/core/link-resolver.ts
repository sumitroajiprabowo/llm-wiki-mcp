// src/core/link-resolver.ts
import { posix } from 'node:path';
import type { ParsedLink } from '../config/types.js';

/** Matches `[[Target]]` or `[[Target|Display]]` wikilinks. */
const WIKILINK_REGEX = /\[\[((?:\[[^[\]]*\]|[^[\]|])+)(?:\|([^\]]+))?\]\]/g;
/** Matches standard `[text](url)` Markdown links. The text can contain escaped or paired brackets. */
const MDLINK_REGEX = /\[((?:\\.|\[[^[\]]*\]|[^[\]\\])+)\]\(([^)]+)\)/g;
/** Matches files that Obsidian embeds or links to, but that are not wiki pages. */
const ATTACHMENT_REGEX =
  /\.(png|jpe?g|gif|svg|webp|avif|bmp|pdf|mp3|wav|m4a|ogg|flac|mp4|webm|mov|mkv|canvas|base)$/i;

/** Index entries and log headings store each title on a single line. */
export function singleLineTitle(title: string): string {
  return title.replace(/\s*[\r\n\u2028\u2029]+\s*/g, ' ');
}

/** Makes page names comparable, ignoring case and how accents are encoded. */
export function normalizeName(name: string): string {
  return singleLineTitle(name).normalize('NFC').trim().toLowerCase();
}

/** True for a destination with a URL scheme or a host, which is not a vault path. */
export function isExternalUrl(url: string): boolean {
  return /^([a-z][a-z0-9+.-]*:|\/\/)/i.test(url);
}

/** Returns the page a Markdown link points to, or undefined for web links, images, and headings. */
export function parsePagePath(url: string): string | undefined {
  if (isExternalUrl(url)) return undefined;

  // Drop an optional title and heading: `page.md#part "Title"`
  const path = url.replace(/\s+"[^"]*"$/, '').replace(/#.*$/, '');
  if (!path.endsWith('.md')) return undefined;

  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/** Returns the lines outside fenced code blocks. An unclosed fence runs to the end. */
export function linesOutsideFences(content: string): string[] {
  let fence = '';
  return content.split(/\r?\n/).filter((line) => {
    // A fence can be inside a quote or start a list item
    const [, marker, rest] = line.match(/^[\s>]*(?:(?:[-*+]|\d+[.)])\s+)?(`{3,}|~{3,})(.*)/) ?? [];
    if (fence) {
      if (marker?.startsWith(fence) && !rest.trim()) fence = '';
      return false;
    }
    if (marker && !(marker[0] === '`' && rest.includes('`'))) fence = marker;
    return !fence;
  });
}

/** Removes fenced code blocks and inline code that looks like a link, such as `[[ -f file ]]`. */
function removeCode(content: string): string {
  // Inline code ends at the same number of backticks, within one paragraph
  return linesOutsideFences(content)
    .join('\n')
    .replace(/(?<!`)(`+)(?!`)(?:(?!\n\s*\n)[^])*?(?<!`)\1(?!`)/g, (code) =>
      code.includes('[') ? '' : code,
    );
}

/**
 * Creates and parses inter-page links in either wikilink (`[[…]]`) or
 * standard Markdown (`[…](…)`) style, depending on user configuration.
 */
export class LinkResolver {
  constructor(
    private linkStyle: 'wikilink' | 'markdown',
    /** Relative directory used as the base path when generating Markdown-style links. */
    private wikiDir: string,
  ) {}

  /** Converts a page title into a slug for file names, keeping letters of any script. */
  slugify(title: string): string {
    return title
      .normalize('NFC')
      .toLowerCase()
      .trim()
      .replace(/[^\p{L}\p{M}\p{N}\s-]/gu, '')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '');
  }

  /**
   * Generates a link string pointing to the given page title, using the configured link style.
   * Markdown links use `targetPath` when given, otherwise the default path for the title.
   * Titles with brackets or `|` always get a Markdown link, because wikilinks cannot contain them.
   */
  createLink(targetTitle: string, displayText?: string, targetPath?: string): string {
    if (this.linkStyle === 'wikilink' && !/[[\]|]/.test(targetTitle)) {
      if (displayText) {
        return `[[${targetTitle}|${displayText}]]`;
      }
      return `[[${targetTitle}]]`;
    }

    const path = encodeURI(targetPath || `${this.wikiDir}/${this.slugify(targetTitle)}.md`)
      .replaceAll('#', '%23')
      .replaceAll('(', '%28')
      .replaceAll(')', '%29');
    const text = (displayText ?? targetTitle).replace(/[[\]\\]/g, '\\$&');
    return `[${text}](${path})`;
  }

  /**
   * Maps every name a wikilink can use to the path of its page. Like Obsidian, links can use
   * the file name or path in any case. Titles come first when a name fits several pages.
   */
  namePages(pages: { path: string; title?: string }[]): Map<string, string> {
    const names = new Map<string, string>();
    const add = (name: string, path: string) => {
      if (!names.has(name)) names.set(name, path);
    };

    for (const { path, title } of pages) if (title !== undefined) add(title, path);
    for (const { path, title } of pages) if (title !== undefined) add(normalizeName(title), path);
    for (const { path } of pages) {
      // For wiki/topics/page.md: wiki/topics/page, topics/page, and page
      const parts = normalizeName(path.replace(/\.md$/, '')).split('/');
      parts.forEach((_, i) => add(parts.slice(i).join('/'), path));
    }
    return names;
  }

  /**
   * Finds the page a link points to.
   *
   * @param from - Path of the page that contains the link
   * @param files - Paths of all pages
   * @param names - Names of all pages, from `namePages`
   */
  resolveLink(
    link: ParsedLink,
    from: string,
    files: Set<string>,
    names: Map<string, string>,
  ): string | undefined {
    if (link.path !== undefined) {
      // Links may be relative to the vault root or to the page itself
      return [link.path.replace(/^\//, ''), posix.join(posix.dirname(from), link.path)]
        .map((path) => posix.normalize(path))
        .find((path) => files.has(path));
    }

    // Try the full target first, because a title can contain "#"
    const targets = [link.target, this.describeTarget(link)];
    const name = targets
      .flatMap((t) => [t, normalizeName(t), normalizeName(t).replace(/\.md$/, '')])
      .find((t) => names.has(t));
    return name === undefined ? undefined : names.get(name);
  }

  /** Returns a link's target without its heading, for reports. */
  describeTarget(link: ParsedLink): string {
    return link.path ?? link.target.replace(/#.*$/, '').trim();
  }

  /** Extracts all inter-page links from the given Markdown content, except those in code. */
  parseLinks(markdown: string): ParsedLink[] {
    const content = removeCode(markdown);
    const links: ParsedLink[] = [];

    if (this.linkStyle === 'wikilink') {
      let match: RegExpExecArray | null;
      const regex = new RegExp(WIKILINK_REGEX.source, 'g');
      while ((match = regex.exec(content)) !== null) {
        // Inside tables, the alias separator is escaped: [[Page\|alias]]
        const target = match[1].replace(/\\$/, '');
        if (target.startsWith('#') || ATTACHMENT_REGEX.test(target)) continue;
        links.push({ raw: match[0], target, displayText: match[2] ?? undefined });
      }
      // Titles that a wikilink cannot hold are written as Markdown links by `createLink`
      for (const [raw, text, url] of content.matchAll(MDLINK_REGEX)) {
        const path = /\\[[\]]|\|/.test(text) ? parsePagePath(url) : undefined;
        if (path?.endsWith('.md')) links.push({ raw, target: text, path, displayText: undefined });
      }
    } else {
      let match: RegExpExecArray | null;
      // Fresh regex instance to avoid stale `lastIndex` from the module-level constant
      const regex = new RegExp(MDLINK_REGEX.source, 'g');
      while ((match = regex.exec(content)) !== null) {
        const path = parsePagePath(match[2]);
        if (path === undefined) continue;
        links.push({ raw: match[0], target: match[1], path, displayText: undefined });
      }
    }

    return links;
  }
}
