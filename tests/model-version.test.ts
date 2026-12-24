import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { AnthropicLabeler, ClaudeLabeler, createLabeler, resetClaudeApiHold } from "../src/llm.js";
import { describeModel, ModelResolveError, recordEffectiveModel, resolveModel } from "../src/model-version.js";
import { runIngest } from "../src/ingest.js";
import { emptyState } from "../src/state.js";
import { FakeNotion, FakePlaud } from "./fakes.js";

const INPUT = { owner: "Alex Example", plaudTitle: "t", summaryMarkdown: "s", transcriptText: "x", knownParticipants: [] };
const folders: string[] = [];
afterEach(() => {
  resetClaudeApiHold();
  for (const folder of folders.splice(0)) fs.rmSync(folder, { recursive: true, force: true });
});

function scratch(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  folders.push(dir);
  return dir;
}

function resolver(body: string) {
  const root = scratch("model-version-test-");
  const bin = path.join(root, "model-versions");
  const log = path.join(root, "calls.log");
  const write = (script: string) => fs.writeFileSync(bin, `#!/bin/sh\necho "$@" >> '${log}'\n${script}\n`, { mode: 0o700 });
  write(body);
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean) : []);
  return { bin, env: { HOME: os.homedir(), PATH: "/usr/bin:/bin", TOOLBOX_MODEL_VERSIONS_BIN: bin } as NodeJS.ProcessEnv, write, calls };
}

