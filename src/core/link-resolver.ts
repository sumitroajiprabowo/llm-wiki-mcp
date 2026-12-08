// src/core/link-resolver.ts
import type { ParsedLink } from '../config/types.js';

/** Matches `[[Target]]` or `[[Target|Display]]` wikilinks. */
const WIKILINK_REGEX = /\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g;
/** Matches standard `[text](url)` Markdown links. */
const MDLINK_REGEX = /\[([^\]]+)\]\(([^)]+)\)/g;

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
   */
  createLink(targetTitle: string, displayText?: string, targetPath?: string): string {
    if (this.linkStyle === 'wikilink') {
      if (displayText) {
        return `[[${targetTitle}|${displayText}]]`;
      }
      return `[[${targetTitle}]]`;
    }

    const path = encodeURI(targetPath || `${this.wikiDir}/${this.slugify(targetTitle)}.md`)
      .replaceAll('(', '%28')
      .replaceAll(')', '%29');
    const text = displayText ?? targetTitle;
    return `[${text}](${path})`;
  }

  /** Extracts all inter-page links from the given Markdown content. */
  parseLinks(content: string): ParsedLink[] {
    const links: ParsedLink[] = [];

    if (this.linkStyle === 'wikilink') {
      let match: RegExpExecArray | null;
      const regex = new RegExp(WIKILINK_REGEX.source, 'g');
      while ((match = regex.exec(content)) !== null) {
        links.push({
          raw: match[0],
          target: match[1],
          displayText: match[2] ?? undefined,
        });
      }
    } else {
      let match: RegExpExecArray | null;
      // Fresh regex instance to avoid stale `lastIndex` from the module-level constant
      const regex = new RegExp(MDLINK_REGEX.source, 'g');
      while ((match = regex.exec(content)) !== null) {
        links.push({
          raw: match[0],
          target: match[1],
          displayText: undefined,
        });
      }
    }

    return links;
  }
}
