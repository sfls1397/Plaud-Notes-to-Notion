import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { IngestDeps } from "../src/ingest.js";
import { createJobLock } from "../src/lock.js";
import { parseReplayWindow, runLockedReplay, runReplay } from "../src/replay.js";
import { emptyState } from "../src/state.js";
import { FakeLabeler, FakeNotion, FakePlaud } from "./fakes.js";

const FROM = "2026-11-21T00:00:00-06:00";
const TO = "2026-12-01T00:00:00-06:00";
const ON = { enabled: true, ingest: true };
const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) fs.rmSync(folder, { recursive: true, force: true });
});

function at(day: string): { startAt: Date; createdAt: Date } {
  return { startAt: new Date(`${day}:00Z`), createdAt: new Date(`${day}:30Z`) };
}

function deps(over: Partial<IngestDeps> = {}) {
  const logs: string[] = [];
  const d = {
    profile: "example",
    owner: "Alex Example",
    startAfter: new Date("2026-09-26T00:00:00Z"),
    plaud: new FakePlaud(),
    notion: new FakeNotion(),
    labeler: new FakeLabeler(),
    state: { ...emptyState(), baselineAt: "2026-09-26T00:00:00Z" },
    save: () => undefined,
    log: (m: string) => logs.push(m),
    now: () => new Date("2026-12-02T00:00:00Z"),
    logs,
    ...over
  };
  return d as unknown as IngestDeps & { plaud: FakePlaud; notion: FakeNotion; labeler: FakeLabeler; logs: string[] };
}

describe("parseReplayWindow", () => {
  it("refuses a missing bound, a bare date, an inverted window and a window over the cap", () => {
    expect(() => parseReplayWindow(undefined, TO)).toThrow();
    expect(() => parseReplayWindow(FROM, undefined)).toThrow();
    expect(() => parseReplayWindow("2026-11-21", TO)).toThrow();
    expect(() => parseReplayWindow("2026-11-21T00:00:00", TO)).toThrow();
    expect(() => parseReplayWindow("2026-13-40T00:00:00Z", TO)).toThrow();
    expect(() => parseReplayWindow(TO, FROM)).toThrow();
    expect(() => parseReplayWindow(FROM, FROM)).toThrow();
    expect(() => parseReplayWindow("2026-01-01T00:00:00Z", "2026-03-04T00:00:00Z")).not.toThrow();
    expect(() => parseReplayWindow("2026-01-01T00:00:00Z", "2026-03-04T00:00:01Z")).toThrow();
  });
});

describe("runReplay", () => {
  it("writes only the recordings inside the window and never reads the ones outside it", async () => {
    const d = deps();
    d.plaud.add({ id: "before", ...at("2026-11-20T23:59") });
    d.plaud.add({ id: "first", ...at("2026-11-21T06:00") });
    d.plaud.add({ id: "last", ...at("2026-12-01T05:59") });
    d.plaud.add({ id: "end", ...at("2026-12-01T06:00") });
    const outcome = await runReplay(d, parseReplayWindow(FROM, TO));
    expect(outcome).toMatchObject({ outcome: "ran", inWindow: 2, written: 2, alreadyHandled: 0, pending: 0, errors: 0, dryRun: false });
    expect(Object.keys(d.state.files).sort()).toEqual(["first", "last"]);
    expect(d.notion.rows).toHaveLength(4);
    expect(d.labeler.calls).toHaveLength(2);
  });

  it("pages back through the listing until it passes the start of the window", async () => {
    const d = deps();
    for (let i = 0; i < 45; i++) d.plaud.add({ id: `new${i}`, ...at(`2026-12-0${(i % 3) + 2}T${String(i % 24).padStart(2, "0")}:00`) });
    d.plaud.add({ id: "inside", ...at("2026-11-25T12:00") });
    for (let i = 0; i < 45; i++) d.plaud.add({ id: `old${i}`, ...at(`2026-10-${String((i % 28) + 1).padStart(2, "0")}T00:00`) });
    const outcome = await runReplay(d, parseReplayWindow(FROM, TO));
    expect(outcome).toMatchObject({ outcome: "ran", inWindow: 1, written: 1 });
    expect(d.plaud.listCalls).toEqual([1, 2, 3]);
  });

  it("a second replay, or a recording from before the cutover, writes nothing and spends no label", async () => {
    const d = deps();
    d.plaud.add({ id: "zap", ...at("2026-11-24T12:00") });
    d.state.files.zap = { status: "baseline", firstSeen: "2026-09-26T00:00:00Z", llmAttempts: 0 };
    d.plaud.add({ id: "one", ...at("2026-11-25T12:00") });
    await runReplay(d, parseReplayWindow(FROM, TO));
    const second = await runReplay(d, parseReplayWindow(FROM, TO));
    expect(second).toMatchObject({ outcome: "ran", inWindow: 2, alreadyHandled: 2, checked: 0, written: 0 });
    expect(d.notion.rows).toHaveLength(2);
    expect(d.labeler.calls).toHaveLength(1);
  });

  it("reports only counts: no title, id, participant or error text reaches the outcome", async () => {
    const d = deps();
    d.plaud.add({ id: "secret-id-1", name: "11-25 Private Medical Visit", ...at("2026-11-25T12:00") });
    d.plaud.add({ id: "secret-id-2", name: "11-26 Private Tax Call", ...at("2026-11-26T12:00") });
    d.notion.failNextCreate = "summary";
    const outcome = await runReplay(d, parseReplayWindow(FROM, TO));
    const text = JSON.stringify(outcome);
    expect(outcome).toMatchObject({ outcome: "ran", written: 1, errors: 1 });
    expect(text).not.toMatch(/secret-id|Private|Medical|Tax|Sam|502/);
  });

  it("refuses a window that starts before the profile's startAfter or before the 45 days its state is kept, so no handled recording can be forgotten", async () => {
    const d = deps({ now: () => new Date("2026-12-02T00:00:00Z"), startAfter: new Date("2026-11-22T00:00:00Z") });
    d.plaud.add({ id: "one", ...at("2026-11-25T12:00") });
    expect(await runReplay(d, parseReplayWindow(FROM, TO))).toEqual({ outcome: "window-too-old" });
    const late = deps({ now: () => new Date("2027-01-20T00:00:00Z") });
    late.plaud.add({ id: "one", ...at("2026-11-25T12:00") });
    expect(await runReplay(late, parseReplayWindow(FROM, TO))).toEqual({ outcome: "window-too-old" });
    expect(d.plaud.listCalls).toEqual([]);
    expect(late.plaud.listCalls).toEqual([]);
    expect(d.notion.rows).toHaveLength(0);
  });

  it("refuses a profile that never ran its baseline, so the cutover is not replayed", async () => {
    const d = deps({ state: emptyState() });
    d.plaud.add({ id: "one", ...at("2026-11-25T12:00") });
    expect(await runReplay(d, parseReplayWindow(FROM, TO))).toEqual({ outcome: "no-baseline" });
    expect(d.plaud.listCalls).toEqual([]);
    expect(d.notion.rows).toHaveLength(0);
  });
});

