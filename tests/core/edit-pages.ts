// Child process for the concurrent edit test.
import { DEFAULT_SCHEMA } from '../../src/config/types.js';
import { IndexManager } from '../../src/core/index-manager.js';
import { LinkResolver } from '../../src/core/link-resolver.js';
import { LogManager } from '../../src/core/log-manager.js';
import { WikiManager } from '../../src/core/wiki-manager.js';

const [, , vault, name] = process.argv;
const links = new LinkResolver('wikilink', 'wiki');
const wiki = new WikiManager(
  vault,
  DEFAULT_SCHEMA,
  links,
  new IndexManager(vault, links),
  new LogManager(vault),
);

for (let i = 0; i < 20; i++) {
  const edit = { old_text: `${name} ${i}.`, new_text: `${name} ${i + 1}.` };
  const replaced = await wiki.editPage('wiki/page.md', edit);
  if (!replaced.success) throw new Error(replaced.message);
  const appended = await wiki.editPage('wiki/page.md', { append: `${name} added ${i}` });
  if (!appended.success) throw new Error(appended.message);
}
