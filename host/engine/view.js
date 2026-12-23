/**
 * View-state sync for the workspace grid.
 *
 * These options live in the browser's localStorage, so the host only learns them
 * from the snapshot a client hands over at sync time:
 *   - groupBy / orderBy / archivedFilter: one value each
 *   - groupExpansion: one value per group key
 *
 * Each key is stored with a timestamp, so two machines that changed different
 * groups keep both changes and a later change wins without shipping whole
 * documents back and forth. A per-machine snapshot records the values this
 * machine actually had at its last sync: only a difference against it is a new
 * local change, and a difference against the merged result is a remote change
 * this machine still has to apply.
 */
import { promises as fsp } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

const SHARED_FILE = 'view-state.json';
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

async function readJson(file, fallback) {
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
}

async function writeJson(file, value) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  await fsp.writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  await fsp.rename(temporary, file);
}

/** Flatten the client's view object into comparable scalar keys. */
export function flattenView(view) {
  const flat = {};
  if (view === null || typeof view !== 'object') return flat;
  if (typeof view.groupBy === 'string') flat.groupBy = view.groupBy;
  if (typeof view.orderBy === 'string') flat.orderBy = view.orderBy;
  if (typeof view.archivedFilter === 'string') flat.archivedFilter = view.archivedFilter;
  const expansion = view.groupExpansion;
  if (expansion !== null && typeof expansion === 'object') {
    for (const [key, value] of Object.entries(expansion)) {
      if (typeof value === 'boolean') flat[`expansion:${key}`] = value;
    }
  }
  return flat;
}

/** Rebuild the client's view object from merged entries. */
export function unflattenView(entries) {
  const view = { groupExpansion: {} };
  for (const [key, entry] of Object.entries(entries ?? {})) {
    const value = entry?.value;
    if (key === 'groupBy' || key === 'orderBy' || key === 'archivedFilter') {
      if (typeof value === 'string') view[key] = value;
      continue;
    }
    if (key.startsWith('expansion:') && typeof value === 'boolean') {
      view.groupExpansion[key.slice('expansion:'.length)] = value;
    }
  }
  return view;
}

/** Canonical signature of the merged values, ignoring timestamps. */
function viewSignature(entries) {
  const keys = Object.keys(entries ?? {}).sort();
  return JSON.stringify(keys.map((key) => [key, entries[key]?.value]));
}

/** Whether two flattened maps hold exactly the same keys and values. */
function sameMap(a, b) {
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  for (const key of keys) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

/**
 * Sync the view state for one run.
 * @param deps.stateDir - shared `config/sync-state` directory.
 * @param deps.machineId - this machine's identity.
 * @param deps.view - snapshot handed over by the client, or null when absent.
 * @param deps.apply - false turns the run into a report.
 * @returns the counts plus the merged view the client still has to apply.
 */
export async function syncViewState(deps) {
  const { stateDir, machineId, view, apply = true, now = Date.now() } = deps;
  if (view === null || typeof view !== 'object') {
    return { uploaded: 0, changed: 0, view: null };
  }

  const sharedFile = path.join(stateDir, SHARED_FILE);
  const snapshotFile = path.join(stateDir, `view-${machineId}.json`);
  const sharedDoc = await readJson(sharedFile, { version: 1, entries: {} });
  const shared = sharedDoc?.entries !== null && typeof sharedDoc?.entries === 'object' ? sharedDoc.entries : {};
  const snapshotDoc = await readJson(snapshotFile, null);
  const hasSnapshot = snapshotDoc !== null;
  const snapshot = snapshotDoc?.values !== null && typeof snapshotDoc?.values === 'object' ? snapshotDoc.values : {};
  const local = flattenView(view);
  const merged = { ...shared };
  const at = new Date(now).toISOString();
  let uploaded = 0;

  for (const [key, value] of Object.entries(local)) {
    // The first sync only records a baseline: otherwise a new machine would
    // push its defaults over a value another machine already settled.
    if (!hasSnapshot) continue;
    if (snapshot[key] === value) continue;
    // The local value already equals the shared target, so nothing to send.
    if (merged[key]?.value === value) continue;
    merged[key] = { value, at, by: machineId };
    uploaded += 1;
  }

  // Drop expansion keys no machine lists anymore once they are old.
  for (const [key, entry] of Object.entries(merged)) {
    if (!key.startsWith('expansion:') || local[key] !== undefined) continue;
    const stamp = Date.parse(entry?.at ?? '');
    if (Number.isFinite(stamp) && now - stamp > RETENTION_MS) delete merged[key];
  }

  let changed = 0;
  for (const [key, entry] of Object.entries(merged)) {
    if (local[key] !== entry?.value) changed += 1;
  }

  const mergedSig = viewSignature(merged);
  // The same merged view may already have been handed to this machine, with
  // the client coming back unchanged (for example, because the app restored
  // its own persisted copy). Reporting it again makes the client apply and
  // restart forever, so wait for a local or a merged value to change.
  const localSameAsSnapshot = sameMap(local, snapshot);
  // Version 4 snapshots recorded attempts from the pre-injection write path;
  // they are retried once now that the host and client apply the boot handoff.
  const attempted = snapshotDoc?.version >= 5 ? snapshotDoc?.attempted : null;
  const suppressed = changed > 0 && attempted?.sig === mergedSig && localSameAsSnapshot;
  if (suppressed) changed = 0;

  let nextAttempted;
  if (suppressed) nextAttempted = attempted;
  else if (changed > 0) nextAttempted = { sig: mergedSig, at };
  else nextAttempted = null;

  if (apply) {
    const sharedText = `${JSON.stringify({ version: 1, entries: merged }, null, 2)}\n`;
    const previousText = `${JSON.stringify({ version: 1, entries: shared }, null, 2)}\n`;
    if (sharedText !== previousText) await writeJson(sharedFile, { version: 1, entries: merged });
    // The snapshot is what this machine had, so the next run compares against
    // reality instead of repeatedly treating an unapplied target as a change.
    await writeJson(snapshotFile, { version: 5, values: local, attempted: nextAttempted });
  }

  return { uploaded, changed, view: changed > 0 ? unflattenView(merged) : null };
}
