import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseConfig, saveConfig } from "../src/config.js";
import { getLockFilePath } from "../src/paths.js";
import { readStatus } from "../src/runtime.js";
import { MemorySecretStore } from "../src/secrets.js";

const mocks = vi.hoisted(() => ({ build: vi.fn(), ingest: vi.fn(), sync: vi.fn(), deletionSync: vi.fn() }));
vi.mock("../src/runtime.js", async (original) => ({ ...await original<object>(), buildProfileRuntime: mocks.build }));
vi.mock("../src/ingest.js", () => ({ runIngest: mocks.ingest }));
vi.mock("../src/sync.js", () => ({ runSync: mocks.sync, runDeletionSync: mocks.deletionSync }));
import { runDaemon } from "../src/daemon.js";

const IDLE = { pending: 0, written: [], errors: [] };
let root = "";
let env: NodeJS.ProcessEnv = {};
let controller = new AbortController();
let policy = "";
let billing = "";

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "plaud-daemon-"));
  policy = path.join(root, "engine.json");
  billing = path.join(root, ".toolbox", "claude-service-billing-plaud");
  fs.mkdirSync(path.dirname(billing));
  env = { ...process.env, HOME: root, PLAUD_NOTES_HOME: root, TOOLBOX_SERVICE_ENGINE_FILE: policy };
  controller = new AbortController();
  vi.useFakeTimers();
  mocks.build.mockResolvedValue({ notion: {}, plaud: {}, labeler: {} });
  mocks.ingest.mockResolvedValue(IDLE);
});

