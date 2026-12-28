/**
 * `storages/workspace.json` merge for the pure-JS engine.
 *
 * Rules, matching `Merge-WorkspaceJson` in the PowerShell engine:
 *   - entries join by (localized) path, not by uuid;
 *   - the newer `updatedAt` is the base record, older unknowns fill the gaps;
 *   - `sessionIds` is a union, `createdAt` the earliest, tombstoned ids dropped;
 *   - the share gets every group, this machine only groups whose folder exists;
 *   - `global` keeps the union of archived/pinned, unknown fields preserved.
 */
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { WORKSPACE_LEDGER, readJson as readLedgerJson, readLedger, writeJsonAtomic, writeLedger } from './ledger.js';

async function readJson(file) {
  try {
    const text = await fsp.readFile(file, 'utf8');
    return { doc: JSON.parse(text), valid: true };
  } catch (error) {
    return { doc: null, valid: error?.code === 'ENOENT' };
  }
}

function entriesOf(doc, source) {
  const table = doc?.tables?.workspaces;
  if (table === null || typeof table !== 'object') return [];
  return Object.entries(table).map(([uuid, value]) => ({
    uuid,
    path: typeof value?.path === 'string' ? value.path : '',
    title: typeof value?.title === 'string' ? value.title : '',
    sessionIds: Array.isArray(value?.sessionIds) ? value.sessionIds.filter(Boolean) : [],
    createdAt: typeof value?.createdAt === 'string' ? value.createdAt : '',
    updatedAt: typeof value?.updatedAt === 'string' ? value.updatedAt : '',
    source,
    raw: value,
  }));
}

function timeOf(value) {
  const parsed = Date.parse(value ?? '');
  return Number.isFinite(parsed) ? parsed : 0;
}

function unionInto(target, values) {
  for (const value of values) {
    if (value !== undefined && value !== null && !target.includes(value)) target.push(value);
  }
  return target;
}

/**
 * Merge both documents.
 * @param options - `resolvePath` localizes a remote path, `isDirectory` decides
 *   whether the group is registered locally, `tombstones` is a Set of session ids.
 */
