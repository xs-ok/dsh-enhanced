/**
 * Keep Windows awake while a DSH task is running.
 *
 * The Host is a plain Node process, so it has no Electron powerSaveBlocker.
 * A hidden PowerShell helper owns the Windows thread execution state instead.
 * ES_SYSTEM_REQUIRED keeps the system out of idle sleep/hibernate; the display
 * requirement is intentionally absent, so the screen may still turn off.
 *
 * One helper is spawned while the setting is enabled and at least one Agent is
 * running, and exits as soon as that condition ends. If the Host dies, the
 * helper's stdin closes and it clears the request before exiting.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readSettings } from './trash.js';

const SUPPORTED = process.platform === 'win32';
const HELPER_PATH = fileURLToPath(new URL('./keep-awake.ps1', import.meta.url));
const POWERSHELL_PATH = path.join(
  process.env.SystemRoot || process.env.windir || 'C:\\Windows',
  'System32',
  'WindowsPowerShell',
  'v1.0',
  'powershell.exe',
);
const RETRY_BASE_MS = 3000;
const RETRY_MAX_MS = 30000;
const STOP_GRACE_MS = 1500;

/**
 * Install the task-aware sleep guard.
 * @param ctx - owning Cordis context.
 * @param deps - plugin paths and the optional Agent service.
 * @returns `{ refresh, applySettings, dispose }`.
 */
export function installPowerKeeper(ctx, deps) {
  if (!SUPPORTED) {
    return { refresh() {}, applySettings() {}, dispose() {} };
  }

  const { paths, agents } = deps;
  let disposed = false;
  let desired = false;
  let helper = null;
  let helperReady = false;
  let helperHolding = false;
  let retryTimer = null;
  let retryDelay = RETRY_BASE_MS;
  let evaluateSeq = 0;
  let lastWarning = '';
  let lastWarningAt = 0;

  const warn = (message) => {
    const now = Date.now();
    if (message === lastWarning && now - lastWarningAt < 60_000) return;
    lastWarning = message;
    lastWarningAt = now;
    const line = `dsh-enhanced: ${message}`;
    try {
      if (typeof ctx?.logger?.warn === 'function') ctx.logger.warn(line);
      else console.warn(line);
    } catch {
      // Diagnostics must never interfere with the task.
    }
  };

  const agentsRunning = () => {
    try {
      return (agents?.list?.() ?? []).some((agent) => agent?.status === 'running');
    } catch {
      return false;
    }
  };

  const clearRetry = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const scheduleRetry = () => {
    if (disposed || !desired || retryTimer !== null) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      spawnHelper();
    }, retryDelay);
    retryTimer.unref?.();
    retryDelay = Math.min(retryDelay * 2, RETRY_MAX_MS);
  };

  const send = (child, command) => {
    if (child === null || child !== helper) return false;
    try {
      if (child.stdin.destroyed || child.stdin.writableEnded) return false;
      child.stdin.write(`${command}\n`);
      return true;
    } catch {
      return false;
    }
  };

  const stopHelper = () => {
    const child = helper;
    if (child === null) return;
    helper = null;
    helperReady = false;
    helperHolding = false;
    try {
      if (!child.stdin.destroyed && !child.stdin.writableEnded) {
        child.stdin.write('release\n');
        child.stdin.end();
      }
    } catch {
      // A dead helper has already released its thread execution state.
    }
    const timer = setTimeout(() => {
      try {
        if (child.exitCode === null) child.kill();
      } catch {
        // The helper already exited.
      }
    }, STOP_GRACE_MS);
    timer.unref?.();
  };

  const helperGone = (child) => {
    if (helper !== child) return;
    helper = null;
    helperReady = false;
    helperHolding = false;
    if (!disposed && desired) scheduleRetry();
  };

  const onHelperLine = (line) => {
    if (line === 'ready') {
      helperReady = true;
      retryDelay = RETRY_BASE_MS;
      if (desired && send(helper, 'hold')) helperHolding = true;
      return;
    }
    if (line === 'held') {
      helperHolding = true;
      return;
    }
    if (line === 'released') {
      helperHolding = false;
      return;
    }
    if (line.startsWith('error')) warn(`keep-awake helper: ${line}`);
  };

  const spawnHelper = () => {
    if (disposed || !desired || helper !== null) return;
    clearRetry();
    let child;
    try {
      child = spawn(
        POWERSHELL_PATH,
        [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-WindowStyle',
          'Hidden',
          '-File',
          HELPER_PATH,
        ],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
      );
    } catch (error) {
      warn(`could not start keep-awake helper: ${String(error?.message ?? error)}`);
      scheduleRetry();
      return;
    }
    helper = child;
    helperReady = false;
    helperHolding = false;
    let buffer = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (helper !== child) return;
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line !== '') onHelperLine(line);
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-2000);
    });
    child.stdin.on('error', () => {});
    child.once('error', (error) => {
      if (helper !== child) return;
      warn(`could not start keep-awake helper: ${String(error?.message ?? error)}`);
      helperGone(child);
    });
    child.once('exit', (code, signal) => {
      if (helper !== child) return;
      if (!disposed && desired && code !== 0 && stderr.trim() !== '') {
        const first = stderr.trim().split(/\r?\n/u)[0];
        warn(`keep-awake helper exited (${String(code ?? signal)}): ${first}`);
      }
      helperGone(child);
    });
  };

  const setDesired = (next) => {
    if (disposed) return;
    const target = next === true;
    if (target === desired) {
      if (target && helper === null && retryTimer === null) spawnHelper();
      else if (target && helper !== null && helperReady && !helperHolding) {
        if (send(helper, 'hold')) helperHolding = true;
      }
      return;
    }
    desired = target;
    if (desired) {
      retryDelay = RETRY_BASE_MS;
      spawnHelper();
    } else {
      clearRetry();
      stopHelper();
    }
  };

  async function evaluate() {
    if (disposed) return;
    const seq = ++evaluateSeq;
    let settings;
    try {
      settings = await readSettings(paths);
    } catch {
      return;
    }
    if (disposed || seq !== evaluateSeq) return;
    setDesired(settings.preventSleepEnabled === true && agentsRunning());
  }

  const listen = (name, handler) => {
    try {
      const off = ctx.on(name, handler);
      return typeof off === 'function' ? off : () => {};
    } catch {
      return () => {};
    }
  };
  const onAgentEvent = () => {
    void evaluate();
  };
  const listeners = [
    listen('agent/status', onAgentEvent),
    listen('agent/disposed', onAgentEvent),
  ];

  void evaluate();

  return {
    refresh() {
      void evaluate();
    },
    applySettings(settings) {
      if (disposed || settings === null || typeof settings !== 'object') return;
      // A settings write supersedes an in-flight read of the older document.
      evaluateSeq += 1;
      setDesired(settings.preventSleepEnabled === true && agentsRunning());
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      evaluateSeq += 1;
      clearRetry();
      for (const off of listeners) {
        try {
          off();
        } catch {
          // Listener disposal is best effort.
        }
      }
      listeners.length = 0;
      desired = false;
      stopHelper();
    },
  };
}
