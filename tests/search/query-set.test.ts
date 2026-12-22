import { it, expect, beforeAll, afterAll } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SimpleProvider } from '../../src/search/simple-provider.js';

const TEST_DIR = join(import.meta.dirname, '../fixtures/query-set-test');

/** A small wiki: path, title, tags, body. */
const PAGES: [string, string, string, string][] = [
  [
    'freeradius.md',
    'FreeRADIUS',
    'isp, aaa',
    '# FreeRADIUS\n\nFreeRADIUS is an open source AAA server. The config is in `radiusd.conf`.',
  ],
  [
    'radius-protocol.md',
    'RADIUS Protocol',
    'aaa, protocol',
    '# RADIUS Protocol\n\nThe RADIUS protocol sends authentication requests over UDP port 1812.',
  ],
  [
    'port-forwarding.md',
    'NAT Rules',
    'network',
    '# NAT Rules\n\n## Port forwarding\n\nPort forwarding sends traffic from the router to a host.',
  ],
  [
    'support.md',
    'Support and Reporting',
    'process',
    '# Support and Reporting\n\nThe support team is important. Report every problem in the portal.',
  ],
  [
    'the-team.md',
    'The Team and the Office',
    'process',
    '# The Team and the Office\n\nThe office is open on weekdays. The team is in the lobby.',
  ],
  [
    'backup.md',
    'Database Operations',
    'postgres',
    '# Database Operations\n\nRestore the backup with pg_restore. Test the restore every month.',
  ],
  [
    'changelog.md',
    'Meeting Notes',
    'process',
    `# Meeting Notes\n\n${'We talked about plans, budgets and hiring for the next year. '.repeat(40)}Someone asked about the postgres restore.`,
  ],
  [
    'cpp.md',
    'Style Guide for C++',
    'code',
    '# Style Guide\n\nUse smart pointers in C++ and avoid macros.',
  ],
  ['c.md', 'Notes on C', 'code', '# Notes on C\n\nC has no classes. C compiles fast.'],
  ['router-cn.md', '路由器配置', '网络', '# 路由器配置\n\n如何配置家用路由器和防火墙。'],
  ['cafe.md', 'Café Menu', 'food', '# Café Menu\n\nCoffee and cake.'],
  ['art.md', 'Art', 'culture', '# Art\n\nModern art from the city museum.'],
  [
    'start.md',
    'Start Here',
    'process',
    '# Start Here\n\nStart with the party article, part by part.',
  ],
];

/** Query and the paths expected first, in order. */
const QUERIES: [string, string[]][] = [
  ['radius', ['radius-protocol.md', 'freeradius.md']],
  ['freeradius config', ['freeradius.md']],
  ['port', ['port-forwarding.md', 'radius-protocol.md']],
  ['port forwarding', ['port-forwarding.md']],
  ['how to restore the backup', ['backup.md']],
  ['restore', ['backup.md', 'changelog.md']],
  ['the radius protocol', ['radius-protocol.md']],
  ['postgres restore', ['backup.md', 'changelog.md']],
  ['art', ['art.md']],
  ['C++', ['cpp.md']],
  ['c', ['c.md', 'cpp.md']],
  ['"authentication", requests?', ['radius-protocol.md']],
  ['防火墙', ['router-cn.md']],
  ['CAFE\u0301', ['cafe.md']],
];

beforeAll(() => {
  mkdirSync(TEST_DIR, { recursive: true });
  for (const [path, title, tags, body] of PAGES) {
    writeFileSync(join(TEST_DIR, path), `---\ntitle: ${title}\ntags: [${tags}]\n---\n\n${body}\n`);
  }
});
afterAll(() => {
  rmSync(TEST_DIR, { recursive: true, force: true });
});

it.each(QUERIES)('ranks the best pages first for %s', async (query, expected) => {
  const results = await new SimpleProvider().search(query, { maxResults: 10, wikiDir: TEST_DIR });
  expect(results.map((r) => r.path).slice(0, expected.length)).toEqual(expected);
});