export async function mergeWorkspaceDocuments(localDoc, sharedDoc, options = {}) {
  const {
    resolvePath = (value) => value,
    isDirectory = () => false,
    tombstones = new Set(),
    orderFrom = 'local',
    stateDir = null,
    machineId = null,
    apply = true,
    sessionCwd = null,
  } = options;

  // Workspace deletions used to be silent: the other machine's document still
  // listed the path, so the union added it back. A ledger plus a per-machine
  // snapshot fixes that, and a workspace that reappears counts as restored.
  const localEntries = entriesOf(localDoc, 'local');
  let workspaceLedger = { version: 1, deleted: {} };
  let snapshot = { paths: {} };
  if (stateDir !== null && machineId !== null) {
    workspaceLedger = await readLedger(stateDir, WORKSPACE_LEDGER);
    snapshot = (await readLedgerJson(path.join(stateDir, `workspace-${machineId}.json`), undefined)) ?? { paths: {} };
    const localByPath = new Map(localEntries.map((entry) => [entry.path, entry]));
    const now = new Date().toISOString();
    for (const [entryPath, info] of Object.entries(snapshot.paths ?? {})) {
      if (entryPath === '') continue;
      if (localByPath.has(entryPath)) continue;
      const uuid = typeof info?.uuid === 'string' && info.uuid !== '' ? info.uuid : entryPath;
      if (workspaceLedger.deleted[uuid] !== undefined) continue;
      workspaceLedger.deleted[uuid] = { at: now, path: entryPath, title: info?.title ?? '', source: 'local' };
    }
    const localByUuid = new Map(localEntries.map((entry) => [entry.uuid, entry]));
    for (const [uuid, record] of Object.entries(workspaceLedger.deleted)) {
      const entry = localByUuid.get(uuid) ?? localByPath.get(record.path ?? '');
      if (entry === undefined) continue;
      if (timeOf(entry.updatedAt) > timeOf(record.at) + 1) delete workspaceLedger.deleted[uuid];
    }
  }

  const deletedPaths = new Set(Object.values(workspaceLedger.deleted).map((record) => record.path).filter(Boolean));
  const deletedUuids = new Set(Object.keys(workspaceLedger.deleted));

  const merged = new Map();
  for (const entry of [...localEntries, ...entriesOf(sharedDoc, 'shared')]) {
    if (deletedUuids.has(entry.uuid) || (entry.path !== '' && deletedPaths.has(entry.path))) continue;
    // The resolver is allowed to be async (the JS engine localizes remote
    // paths through `fs.realpath`). Awaiting it is mandatory: a Promise stored
    // in `path` serializes to `{}`, which the host's workspace schema rejects
    // and then refuses to activate the whole registry.
    const key = await resolvePath(entry.path);
    if (typeof key !== 'string' || key === '') continue;
    const current = merged.get(key);
    if (current === undefined) {
      merged.set(key, { ...entry, path: key, others: [] });
      continue;
    }
    const newer = timeOf(entry.updatedAt) > timeOf(current.updatedAt);
    if (newer) {
      if (current.raw !== undefined) current.others.push(current.raw);
      current.uuid = entry.uuid;
      current.title = entry.title;
      current.updatedAt = entry.updatedAt;
      current.raw = entry.raw;
    } else if (entry.raw !== undefined) {
      current.others.push(entry.raw);
    }
    unionInto(current.sessionIds, entry.sessionIds);
    if (timeOf(entry.createdAt) < timeOf(current.createdAt)) current.createdAt = entry.createdAt;
  }

  const shared = {};
  const local = {};
  const missing = [];
  for (const entry of merged.values()) {
    const ids = entry.sessionIds.filter((id) => !tombstones.has(id));
    const record = { ...(entry.raw ?? {}) };
    for (const other of entry.others) {
      for (const [field, value] of Object.entries(other ?? {})) {
        if (!(field in record)) record[field] = value;
      }
    }
    record.path = entry.path;
    // Never let a non-string path reach the document: the host validates every
    // record with `path: z.string()` at startup, and a single bad value kills
    // the whole workspace registry service.
    if (typeof record.path !== 'string' || record.path === '') continue;
    record.title = entry.title;
    record.sessionIds = ids;
    if (entry.createdAt !== '') record.createdAt = entry.createdAt;
    if (entry.updatedAt !== '') record.updatedAt = entry.updatedAt;
    shared[entry.uuid] = record;
    if (await isDirectory(entry.path)) local[entry.uuid] = record;
    else missing.push({ title: entry.title, path: entry.path });
  }

  // A session belongs to one workspace only. Older merges unioned membership, so a
  // moved session stayed listed under its previous workspace; resolve the real one
  // from the session header and drop the rest.
  if (typeof sessionCwd === 'function') {
    const owners = new Map();
    for (const [uuid, record] of Object.entries(shared)) {
      for (const id of record.sessionIds) {
        const list = owners.get(id) ?? [];
        list.push(uuid);
        owners.set(id, list);
      }
    }
    for (const [id, uuids] of owners) {
      if (uuids.length < 2) continue;
      let cwd = null;
      try {
        cwd = await sessionCwd(id);
      } catch {
        cwd = null;
      }
      const normalized = typeof cwd === 'string' && cwd !== '' ? await resolvePath(cwd) : null;
      const keep = normalized === null
        ? uuids[0]
        : (uuids.find((uuid) => shared[uuid]?.path === normalized) ?? uuids[0]);
      for (const uuid of uuids) {
        if (uuid === keep) continue;
        shared[uuid].sessionIds = shared[uuid].sessionIds.filter((value) => value !== id);
      }
    }
  }

  const archived = [];
  const pinned = [];
  let initialized = false;
  const extraGlobal = {};
  for (const doc of [localDoc, sharedDoc]) {
    const global = doc?.global;
    if (global === null || typeof global !== 'object') continue;
    if (global.initialized === true) initialized = true;
    unionInto(archived, (Array.isArray(global.archivedSessionIds) ? global.archivedSessionIds : []).filter((id) => id && !tombstones.has(id)));
    unionInto(pinned, (Array.isArray(global.pinnedSessionIds) ? global.pinnedSessionIds : []).filter((id) => id && !tombstones.has(id)));
    for (const [field, value] of Object.entries(global)) {
      if (['initialized', 'workspaceIds', 'archivedSessionIds', 'pinnedSessionIds'].includes(field)) continue;
      if (!(field in extraGlobal)) extraGlobal[field] = value;
    }
  }

  // The document schema version must never go backwards: a newer app would
  // otherwise re-run its migration against data it already migrated.
  let unitName = 'workspace';
  let unitVersion = 2;
  for (const doc of [localDoc, sharedDoc]) {
    if (doc?.unit === null || typeof doc?.unit !== 'object') continue;
    if (typeof doc.unit.name === 'string' && doc.unit.name !== '') unitName = doc.unit.name;
    if (Number(doc.unit.version) > unitVersion) unitVersion = Number(doc.unit.version);
  }

  // The grid order is the one field the merge cannot union: pick the side that
  // was written last, so reordering on one machine reaches the other. Callers
  // pass \`orderFrom\` after comparing file stamps.
  const preferredOrder = (() => {
    const fromLocal = Array.isArray(localDoc?.global?.workspaceIds) ? localDoc.global.workspaceIds : [];
    const fromShared = Array.isArray(sharedDoc?.global?.workspaceIds) ? sharedDoc.global.workspaceIds : [];
    const primary = orderFrom === 'shared' ? fromShared : fromLocal;
    const fallback = orderFrom === 'shared' ? fromLocal : fromShared;
    return primary.length > 0 ? primary : fallback;
  })();
  const orderOf = (workspaces) => {
    const present = Object.keys(workspaces);
    const ordered = preferredOrder.filter((id) => present.includes(id));
    for (const id of present) if (!ordered.includes(id)) ordered.push(id);
    return ordered;
  };

  const build = (workspaces) => {
    const doc = JSON.parse(JSON.stringify(localDoc ?? sharedDoc ?? {}));
    doc.unit = { name: unitName, version: unitVersion };
    doc.tables = doc.tables ?? {};
    doc.tables.workspaces = workspaces;
    doc.global = { ...(doc.global ?? {}), ...extraGlobal, initialized, workspaceIds: orderOf(workspaces), archivedSessionIds: archived, pinnedSessionIds: pinned };
    return doc;
  };

  if (apply && stateDir !== null && machineId !== null) {
    const pathsNow = {};
    for (const entry of entriesOf(localDoc, 'local')) {
      if (entry.path !== '') pathsNow[entry.path] = { uuid: entry.uuid, title: entry.title };
    }
    // Re-read the local document after the merge so a restored group is recorded.
    for (const value of Object.values(local)) {
      if (typeof value?.path === 'string' && value.path !== '') {
        pathsNow[value.path] = { uuid: pathsNow[value.path]?.uuid ?? '', title: value.title ?? '' };
      }
    }
    await writeJsonAtomic(path.join(stateDir, `workspace-${machineId}.json`), { version: 1, machine: machineId, paths: pathsNow, updatedAt: new Date().toISOString() });
    await writeLedger(stateDir, WORKSPACE_LEDGER, workspaceLedger);
  }

  return { shared: build(shared), local: build(local), missing, unitVersion, deleted: deletedUuids.size };
}