describe("runLockedReplay", () => {
  function lockIn(root: string, pid: number, alive: boolean) {
    return createJobLock({ lockFile: path.join(root, "daemon.lock"), pid, isAlive: () => alive, log: () => undefined });
  }

  it("does not build, read or write anything while the daemon holds the lock", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "plaud-replay-lock-"));
    folders.push(root);
    expect(lockIn(root, 1111, true).acquire()).toBe(true);
    let built = 0;
    const outcome = await runLockedReplay({ lock: lockIn(root, 2222, true), window: parseReplayWindow(FROM, TO), profile: ON, build: async () => { built++; return deps(); } });
    expect(outcome).toEqual({ outcome: "locked" });
    expect(built).toBe(0);
    expect(fs.readFileSync(path.join(root, "daemon.lock"), "utf8")).toMatch(/^1111:/);
  });

  it("refuses a profile that is disabled or has ingest off before it takes the lock or builds anything", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "plaud-replay-off-"));
    folders.push(root);
    let built = 0;
    for (const profile of [{ enabled: false, ingest: true }, { enabled: true, ingest: false }]) {
      const outcome = await runLockedReplay({ lock: lockIn(root, 2222, true), window: parseReplayWindow(FROM, TO), profile, build: async () => { built++; return deps(); } });
      expect(outcome).toEqual({ outcome: "profile-off" });
    }
    expect(built).toBe(0);
    expect(fs.existsSync(path.join(root, "daemon.lock"))).toBe(false);
  });

  it("holds the lock while it runs and releases it afterward, even when the run throws", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "plaud-replay-lock-"));
    folders.push(root);
    const file = path.join(root, "daemon.lock");
    const d = deps();
    d.plaud.add({ id: "one", ...at("2026-11-25T12:00") });
    const seen: boolean[] = [];
    d.labeler.label = async (input) => {
      seen.push(fs.existsSync(file));
      return FakeLabeler.prototype.label.call(d.labeler, input);
    };
    const ok = await runLockedReplay({ lock: lockIn(root, 2222, true), window: parseReplayWindow(FROM, TO), profile: ON, build: async () => d });
    expect(ok).toMatchObject({ outcome: "ran", written: 1 });
    expect(seen).toEqual([true]);
    expect(fs.existsSync(file)).toBe(false);
    await expect(runLockedReplay({ lock: lockIn(root, 2222, true), window: parseReplayWindow(FROM, TO), profile: ON, build: async () => { throw new Error("setup failed"); } })).rejects.toThrow("setup failed");
    expect(fs.existsSync(file)).toBe(false);
  });
});
