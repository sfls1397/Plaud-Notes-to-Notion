import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseConfig } from "../src/config.js";
import { runIngest } from "../src/ingest.js";
import { billingGuard, ClaudeLabeler, LlmError, resetClaudeApiHold } from "../src/llm.js";
import { labelerSelection } from "../src/service-engine.js";
import { buildProfileRuntime } from "../src/runtime.js";
import { MemorySecretStore } from "../src/secrets.js";
import { emptyState } from "../src/state.js";
import { FakeNotion, FakePlaud } from "./fakes.js";

const HOLD = "hold: Claude billing pending included-usage-only route";
const INPUT = { owner: "Alex Example", plaudTitle: "t", summaryMarkdown: "s", transcriptText: "x", knownParticipants: [] };
const folders: string[] = [];
afterEach(() => {
  resetClaudeApiHold();
  vi.unstubAllGlobals();
  for (const folder of folders.splice(0)) fs.rmSync(folder, { recursive: true, force: true });
});

function home(marker?: string, mode = 0o600) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "plaud-billing-"));
  folders.push(root);
  fs.mkdirSync(path.join(root, ".toolbox"));
  const file = path.join(root, ".toolbox", "claude-service-billing-plaud");
  if (marker !== undefined) {
    fs.writeFileSync(file, marker, { mode });
    fs.chmodSync(file, mode);
  }
  return { root, file, env: { HOME: root } as NodeJS.ProcessEnv };
}

function fakeClaude(root: string, limit: boolean) {
  const bin = path.join(root, "claude");
  const resolver = path.join(root, "model-versions");
  const record = path.join(root, "claude.log");
  fs.writeFileSync(resolver, `#!/bin/sh\necho claude-haiku-9-1\n`, { mode: 0o700 });
  fs.writeFileSync(bin, `#!${process.execPath}
const fs = require("node:fs");
process.stdin.resume();
process.stdin.on("end", () => {
  const model = process.argv[process.argv.indexOf("--model") + 1];
  fs.appendFileSync(${JSON.stringify(record)}, model + "\\n");
  const init = { type: "system", subtype: "init", apiKeySource: "none", model };
  const result = ${limit}
    ? { type: "result", is_error: true, result: "You've hit your weekly limit" }
    : { type: "result", is_error: false, result: "", structured_output: { participants: ["Dana"] }, modelUsage: { [model]: {} } };
  process.stdout.write(JSON.stringify(init) + "\\n" + JSON.stringify(result) + "\\n");
  process.exit(${limit ? 1 : 0});
});
`, { mode: 0o755 });
  return { env: { CLAUDE_SUBSCRIPTION_BIN: bin, TOOLBOX_MODEL_VERSIONS_BIN: resolver } as NodeJS.ProcessEnv,
    ran: () => (fs.existsSync(record) ? fs.readFileSync(record, "utf8").split("\n").filter(Boolean) : []) };
}

