// tests/core/link-resolver.test.ts
import { describe, it, expect } from 'vitest';
import { LinkResolver } from '../../src/core/link-resolver.js';

describe('LinkResolver — wikilink mode', () => {
  const resolver = new LinkResolver('wikilink', 'wiki');

  it('creates a simple wikilink', () => {
    expect(resolver.createLink('Transformer Architecture')).toBe('[[Transformer Architecture]]');
  });

  it('creates a wikilink with display text', () => {
    expect(resolver.createLink('Attention Is All You Need', 'Vaswani et al')).toBe(
      '[[Attention Is All You Need|Vaswani et al]]',
    );
  });

  it('parses wikilinks from content', () => {
    const content =
      'See [[Transformer Architecture]] and [[Attention Is All You Need|Vaswani et al]].';
    const links = resolver.parseLinks(content);
    expect(links).toEqual([
      {
        raw: '[[Transformer Architecture]]',
        target: 'Transformer Architecture',
        displayText: undefined,
      },
      {
        raw: '[[Attention Is All You Need|Vaswani et al]]',
        target: 'Attention Is All You Need',
        displayText: 'Vaswani et al',
      },
    ]);
  });
});

describe('LinkResolver — markdown mode', () => {
  const resolver = new LinkResolver('markdown', 'wiki');

  it('creates a markdown link', () => {
    expect(resolver.createLink('Transformer Architecture')).toBe(
      '[Transformer Architecture](wiki/transformer-architecture.md)',
    );
  });

  it('creates a markdown link with display text', () => {
    expect(resolver.createLink('Attention Is All You Need', 'Vaswani et al')).toBe(
      '[Vaswani et al](wiki/attention-is-all-you-need.md)',
    );
  });

  it('parses markdown links from content', () => {
    const content =
      'See [Transformer Architecture](wiki/transformer-architecture.md) and [Vaswani et al](wiki/attention-is-all-you-need.md).';
    const links = resolver.parseLinks(content);
    expect(links).toEqual([
      {
        raw: '[Transformer Architecture](wiki/transformer-architecture.md)',
        target: 'Transformer Architecture',
        path: 'wiki/transformer-architecture.md',
        displayText: undefined,
      },
      {
        raw: '[Vaswani et al](wiki/attention-is-all-you-need.md)',
        target: 'Vaswani et al',
        path: 'wiki/attention-is-all-you-need.md',
        displayText: undefined,
      },
    ]);
  });
});

describe('slugify', () => {
  it('converts title to slug', () => {
    const resolver = new LinkResolver('markdown', 'wiki');
    expect(resolver.slugify('Transformer Architecture')).toBe('transformer-architecture');
    expect(resolver.slugify('Vaswani et al. (2017)')).toBe('vaswani-et-al-2017');
    expect(resolver.slugify('  Hello   World  ')).toBe('hello-world');
  });
});

describe('links in code', () => {
  const targets = (content: string) =>
    new LinkResolver('wikilink', 'wiki').parseLinks(content).map((l) => l.target);

  it.each([
    '```bash\nif [[ -f x ]]; then\n```\n[[Real]]',
    '~~~~\n[[No]]\n~~~\n[[No]]\n~~~~\r\n[[Real]]',
    '- ```sh\n  [[ -f x ]]\n  ```\n[[Real]]',
    '> ```\n> [[No]]\n> ```\n[[Real]]',
    'Use `[[ -f x ]]` or ``a ` [[No]]``. [[Real]]',
    '[[Real]]\n```\n[[No]] in an unclosed block',
  ])('are ignored in %j', (content) => {
    expect(targets(content)).toEqual(['Real']);
  });

  it('keeps links near backticks that are not code', () => {
    expect(targets('A stray ` here.\n\n[[One]]\n\nAnd ` there.\n\n[[The `this` keyword]]')).toEqual(
      ['One', 'The `this` keyword'],
    );
    expect(targets('```inline``` [[One]]')).toEqual(['One']);
  });

  it('are ignored in markdown mode', () => {
    const links = new LinkResolver('markdown', 'wiki').parseLinks('`[a](b.md)` [c](d.md)');
    expect(links.map((l) => l.path)).toEqual(['d.md']);
  });
});