function fakeClaude(env: NodeJS.ProcessEnv, limit = false) {
  const dir = scratch("plaud-fake-claude-");
  const record = path.join(dir, "record.log");
  const bin = path.join(dir, "claude");
  fs.writeFileSync(bin, `#!${process.execPath}
const fs = require("node:fs");
let stdin = "";
process.stdin.on("data", (c) => (stdin += c));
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
  const ran = () => (fs.existsSync(record) ? fs.readFileSync(record, "utf8").split("\n").filter(Boolean) : []);
  return { env: { ...env, CLAUDE_SUBSCRIPTION_BIN: bin }, ran };
}

function apiStub() {
  const models: string[] = [];
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    const { model } = JSON.parse(String(init?.body));
    models.push(model);
    return new Response(JSON.stringify({ model, content: [{ type: "tool_use", name: "plaud_labels", input: { participants: ["From The API"] } }] }));
  }) as unknown as typeof fetch;
  return { models, fetchImpl };
}

const labelerFor = (model: string, env: NodeJS.ProcessEnv, fetchImpl?: typeof fetch, anthropicKey?: string) =>
  createLabeler({ model, effort: "high", anthropicKey, openaiBaseUrl: "https://o.test/v1", anthropicBaseUrl: "https://a.test", fetchImpl, env });

describe("the resolver", () => {
  it("is asked once more after a failure, by route and family only", async () => {
    const r = resolver("echo 'catalog missing' >&2; exit 2");
    await expect(resolveModel("claude", "haiku", r.env)).rejects.toThrow(/claude.*haiku.*catalog missing/);
    expect(r.calls()).toEqual(["resolve claude haiku", "resolve claude haiku"]);
  });

  it("is refused when it is missing, slow, silent or names another model", async () => {
    const env = { ...resolver("exit 0").env, TOOLBOX_MODEL_VERSIONS_BIN: "/nonexistent/model-versions" };
    await expect(resolveModel("claude-api", "haiku", env)).rejects.toBeInstanceOf(ModelResolveError);
    for (const script of ["sleep 5; echo claude-haiku-9-9", "echo claude-sonnet-9-9", "echo", "echo claude-haiku-9-9 extra words", "echo gpt-9-luna"]) {
      await expect(resolveModel("claude-api", "haiku", resolver(script).env, { timeoutMs: 300 }), script).rejects.toBeInstanceOf(ModelResolveError);
    }
  });

  it("gets no API key or token", async () => {
    const r = resolver('env | grep -E "API_KEY|TOKEN|OAUTH" >&2 && exit 4; echo claude-haiku-9-9');
    const env = { ...r.env, ANTHROPIC_API_KEY: "fixture-a", OPENAI_API_KEY: "fixture-b", ANTHROPIC_AUTH_TOKEN: "fixture-c", CLAUDE_CODE_OAUTH_TOKEN: "fixture-d", NOTION_TOKEN: "fixture-e" };
    await expect(resolveModel("claude-api", "haiku", env)).resolves.toBe("claude-haiku-9-9");
  });

  it("shows what a family word resolves to and leaves an explicit id as written", async () => {
    const r = resolver("echo claude-haiku-9-9");
    await expect(describeModel("claude", "haiku", r.env)).resolves.toBe("haiku -> claude-haiku-9-9");
    await expect(describeModel("claude", "claude-haiku-4-5", r.env)).resolves.toBe("claude-haiku-4-5");
  });
});

describe.each(["claude", "claude-api"] as const)("labels on the %s route", (route) => {
  const setup = (script: string, model = "haiku") => {
    const r = resolver(script);
    const c = fakeClaude(r.env);
    const api = apiStub();
    const labeler = route === "claude" ? labelerFor(model, c.env, api.fetchImpl, "fixture-not-a-key")
      : new AnthropicLabeler({ apiKey: "k", baseUrl: "https://a.test", model, env: r.env, fetchImpl: api.fetchImpl });
    return { r, labeler, used: () => (route === "claude" ? c.ran() : api.models), other: () => (route === "claude" ? api.models : c.ran()) };
  };

  it("use the newest Haiku for every recording, with no restart", async () => {
    const { r, labeler, used, other } = setup("echo claude-haiku-9-1");
    await labeler.label(INPUT);
    r.write("echo claude-haiku-9-2");
    await labeler.label(INPUT);
    expect(used()).toEqual(["claude-haiku-9-1", "claude-haiku-9-2"]);
    expect(r.calls()).toEqual([`resolve ${route} haiku`, `resolve ${route} haiku`]);
    expect(other()).toEqual([]);
  });

  it("start nothing on either route when the family cannot be resolved", async () => {
    const { labeler, used, other } = setup(`test "$2" = ${route} || { echo claude-haiku-9-3; exit; }; echo 'no haiku in catalog' >&2; exit 2`);
    await expect(labeler.label(INPUT)).rejects.toThrow(/no haiku in catalog/);
    expect([used(), other()]).toEqual([[], []]);
  });

  it("leave one receipt naming the model that answered, only for a recording being processed", async () => {
    const { r, labeler } = setup("echo claude-haiku-9-1");
    await labeler.label(INPUT);
    await labeler.label({ ...INPUT, recordingId: "synthetic-recording" });
    const billing = route === "claude" ? "subscription" : "api";
    expect(r.calls().filter((call) => call.startsWith("record"))).toEqual([
      `record plaud-labels --source plaud --billing ${billing} --effective claude-haiku-9-1 --request synthetic-recording`
    ]);
  });

  it("keep the labels when the receipt command cannot even start", async () => {
    const env = { TOOLBOX_MODEL_VERSIONS_BIN: "/etc/hosts/not-a-folder" };
    await expect(recordEffectiveModel({ billing: "api", models: ["claude-haiku-9-1"] }, "synthetic-recording", env)).resolves.toBeUndefined();
  });

  it("keep an explicitly named model and never ask the resolver", async () => {
    const { r, labeler, used } = setup("echo claude-haiku-9-9", "claude-haiku-4-5");
    await labeler.label(INPUT);
    expect(used()).toEqual(["claude-haiku-4-5"]);
    expect(r.calls()).toEqual([]);
  });
});

it("each route takes the newest on its own catalog when the subscription is at its usage limit", async () => {
  const r = resolver('case "$2" in claude) echo claude-haiku-9-1;; claude-api) echo claude-haiku-9-3;; esac');
  const c = fakeClaude(r.env, true);
  const api = apiStub();
  const labeler = new ClaudeLabeler({ model: "Haiku", env: c.env, apiKey: "k", apiBaseUrl: "https://a.test", fetchImpl: api.fetchImpl, log: () => {} });
  await expect(labeler.label({ ...INPUT, recordingId: "synthetic-recording" })).resolves.toEqual({ participants: ["From The API"] });
  expect(c.ran()).toEqual(["claude-haiku-9-1"]);
  expect(api.models).toEqual(["claude-haiku-9-3"]);
  expect(r.calls().filter((call) => call.startsWith("record"))).toEqual([
    "record plaud-labels --source plaud --billing api --effective claude-haiku-9-3 --attempt fallback --request synthetic-recording"
  ]);
});

describe("ingest", () => {
  it("names the recording to the labeler only when it is being written", async () => {
    const seen: Array<string | undefined> = [];
    for (const dryRun of [true, false]) {
      const plaud = new FakePlaud();
      plaud.add({ id: "synthetic" });
      await runIngest({ profile: "fixture", owner: "Alex Example", startAfter: new Date("2026-09-26T00:00:00Z"),
        plaud, notion: new FakeNotion(), state: emptyState(), dryRun, save: () => {}, log: () => {},
        labeler: { label: async (input) => { seen.push(input.recordingId); return { participants: [] }; } } });
    }
    expect(seen).toEqual([undefined, "synthetic"]);
  });

  it("stops and keeps the recording pending instead of writing unlabeled rows when the family cannot be resolved", async () => {
    const r = resolver("echo 'catalog missing' >&2; exit 2");
    const c = fakeClaude(r.env);
    const plaud = new FakePlaud();
    plaud.add({ id: "synthetic" });
    const notion = new FakeNotion();
    const deps = { profile: "fixture", owner: "Alex Example", startAfter: new Date("2026-09-26T00:00:00Z"),
      plaud, notion, state: emptyState(), labeler: labelerFor("haiku", c.env), save: () => {}, log: () => {} };
    for (let attempt = 0; attempt < 8; attempt++) {
      const result = await runIngest(deps);
      expect(result.written).toEqual([]);
      expect(result.errors.join("\n")).toMatch(/route claude, family haiku.*catalog missing/);
    }
    expect(notion.rows).toHaveLength(0);
    expect(Object.values(deps.state.files).every((f) => f.llmAttempts === 0)).toBe(true);
  });
});

const scanner = path.join(os.userInfo().homedir, "code/Toolbox/bin/model-versions");

it.skipIf(!fs.existsSync(scanner))("production source names no model version", () => {
  const { status, stdout, stderr } = spawnSync(scanner, ["scan", "--root", path.resolve(import.meta.dirname, "..")], { encoding: "utf8" });
  expect(status, stdout + stderr).toBe(0);
});
