/**
 * Apply staged configuration left by an earlier sync.
 *
 * Sync stages \`profiles/<p>/cordis.patch.yml\` instead of overwriting a live file.
 * The restart helper normally moves it into place, but a manual close/open never
 * runs that helper, so the same files are applied here at plugin load too.
 *
 * Files are copied with their staged timestamp so the next sync sees matching
 * stamps and stops reporting the pair.
 */
import { promises as fsp } from 'node:fs';
import path from 'node:path';

async function copyWithRetry(source, target) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await fsp.mkdir(path.dirname(target), { recursive: true });
      const temporary = `${target}.${process.pid}.pending.tmp`;
      await fsp.copyFile(source, temporary);
      await fsp.rename(temporary, target);
      const info = await fsp.stat(source);
      await fsp.utimes(target, info.atimeMs / 1000, info.mtimeMs / 1000).catch(() => {});
      await fsp.rm(source, { force: true });
      return true;
    } catch {
      await new Promise((resolve) => { setTimeout(resolve, 200); });
    }
  }
  return false;
}

/** Apply every staged file under \`pending/\`; returns how many were moved. */
export async function applyPendingConfig(dshHome) {
  const pendingRoot = path.join(dshHome, 'dsh-enhanced', 'pending');
  let applied = 0;
  async function walk(dir) {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
        continue;
      }
      const rel = path.relative(pendingRoot, full);
      if (rel.startsWith('..')) continue;
      if (await copyWithRetry(full, path.join(dshHome, rel))) applied += 1;
    }
  }
  try {
    await walk(pendingRoot);
  } catch {
    // A failed apply is retried on the next start.
  }
  return applied;
}
