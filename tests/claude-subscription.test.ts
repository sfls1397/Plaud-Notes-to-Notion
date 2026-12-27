import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { subscriptionEnv } from "../src/claude-subscription.js";
import { CLAUDE_API_HOLD_MS, ClaudeLabeler, createLabeler, resetClaudeApiHold } from "../src/llm.js";

const HAIKU = "claude-haiku-5-5";
const LIMIT = "You've hit your weekly limit · resets 9pm";
const INPUT = { owner: "Peter", plaudTitle: "Call", summaryMarkdown: "Dana called.", transcriptText: "Dana: hi", knownParticipants: ["Dana - Acme"] };
const SUBSCRIPTION = { participants: ["Dana - Acme"] };
const API = { participants: ["From The API"] };
const WAITS = { name: "LlmError", usageLimit: true, planLimit: false };

let dir = "";
let clock = 5_000_000;
let apiModels: string[] = [];
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "plaud-claude-"));
  apiModels = [];
  resetClaudeApiHold();
});
afterEach(() => {
  resetClaudeApiHold();
  fs.rmSync(dir, { recursive: true, force: true });
});

interface Script { error?: string; init?: object | null; usage?: object }

function claude(script: Script = {}): void {
  fs.writeFileSync(path.join(dir, "claude"), `#!${process.execPath}
const fs = require("node:fs");
const script = ${JSON.stringify(script)};
process.stdin.resume();
process.stdin.on("end", () => {
  fs.appendFileSync(${JSON.stringify(path.join(dir, "calls"))}, "x");
  fs.writeFileSync(${JSON.stringify(path.join(dir, "seen.json"))}, JSON.stringify({ args: process.argv.slice(2), env: process.env }));
  const init = { type: "system", subtype: "init", apiKeySource: "none", model: "${HAIKU}", ...script.init };
  if (init.apiKeySource === null) delete init.apiKeySource;
  if (script.init !== null) console.log(JSON.stringify(init));
  console.log(JSON.stringify(script.error
    ? { type: "result", is_error: true, result: script.error }
    : { type: "result", is_error: false, result: "", structured_output: { participants: ["Dana - Acme"] }, modelUsage: script.usage ?? { "${HAIKU}": {} } }));
  process.exit(script.error ? 1 : 0);
});
`, { mode: 0o755 });
}

const calls = () => (fs.existsSync(path.join(dir, "calls")) ? fs.readFileSync(path.join(dir, "calls"), "utf8").length : 0);
const labels = () => new Response(JSON.stringify({ content: [{ type: "tool_use", name: "plaud_labels", input: API }] }));
const env = (extra: NodeJS.ProcessEnv = {}) => ({ HOME: dir, PATH: "/usr/bin:/bin", CLAUDE_SUBSCRIPTION_BIN: path.join(dir, "claude"), ...extra });

function labeler(options: { apiKey?: string; respond?: () => Response } = { apiKey: "fixture-not-a-key" }) {
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    apiModels.push(JSON.parse(String(init?.body)).model);
    return (options.respond ?? labels)();
  }) as unknown as typeof fetch;
  return new ClaudeLabeler({ model: HAIKU, env: env(), apiKey: options.apiKey, apiBaseUrl: "https://api.anthropic.com", fetchImpl, now: () => clock, log: () => undefined });
}