/**
 * DSH 0.4 moved each workspace directory into an `environments` table.
 *
 * Legacy 0.3 -> 0.4 compatibility (keep until the plugin drops 0.3 support at
 * DSH 0.5): detect the v3 structure, convert v2 documents, and restore a broken
 * v3 document from the machine ledgers and the session logs.
 */
export function workspaceSchemaIsV3(runtimeVersion) {
  const match = /^v?(\d+)\.(\d+)/u.exec(String(runtimeVersion ?? ''));
  if (match === null) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 0 || minor >= 4;
}

function mainPathOf(doc, record) {
  const env = doc?.tables?.environments?.[record?.defaultEnvironmentId];
  const first = Array.isArray(env?.resources) ? env.resources[0] : undefined;
  if (first !== undefined && first !== null && first.kind === 'dir' && typeof first.path === 'string') return first.path;
  return typeof record?.path === 'string' ? record.path : '';
}

function v3EntriesOf(doc, source) {
  const table = doc?.tables?.workspaces;
  if (table === null || typeof table !== 'object') return [];
  return Object.entries(table)
    .filter(([, value]) => value !== null && typeof value === 'object')
    .map(([uuid, value]) => {
      const envId = typeof value.defaultEnvironmentId === 'string' ? value.defaultEnvironmentId : '';
      const env = envId !== '' ? doc?.tables?.environments?.[envId] : undefined;
      const resources = Array.isArray(env?.resources)
        ? env.resources.filter((item) => item?.kind === 'dir' && typeof item?.path === 'string' && item.path !== '').map((item) => ({ kind: 'dir', path: item.path }))
        : [];
      return {
        uuid,
        path: mainPathOf(doc, value),
        title: typeof value.title === 'string' ? value.title : '',
        sessionIds: Array.isArray(value.sessionIds) ? value.sessionIds.filter(Boolean) : [],
        createdAt: typeof value.createdAt === 'string' ? value.createdAt : '',
        updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : '',
        envId,
        resources,
        envCreatedAt: typeof env?.createdAt === 'string' ? env.createdAt : '',
        envUpdatedAt: typeof env?.updatedAt === 'string' ? env.updatedAt : '',
        source,
      };
    });
}

