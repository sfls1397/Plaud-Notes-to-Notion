import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseConfig, saveConfig } from "../src/config.js";
import { emptyState, saveState } from "../src/state.js";
import { FakeLabeler, FakeNotion, FakePlaud } from "./fakes.js";

const mocks = vi.hoisted(() => ({ build: vi.fn() }));
vi.mock("../src/runtime.js", async (original) => ({ ...await original<object>(), buildProfileRuntime: mocks.build }));
import { main } from "../src/cli.js";

let root: string;
let billing: string;
let plaud: FakePlaud;
let notion: FakeNotion;
let labeler: FakeLabeler;

function setupProfile(over: Record<string, unknown> = {}) {
  saveConfig(parseConfig({ profiles: { fixture: { enabled: true, ingest: true, syncTranscripts: false,
    owner: "Alex Example", notionDataSourceId: "0".repeat(32), startAfter: "2026-01-01T00:00:00Z", ...over } } }), process.env);
  saveState("fixture", { ...emptyState(), baselineAt: "2026-01-01T00:00:00Z" }, process.env);
}

function addRecordings() {
  const recent = Date.now() - 3_600_000;
  for (const id of ["one", "two", "three"]) {
    plaud.add({ id, name: `Budget Review ${id}`, startAt: new Date(recent + id.length * 60_000), createdAt: new Date(recent + id.length * 60_000 + 30_000) });
  }
}

function flipToSubscriptionOnlyAfterFirstLabel() {
  const label = labeler.label.bind(labeler);
  labeler.label = async (input) => {
    const result = await label(input);
    fs.mkdirSync(path.dirname(billing), { recursive: true });
    fs.writeFileSync(billing, "claude-subscription-only\n", { mode: 0o600 });
    return result;
  };
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "plaud-cli-billing-"));
  billing = path.join(root, ".toolbox", "claude-service-billing-plaud");
  vi.stubEnv("HOME", root);
  vi.stubEnv("PLAUD_NOTES_HOME", root);
  vi.stubEnv("TOOLBOX_SERVICE_ENGINE_FILE", path.join(root, "engine.json"));
  plaud = new FakePlaud();
  notion = new FakeNotion();
  labeler = new FakeLabeler();
  mocks.build.mockImplementation(async () => ({ plaud, notion, labeler }));
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

const replayWindow = () => ["--from", new Date(Date.now() - 86_400_000).toISOString(), "--to", new Date(Date.now() + 3_600_000).toISOString()];

it.each(["once", "replay"])("%s holds the rest of its recordings when the billing setting changes after the first label", async (command) => {
  setupProfile();
  addRecordings();
  flipToSubscriptionOnlyAfterFirstLabel();
  await main([command, "--profile", "fixture", ...(command === "replay" ? replayWindow() : []), "--dry-run"]);
  expect(labeler.calls).toHaveLength(1);
});

it.each(["once", "replay"])("%s refuses a profile that is disabled or has ingest off", async (command) => {
  for (const off of [{ enabled: false }, { ingest: false }]) {
    setupProfile(off);
    addRecordings();
    expect(await main([command, "--profile", "fixture", ...(command === "replay" ? replayWindow() : [])])).toBe(1);
  }
  expect(mocks.build).not.toHaveBeenCalled();
  expect(labeler.calls).toHaveLength(0);
  expect(notion.rows).toHaveLength(0);
});
