# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/), and this project adheres to [Semantic Versioning](https://semver.org/).

## 0.6.0

### Added

- `wiki_edit_page`: replace a text that occurs exactly once, or append, without resending the page
- `wiki_list` and `wiki_backlinks`, both paged
- `tags` and `type` filters on `wiki_search`, applied before the result limit
- Server instructions that tell the model to prefer editing over resending a page

### Behaviour changes

- Search ranks with BM25 over title, tags, headings and body. A whole word counts for more than the same text inside a longer word, so result order and scores differ from 0.5.0
- Text is matched case-insensitively across scripts, and headings inside code blocks no longer count as headings
- Search skips a page it cannot read instead of failing

## 0.5.0

Upgrade every client that shares a vault at the same time: older versions ignore the write lock and remove the `index.md` markers.

### Added

- `wiki_page_history`, `wiki_restore_page` and `wiki_purge_history`: the last 20 versions of each page are kept in `.llm-wiki/history`
- `wiki_rebuild_index`, a dry run unless asked to apply
- `expected_hash` on update, delete and restore; read, create and update return `hash`
- `wiki_lint` reports `missing_fields` and `unindexed_pages`

### Fixes

- Sessions that share a vault take turns writing, so they no longer overwrite each other
- Write pages and `index.md` atomically
- Keep hand-written text in `index.md`, and never list a page twice
- Treat a wiki folder at the vault root consistently
- Apply new settings to the running session after `wiki_init`
- Find pages that qmd has not indexed yet

### Behaviour changes

- The server writes only between the `llm-wiki:index` markers in `index.md`; the first write backs up an index without them
- Removed options that had no effect: the `wiki_lint` scope, `log.prefix`, `paths.assets` and `tags.suggested`. Old config files are still accepted
- With qmd, search scores are `1 / rank`
- `wiki_read_page` also accepts a file name or path as the title

## 0.4.3

### Security

- Confine reading, writing and ingesting to visible files inside the vault, including targets of symlinks
- Limit frontmatter expansion, tool output, HTTP request bodies and idle HTTP sessions
- Reject a `paths.wiki` that is absolute or leaves the vault
- Keep log entries on one line

### Fixes

- Search frontmatter tags, and rank title and tag matches above body matches
- Check type, title and path before anything is written
- Resolve index titles in lint and backlinks, and keep `C++` from resolving to `C`
- Keep web links in `index.md`, and back it up once before it is first rewritten
- Use local dates in the log
- Report failures as tool errors, and reject unknown CLI options

### Behaviour changes

- `wiki_read_page` reads pages in the wiki folder only, so it no longer returns `index.md` or files in `raw/`
- Search scores are no longer between 0 and 1
- A boolean `title` or `type` in frontmatter is refused on update; quote it
- `max_results` is capped at 100
- HTTP request bodies are limited to 1 MiB, and an ended HTTP session answers 404
- Unknown command line options are an error

## 0.4.2

### Fixes

- Resolve wikilinks by file name, by path, and in any case, as Obsidian does
- Stop lint from reporting links in code, such as `[[ -f file ]]`
- Keep page titles with brackets or `|` in `index.md`
- Keep search and lint working when the wiki has a broken symlink, such as an Emacs lock file. Hidden files are skipped
- Start with an empty `.wiki-schema.yaml`

## 0.4.1

Security release. Please update.

### Security

- Accept only YAML frontmatter. Other languages are rejected when a page is saved, and listed by `wiki_lint`
- Check the `Host` and `Origin` of HTTP requests. Only localhost is accepted by default. Behind a reverse proxy, add `--allowed-host <hostname>`
- `wiki_update_page` and `wiki_delete_page` change only `.md` pages in the wiki folder

## 0.4.0

### Changes

- `wiki_search` returns paths such as `wiki/page.md`, which the other tools accept
- New pages with non-Latin titles keep their letters in the file name. Existing files are not renamed
- `wiki_create_page` and `wiki_update_page` reject invalid YAML frontmatter
- `wiki_lint` checks Markdown links by path instead of link text, and lists pages with invalid YAML under `invalid_frontmatter`
- Custom page types have their own section in `index.md`

### Fixes

- Accept page paths on Windows
- Keep the HTTP server running after a request with invalid JSON, and support closing a session with DELETE
- Stop lint from reporting headings, attachments, and web links as broken links
- Keep lint and search working when a page has invalid YAML or a numeric title
- Update `index.md` when a page changes
- Make search work when qmd is installed

## 0.3.0

### Features

- Add an optional `path` to `wiki_create_page`, for example `wiki/topics/page.md` (#13)
- Include pages in subfolders in search, lint, ingest, backlinks, and lookup by title
- Publish to the MCP Registry

### Changes

- `wiki_create_page` rejects a title that another page already uses

### Fixes

- Remove the unused `glob` dependency, which had known vulnerabilities

### Docs

- Correct the Claude Code setup instructions

## 0.2.2

Includes the changes tagged as 0.2.1, which was never published to npm.

### Fixes

- Fix crash on startup for new installs (`StdioServerTransport` moved to `@modelcontextprotocol/server/stdio`)
- Report the real package version in `--version`, `--help`, and the MCP server info
- Update dependencies with known vulnerabilities

### CI

- Test the packed package as a fresh install, without the lockfile
- Publish to npm with trusted publishing instead of a token

## 0.1.5

### Features

- Add --help, --version flags, vault path validation, prepublishOnly script
- Server factory, CLI with stdio/HTTP transports, examples, README
- All tool handlers -- init, CRUD, ingest, search, lint
- Wiki manager with CRUD, backlink detection, index/log integration
- Search provider interface, simple and qmd providers, auto-detect
- Index manager with categorized page catalog
- Log manager with append-only log.md and filtered reads
- Link resolver with wikilink and markdown modes
- Schema loader with yaml parsing and defaults
- Project scaffold with types and build config

### Fixes

- Require Node.js >= 20 (vitest v4 needs styleText from node:util)
- Add missing @cfworker/json-schema dependency

### Docs

- Simplify use cases and when-to-use guidance
- Add scenarios and guidance on when to use llm-wiki-mcp
- Add npm, CI, and license badges to README
- Update README with consistent naming, Claude Code config, and Node.js requirement
- Enrich README with Karpathy's LLM Wiki pattern context and correct gist link
- Add CLAUDE.md for Claude Code context
- Add CONTRIBUTING.md

### CI

- Use ci environment for npm publish secrets
- Use env environment for npm publish secrets
- Add auto-publish to npm on version tags
- Add GitHub Actions workflow for test, type check, and build

### Chores

- Add issue/PR templates, code of conduct, and test coverage
- Update repo URLs to llm-wiki-mcp
- Rename package to llm-wiki-mcp for npm publishing
- Prepare for public release -- LICENSE, gitignore, package.json metadata