describe("labels on the Claude subscription", () => {
  it("runs Claude Code with no credential, tool or setting of ours and never calls the API while it answers", async () => {
    claude();
    const secrets = {
      ANTHROPIC_API_KEY: "fixture", ANTHROPIC_API_KEY_PETER: "fixture", ANTHROPIC_AUTH_TOKEN: "fixture", ANTHROPIC_BASE_URL: "http://example.invalid",
      CLAUDE_CODE_OAUTH_TOKEN: "fixture", CLAUDE_CODE_USE_BEDROCK: "1", AWS_ACCESS_KEY_ID: "fixture", NOTION_TOKEN: "fixture", FIXTURE_UNLISTED: "fixture"
    };
    const fetchImpl = (async () => { throw new Error("the API was called"); }) as unknown as typeof fetch;
    const own = createLabeler({ model: HAIKU, effort: "high", openaiBaseUrl: "https://example.invalid", anthropicBaseUrl: "https://example.invalid",
      anthropicKey: "fixture-not-a-key", fetchImpl, env: env(secrets) });
    await expect(own.label(INPUT)).resolves.toEqual(SUBSCRIPTION);
    await expect(own.label(INPUT)).resolves.toEqual(SUBSCRIPTION);
    expect(calls()).toBe(2);
    const seen = JSON.parse(fs.readFileSync(path.join(dir, "seen.json"), "utf8"));
    const account = os.userInfo().username;
    expect(Object.keys(secrets).filter((name) => name in seen.env)).toEqual([]);
    expect(seen.env).toMatchObject({ HOME: dir, USER: account, LOGNAME: account });
    const flag = (name: string) => seen.args[seen.args.indexOf(name) + 1];
    expect([flag("--model"), flag("--tools"), flag("--setting-sources")]).toEqual([HAIKU, "", ""]);
  });

  it("refuses for good, without the API, a reply not shown to be Haiku on the subscription", async () => {
    const refused: Script[] = [
      { init: { apiKeySource: "ANTHROPIC_API_KEY" } }, { init: { apiKeySource: null } }, { init: null },
      { init: { model: "claude-sonnet-5-5" } }, { usage: { "claude-opus-5-5": {} } }
    ];
    for (const script of refused) {
      claude(script);
      await expect(labeler().label(INPUT), JSON.stringify(script)).rejects.toMatchObject({ name: "LlmError", transient: false, usageLimit: false });
    }
    expect(apiModels).toEqual([]);
  });
});

describe("the Claude API only at the plan's usage limit", () => {
  it("uses the API with the same model for 15 minutes, then the subscription again", async () => {
    claude({ error: LIMIT });
    const own = labeler();
    await expect(own.label(INPUT)).resolves.toEqual(API);
    clock += CLAUDE_API_HOLD_MS - 1;
    await expect(own.label(INPUT)).resolves.toEqual(API);
    expect(calls()).toBe(1);
    claude();
    clock += 2;
    await expect(own.label(INPUT)).resolves.toEqual(SUBSCRIPTION);
    expect(apiModels).toEqual([HAIKU, HAIKU]);
  });

  it("makes every note wait 15 minutes when the API is refused, down or unreachable, at once or after it answered", async () => {
    const outages: Array<[number, () => Response]> = [
      [0, () => new Response(JSON.stringify({ error: { message: "Your credit balance is too low" } }), { status: 400 })],
      [0, () => new Response("{}", { status: 401 })],
      [0, () => new Response("{}", { status: 503 })],
      [0, () => { throw new TypeError("fetch failed"); }],
      [1, () => new Response("{}", { status: 402 })]
    ];
    for (const [answers, outage] of outages) {
      resetClaudeApiHold();
      claude({ error: LIMIT });
      let left = answers;
      const own = labeler({ apiKey: "fixture-not-a-key", respond: () => (left-- > 0 ? labels() : outage()) });
      const [started, asked] = [calls(), apiModels.length];
      for (let i = 0; i < answers; i++) await expect(own.label(INPUT)).resolves.toEqual(API);
      await expect(own.label(INPUT)).rejects.toMatchObject(WAITS);
      clock += CLAUDE_API_HOLD_MS - 1;
      await expect(own.label(INPUT)).rejects.toMatchObject(WAITS);
      expect(calls()).toBe(started + 1);
      claude();
      clock += 2;
      await expect(own.label(INPUT)).resolves.toEqual(SUBSCRIPTION);
      expect(apiModels).toHaveLength(asked + answers + 1);
    }
  });

  it("does not make other notes wait when the API reply for one recording is malformed", async () => {
    claude({ error: LIMIT });
    const own = labeler({ apiKey: "fixture-not-a-key", respond: () => new Response(JSON.stringify({ content: [] })) });
    await expect(own.label(INPUT)).rejects.toMatchObject({ name: "LlmError", usageLimit: false });
    await expect(own.label(INPUT)).rejects.toMatchObject({ name: "LlmError", usageLimit: false });
    expect(apiModels).toHaveLength(2);
  });

  it("waits 15 minutes without the API or another Claude start on a session limit, or on a plan limit with no key", async () => {
    for (const [error, apiKey] of [["5-hour limit reached ∙ resets 3am", "fixture-not-a-key"], ["Session limit reached ∙ resets 3am", "fixture-not-a-key"], [LIMIT, undefined]] as const) {
      resetClaudeApiHold();
      claude({ error });
      const own = labeler({ apiKey });
      const started = calls();
      await expect(own.label(INPUT), error).rejects.toMatchObject({ name: "LlmError", usageLimit: true });
      clock += CLAUDE_API_HOLD_MS - 1;
      await expect(own.label(INPUT), error).rejects.toMatchObject(WAITS);
      expect(calls()).toBe(started + 1);
      clock += 2;
      await expect(own.label(INPUT), error).rejects.toMatchObject({ usageLimit: true });
      expect(calls()).toBe(started + 2);
    }
    expect(apiModels).toEqual([]);
  });

  it("treats a throttle or a sign-in failure as a one-time failure: no API, no wait", async () => {
    for (const error of ["API Error: 429 Server is temporarily limiting requests (not your usage limit)", "API Error: 429 rate_limit_error too many requests", "Not logged in · Please run /login"]) {
      claude({ error });
      const own = labeler();
      const started = calls();
      await expect(own.label(INPUT), error).rejects.toMatchObject({ name: "LlmError", usageLimit: false, planLimit: false });
      await expect(own.label(INPUT), error).rejects.toMatchObject({ usageLimit: false });
      expect(calls()).toBe(started + 2);
    }
    expect(apiModels).toEqual([]);
  });
});