/** Convert a v2 document (or already-v3 document) into a v3 document. */
export function prepareWorkspaceDocV3(doc) {
  if (doc === null || typeof doc !== 'object') return null;
  const now = new Date().toISOString();
  const table = doc.tables?.workspaces;
  const inputEnvironments = doc.tables?.environments !== null && typeof doc.tables?.environments === 'object' ? doc.tables.environments : {};
  const workspaces = {};
  const environments = {};
  if (table !== null && typeof table === 'object') {
    for (const [uuid, value] of Object.entries(table)) {
      if (value === null || typeof value !== 'object') continue;
      let envId = typeof value.defaultEnvironmentId === 'string' ? value.defaultEnvironmentId : '';
      const existing = envId !== '' ? inputEnvironments[envId] : undefined;
      let env = existing;
      if (typeof value.path === 'string' && value.path !== '' && (env === undefined || !Array.isArray(env.resources) || env.resources.length === 0)) {
        envId = randomUUID();
        env = {
          resources: [{ kind: 'dir', path: value.path }],
          createdAt: typeof value.createdAt === 'string' ? value.createdAt : now,
          updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : now,
        };
      }
      if (env === undefined || env === null || !Array.isArray(env.resources) || env.resources.length === 0) continue;
      const resources = env.resources
        .filter((item) => item?.kind === 'dir' && typeof item?.path === 'string' && item.path !== '')
        .map((item) => ({ kind: 'dir', path: item.path }));
      if (resources.length === 0) continue;
      environments[envId] = {
        resources,
        createdAt: typeof env.createdAt === 'string' ? env.createdAt : (typeof value.createdAt === 'string' ? value.createdAt : now),
        updatedAt: typeof env.updatedAt === 'string' ? env.updatedAt : (typeof value.updatedAt === 'string' ? value.updatedAt : now),
      };
      workspaces[uuid] = {
        title: typeof value.title === 'string' ? value.title : '',
        defaultEnvironmentId: envId,
        sessionIds: Array.isArray(value.sessionIds) ? value.sessionIds.filter(Boolean) : [],
        createdAt: typeof value.createdAt === 'string' ? value.createdAt : now,
        updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : now,
      };
    }
  }
  return {
    ...doc,
    unit: { name: 'workspace', version: 3 },
    tables: { ...(doc.tables ?? {}), workspaces, environments },
    global: { ...(doc.global ?? {}), workspaceIds: Array.isArray(doc.global?.workspaceIds) ? doc.global.workspaceIds : [] },
  };
}

/** Project a v3 document back to the 0.3 layout for a non-upgraded main app. */
export function projectWorkspaceDocV2(doc) {
  if (doc === null || typeof doc !== 'object') return null;
  if (Number(doc.unit?.version) === 2) return doc;
  const now = new Date().toISOString();
  const workspaces = {};
  const table = doc.tables?.workspaces;
  if (table !== null && typeof table === 'object') {
    for (const [uuid, value] of Object.entries(table)) {
      if (value === null || typeof value !== 'object') continue;
      const main = mainPathOf(doc, value);
      if (main === '') continue;
      workspaces[uuid] = {
        path: main,
        title: typeof value.title === 'string' ? value.title : '',
        sessionIds: Array.isArray(value.sessionIds) ? value.sessionIds.filter(Boolean) : [],
        createdAt: typeof value.createdAt === 'string' ? value.createdAt : now,
        updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : now,
      };
    }
  }
  const { environments: _environments, ...otherTables } = doc.tables ?? {};
  const global = { ...(doc.global ?? {}), workspaceIds: Array.isArray(doc.global?.workspaceIds) ? doc.global.workspaceIds : [] };
  delete global.defaultWorkspaceId;
  return {
    ...doc,
    unit: { name: 'workspace', version: 2 },
    tables: { ...otherTables, workspaces },
    global,
  };
}

function mergeResources(base, other) {
  const out = base.map((item) => ({ kind: 'dir', path: item.path }));
  for (const item of other) if (!out.some((existing) => existing.path === item.path)) out.push({ kind: 'dir', path: item.path });
  return out;
}

