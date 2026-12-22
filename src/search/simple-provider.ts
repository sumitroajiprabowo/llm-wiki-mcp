import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { SearchResult, SearchOptions } from '../config/types.js';
import type { SearchProvider } from './search-provider.js';
import { foldCase, listTags, matchesFilters, normalizeText } from './filters.js';
import { linesOutsideFences } from '../core/link-resolver.js';
import { listPages } from '../utils/list-pages.js';
import { parsePage } from '../utils/parse-page.js';

/** Words start with a letter or number of any script, so a lone mark or symbol is not a word. */
const WORDS = /[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu;
/** An emoji can end in U+FE0F, which is a mark but does not belong to a word. */
const ENDS_IN_WORD = /(?!\uFE0F)[\p{L}\p{M}\p{N}]$/u;
const STARTS_IN_WORD = /^[\p{L}\p{M}\p{N}]/u;

/** How much a match counts in each field, and how strongly a long field lowers it (BM25's b). */
const FIELDS = {
  title: { weight: 5, b: 0.5 },
  tags: { weight: 3, b: 0 },
  headings: { weight: 2, b: 0.5 },
  body: { weight: 1, b: 0.75 },
};
type Field = keyof typeof FIELDS;
const FIELD_NAMES = Object.keys(FIELDS) as Field[];

/** How fast repeated matches stop adding to the score (BM25's k1). */
const K1 = 1.2;
/** Least score of a whole-word match, also in a very long field (BM25+'s delta). */
const MIN_WORD_SCORE = 0.25;
/**
 * Most a match inside a longer word can score. Partial matches of a term in all fields together
 * stay below one whole word in the body: 0.02 times the sum of the weights is less than 0.25.
 */
const MAX_PARTIAL_SCORE = 0.02;
/** Every term is searched in every page, so very long queries are cut. */
const MAX_TERMS = 64;

interface Page {
  path: string;
  title: string;
  data: Record<string, unknown>;
  /** Body text for the snippet, with the same offsets as `fields.body`. */
  body: string;
  /** Text of each field, folded for matching. */
  fields: Record<Field, string>;
  /** Number of words in each field. */
  lengths: Record<Field, number>;
}

interface Term {
  text: string;
  /** Also find the term inside longer words. */
  partial: boolean;
}

/** Matches of one term in one field. */
interface Match {
  count: number;
  whole: boolean;
  start: number;
}

/**
 * Splits a query into unique terms. Text with punctuation, such as `C++` or `wi-fi`,
 * is searched as it is written and also as separate words.
 */
function parseQuery(query: string): Term[] {
  const terms = new Map<string, boolean>();
  const symbols: Term[] = [];
  for (const chunk of new Set(foldCase(normalizeText(query)).split(/\s+/))) {
    const words = chunk.match(WORDS);
    if (!words) {
      // Skips empty text and marks without a character, such as an emoji variation selector
      if (/[^\p{M}]/u.test(chunk)) symbols.push({ text: chunk, partial: true });
      continue;
    }
    for (const text of [chunk, ...words]) {
      // The `c` of `C++` would be part of nearly every page
      terms.set(text, terms.get(text) || text === chunk || text.length > 1);
    }
  }
  const words = [...terms].map(([text, partial]) => ({ text, partial }));
  // Symbols between words, such as `-` or `&`, only count when there is nothing else.
  // Longer terms say more, and sorting keeps the same terms for every order of the query
  return (words.length > 0 ? words : symbols)
    .sort((a, b) => b.text.length - a.text.length || (a.text < b.text ? -1 : 1))
    .slice(0, MAX_TERMS);
}

/** Finds a term as whole words or, when there are none, inside longer words. */
function findTerm(term: Term, text: string): Match | undefined {
  const { length } = term.text;
  const whole: Match = { count: 0, whole: true, start: 0 };
  const partial: Match = { count: 0, whole: false, start: 0 };
  for (let at = text.indexOf(term.text); at !== -1; at = text.indexOf(term.text, at + length)) {
    // Two code units hold any character next to the match
    const inWord =
      ENDS_IN_WORD.test(text.slice(Math.max(0, at - 2), at)) ||
      STARTS_IN_WORD.test(text.slice(at + length, at + length + 2));
    const match = inWord ? partial : whole;
    if (match.count === 0) match.start = at;
    match.count++;
  }
  if (whole.count > 0) return whole;
  return term.partial && partial.count > 0 ? partial : undefined;
}

/** Returns the heading text of a page, without lines in code blocks that look like headings. */
function headingText(body: string): string {
  return linesOutsideFences(body)
    .flatMap((line) => line.match(/^ {0,3}#{1,6}[ \t]+(.*)/)?.[1] ?? [])
    .join('\n');
}

/** Reads a page, or returns nothing when the file cannot be read, so the search goes on. */
function readPage(wikiDir: string, path: string): Page[] {
  let raw: string;
  try {
    raw = readFileSync(join(wikiDir, path), 'utf-8');
  } catch {
    return [];
  }
  const { data, title = basename(path, '.md'), body: rawBody } = parsePage(raw);
  const body = normalizeText(rawBody);
  const fields = {
    title: foldCase(normalizeText(title)),
    tags: foldCase(normalizeText(listTags(data.tags).join('\n'))),
    headings: foldCase(headingText(body)),
    body: foldCase(body),
  };
  const lengths = Object.fromEntries(
    FIELD_NAMES.map((field) => [field, fields[field].match(WORDS)?.length ?? 0]),
  ) as Record<Field, number>;
  return [{ path, title, data, body, fields, lengths }];
}

/** Returns the text around a position, or the start of the text. Never splits a character. */
function excerpt(text: string, start = 0): string {
  const before = [...text.slice(Math.max(0, start - 100), start)].slice(-50);
  const after = [...text.slice(start, start + 300)].slice(0, 150);
  return [...before, ...after].join('').trim();
}

/**
 * Zero-dependency fallback search provider.
 * Reads every Markdown file in the wiki and ranks the pages with BM25.
 * Always available -- used when no indexed provider (e.g., qmd) is installed.
 */
export class SimpleProvider implements SearchProvider {
  name = 'simple';

  /** Always returns true -- no external dependencies required. */
  async available(): Promise<boolean> {
    return true;
  }

  /** No-op: simple provider scans files on each search, so no index is needed. */
  async index(): Promise<void> {
    // no-op
  }

  /**
   * Scores each page with BM25 per field, and adds the weighted field scores.
   * Rare terms count more. A term that is only part of a word scores below any
   * whole-word match in any field. Equal scores are ordered by path.
   */
  async search(query: string, options: SearchOptions): Promise<SearchResult[]> {
    const { maxResults, wikiDir } = options;
    const terms = parseQuery(query);

    if (terms.length === 0) return [];

    // The filters do not change the statistics, so a page scores the same with and without them
    const pages = listPages(wikiDir).flatMap((path) => readPage(wikiDir, path));
    const averages = Object.fromEntries(
      FIELD_NAMES.map((field) => [
        field,
        pages.reduce((sum, page) => sum + page.lengths[field], 0) / pages.length,
      ]),
    ) as Record<Field, number>;

    const fieldScore = (page: Page, field: Field, { count, whole }: Match): number => {
      const { weight, b } = FIELDS[field];
      if (!whole) return weight * MAX_PARTIAL_SCORE * (count / (count + 1));
      // A field with only punctuation has no words
      const length = averages[field] > 0 ? page.lengths[field] / averages[field] : 1;
      return weight * (MIN_WORD_SCORE + count / (count + K1 * (1 - b + b * length)));
    };

    const found = pages.map((page) => ({
      page,
      scores: [] as number[],
      bestBodyScore: 0,
      snippetStart: undefined as number | undefined,
    }));

    for (const term of terms) {
      const matches = pages.map((page) =>
        FIELD_NAMES.flatMap((field) => {
          const match = findTerm(term, page.fields[field]);
          return match ? [{ field, match }] : [];
        }),
      );
      // Being part of other words does not make a word common
      const wholeCount = matches.filter((list) => list.some(({ match }) => match.whole)).length;
      const pageCount = wholeCount || matches.filter((list) => list.length > 0).length;
      const rarity = Math.log(1 + (pages.length - pageCount + 0.5) / (pageCount + 0.5));

      found.forEach((entry, i) => {
        for (const { field, match } of matches[i]) {
          const score = rarity * fieldScore(entry.page, field, match);
          entry.scores.push(score);
          if (field !== 'body') continue;
          // Show the term that matters most, or the first one when equal
          const { bestBodyScore, snippetStart = Infinity } = entry;
          if (score > bestBodyScore || (score === bestBodyScore && match.start < snippetStart)) {
            entry.bestBodyScore = score;
            entry.snippetStart = match.start;
          }
        }
      });
    }

    return found
      .filter(({ page, scores }) => scores.length > 0 && matchesFilters(page.data, options))
      .map(({ page, scores, snippetStart }) => ({
        path: page.path,
        title: page.title,
        snippet: excerpt(page.body, snippetStart),
        // Adding in a fixed order gives the same score for every order of the terms
        score: scores.sort((a, b) => a - b).reduce((sum, value) => sum + value, 0),
      }))
      .sort((a, b) => b.score - a.score || (a.path < b.path ? -1 : 1))
      .slice(0, maxResults);
  }
}
