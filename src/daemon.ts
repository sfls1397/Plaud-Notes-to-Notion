import fs from "node:fs";
import { loadConfig, type AppConfig } from "./config.js";
import { relogin, RELLOGIN_NOTION } from "./constants.js";
import { runIngest } from "./ingest.js";
import { createJobLock } from "./lock.js";
import type { Logger } from "./log.js";
import { NotionError } from "./notion.js";
import { getConfigPath, getLockFilePath } from "./paths.js";
import { isAuthExpiredError, isTransportError } from "./plaud/errors.js";
import { safeErrorMessage } from "./redact.js";
import { buildProfileRuntime, notifyMac, readStatus, SetupError, updateStatus, type ProfileRuntime } from "./runtime.js";
import type { SecretStore } from "./secrets.js";
import { loadState, pruneState, saveState } from "./state.js";
import { runDeletionSync, runSync } from "./sync.js";
import { labelerGuard } from "./llm.js";
import { labelerSelection, ServiceHoldError } from "./service-engine.js";

const DEEP_SCAN_EVERY_MS = 10 * 60_000;
const ALERT_EVERY_MS = 6 * 3_600_000;
const RUNTIME_RETRY_MS = 5 * 60_000;

interface ProfileTimers {
  nextPoll: number;
  nextSync: number;
  nextDeep: number;
  runtime?: ProfileRuntime;
  syncRuntime?: ProfileRuntime;
  syncRuntimeRetryAt?: number;
  runtimeRetryAt: number;
  selectionGeneration?: string;
}

function describe(err: unknown, credentials: string): { message: string; auth: boolean } {
  if (isAuthExpiredError(err)) {
    return { message: relogin(credentials), auth: true };
  }
  if (err instanceof NotionError && err.unauthorized) {
    return { message: RELLOGIN_NOTION(credentials), auth: true };
  }
  if (err instanceof SetupError) {
    return { message: err.message, auth: true };
  }
  if (isTransportError(err)) {
    const c = (err as { cause?: { code?: string; name?: string; message?: string } }).cause;
    const detail = c ? ` — ${[c.name, c.code, c.message].filter(Boolean).join(" ")}` : "";
    return { message: `Network problem (${safeErrorMessage(err)}${safeErrorMessage(detail)}); retrying next cycle.`, auth: false };
  }
  return { message: safeErrorMessage(err), auth: false };
}

