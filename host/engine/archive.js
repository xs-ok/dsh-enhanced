/**
 * Archive / unarchive event propagation.
 *
 * `workspace.json` only carries the current archived set, so "unarchive" cannot
 * travel: the other machine still holds the old archive list and would keep the
 * session archived forever. Two small documents fix that:
 *
 *   archive-events.json        session id -> { state: 'archived'|'active', at, by }
 *   archive-<machine>.json     the archived set this machine had after its last run
 *
 * A run diffs its own set against its snapshot to emit events, merges the event
 * table (newest `at` wins), then applies it: a session whose latest event is
 * `active` is dropped from the archived list even if another document lists it.
 */
import { promises as fsp } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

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

/** Read the shared event table. */
export async function readArchiveEvents(stateDir) {
  const doc = await readJson(path.join(stateDir, 'archive-events.json'), { version: 1, events: {} });
  const events = doc?.events;
  return events !== null && typeof events === 'object' ? { ...events } : {};
}

/** Persist the event table, sorted for a stable diff. */
export async function writeArchiveEvents(stateDir, events) {
  const rows = {};
  for (const id of Object.keys(events).sort()) {
    rows[id] = { state: events[id].state, at: events[id].at, by: events[id].by };
  }
  await writeJson(path.join(stateDir, 'archive-events.json'), {
    version: 1,
    note: '归档/取消归档事件表：同步脚本据此让取消归档也能跨机生效，请勿手改',
    events: rows,
  });
}

/** The archived set this machine had after its last run. */
export async function readArchiveSnapshot(stateDir, machineId) {
  const doc = await readJson(path.join(stateDir, `archive-${machineId}.json`), { ids: [] });
  return new Set(Array.isArray(doc?.ids) ? doc.ids : []);
}

export async function writeArchiveSnapshot(stateDir, machineId, ids) {
  await writeJson(path.join(stateDir, `archive-${machineId}.json`), {
    version: 1,
    machine: machineId,
    updatedAt: new Date().toISOString(),
    ids: [...ids].sort(),
  });
}

/** Events for the ids that entered or left the archived set since the snapshot. */
export function diffArchiveEvents(localArchived, previousArchived, machineId, at = new Date().toISOString()) {
  const current = localArchived instanceof Set ? localArchived : new Set(localArchived);
  const events = {};
  for (const id of current) {
    if (!previousArchived.has(id)) events[id] = { state: 'archived', at, by: machineId };
  }
  for (const id of previousArchived) {
    if (!localArchived.has(id)) events[id] = { state: 'active', at, by: machineId };
  }
  return events;
}

/** Merge incoming events; the newest `at` wins per session. */
export function mergeArchiveEvents(existing, incoming) {
  const merged = { ...existing };
  for (const [id, event] of Object.entries(incoming)) {
    const current = merged[id];
    if (current === undefined || String(event.at) > String(current.at)) merged[id] = event;
  }
  return merged;
}

/** Snapshot of every machine's last recorded archived set, for the pruner. */
export async function readAllArchiveSnapshots(stateDir) {
  const snapshots = [];
  let names = [];
  try {
    names = await fsp.readdir(stateDir);
  } catch {
    return snapshots;
  }
  for (const name of names) {
    if (!/^archive-.+\.json$/u.test(name)) continue;
    if (name === 'archive-events.json') continue;
    const doc = await readJson(path.join(stateDir, name), { ids: [] });
    if (Array.isArray(doc?.ids)) snapshots.push(new Set(doc.ids));
  }
  return snapshots;
}

/**
 * Keep only events that still matter.
 *
 * An event must survive until **every** machine has observed it: a machine that
 * has not synced yet still holds the old set, and its next merge would undo the
 * change if the intent were already gone. Snapshots are exactly that record —
 * dropping an `active` event early is what let an unarchived session reappear.
 *
 * A grace window keeps recent intent even when snapshots look converged, so a
 * machine that has never synced (no snapshot yet) still receives it.
 */
