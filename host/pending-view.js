/**
 * Pending view-state handoff across an app restart.
 *
 * The workspace view store is hydrated from localStorage while the page boots,
 * before the client plugin runs. Writing the merged view from the dying page
 * can lose the race against the store's own stale write or the process exit.
 * Instead, the host injects a tiny script into the next index.html before any
 * boot script runs; it writes the merged values while the store is still
 * untouched.
 */
import fs from 'node:fs';
import path from 'node:path';

const FILE = 'pending-view.json';

function pendingFile(paths) {
  return path.join(paths.base, FILE);
}

/** Remember the merged view for the next page boot (same machine only). */
export function writePendingView(paths, view) {
  if (view === null || typeof view !== 'object') return false;
  try {
    fs.mkdirSync(paths.base, { recursive: true });
    fs.writeFileSync(pendingFile(paths), JSON.stringify({ version: 1, view }), 'utf8');
    return true;
  } catch {
    return false;
  }
}

/** Build the early boot script; applied once and only to this origin. */
function bootScript(view) {
  const payload = JSON.stringify(view).replace(/</gu, '\\u003c');
  return `<script>(function(){try{var n=${payload};var k='dsh.workspace.view.v5';var s=localStorage.getItem(k);var d=s?JSON.parse(s):{};if(!d||typeof d!=='object')return;var c=d.state&&typeof d.state==='object'?d.state:(d.data&&typeof d.data==='object'?d.data:d);if(!c||typeof c!=='object')return;var ch=false;var ks=['groupBy','orderBy','archivedFilter'];for(var i=0;i<ks.length;i++){var q=ks[i];if(typeof n[q]==='string'&&c[q]!==n[q]){c[q]=n[q];ch=true;}}if(n.groupExpansion&&typeof n.groupExpansion==='object'){if(!c.groupExpansion||typeof c.groupExpansion!=='object')c.groupExpansion={};for(var g in n.groupExpansion){if(Object.prototype.hasOwnProperty.call(n.groupExpansion,g)&&typeof n.groupExpansion[g]==='boolean'&&c.groupExpansion[g]!==n.groupExpansion[g]){c.groupExpansion[g]=n.groupExpansion[g];ch=true;}}}if(ch)localStorage.setItem(k,JSON.stringify(d));}catch(e){}})();</script>`;
}

/** Read and remove the pending view, returning the merged view object or null. */
export function consumePendingView(paths) {
  let raw;
  try {
    raw = fs.readFileSync(pendingFile(paths), 'utf8');
  } catch {
    return null;
  }
  try {
    fs.rmSync(pendingFile(paths), { force: true });
  } catch {
    // A second boot may re-apply once; the values are identical.
  }
  try {
    const view = JSON.parse(raw)?.view;
    return view !== null && typeof view === 'object' ? view : null;
  } catch {
    return null;
  }
}

/** Read and remove the pending view, returning the injection script (or ''). */
export function consumePendingViewScript(paths) {
  const view = consumePendingView(paths);
  return view === null ? '' : bootScript(view);
}

/** Insert the pending view script as the first thing in <head>. */
export function injectPendingView(html, paths) {
  const script = consumePendingViewScript(paths);
  if (script === '') return html;
  if (/<head[^>]*>/iu.test(html)) return html.replace(/<head[^>]*>/iu, (match) => `${match}\n${script}`);
  return `${script}\n${html}`;
}