export async function runDaemon(options: {
  store: SecretStore;
  log: Logger;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}): Promise<number> {
  const env = options.env || process.env;
  const log = options.log;
  const lock = createJobLock({ lockFile: getLockFilePath(env), log: (m) => log.warn(m) });
  if (!lock.acquire()) {
    log.warn("Another plaud-notes-to-notion daemon holds the lock; exiting.");
    return 0;
  }
  let stopping = false;
  const stop = () => { stopping = true; };
  const halted = () => stopping || Boolean(options.signal?.aborted);
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);

  let config: AppConfig = loadConfig(env);
  let configMtime = fs.statSync(getConfigPath(env)).mtimeMs;
  const timers = new Map<string, ProfileTimers>();
  const onHold = new Set<string>();
  log.info(`Daemon started (poll ${config.pollSeconds}s, sync ${config.syncSeconds}s, model ${config.llmModel}/${config.llmEffort}).`);

  const reportError = (name: string, credentials: string, err: unknown) => {
    const { message, auth } = describe(err, credentials);
    const now = new Date();
    const prev = readStatus(env)[name];
    const patch: Record<string, string> = { lastError: message, lastErrorAt: now.toISOString() };
    if (auth && (!prev?.alertedAt || now.getTime() - Date.parse(prev.alertedAt) > ALERT_EVERY_MS)) {
      notifyMac("Plaud Notes to Notion", message);
      patch.alertedAt = now.toISOString();
    }
    updateStatus(name, patch, env);
    log.error(`[${name}] ${message}`);
    return auth;
  };

  while (!halted()) {
    try {
      const mtime = fs.statSync(getConfigPath(env)).mtimeMs;
      if (mtime !== configMtime) {
        config = loadConfig(env);
        configMtime = mtime;
        for (const name of onHold) {
          if (!config.profiles[name]?.enabled || !config.profiles[name]?.ingest) onHold.delete(name);
        }
        for (const t of timers.values()) {
          t.runtime = undefined;
          t.syncRuntime = undefined;
          t.syncRuntimeRetryAt = 0;
        }
        log.info("Config changed; reloaded.");
      }
    } catch (err) {
      log.error(`Config reload failed; keeping previous config: ${safeErrorMessage(err)}`);
    }

    for (const [name, profile] of Object.entries(config.profiles)) {
      if (halted()) break;
      if (!profile.enabled || (!profile.ingest && !profile.syncTranscripts)) {
        continue;
      }
      const now = Date.now();
      const t: ProfileTimers = timers.get(name) || { nextPoll: now, nextSync: now, nextDeep: now, runtimeRetryAt: 0 };
      timers.set(name, t);
      let ingestReady = profile.ingest;
      let selection;
      try {
        selection = profile.ingest ? labelerSelection(config.llmModel, env) : undefined;
        if (onHold.delete(name) && !onHold.size) log.info("The switchboard hold ended; notes resume.");
      } catch (error) {
        if (error instanceof ServiceHoldError) {
          if (!onHold.has(name)) {
            if (!onHold.size) log.warn(error.message);
            onHold.add(name);
            updateStatus(name, { lastError: error.message, lastErrorAt: new Date(now).toISOString() }, env);
          }
        } else if (now >= t.nextPoll) {
          onHold.delete(name);
          reportError(name, profile.credentials, error);
          t.nextPoll = now + config.pollSeconds * 1000;
        }
        ingestReady = false;
      }
      const selectionKey = selection ? `${selection.engine}:${selection.generation}:${selection.claudeApi === true}:${selection.subscriptionOnly === true}:${selection.route?.route ?? ""}` : "sync-only";
      if (ingestReady && t.selectionGeneration !== selectionKey) {
        t.runtime = undefined;
        t.runtimeRetryAt = 0;
        t.selectionGeneration = selectionKey;
      }
      if (ingestReady && !t.runtime) {
        if (now < t.runtimeRetryAt) {
          ingestReady = false;
        }
      }
      if (ingestReady && !t.runtime) {
        try {
          t.runtime = await buildProfileRuntime({
            name,
            profile,
            config,
            store: options.store,
            env,
            needPlaud: profile.ingest,
            needLabeler: profile.ingest,
            selection
          });
        } catch (err) {
          reportError(name, profile.credentials, err);
          t.runtimeRetryAt = now + RUNTIME_RETRY_MS;
          ingestReady = false;
        }
      }
      const rt = t.runtime;
      const state = loadState(name, env);
      const save = () => saveState(name, state, env);
      const plog = (m: string) => log.info(m);

      if (ingestReady && rt && now >= t.nextPoll) {
        const deep = now >= t.nextDeep;
        t.nextPoll = now + config.pollSeconds * 1000;
        if (deep) {
          t.nextDeep = now + DEEP_SCAN_EVERY_MS;
        }
        updateStatus(name, { lastPollAt: new Date().toISOString() }, env);
        try {
          const r = await runIngest(
            {
              profile: name,
              owner: profile.owner,
              startAfter: new Date(profile.startAfter),
              plaud: rt.plaud,
              notion: rt.notion,
              labeler: rt.labeler,
              beforeLabel: labelerGuard(config.llmModel, selection, env),
              state,
              save,
              log: plog,
              stopping: halted
            },
            { deep }
          );
          pruneState(state, new Date());
          save();
          const patch: Record<string, unknown> = { pending: r.pending };
          if (r.written.length) {
            patch.lastWritten = { title: r.written.at(-1)?.title, at: new Date().toISOString() };
          }
          if (!r.errors.length) {
            patch.lastPollOkAt = new Date().toISOString();
            patch.lastError = undefined;
          } else {
            patch.lastError = r.errors.join("; ").slice(0, 1000);
            patch.lastErrorAt = new Date().toISOString();
            for (const e of r.errors) {
              log.error(`[${name}] ${e}`);
            }
          }
          updateStatus(name, patch, env);
        } catch (err) {
          if (reportError(name, profile.credentials, err)) {
            t.runtime = undefined;
            t.runtimeRetryAt = Date.now() + RUNTIME_RETRY_MS;
          }
        }
      }

      if (!halted() && profile.syncTranscripts && now >= t.nextSync) {
        t.nextSync = now + config.syncSeconds * 1000;
        try {
          if (!t.syncRuntime) {
            if (now < (t.syncRuntimeRetryAt || 0)) continue;
            t.syncRuntime = await buildProfileRuntime({ name, profile, config, store: options.store, env,
              needPlaud: false, needLabeler: false, selection: undefined });
          }
          const syncDeps = { profile: name, notion: t.syncRuntime.notion, state, save, log: plog, stopping: halted };
          await runSync(syncDeps);
          if (halted()) break;
          await runDeletionSync(syncDeps);
          if (halted()) break;
          updateStatus(name, { lastSyncOkAt: new Date().toISOString() }, env);
        } catch (err) {
          if (reportError(name, profile.credentials, err)) {
            t.syncRuntime = undefined;
            t.syncRuntimeRetryAt = Date.now() + RUNTIME_RETRY_MS;
          }
        }
      }
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  process.removeListener("SIGTERM", stop);
  process.removeListener("SIGINT", stop);
  lock.release();
  return 0;
}