/** Merge two documents using the v3 workspace/environment identity. */
async function mergeWorkspaceDocumentsV3(localRaw, sharedRaw, options = {}) {
  const {
    resolvePath = (value) => value,
    isDirectory = () => false,
    tombstones = new Set(),
    orderFrom = 'local',
    stateDir = null,
    machineId = null,
    apply = true,
  } = options;
  const localDoc = prepareWorkspaceDocV3(localRaw);
  const sharedDoc = prepareWorkspaceDocV3(sharedRaw);
  const localEntries = v3EntriesOf(localDoc, 'local');
  const sharedEntries = v3EntriesOf(sharedDoc, 'shared');

  let workspaceLedger = { version: 1, deleted: {} };
  let snapshot = { paths: {} };
  if (stateDir !== null && machineId !== null) {
    workspaceLedger = await readLedger(stateDir, WORKSPACE_LEDGER);
    snapshot = (await readLedgerJson(path.join(stateDir, `workspace-${machineId}.json`), undefined)) ?? { paths: {} };
    const localByPath = new Map(localEntries.map((entry) => [entry.path, entry]));
    const now = new Date().toISOString();
    for (const [entryPath, info] of Object.entries(snapshot.paths ?? {})) {
      if (entryPath === '') continue;
      if (localByPath.has(entryPath)) continue;
      const uuid = typeof info?.uuid === 'string' && info.uuid !== '' ? info.uuid : entryPath;
      if (workspaceLedger.deleted[uuid] !== undefined) continue;
      workspaceLedger.deleted[uuid] = { at: now, path: entryPath, title: info?.title ?? '', source: 'local' };
    }
    const localByUuid = new Map(localEntries.map((entry) => [entry.uuid, entry]));
    for (const [uuid, record] of Object.entries(workspaceLedger.deleted)) {
      const entry = localByUuid.get(uuid) ?? localByPath.get(record.path ?? '');
      if (entry === undefined) continue;
      if (timeOf(entry.updatedAt) > timeOf(record.at) + 1) delete workspaceLedger.deleted[uuid];
    }
  }
  const deletedPaths = new Set(Object.values(workspaceLedger.deleted).map((record) => record.path).filter(Boolean));
  const deletedUuids = new Set(Object.keys(workspaceLedger.deleted));
  const merged = new Map();

  for (const entry of [...localEntries, ...sharedEntries]) {
    if (deletedUuids.has(entry.uuid) || (entry.path !== '' && deletedPaths.has(entry.path))) continue;
    const key = await resolvePath(entry.path);
    if (typeof key !== 'string' || key === '') continue;
    const resources = [];
    for (const resource of entry.resources) {
      const resourcePath = await resolvePath(resource.path);
      if (typeof resourcePath === 'string' && resourcePath !== '' && !resources.some((item) => item.path === resourcePath)) {
        resources.push({ kind: 'dir', path: resourcePath });
      }
    }
    if (!resources.some((item) => item.path === key)) resources.unshift({ kind: 'dir', path: key });
    const current = merged.get(entry.uuid);
    if (current === undefined) {
      merged.set(entry.uuid, { ...entry, path: key, resources });
      continue;
    }
    const entryNewer = timeOf(entry.updatedAt) > timeOf(current.updatedAt);
    const base = entryNewer ? entry : current;
    const other = entryNewer ? current : entry;
    const sessionIds = [...base.sessionIds];
    unionInto(sessionIds, other.sessionIds);
    const createdAt = timeOf(other.createdAt) > 0 && timeOf(other.createdAt) < timeOf(base.createdAt) ? other.createdAt : base.createdAt;
    merged.set(entry.uuid, {
      ...base,
      path: base.path === '' ? key : base.path,
      resources: mergeResources(base.resources, other.resources),
      sessionIds,
      createdAt,
    });
  }

  const sharedWorkspaces = {};
  const sharedEnvs = {};
  const localWorkspaces = {};
  const localEnvs = {};
  const missing = [];
  const usedEnvIds = new Set();
  const now = new Date().toISOString();
  for (const entry of merged.values()) {
    const ids = entry.sessionIds.filter((id) => !tombstones.has(id));
    let envId = entry.envId;
    if (envId === '' || usedEnvIds.has(envId)) envId = randomUUID();
    usedEnvIds.add(envId);
    const envRecord = {
      resources: entry.resources,
      createdAt: entry.envCreatedAt !== '' ? entry.envCreatedAt : now,
      updatedAt: entry.envUpdatedAt !== '' ? entry.envUpdatedAt : now,
    };
    const workspaceRecord = {
      title: entry.title,
      defaultEnvironmentId: envId,
      sessionIds: ids,
      createdAt: entry.createdAt !== '' ? entry.createdAt : now,
      updatedAt: entry.updatedAt !== '' ? entry.updatedAt : now,
    };
    sharedWorkspaces[entry.uuid] = workspaceRecord;
    sharedEnvs[envId] = envRecord;
    if (await isDirectory(entry.path)) {
      localWorkspaces[entry.uuid] = workspaceRecord;
      localEnvs[envId] = envRecord;
    } else {
      missing.push({ title: entry.title, path: entry.path });
    }
  }

  const archived = [];
  const pinned = [];
  let initialized = false;
  const extraGlobal = {};
  let savedDefault;
  for (const doc of [localDoc, sharedDoc]) {
    const global = doc?.global;
    if (global === null || typeof global !== 'object') continue;
    if (global.initialized === true) initialized = true;
    if (savedDefault === undefined && typeof global.defaultWorkspaceId === 'string' && global.defaultWorkspaceId !== '') savedDefault = global.defaultWorkspaceId;
    unionInto(archived, (Array.isArray(global.archivedSessionIds) ? global.archivedSessionIds : []).filter((id) => id && !tombstones.has(id)));
    unionInto(pinned, (Array.isArray(global.pinnedSessionIds) ? global.pinnedSessionIds : []).filter((id) => id && !tombstones.has(id)));
    for (const [field, value] of Object.entries(global)) {
      if (['initialized', 'workspaceIds', 'archivedSessionIds', 'pinnedSessionIds', 'defaultWorkspaceId'].includes(field)) continue;
      if (!(field in extraGlobal)) extraGlobal[field] = value;
    }
  }

  const fromLocal = Array.isArray(localDoc?.global?.workspaceIds) ? localDoc.global.workspaceIds : [];
  const fromShared = Array.isArray(sharedDoc?.global?.workspaceIds) ? sharedDoc.global.workspaceIds : [];
  const preferredOrder = (orderFrom === 'shared' ? fromShared : fromLocal).length > 0
    ? (orderFrom === 'shared' ? fromShared : fromLocal)
    : (orderFrom === 'shared' ? fromLocal : fromShared);
  const orderOf = (workspaces) => {
    const present = Object.keys(workspaces);
    const ordered = preferredOrder.filter((id) => present.includes(id));
    for (const id of present) if (!ordered.includes(id)) ordered.push(id);
    return ordered;
  };
  const sharedOrder = orderOf(sharedWorkspaces);
  const localOrder = orderOf(localWorkspaces);
  const defaultWorkspaceId = savedDefault !== undefined && sharedOrder.includes(savedDefault)
    ? savedDefault
    : (sharedOrder[0] ?? undefined);
  const build = (workspaces, environments, order, base) => {
    const doc = JSON.parse(JSON.stringify(base ?? {}));
    doc.unit = { name: 'workspace', version: 3 };
    doc.tables = { ...(doc.tables ?? {}), workspaces, environments };
    doc.global = {
      ...(doc.global ?? {}),
      ...extraGlobal,
      initialized,
      workspaceIds: order,
      archivedSessionIds: archived,
      pinnedSessionIds: pinned,
      ...(defaultWorkspaceId === undefined ? {} : { defaultWorkspaceId }),
    };
    return doc;
  };

  if (apply && stateDir !== null && machineId !== null) {
    const pathsNow = {};
    const idsNow = {};
    for (const entry of localEntries) {
      if (entry.path !== '') pathsNow[entry.path] = { uuid: entry.uuid, title: entry.title };
      idsNow[entry.uuid] = entry.title;
    }
    for (const value of Object.values(localWorkspaces)) {
      const env = localEnvs[value.defaultEnvironmentId];
      const main = env?.resources?.[0]?.path;
      if (typeof main === 'string' && main !== '') pathsNow[main] = { uuid: Object.keys(localWorkspaces).find((key) => localWorkspaces[key] === value), title: value.title };
    }
    await writeJsonAtomic(path.join(stateDir, `workspace-${machineId}.json`), {
      version: 1,
      machine: machineId,
      paths: pathsNow,
      ids: idsNow,
      updatedAt: new Date().toISOString(),
    });
    await writeLedger(stateDir, WORKSPACE_LEDGER, workspaceLedger);
  }

  return {
    shared: build(sharedWorkspaces, sharedEnvs, sharedOrder, sharedDoc ?? localDoc),
    local: build(localWorkspaces, localEnvs, localOrder, localDoc ?? sharedDoc),
    missing,
    unitVersion: 3,
    deleted: deletedUuids.size,
  };
}