describe("the Claude account in use", () => {
  it("never signs in to the primary account while switch exclude keeps it out, whatever the accounts file says", async () => {
    claude();
    const board = path.join(dir, ".toolbox", "switchboard");
    fs.mkdirSync(board, { recursive: true });
    fs.writeFileSync(path.join(board, "policy.json"), JSON.stringify({ excluded: { plaud: ["claude-sub"] } }));

    await expect(labeler({}).label(INPUT)).rejects.toMatchObject({ name: "LabelerPolicyHold", usageLimit: true });
    expect(calls()).toBe(0);
    fs.writeFileSync(path.join(board, "claude-accounts-in-use.json"), JSON.stringify({ at: new Date().toISOString(), "claude-sub": { folder: "/accounts/second" } }));
    await expect(labeler({}).label(INPUT)).resolves.toEqual(SUBSCRIPTION);
    expect(calls()).toBe(1);
  });

  it("signs in from the switchboard's account folder only while the file is fresh", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "plaud-account-"));
    const file = path.join(home, ".toolbox", "switchboard", "claude-accounts-in-use.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const write = (at: string, folder: string | null) => fs.writeFileSync(file, JSON.stringify({ at, "claude-sub": { folder } }));
    const chosen = () => subscriptionEnv({ HOME: home, CLAUDE_CONFIG_DIR: "/somewhere/else" }).CLAUDE_CONFIG_DIR;

    expect(chosen()).toBeUndefined();
    write(new Date().toISOString(), "/accounts/second");
    expect(chosen()).toBe("/accounts/second");
    write(new Date(Date.now() - 31 * 60_000).toISOString(), "/accounts/second");
    expect(chosen()).toBeUndefined();
    write(new Date().toISOString(), null);
    expect(chosen()).toBeUndefined();
    fs.rmSync(home, { recursive: true, force: true });
  });
});