function publish(root: string, entry: object, at = new Date().toISOString()) {
  const file = path.join(root, ".toolbox", "switchboard", "service-routes.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, at, services: { plaud: entry } }), { mode: 0o600 });
}

describe("the switchboard's route for Plaud", () => {
  const secondKey = { route: "claude-api@second", api_key_name: "ANTHROPIC_SECOND_API_KEY" };

  it("wins over the billing setting and picks the account or key", () => {
    const h = home("claude-subscription-only\n");
    publish(h.root, secondKey);
    expect(labelerSelection("claude-haiku-9-1", h.env)).toMatchObject({ claudeApi: true, route: { apiKeyName: "ANTHROPIC_SECOND_API_KEY" } });
    publish(h.root, { route: "claude-sub@second", claude_config_dir: "/accounts/second" });
    expect(labelerSelection("claude-haiku-9-1", h.env)).toMatchObject({ subscriptionOnly: true, route: { configDir: "/accounts/second" } });
    publish(h.root, secondKey, new Date(Date.now() - 31 * 60_000).toISOString());
    expect(labelerSelection("claude-haiku-9-1", h.env).route).toBeUndefined();
  });

  it("does not fall back to the primary key once a route appears during a call", async () => {
    const h = home();
    const api = vi.fn();
    const labeler = new ClaudeLabeler({ model: "claude-haiku-9-1", env: h.env, apiKey: "first", apiBaseUrl: "https://a.test", log: () => undefined });
    Object.assign(labeler, {
      api: { label: api },
      subscription: { label: async () => { publish(h.root, secondKey); throw new LlmError("limit", true, true, true); } }
    });
    await expect(labeler.label({} as never)).rejects.toThrow("changed");
    expect(api).not.toHaveBeenCalled();
  });

  it("waits on a named account that has no folder", () => {
    const h = home();
    publish(h.root, { route: "claude-sub@second", claude_config_dir: null });
    expect(() => labelerSelection("claude-haiku-9-1", h.env)).toThrow("incomplete");
  });

  it("says it is on hold, before a poll and during one, when the switchboard has no route", () => {
    const h = home();
    publish(h.root, { route: "claude-sub@switchboard-hold", held: true, why: "past its line: Bearer syntheticvalue" });
    expect(() => labelerSelection("claude-haiku-9-1", h.env)).toThrow("holding this service (past its line: Bearer [REDACTED])");
    expect(billingGuard("subscription-only", h.env, "claude-sub")).toThrow("holding this service (past its line: Bearer [REDACTED])");
  });

  it("holds the notes instead of moving to another key or route", async () => {
    const h = home();
    publish(h.root, secondKey);
    await expect(runtimeFor(h.env, { anthropic: "first-fixture" })).rejects.toThrow("ANTHROPIC_SECOND_API_KEY is not delivered");
    const guard = billingGuard("api", h.env, "claude-api@second");
    expect(guard).not.toThrow();
    publish(h.root, { route: "claude-api" });
    expect(guard).toThrow("billing policy changed");
  });
});

async function runtimeFor(env: NodeJS.ProcessEnv, secrets: Record<string, string>) {
  const store = new MemorySecretStore();
  await store.set("notion:p", "n");
  for (const [name, value] of Object.entries(secrets)) await store.set(name, value);
  const config = parseConfig({ profiles: { p: { owner: "Alex Example", notionDataSourceId: "0".repeat(32), startAfter: "2026-01-01T00:00:00Z" } } });
  return buildProfileRuntime({ name: "p", profile: config.profiles.p, config, store, env, needPlaud: false, needLabeler: true });
}

describe("the Plaud Claude billing setting", () => {
  it("builds nothing under a hold line, other text, extra bytes, a shared file or a link: a hold is not permission to run", async () => {
    const linked = home();
    fs.writeFileSync(path.join(linked.root, "elsewhere"), "claude-subscription-only\n", { mode: 0o600 });
    fs.symlinkSync(path.join(linked.root, "elsewhere"), linked.file);
    for (const h of [linked, home(`${HOLD}\n`), home("claude-subscription-only\n", 0o644), home("claude-subscription-only"),
      home("claude-subscription-only\nclaude-api\n"), home("claude-subscription-onlx\n")]) {
      const claude = fakeClaude(h.root, false);
      await expect(runtimeFor({ ...h.env, ...claude.env }, { anthropic: "fixture-not-a-key" })).rejects.toThrow(/billing policy/);
      expect(claude.ran()).toEqual([]);
    }
  });

  it("never reaches the Claude API under the subscription-only setting, even with a key and even at the usage limit", async () => {
    const fetchSpy = vi.fn(async () => { throw new Error("unexpected network"); });
    vi.stubGlobal("fetch", fetchSpy);
    const labelerAt = async (limit: boolean) => {
      const h = home("claude-subscription-only\n");
      return (await runtimeFor({ ...h.env, ...fakeClaude(h.root, limit).env }, { anthropic: "fixture-not-a-key" })).labeler;
    };
    await expect((await labelerAt(false)).label(INPUT)).resolves.toEqual({ participants: ["Dana"] });
    await expect((await labelerAt(true)).label(INPUT)).rejects.toMatchObject({ name: "LlmError", usageLimit: true });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("a labeler built under the default route sends no further Claude API request once the policy reads subscription-only partway through a poll", async () => {
    resetClaudeApiHold();
    const h = home();
    const claude = fakeClaude(h.root, true);
    const env = { ...h.env, ...claude.env };
    const fetchSpy = vi.fn(async () => {
      fs.writeFileSync(h.file, "claude-subscription-only\n", { mode: 0o600 });
      return new Response(JSON.stringify({ content: [{ type: "tool_use", name: "plaud_labels", input: { participants: ["Dana"] } }] }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchSpy);
    try {
      const runtime = await runtimeFor(env, { anthropic: "fixture-not-a-key" });
      const plaud = new FakePlaud();
      const notion = new FakeNotion();
      for (const id of ["one", "two", "three"]) plaud.add({ id, name: `09-26 Budget Review ${id}`, startAt: new Date(`2026-09-26T14:${id.length}0:10Z`) });
      const state = { ...emptyState(), baselineAt: "2026-09-26T00:00:00Z" };
      const poll = await runIngest({ profile: "p", owner: "Alex Example", startAfter: new Date("2026-09-26T00:00:00Z"), plaud, notion,
        labeler: runtime.labeler, beforeLabel: billingGuard("default", env), state, save: () => undefined, log: () => undefined,
        now: () => new Date("2026-09-26T15:01:00Z") });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(poll.written).toHaveLength(1);
      expect(poll.pending).toBe(2);
      expect(poll.errors).toEqual([]);
      expect(Object.values(state.files).filter((f) => f.status === "pending").every((f) => f.llmAttempts === 0)).toBe(true);
    } finally {
      resetClaudeApiHold();
    }
  });
});