/**
 * Rebuild an empty v3 workspace document from the per-machine snapshots, the
 * deletion ledger, and the headers of the sessions that still exist locally.
 */
async function recoverBrokenWorkspaceV3(deps) {
  const { stateDir, machineId, sessionCwds, resolvePath, isDirectory, baseDoc } = deps;
  if (stateDir === null || stateDir === undefined) return null;
  const candidates = new Map();
  const addCandidate = async (uuid, title, entryPath) => {
    if (typeof uuid !== 'string' || uuid === '' || typeof entryPath !== 'string' || entryPath === '') return;
    const resolved = await resolvePath(entryPath);
    if (typeof resolved !== 'string' || resolved === '') return;
    if(!candidates.has(uuid)) candidates.set(uuid, { uuid, title: typeof title === 'string' && title !== '' ? title : path.basename(resolved), path: resolved });
  };
  try {
    for (const name of await fsp.readdir(stateDir)) {
      if (!/^workspace-.+\.json$/u.test(name) || name === `workspace-${machineId}.json`) continue;
      const doc = await readJson(path.join(stateDir, name));
      const paths = doc?.doc?.paths;
      if (paths === null || typeof paths !== 'object') continue;
      for (const [entryPath, info] of Object.entries(paths)) await addCandidate(info?.uuid, info?.title, entryPath);
    }
  } catch {
    // Missing snapshots leave the session headers as the recovery source.
  }
  try {
    const ledger = await readLedger(stateDir, WORKSPACE_LEDGER);
    for (const [uuid, record] of Object.entries(ledger.deleted ?? {})) await addCandidate(uuid, record?.title, record?.path);
  } catch {
    // The ledger is optional for recovery.
  }
  const cwdSessions = new Map();
  let cwds = new Map();
  if (typeof sessionCwds === 'function') {
    try {
      cwds = await sessionCwds();
    } catch {
      cwds = new Map();
    }
  }
  for (const [id, cwd] of cwds) {
    if (typeof cwd !== 'string' || cwd === '') continue;
    const resolved = await resolvePath(cwd);
    if (typeof resolved !== 'string' || resolved === '') continue;
    const key = resolved.toLowerCase();
    const group = cwdSessions.get(key) ?? { path: resolved, ids: [] };
    if (!group.ids.includes(id)) group.ids.push(id);
    cwdSessions.set(key, group);
  }
  for (const [resolvedKey, group] of cwdSessions) {
    const known = [...candidates.values()].some((entry) => entry.path.toLowerCase() === resolvedKey);
    if (known) continue;
    await addCandidate(randomUUID(), path.basename(group.path), group.path);
  }
  const kept = [];
  for (const candidate of candidates.values()) {
    if (await isDirectory(candidate.path) || cwdSessions.has(candidate.path.toLowerCase())) kept.push(candidate);
  }
  if (kept.length === 0) return null;
  let orderIds = [];
  try {
    for (const name of await fsp.readdir(stateDir)) {
      if (!/^workspace-order-.+\.json$/u.test(name)) continue;
      const doc = await readJson(path.join(stateDir, name));
      const ids = Array.isArray(doc?.doc?.ids) ? doc.doc.ids : [];
      if (ids.length > orderIds.length) orderIds = ids;
    }
  } catch {
    // Keep candidate order.
  }
  const present = new Set(kept.map((item) => item.uuid));
  const ordered = orderIds.filter((id) => present.has(id));
  for (const item of kept) if (!ordered.includes(item.uuid)) ordered.push(item.uuid);
  const now = new Date().toISOString();
  const workspaces = {};
  const environments = {};
  for (const uuid of ordered) {
    const item = kept.find((entry) => entry.uuid === uuid);
    if (item === undefined) continue;
    const envId = randomUUID();
    environments[envId] = { resources: [{ kind: 'dir', path: item.path }], createdAt: now, updatedAt: now };
    const sessionIds = [...(cwdSessions.get(item.path.toLowerCase())?.ids ?? [])];
    workspaces[uuid] = { title: item.title, defaultEnvironmentId: envId, sessionIds, createdAt: now, updatedAt: now };
  }
  const base = baseDoc !== null && typeof baseDoc === 'object' ? baseDoc : {};
  return {
    doc: {
      ...base,
      unit: { name: 'workspace', version: 3 },
      tables: { ...(base.tables ?? {}), workspaces, environments },
      global: {
        ...(base.global ?? {}),
        initialized: true,
        workspaceIds: ordered,
        archivedSessionIds: Array.isArray(base.global?.archivedSessionIds) ? base.global.archivedSessionIds : [],
        pinnedSessionIds: Array.isArray(base.global?.pinnedSessionIds) ? base.global.pinnedSessionIds : [],
        ...(ordered.length > 0 ? { defaultWorkspaceId: base.global?.defaultWorkspaceId !== undefined && ordered.includes(base.global.defaultWorkspaceId) ? base.global.defaultWorkspaceId : ordered[0] } : {}),
      },
    },
    recovered: ordered.length,
  };
}

