import { afterEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseConfig, saveConfig } from "../src/config.js";
import { MemorySecretStore } from "../src/secrets.js";
import { serviceSelection } from "../src/service-engine.js";
import { getLockFilePath } from "../src/paths.js";

const mocks = vi.hoisted(() => ({ build: vi.fn(), ingest: vi.fn(), sync: vi.fn(), deletionSync: vi.fn() }));
vi.mock("../src/runtime.js", async (original) => ({ ...await original<object>(), buildProfileRuntime: mocks.build }));
vi.mock("../src/ingest.js", () => ({ runIngest: mocks.ingest }));
vi.mock("../src/sync.js", () => ({ runSync: mocks.sync, runDeletionSync: mocks.deletionSync }));
import { runDaemon } from "../src/daemon.js";

afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

it.each(["SIGTERM", "SIGINT"] as const)("drains active ingestion before releasing the lock on %s", async signal => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "plaud-daemon-drain-"));
  const env = { ...process.env, HOME: root, PLAUD_NOTES_HOME: root, TOOLBOX_SERVICE_ENGINE_FILE: path.join(root, "engine.json") };
  const controller = new AbortController();
  const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
  let release!: () => void;
  const active = new Promise<void>(resolve => { release = resolve; });
  vi.useFakeTimers();
  try {
    saveConfig(parseConfig({ profiles: { fixture: { enabled: true, ingest: true, syncTranscripts: true,
      owner: "Alex Example", notionDataSourceId: "0".repeat(32), startAfter: "2026-01-01T00:00:00Z" } } }), env);
    mocks.build.mockResolvedValue({ notion: {}, plaud: {}, labeler: {} });
    mocks.ingest.mockImplementation(async () => { await active; return { pending: 0, written: [], errors: [] }; });
    const running = runDaemon({ store: new MemorySecretStore(), env, signal: controller.signal,
      log: { info: () => {}, warn: () => {}, error: () => {} } });
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.ingest).toHaveBeenCalledOnce();
    process.emit(signal);
    process.emit(signal);
    expect(exit).not.toHaveBeenCalled();
    expect(fs.existsSync(getLockFilePath(env))).toBe(true);
    release();
    await vi.advanceTimersByTimeAsync(1100);
    expect(await running).toBe(0);
    expect(fs.existsSync(getLockFilePath(env))).toBe(false);
    expect(mocks.sync).not.toHaveBeenCalled();
  } finally {
    controller.abort();
    release();
    exit.mockRestore();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("continues sync-only daemon profiles with an invalid model policy", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "plaud-daemon-sync-"));
  const env = { ...process.env, HOME: root, PLAUD_NOTES_HOME: root, TOOLBOX_SERVICE_ENGINE_FILE: path.join(root, "engine.json") };
  const previousTerm = new Set(process.listeners("SIGTERM"));
  const previousInt = new Set(process.listeners("SIGINT"));
  const controller = new AbortController();
  vi.useFakeTimers();
  try {
    saveConfig(parseConfig({ profiles: { fixture: { enabled: true, ingest: false, syncTranscripts: true,
      owner: "Alex Example", notionDataSourceId: "0".repeat(32), startAfter: "2026-01-01T00:00:00Z" } } }), env);
    fs.writeFileSync(env.TOOLBOX_SERVICE_ENGINE_FILE, "{");
    mocks.build.mockResolvedValue({ notion: {} });
    mocks.sync.mockImplementation(async () => { controller.abort(); });
    const running = runDaemon({ store: new MemorySecretStore(), env, signal: controller.signal,
      log: { info: () => {}, warn: () => {}, error: () => {} } });
    await vi.advanceTimersByTimeAsync(1100);
    expect(await running).toBe(0);
    expect(mocks.build).toHaveBeenCalledWith(expect.objectContaining({ needLabeler: false, selection: undefined }));
    expect(mocks.sync).toHaveBeenCalledOnce();
    expect(mocks.deletionSync).toHaveBeenCalledOnce();
    expect(mocks.ingest).not.toHaveBeenCalled();
  } finally {
    controller.abort();
    for (const listener of process.listeners("SIGTERM")) if (!previousTerm.has(listener)) process.removeListener("SIGTERM", listener);
    for (const listener of process.listeners("SIGINT")) if (!previousInt.has(listener)) process.removeListener("SIGINT", listener);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("retains an active ingestion and changes cached engines only at the next unit", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "plaud-daemon-engine-"));
  const env = { ...process.env, HOME: root, PLAUD_NOTES_HOME: root, TOOLBOX_SERVICE_ENGINE_FILE: path.join(root, "engine.json") };
  const write = (engine: string) => fs.writeFileSync(env.TOOLBOX_SERVICE_ENGINE_FILE, JSON.stringify({ version: 1, engine, generation: engine, updated_at: new Date().toISOString() }));
  const previousTerm = new Set(process.listeners("SIGTERM"));
  const previousInt = new Set(process.listeners("SIGINT"));
  const controller = new AbortController();
  let release!: () => void;
  const active = new Promise<void>(resolve => { release = resolve; });
  const selections: string[] = [];
  const used: string[] = [];
  vi.useFakeTimers();
  try {
    saveConfig(parseConfig({ pollSeconds: 10, profiles: { fixture: { enabled: true, ingest: true, syncTranscripts: false,
      owner: "Alex Example", notionDataSourceId: "0".repeat(32), startAfter: "2026-01-01T00:00:00Z" } } }), env);
    write("claude");
    mocks.build.mockImplementation(async (options) => {
      selections.push(options.selection.engine);
      return { labeler: { engine: options.selection.engine } };
    });
    mocks.ingest.mockImplementation(async (options) => {
      used.push(options.labeler.engine);
      if (used.length === 1) {
        write("sol");
        await active;
        expect(options.labeler.engine).toBe("claude");
      } else controller.abort();
      return { pending: 0, written: [], errors: [] };
    });
    const running = runDaemon({ store: new MemorySecretStore(), env, signal: controller.signal,
      log: { info: () => {}, warn: () => {}, error: () => {} } });
    await vi.advanceTimersByTimeAsync(0);
    expect(selections).toEqual(["claude"]);
    expect(serviceSelection(env).engine).toBe("sol");
    release();
    await vi.advanceTimersByTimeAsync(11000);
    expect(await running).toBe(0);
    expect(selections).toEqual(["claude", "sol"]);
    expect(used).toEqual(["claude", "sol"]);
  } finally {
    controller.abort();
    for (const listener of process.listeners("SIGTERM")) if (!previousTerm.has(listener)) process.removeListener("SIGTERM", listener);
    for (const listener of process.listeners("SIGINT")) if (!previousInt.has(listener)) process.removeListener("SIGINT", listener);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("rechecks the Claude billing policy before each label and holds the notes when it changed during the poll, while transcript sync still runs", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "plaud-daemon-billing-"));
  const env = { ...process.env, HOME: root, PLAUD_NOTES_HOME: root, TOOLBOX_SERVICE_ENGINE_FILE: path.join(root, "engine.json") };
  const billing = path.join(root, ".toolbox", "claude-service-billing-plaud");
  const previousTerm = new Set(process.listeners("SIGTERM"));
  const previousInt = new Set(process.listeners("SIGINT"));
  const controller = new AbortController();
  const outcomes: string[] = [];
  vi.useFakeTimers();
  try {
    saveConfig(parseConfig({ profiles: { fixture: { enabled: true, ingest: true, syncTranscripts: true,
      owner: "Alex Example", notionDataSourceId: "0".repeat(32), startAfter: "2026-01-01T00:00:00Z" } } }), env);
    mocks.build.mockResolvedValue({ notion: {}, plaud: {}, labeler: {} });
    mocks.ingest.mockImplementation(async (options) => {
      const attempt = (name: string) => { try { options.beforeLabel(); outcomes.push(`${name}: allowed`); } catch (error) { outcomes.push(`${name}: ${(error as Error).name}`); } };
      attempt("default");
      fs.mkdirSync(path.dirname(billing), { recursive: true });
      fs.writeFileSync(billing, "claude-subscription-only\n", { mode: 0o600 });
      attempt("after subscription-only");
      fs.writeFileSync(billing, "hold: pending\n", { mode: 0o600 });
      attempt("after invalid");
      fs.rmSync(billing);
      attempt("after removal");
      return { pending: 1, written: [], errors: [] };
    });
    mocks.sync.mockImplementation(async () => { controller.abort(); });
    const running = runDaemon({ store: new MemorySecretStore(), env, signal: controller.signal,
      log: { verbose: false, info: () => {}, warn: () => {}, error: () => {} } });
    await vi.advanceTimersByTimeAsync(1100);
    expect(await running).toBe(0);
    expect(outcomes).toEqual(["default: allowed", "after subscription-only: LabelerPolicyHold", "after invalid: LabelerPolicyHold", "after removal: allowed"]);
    expect(mocks.sync).toHaveBeenCalledOnce();
  } finally {
    controller.abort();
    for (const listener of process.listeners("SIGTERM")) if (!previousTerm.has(listener)) process.removeListener("SIGTERM", listener);
    for (const listener of process.listeners("SIGINT")) if (!previousInt.has(listener)) process.removeListener("SIGINT", listener);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("does not check billing for a profile on the Sol engine, which has no Claude route", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "plaud-daemon-billing-sol-"));
  const env = { ...process.env, HOME: root, PLAUD_NOTES_HOME: root, TOOLBOX_SERVICE_ENGINE_FILE: path.join(root, "engine.json") };
  const previousTerm = new Set(process.listeners("SIGTERM"));
  const previousInt = new Set(process.listeners("SIGINT"));
  const controller = new AbortController();
  vi.useFakeTimers();
  try {
    saveConfig(parseConfig({ profiles: { fixture: { enabled: true, ingest: true, syncTranscripts: false,
      owner: "Alex Example", notionDataSourceId: "0".repeat(32), startAfter: "2026-01-01T00:00:00Z" } } }), env);
    fs.writeFileSync(env.TOOLBOX_SERVICE_ENGINE_FILE, JSON.stringify({ version: 1, engine: "sol", generation: "g", updated_at: new Date().toISOString() }));
    mocks.build.mockResolvedValue({ notion: {}, plaud: {}, labeler: {} });
    mocks.ingest.mockImplementation(async (options) => {
      controller.abort();
      expect(options.beforeLabel).toBeUndefined();
      return { pending: 0, written: [], errors: [] };
    });
    const running = runDaemon({ store: new MemorySecretStore(), env, signal: controller.signal,
      log: { verbose: false, info: () => {}, warn: () => {}, error: () => {} } });
    await vi.advanceTimersByTimeAsync(1100);
    expect(await running).toBe(0);
    expect(mocks.ingest).toHaveBeenCalledOnce();
  } finally {
    controller.abort();
    for (const listener of process.listeners("SIGTERM")) if (!previousTerm.has(listener)) process.removeListener("SIGTERM", listener);
    for (const listener of process.listeners("SIGINT")) if (!previousInt.has(listener)) process.removeListener("SIGINT", listener);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
