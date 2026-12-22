// src/core/log-manager.ts
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWrite } from '../utils/atomic-write.js';
import { withVaultLock } from '../utils/vault-lock.js';
import type { LogEntry, LogFilter } from '../config/types.js';
import { singleLineTitle } from './link-resolver.js';

/** Markdown header written at the top of a new log file. */
const LOG_HEADER = '# Wiki Log\n';
/** Parses a log entry heading: `## [YYYY-MM-DD] operation | title` */
const ENTRY_REGEX = /^## \[(\d{4}-\d{2}-\d{2})\] (\w+) \| (.+)$/;

/**
 * Append-only log stored as a human-readable Markdown file (`log.md`).
 *
 * Each operation (create, update, delete) is recorded as a timestamped
 * entry so users can audit changes without relying on git history.
 */
export class LogManager {
  private logPath: string;

  constructor(private vaultPath: string) {
    this.logPath = join(vaultPath, 'log.md');
  }

  /** Appends a single log entry to the end of the log file, creating the file if needed. */
  async append(entry: LogEntry): Promise<void> {
    return withVaultLock(this.vaultPath, async () => {
      const previous = existsSync(this.logPath)
        ? readFileSync(this.logPath)
        : Buffer.from(LOG_HEADER + '\n');
      const title = singleLineTitle(entry.title);
      let block = `\n## [${entry.date}] ${entry.operation} | ${title}\n`;
      if (entry.details) {
        block += `${singleLineTitle(entry.details)}\n`;
      }

      await atomicWrite(this.logPath, Buffer.concat([previous, Buffer.from(block)]));
    });
  }

  /** Reads and optionally filters log entries. Filters are applied in order: operation, since, limit. */
  async read(filter?: LogFilter): Promise<LogEntry[]> {
    if (!existsSync(this.logPath)) {
      return [];
    }

    const content = readFileSync(this.logPath, 'utf-8');
    const lines = content.split('\n');
    const entries: LogEntry[] = [];
    let current: LogEntry | null = null;
    const detailLines: string[] = [];

    // Flush accumulates detail lines into the current entry before moving on
    const flushCurrent = () => {
      if (current) {
        if (detailLines.length > 0) {
          current.details = detailLines.join('\n').trim() || undefined;
        }
        entries.push(current);
        detailLines.length = 0;
      }
    };

    for (const line of lines) {
      const match = line.match(ENTRY_REGEX);
      if (match) {
        flushCurrent();
        current = {
          date: match[1],
          operation: match[2],
          title: match[3],
        };
      } else if (current && line.trim() !== '' && !line.startsWith('# ')) {
        detailLines.push(line);
      }
    }
    flushCurrent();

    let result = entries;

    if (filter?.operation) {
      result = result.filter((e) => e.operation === filter.operation);
    }
    if (filter?.since) {
      result = result.filter((e) => e.date >= filter.since!);
    }
    if (filter?.limit) {
      // Keep the most recent N entries (tail), not the oldest
      result = result.slice(-filter.limit);
    }

    return result;
  }
}
