// Child process for the shared vault test.
import { DEFAULT_SCHEMA } from '../../src/config/types.js';
import { IndexManager } from '../../src/core/index-manager.js';
import { LinkResolver } from '../../src/core/link-resolver.js';
import { LogManager } from '../../src/core/log-manager.js';
import { WikiManager } from '../../src/core/wiki-manager.js';

const [, , vault, prefix] = process.argv;
const links = new LinkResolver('wikilink', 'wiki');
const wiki = new WikiManager(
  vault,
  DEFAULT_SCHEMA,
  links,
  new IndexManager(vault, links),
  new LogManager(vault),
);

for (let i = 0; i < 40; i++) {
  const result = await wiki.createPage(`${prefix} ${i}`, 'Body');
  if (!result.success) throw new Error(result.message);
}
