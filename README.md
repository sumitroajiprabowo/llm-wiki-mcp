# llm-wiki-mcp

[![npm version](https://img.shields.io/npm/v/llm-wiki-mcp.svg)](https://www.npmjs.com/package/llm-wiki-mcp)
[![CI](https://github.com/sumitroajiprabowo/llm-wiki-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/sumitroajiprabowo/llm-wiki-mcp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://github.com/sumitroajiprabowo/llm-wiki-mcp/blob/main/LICENSE)

An MCP server that implements [Andrej Karpathy's LLM Wiki pattern](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f) — enabling any MCP-compatible LLM client to build and maintain a persistent, compounding knowledge base as structured markdown files.

Requires **Node.js >= 20**.

## The Idea

Most LLM + document workflows use RAG: retrieve chunks at query time, generate an answer, discard context. The LLM rediscovers knowledge from scratch on every question. Nothing accumulates.

The LLM Wiki pattern is different. Instead of retrieving from raw documents, the LLM **incrementally builds and maintains a persistent wiki** — a structured, interlinked collection of markdown files. When you add a new source, the LLM reads it, extracts key information, and integrates it into the existing wiki — updating entity pages, revising summaries, noting contradictions, strengthening the evolving synthesis.

**The wiki is a persistent, compounding artifact.** Cross-references are already there. Contradictions are already flagged. The synthesis reflects everything you've read. It keeps getting richer with every source you add and every question you ask.

> You never write the wiki yourself — the LLM writes and maintains all of it. You're in charge of sourcing, exploration, and asking the right questions. The LLM does all the grunt work. — [Andrej Karpathy](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f)

### Three Layers

| Layer | Owner | Description |
|-------|-------|-------------|
| **Raw Sources** | You curate | Immutable source documents — articles, papers, notes. The LLM reads but never modifies. |
| **The Wiki** | LLM writes | Markdown pages — summaries, entities, concepts, comparisons. The LLM creates, updates, and cross-references. |
| **The Schema** | Co-evolved | Configuration that tells the LLM how the wiki is structured and what conventions to follow. |

### Three Operations

| Operation | What happens |
|-----------|-------------|
| **Ingest** | Drop a new source, LLM processes it — writes summary, updates entities, cross-references across 10-15 pages. |
| **Query** | Ask questions against the wiki. Good answers get filed back as new pages — explorations compound too. |
| **Lint** | Health-check: find contradictions, orphan pages, stale claims, missing cross-references. |

### When to Use This

llm-wiki-mcp works best when knowledge is **scattered, evolving, and too large for one person to hold** — where information decays without active maintenance.

**Best fit:** many sources, many connections, knowledge that changes over time.
**Not needed:** small projects where a single README is enough.

### Use Cases

- **Research** — papers, articles, reports building into a comprehensive wiki with an evolving thesis
- **Software projects** — architecture docs, RFCs, postmortems, API contracts across many modules — the wiki stays current even when no one has time to update it
- **Reading a book** — chapter-by-chapter, building pages for characters, themes, plot threads
- **Business/team** — Slack threads, meeting transcripts, customer calls maintained by LLM
- **Personal** — goals, health, self-improvement, journal entries structured over time
- **Competitive analysis, due diligence, trip planning, course notes, hobby deep-dives**

### Why It Works

> Humans abandon wikis because the maintenance burden grows faster than the value. LLMs don't get bored, don't forget to update a cross-reference, and can touch 15 files in one pass.

Works with [Obsidian](https://obsidian.md/) — the LLM edits files, you browse in real time via graph view. Obsidian is the IDE; the LLM is the programmer; the wiki is the codebase.

## Quick Start

Install globally (optional):

```bash
npm install -g llm-wiki-mcp
```

Initialize a new vault:

```bash
npx llm-wiki-mcp init ./my-wiki
```

Run the server (stdio transport, for Claude Desktop / MCP clients):

```bash
npx llm-wiki-mcp --vault ./my-wiki
```

### MCP Client Configuration

Add the following to your MCP config file:

| Client | Config file |
|--------|------------|
| Claude Code | `.mcp.json` in your project, or `~/.claude.json` |
| Claude Desktop | `claude_desktop_config.json` |

```json
{
  "mcpServers": {
    "llm-wiki-mcp": {
      "command": "npx",
      "args": ["-y", "llm-wiki-mcp", "--vault", "/absolute/path/to/your/vault"]
    }
  }
}
```

In Claude Code, you can run this instead:

```bash
claude mcp add llm-wiki-mcp -- npx -y llm-wiki-mcp --vault /absolute/path/to/your/vault
```

Restart your client after adding the config. Once connected, you can use natural language:

- "Ingest this article into the wiki"
- "Create a page about Prompt Engineering"
- "Search the wiki for transformer architecture"
- "Run a health check on the wiki"

## Tools

| Tool | Description |
|------|-------------|
| `wiki_init` | Create a new wiki vault with folder structure and default config |
| `wiki_ingest` | Read a raw source document and return its content with context |
| `wiki_create_page` | Create a new wiki page with frontmatter and typed content, optionally at a `path` such as `wiki/topics/page.md` |
| `wiki_read_page` | Read a wiki page by title or path. The result includes a `hash` of the file |
| `wiki_update_page` | Update an existing wiki page. Pass the page's `hash` as `expected_hash` to fail if it changed since you read it |
| `wiki_edit_page` | Change part of a page without resending the rest: replace `old_text`, which must occur exactly once, with `new_text`, or add `append` at the end. Accepts `expected_hash` as well |
| `wiki_delete_page` | Delete a wiki page and report broken links. Accepts `expected_hash` as well |
| `wiki_search` | Search across wiki pages by keyword. `tags` (a page must have all of them) and `type` narrow the results |
| `wiki_list` | List pages by path with their title, type and tags. `tags` and `type` filter as in `wiki_search`. Use `limit` (default 100, at most 500) and `offset` for paging; `total` counts all matches |
| `wiki_backlinks` | List the pages that link to the page at `path`. Accepts `limit` and `offset` as well |
| `wiki_lint` | Health-check: orphan pages, broken links, missing frontmatter and required fields, stale and missing index entries |
| `wiki_page_history` | List saved earlier versions of a page, including a deleted one |
| `wiki_restore_page` | Restore a saved version and its index entry. The current content is saved first |
| `wiki_purge_history` | Permanently delete saved versions of one page or of all pages |
| `wiki_rebuild_index` | Compare `index.md` with the page files. Writes only with `apply: true` |

When a list is too long for one result, `pages_omitted` or `backlinks_omitted` says how many items were left out. Continue with a higher `offset`.

Creating, updating and editing a page also return its new `hash`. A `warning` in the result means that the page was saved or deleted, but `index.md` or `log.md` could not be updated.

Writes replace files instead of editing them in place, so the folder of a page must be writable. Several servers can share one vault. They take turns writing with the lock file `.llm-wiki/lock`. If a server crashes and leaves the lock behind, writes fail with an error that names the file and its owner. Delete the file once that process is gone.

Before a page is updated, deleted or restored, the server saves it in `.llm-wiki/history`, up to 20 versions per page. Those copies stay on disk after a page is deleted, so run `wiki_purge_history` to remove content for good. Changes made outside the server, for example in an editor, are not recorded.

In `index.md`, the server writes only between the `<!-- llm-wiki:index:start -->` and `<!-- llm-wiki:index:end -->` lines, so you can write anything outside them. On the first write to an index without these lines, it saves a copy as `index.md.bak` and moves the lines it generated into the block. If a marker line is missing or appears twice, writes leave `index.md` as it is until you fix it. Upgrade every client that shares a vault at the same time, because older versions remove the markers. Notes indented under a generated line stay outside the block, apart from their entry; the backup shows where they were.

## Programmatic API

You can also use llm-wiki-mcp as a library:

```typescript
import { createServer } from 'llm-wiki-mcp';

const server = await createServer({ vaultPath: '/path/to/vault' });
```

`createServer` returns an `McpServer` instance that you can connect to any MCP transport.

## Transports

The default transport is **stdio**, used by the MCP client configurations above. For web-based clients, use **HTTP** (Streamable HTTP):

```bash
llm-wiki-mcp --vault ./my-wiki --transport http --port 3000
```

This serves an MCP-compliant endpoint at `http://127.0.0.1:3000/mcp`.

Only requests for `localhost` are accepted. Behind a reverse proxy, add its hostname with `--allowed-host wiki.example.com`. The server has no login, so the proxy must handle authentication.

## Search

llm-wiki-mcp supports two search backends:

- **qmd** (optional) -- if [qmd](https://github.com/tobi/qmd) is on PATH, llm-wiki-mcp uses it for ranked keyword search. Add your wiki once with `qmd collection add /path/to/vault/wiki --name my-wiki`, and run `qmd update` to index new pages. Simple search results are merged in by rank, so pages that qmd has not indexed yet are found too.
- **Simple** (default fallback) -- ranks whole-word matches with BM25: rare words count more, and a match in the title counts most, then tags, headings and body text. Words that contain the search term are found too, but rank below whole-word matches, so `radius` also finds `freeradius`. No external dependencies.

With both backends, `wiki_search` can filter by frontmatter: `tags` returns only pages that have all the given tags, and `type` only pages of that type. Both ignore case and apply before `max_results`.

## Configuration

Each vault has a `.wiki-schema.yaml` at its root:

```yaml
name: "My Wiki"
version: 1
linkStyle: "wikilink"        # or "markdown"
paths:
  raw: "raw"
  wiki: "wiki"
pageTypes:
  source:
    description: "Summary of a raw source document"
    requiredFields: [title, type, source_path, created]
  concept:
    description: "A concept or idea"
    requiredFields: [title, type, tags, created]
  entity:
    description: "A person, organization, or thing"
    requiredFields: [title, type, tags, created]
  comparison:
    description: "Comparison between concepts/entities"
    requiredFields: [title, type, subjects, created]
tags:
  required: false # true: wiki_lint reports pages without a tag
```

Customize the page types, link style, and wiki folder (`paths.wiki`) to fit your domain. `wiki_ingest` returns the page types and their `requiredFields` to the LLM as guidance.

- `wiki_lint` lists pages with missing or empty `requiredFields` under `missing_fields`, and also pages without a tag (including pages without frontmatter) when `tags.required` is `true`. Pages are still saved when fields are missing.
- `paths.raw` is the source folder. It can have a hidden name or be a symlink to a folder outside the vault. `wiki_ingest` also reads other visible files in the vault.
- `paths.assets`, `tags.suggested`, and `log.prefix` were removed because they had no effect. Config files that still contain them load as before.
- `wiki_init` applies the new settings to the session that calls it. Other open sessions keep the old ones until they reconnect. Restart the server after you edit `.wiki-schema.yaml` yourself.

## Vault Structure

```
my-wiki/
  .wiki-schema.yaml    # vault configuration
  .llm-wiki/           # write lock and page history, ignored by git
  index.md             # auto-maintained page catalog
  log.md               # append-only operation log
  raw/                 # source documents (articles, PDFs, notes)
    assets/            # images and attachments
  wiki/                # generated wiki pages, subfolders allowed
```

## Development

```bash
npm install
npm run build
npm test
```

## Releasing

This project uses semantic versioning. To publish a new version:

```bash
npm version patch   # bug fixes (0.1.0 → 0.1.1)
npm version minor   # new features (0.1.0 → 0.2.0)
npm version major   # breaking changes (0.1.0 → 1.0.0)
git push origin main --tags
```

Pushing a `v*` tag triggers CI to run tests, build, publish to npm, create a GitHub Release, and update the MCP Registry automatically.

**Setup:** Add `publish.yml` in this repo as a [trusted publisher](https://docs.npmjs.com/trusted-publishers) in the npm package settings. No npm token is needed.

## Obsidian Integration

llm-wiki-mcp generates Obsidian-compatible markdown. Set `linkStyle: "wikilink"` in your schema (default) for native `[[wikilinks]]`, or `"markdown"` for standard `[links](path.md)` if you prefer other editors.

**Tips from Karpathy's gist:**
- Use [Obsidian Web Clipper](https://obsidian.md/clipper) to convert web articles to markdown sources
- Use Obsidian's graph view to see the shape of your wiki — hubs, orphans, connections
- Add [Dataview](https://github.com/blacksmithgu/obsidian-dataview) for dynamic tables from page frontmatter
- The wiki is just markdown files — version with git for free

## Credits

Based on [Andrej Karpathy's LLM Wiki pattern](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f), which draws on Vannevar Bush's Memex (1945) — a personal knowledge store with associative trails between documents. The part Bush couldn't solve was who does the maintenance. The LLM handles that.

## License

[MIT](./LICENSE)