export function pruneArchiveEvents(events, keepIds, options = {}) {
  const snapshots = Array.isArray(options.snapshots) ? options.snapshots : [];
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const graceMs = Math.max(0, Number(options.graceDays ?? 30)) * 24 * 60 * 60 * 1000;
  const kept = {};
  let removed = 0;
  for (const [id, event] of Object.entries(events)) {
    const at = Date.parse(event?.at ?? '');
    const fresh = !Number.isFinite(at) || now - at < graceMs;
    // With no snapshots at all we cannot prove every machine has seen it, so the
    // event stays; otherwise old intents would vanish before a new machine synced.
    const unknownMachines = snapshots.length === 0;
    let keep;
    if (event?.state === 'archived') {
      const learned = !unknownMachines && snapshots.every((snapshot) => snapshot.has(id));
      keep = fresh || !learned;
    } else {
      const stillHeld = unknownMachines || keepIds.has(id) || snapshots.some((snapshot) => snapshot.has(id));
      keep = fresh || stillHeld;
    }
    if (keep) kept[id] = event;
    else removed += 1;
  }
  return { events: kept, removed };
}

/**
 * Apply the merged event table to this machine's archived set.
 *
 * An `active` event releases a local entry; an `archived` event from another
 * machine adds one, so archiving propagates in both directions.
 */
export function applyArchiveEvents(archived, events) {
  const own = archived instanceof Set ? archived : new Set(archived ?? []);
  const kept = new Set();
  const released = [];
  const added = [];
  for (const id of own) {
    const event = events[id];
    if (event !== undefined && event.state === 'active') released.push(id);
    else kept.add(id);
  }
  for (const [id, event] of Object.entries(events)) {
    if (event?.state !== 'archived') continue;
    if (own.has(id)) continue;
    if (kept.has(id)) continue;
    kept.add(id);
    added.push(id);
  }
  return { kept: [...kept], released, added };
}

/**
 * Fold the archive result into both workspace documents.
 *
 * Exported so the whole rule can be exercised without a running Harness: this is
 * where "archived elsewhere" and "unarchived here" are decided.
 *
 * @returns the ids that were released and how many entries the local document
 *   gained or lost compared with `archivedBefore`.
 */
export function mergeArchivedIntoDocuments(deps) {
  const { localDoc, sharedDoc, archivedBefore, archive, events } = deps;
  const released = new Set(archive?.released ?? []);
  // An active event must also release ids this machine no longer lists: the local
  // document dropped them when the reader unarchived, and without this the union
  // below would add them straight back from the shared document.
  for (const [id, event] of Object.entries(events ?? {})) {
    if (event?.state === 'active') released.add(id);
  }
  const effective = Array.isArray(archive?.archived) ? archive.archived : [];
  for (const doc of [localDoc, sharedDoc]) {
    if (doc === null || doc === undefined) continue;
    doc.global = doc.global ?? {};
    const own = Array.isArray(doc.global.archivedSessionIds) ? doc.global.archivedSessionIds : [];
    const merged = new Set([...own, ...effective].filter((id) => id && !released.has(id)));
    doc.global.archivedSessionIds = [...merged].sort();
  }
  const finalLocal = new Set(localDoc?.global?.archivedSessionIds ?? []);
  let changed = 0;
  for (const id of finalLocal) if (!archivedBefore.has(id)) changed += 1;
  for (const id of archivedBefore) if (!finalLocal.has(id)) changed += 1;
  return { changed, released, finalLocal };
}

/**
 * Run the archive half of a sync.
 * @returns the effective archived list plus what changed.
 */
export async function syncArchiveState(deps) {
  const { stateDir, machineId, apply = true } = deps;
  const localArchived = deps.localArchived instanceof Set ? deps.localArchived : new Set(deps.localArchived ?? []);
  const previous = await readArchiveSnapshot(stateDir, machineId);
  const existing = await readArchiveEvents(stateDir);
  const incoming = diffArchiveEvents(localArchived, previous, machineId);
  const merged = mergeArchiveEvents(existing, incoming);
  if (apply && Object.keys(incoming).length > 0) await writeArchiveEvents(stateDir, merged);
  const { kept, released, added } = applyArchiveEvents(localArchived, merged);
  if (apply) await writeArchiveSnapshot(stateDir, machineId, kept);
  // Any difference against the local set came from the share, so it needs a
  // restart to show; a purely local change does not.
  return { archived: kept, released, added, changed: released.length + added.length, emitted: incoming, events: merged };
}
