import { STATE_KEEP_DAYS } from "./constants.js";
import { processFiles, type IngestDeps, type IngestResult } from "./ingest.js";
import type { JobLock } from "./lock.js";
import type { PlaudFileListing } from "./plaud/client.js";

export const REPLAY_MAX_DAYS = 62;
export const REPLAY_MAX_PAGES = 100;

const INSTANT_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

export interface ReplayWindow {
  from: Date;
  to: Date;
}

export type ReplayOutcome =
  | { outcome: "locked" }
  | { outcome: "profile-off" }
  | { outcome: "no-baseline" }
  | { outcome: "window-too-old" }
  | {
      outcome: "ran";
      window: { from: string; to: string };
      listed: number;
      inWindow: number;
      alreadyHandled: number;
      checked: number;
      written: number;
      pending: number;
      errors: number;
      dryRun: boolean;
    };

function parseInstant(name: string, value: string | undefined): Date {
  if (!value || !INSTANT_WITH_OFFSET.test(value)) {
    throw new Error(`${name} must be an ISO date-time with an offset, such as 2026-11-21T00:00:00-06:00`);
  }
  const instant = new Date(value);
  if (Number.isNaN(instant.getTime())) {
    throw new Error(`${name} is not a real date-time`);
  }
  return instant;
}

export function parseReplayWindow(from: string | undefined, to: string | undefined): ReplayWindow {
  const window = { from: parseInstant("--from", from), to: parseInstant("--to", to) };
  if (window.to.getTime() <= window.from.getTime()) {
    throw new Error("--to must be after --from");
  }
  if (window.to.getTime() - window.from.getTime() > REPLAY_MAX_DAYS * 86_400_000) {
    throw new Error(`The replay window is at most ${REPLAY_MAX_DAYS} days`);
  }
  return window;
}

async function listWindow(deps: IngestDeps, window: ReplayWindow): Promise<{ listed: number; inWindow: PlaudFileListing[] }> {
  const inWindow: PlaudFileListing[] = [];
  let listed = 0;
  for (let page = 1; page <= REPLAY_MAX_PAGES; page++) {
    const list = await deps.plaud.listFiles(page, 20);
    listed += list.length;
    for (const file of list) {
      if (file.startAt && file.startAt >= window.from && file.startAt < window.to) {
        inWindow.push(file);
      }
    }
    const oldest = list.at(-1)?.startAt;
    if (list.length < 20 || !oldest || oldest < window.from) {
      break;
    }
  }
  return { listed, inWindow };
}

export async function runReplay(deps: IngestDeps, window: ReplayWindow): Promise<ReplayOutcome> {
  if (!deps.state.baselineAt) {
    return { outcome: "no-baseline" };
  }
  const now = (deps.now || (() => new Date()))();
  const oldest = Math.max(deps.startAfter.getTime(), now.getTime() - STATE_KEEP_DAYS * 86_400_000);
  if (window.from.getTime() < oldest) {
    return { outcome: "window-too-old" };
  }
  const { listed, inWindow } = await listWindow(deps, window);
  const todo = inWindow
    .filter((file) => {
      const status = deps.state.files[file.id]?.status;
      return status !== "done" && status !== "baseline";
    })
    .sort((a, b) => (a.startAt?.getTime() ?? 0) - (b.startAt?.getTime() ?? 0));
  const result: IngestResult = { checked: 0, written: [], pending: 0, errors: [] };
  await processFiles(deps, todo, result);
  deps.save();
  return {
    outcome: "ran",
    window: { from: window.from.toISOString(), to: window.to.toISOString() },
    listed,
    inWindow: inWindow.length,
    alreadyHandled: inWindow.length - todo.length,
    checked: result.checked,
    written: result.written.length,
    pending: result.pending,
    errors: result.errors.length,
    dryRun: deps.dryRun === true
  };
}

export async function runLockedReplay(options: {
  lock: JobLock;
  window: ReplayWindow;
  profile: { enabled: boolean; ingest: boolean };
  build: () => Promise<IngestDeps>;
}): Promise<ReplayOutcome> {
  if (!options.profile.enabled || !options.profile.ingest) {
    return { outcome: "profile-off" };
  }
  if (!options.lock.acquire()) {
    return { outcome: "locked" };
  }
  try {
    return await runReplay(await options.build(), options.window);
  } finally {
    options.lock.release();
  }
}