/** Read both files, merge, and return the two documents plus the missing folders. */
export async function mergeWorkspaceFiles(deps) {
  const { localFile, sharedFile, ...rest } = deps;
  // Last writer wins for the grid order; a second of slack absorbs copy skew.
  const stampOf = async (file) => {
    try {
      return (await fsp.stat(file)).mtimeMs;
    } catch {
      return -1;
    }
  };
  const [localStamp, sharedStamp] = await Promise.all([stampOf(localFile), stampOf(sharedFile)]);
  let orderFrom = sharedStamp > localStamp + 1000 ? 'shared' : 'local';
  const localRead = await readJson(localFile);
  const sharedRead = await readJson(sharedFile);
  const idsOf = (doc) => (Array.isArray(doc?.global?.workspaceIds) ? doc.global.workspaceIds : []);
  const sameOrder = (a, b) => a.length === b.length && a.every((value, index) => value === b[index]);
  const localOrderBefore = idsOf(localRead.doc);

  // File stamps alone cannot tell "this side reordered" from "this side merely
  // wrote a session row". Remember the order this machine applied last run: only
  // the side that actually changed it gets to decide.
  const orderState = rest.stateDir !== null && rest.stateDir !== undefined && rest.machineId
    ? path.join(rest.stateDir, `workspace-order-${rest.machineId}.json`)
    : null;
  if (orderState !== null) {
    const previous = (await readJson(orderState)).doc;
    const lastIds = Array.isArray(previous?.ids) ? previous.ids : null;
    if (lastIds !== null && lastIds.length > 0) {
      const localChanged = !sameOrder(idsOf(localRead.doc), lastIds);
      const sharedChanged = !sameOrder(idsOf(sharedRead.doc), lastIds);
      if (sharedChanged && !localChanged) orderFrom = 'shared';
      else if (localChanged && !sharedChanged) orderFrom = 'local';
    }
  }
  if (!localRead.valid || !sharedRead.valid) {
    return { skipped: 'workspace.json 无效或正在写入，本次不合并', missing: [] };
  }
  if (localRead.doc === null && sharedRead.doc === null) return { skipped: '两侧都没有 workspace.json', missing: [] };
  const runtimeV3 = workspaceSchemaIsV3(rest.runtimeVersion);
  const localVersion = Number(localRead.doc?.unit?.version) || 0;
  const sharedVersion = Number(sharedRead.doc?.unit?.version) || 0;
  const useV3 = runtimeV3 === true || (runtimeV3 === null && (localVersion >= 3 || sharedVersion >= 3));
  let merged;
  let repaired = 0;
  let converted = 0;
  if (useV3) {
    let localDoc = localRead.doc;
    const broken = localDoc !== null
      && localDoc.global?.initialized === true
      && Number(localDoc.unit?.version) === 3
      && Object.keys(localDoc.tables?.workspaces ?? {}).length === 0;
    if (broken && typeof rest.sessionCwds === 'function') {
      try {
        const recovered = await recoverBrokenWorkspaceV3({
          stateDir: rest.stateDir,
          machineId: rest.machineId,
          sessionCwds: rest.sessionCwds,
          resolvePath: rest.resolvePath,
          isDirectory: rest.isDirectory,
          baseDoc: localDoc,
        });
        if (recovered !== null) {
          localDoc = recovered.doc;
          repaired = recovered.recovered;
        }
      } catch {
        // Leave the broken document untouched when recovery cannot read its sources.
      }
    }
    if (localDoc !== null && Number(localDoc.unit?.version) < 3) converted = 1;
    merged = await mergeWorkspaceDocumentsV3(localDoc, sharedRead.doc, { ...rest, orderFrom });
  } else {
    const localDoc = localRead.doc !== null && Number(localRead.doc?.unit?.version) >= 3
      ? projectWorkspaceDocV2(localRead.doc)
      : localRead.doc;
    const sharedDoc = sharedRead.doc !== null && Number(sharedRead.doc?.unit?.version) >= 3
      ? projectWorkspaceDocV2(sharedRead.doc)
      : sharedRead.doc;
    merged = await mergeWorkspaceDocuments(localDoc, sharedDoc, { ...rest, orderFrom });
  }
  const orderChanged = merged?.local !== undefined && !sameOrder(localOrderBefore, idsOf(merged.local));
  if (orderState !== null && merged?.local !== undefined) {
    const ids = Array.isArray(merged.local?.global?.workspaceIds) ? merged.local.global.workspaceIds : [];
    await writeJsonAtomic(orderState, { version: 1, ids, updatedAt: new Date().toISOString() }).catch(() => {});
  }
  return { ...merged, orderChanged, repaired, converted };
}
