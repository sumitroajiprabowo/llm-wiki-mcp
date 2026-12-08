import { describe, it, expect, afterEach } from 'vitest';
import { parseNewPage, parsePage } from '../../src/utils/parse-page.js';

const marker = globalThis as { frontmatterRan?: boolean };
afterEach(() => {
  delete marker.frontmatterRan;
});

describe('frontmatter languages', () => {
  it.each(['---js', '---javascript', '--- JS', '﻿---js'])('never runs %j', (open) => {
    const raw = `${open}\n{ title: (globalThis.frontmatterRan = true, 'x') }\n---\nBody`;
    expect(parsePage(raw).error).toBe('only YAML is supported');
    expect(() => parseNewPage(raw)).toThrow('Invalid frontmatter: only YAML is supported');
    expect(marker.frontmatterRan).toBeUndefined();
  });

  it('rejects JSON and accepts YAML', () => {
    expect(parsePage('---json\n{"title":"x"}\n---\n').error).toBe('only YAML is supported');
    expect(parsePage('---\ntitle: x\n---\nBody')).toMatchObject({ title: 'x', body: 'Body' });
    expect(parsePage('---yaml\ntitle: x\n---\n').title).toBe('x');
  });
});