afterEach(async () => {
  controller.abort();
  await vi.advanceTimersByTimeAsync(1100);
  vi.useRealTimers();
  vi.resetAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

const engine = (name: string) => fs.writeFileSync(policy, JSON.stringify({ version: 1, engine: name, generation: name, updated_at: "2026-11-03T00:00:00Z" }));
const quiet = { verbose: false, info: () => {}, warn: () => {}, error: () => {} };

function start(profile: { ingest: boolean; syncTranscripts: boolean }, log = quiet): Promise<number> {
  saveConfig(parseConfig({ pollSeconds: 10, syncSeconds: 60, profiles: { fixture: { enabled: true, ...profile,
    owner: "Alex Example", notionDataSourceId: "0".repeat(32), startAfter: "2026-01-01T00:00:00Z" } } }), env);
  return runDaemon({ store: new MemorySecretStore(), env, signal: controller.signal, log });
}

it.each(["SIGTERM", "SIGINT"] as const)("drains active ingestion before releasing the lock on %s", async (signal) => {
  let release = () => {};
  const active = new Promise<void>((resolve) => { release = resolve; });
  let stopping = () => false;
  mocks.ingest.mockImplementation(async (deps) => { stopping = deps.stopping; await active; return IDLE; });
  const running = start({ ingest: true, syncTranscripts: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(stopping()).toBe(false);
  process.emit(signal);
  process.emit(signal);
  expect(stopping()).toBe(true);
  expect(fs.existsSync(getLockFilePath(env))).toBe(true);
  release();
  await vi.advanceTimersByTimeAsync(1100);
  expect(await running).toBe(0);
  expect(fs.existsSync(getLockFilePath(env))).toBe(false);
  expect(mocks.sync).not.toHaveBeenCalled();
});

it("a stop during transcript sync reaches the sync and starts no deletion sync", async () => {
  let release = () => {};
  const active = new Promise<void>((resolve) => { release = resolve; });
  let stopping = () => false;
  mocks.sync.mockImplementation(async (deps) => { stopping = deps.stopping; await active; });
  const running = start({ ingest: false, syncTranscripts: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(stopping()).toBe(false);
  process.emit("SIGTERM");
  expect(stopping()).toBe(true);
  release();
  await vi.advanceTimersByTimeAsync(1100);
  expect(await running).toBe(0);
  expect(mocks.deletionSync).not.toHaveBeenCalled();
  expect(readStatus(env).fixture?.lastSyncOkAt).toBeUndefined();
});

it.each([
  ["a sync-only profile", { ingest: false, syncTranscripts: true }, false],
  ["a profile that also labels", { ingest: true, syncTranscripts: true }, false],
  ["a profile that was already running", { ingest: true, syncTranscripts: true }, true]
])("keeps syncing titles and deletions for %s when the engine policy is invalid", async (_name, profile, warm) => {
  if (warm) engine("claude");
  else fs.writeFileSync(policy, "{");
  void start(profile);
  await vi.advanceTimersByTimeAsync(0);
  if (warm) {
    fs.writeFileSync(policy, "{");
    vi.clearAllMocks();
  }
  await vi.advanceTimersByTimeAsync(61_000);
  expect(mocks.sync).toHaveBeenCalled();
  expect(mocks.deletionSync).toHaveBeenCalled();
  expect(mocks.ingest).not.toHaveBeenCalled();
});

it("finishes a poll on the engine it started with and uses the new one from the next poll", async () => {
  const used: string[] = [];
  engine("claude");
  mocks.build.mockImplementation(async ({ selection }) => ({ labeler: { engine: selection.engine } }));
  mocks.ingest.mockImplementation(async ({ labeler }) => {
    engine("sol");
    used.push(labeler.engine);
    return IDLE;
  });
  void start({ ingest: true, syncTranscripts: false });
  await vi.advanceTimersByTimeAsync(11_000);
  expect(used).toEqual(["claude", "sol"]);
});

it("checks the Claude billing setting before each label and holds the notes when it changed during the poll", async () => {
  const outcomes: string[] = [];
  mocks.ingest.mockImplementationOnce(async ({ beforeLabel }) => {
    for (const marker of [null, "claude-subscription-only\n", "hold: pending\n", null]) {
      if (marker === null) fs.rmSync(billing, { force: true });
      else fs.writeFileSync(billing, marker, { mode: 0o600 });
      try {
        beforeLabel();
        outcomes.push("allowed");
      } catch (error) {
        outcomes.push((error as Error).name);
      }
    }
    return IDLE;
  });
  void start({ ingest: true, syncTranscripts: false });
  await vi.advanceTimersByTimeAsync(0);
  expect(outcomes).toEqual(["allowed", "LabelerPolicyHold", "LabelerPolicyHold", "allowed"]);
});

it("does not let the Claude billing setting hold notes on the Sol engine", async () => {
  let labeled = false;
  engine("sol");
  fs.writeFileSync(billing, "hold: pending\n", { mode: 0o600 });
  mocks.ingest.mockImplementation(async ({ beforeLabel }) => {
    beforeLabel?.();
    labeled = true;
    return IDLE;
  });
  void start({ ingest: true, syncTranscripts: false });
  await vi.advanceTimersByTimeAsync(0);
  expect(labeled).toBe(true);
});

it("warns once while the switchboard holds the notes, keeps syncing, and labels again when a route is handed out", async () => {
  const log = { verbose: false, info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const routes = path.join(root, ".toolbox", "switchboard", "service-routes.json");
  fs.mkdirSync(path.dirname(routes), { recursive: true });
  const publish = (entry: object) => fs.writeFileSync(routes,
    JSON.stringify({ version: 1, at: new Date().toISOString(), services: { plaud: entry } }), { mode: 0o600 });
  publish({ route: "claude-sub@switchboard-hold", held: true, why: "past its line" });
  void start({ ingest: true, syncTranscripts: true }, log);
  await vi.advanceTimersByTimeAsync(61_000);
  expect(log.warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("holding this service (past its line)"));
  expect(log.error).not.toHaveBeenCalled();
  expect(mocks.ingest).not.toHaveBeenCalled();
  expect(mocks.sync).toHaveBeenCalled();
  publish({ route: "claude-sub" });
  await vi.advanceTimersByTimeAsync(1100);
  expect(mocks.ingest).toHaveBeenCalled();
});
