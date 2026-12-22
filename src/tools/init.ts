import { mkdirSync, writeFileSync, existsSync, lstatSync } from 'node:fs';
import { join, resolve } from 'node:path';
import yaml from 'js-yaml';
import { atomicWrite } from '../utils/atomic-write.js';
import { withVaultLock } from '../utils/vault-lock.js';
import { DEFAULT_SCHEMA, type WikiSchema } from '../config/types.js';
import { singleLineTitle } from '../core/link-resolver.js';
import { localDate } from '../utils/local-date.js';

/** Parameters for initializing a new wiki vault. */
interface InitInput {
  path: string;
  name?: string;
  linkStyle?: 'wikilink' | 'markdown';
}

/** Summary of what the init operation created (or skipped). */
interface InitOutput {
  success: boolean;
  message: string;
  created: string[];
}

/**
 * Scaffolds a new wiki vault: creates directories, writes the schema file,
 * and seeds index.md and log.md. Safe to call on an existing vault -- it
 * will bail out without overwriting if the schema file already exists.
 */
export async function handleInit(input: InitInput, configuredVault?: string): Promise<InitOutput> {
  if (configuredVault !== undefined && resolve(input.path) !== resolve(configuredVault)) {
    throw new Error('Over HTTP, wiki_init can only initialize the configured vault');
  }
  const vaultPath = configuredVault ?? input.path;
  return withVaultLock(vaultPath, async () => {
    const { name, linkStyle } = input;
    const schemaPath = join(vaultPath, '.wiki-schema.yaml');

    // Idempotency guard: never overwrite an existing vault
    if (existsSync(schemaPath)) {
      return {
        success: true,
        message: 'Vault already initialized — skipping without overwrite.',
        created: [],
      };
    }

    const schema: WikiSchema = {
      ...DEFAULT_SCHEMA,
      name: name ?? DEFAULT_SCHEMA.name,
      linkStyle: linkStyle ?? DEFAULT_SCHEMA.linkStyle,
    };

    const created: string[] = [];

    const dirs = [schema.paths.raw, `${schema.paths.raw}/assets`, schema.paths.wiki];

    // HTTP callers must not redirect scaffold writes through existing or dangling links.
    if (configuredVault !== undefined) {
      for (const path of [...dirs, '.wiki-schema.yaml', 'index.md', 'log.md']) {
        if (lstatSync(join(vaultPath, path), { throwIfNoEntry: false })?.isSymbolicLink()) {
          throw new Error(`Cannot initialize through a symlink: ${path}`);
        }
      }
    }

    for (const dir of dirs) {
      const absDir = join(vaultPath, dir);
      if (!existsSync(absDir)) {
        mkdirSync(absDir, { recursive: true });
        created.push(dir + '/');
      }
    }

    // lineWidth: -1 disables line wrapping so paths and values stay on one line
    const yamlContent = yaml.dump(schema, { lineWidth: -1 });
    writeFileSync(schemaPath, yamlContent, 'utf-8');
    created.push('.wiki-schema.yaml');

    const indexPath = join(vaultPath, 'index.md');
    if (!existsSync(indexPath)) {
      await atomicWrite(indexPath, '# Wiki Index\n', { exclusive: true });
      created.push('index.md');
    }

    const logPath = join(vaultPath, 'log.md');
    if (!existsSync(logPath)) {
      const logContent = `# Wiki Log\n\n## [${localDate()}] init | ${singleLineTitle(schema.name)}\nVault initialized.\n`;
      await atomicWrite(logPath, logContent, { exclusive: true });
      created.push('log.md');
    }

    return {
      success: true,
      message: `Vault initialized at ${vaultPath}`,
      created,
    };
  });
}
