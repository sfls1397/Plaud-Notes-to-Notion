import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { AnthropicLabeler, ClaudeLabeler, OpenAiLabeler } from "../src/llm.js";
import { buildProfileRuntime } from "../src/runtime.js";
import { MemorySecretStore } from "../src/secrets.js";

const INPUT = { owner: "Alex Example", plaudTitle: "t", summaryMarkdown: "s", transcriptText: "x", knownParticipants: [] };

describe("OpenAiLabeler", () => {
  it("asks OpenAI not to store the request (store: false) and returns participants", async () => {
    let body: Record<string, unknown> = {};
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      body = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ output_text: JSON.stringify({ participants: ["Sam"] }) }));
    }) as unknown as typeof fetch;
    const labeler = new OpenAiLabeler({ apiKey: "k", baseUrl: "https://api.test/v1", model: "gpt-6-luna", effort: "high", fetchImpl });
    const out = await labeler.label(INPUT);
    expect(body.store).toBe(false);
    expect(body.reasoning).toEqual({ effort: "high" });
    expect(out.participants).toEqual(["Sam"]);
  });
});

describe("AnthropicLabeler", () => {
  it("requests high effort and allows thinking before the plaud_labels tool call", async () => {
    let url = "";
    let headers: Record<string, string> = {};
    let body: Record<string, unknown> = {};
    const fetchImpl = (async (u: string, init?: RequestInit) => {
      url = u;
      headers = init?.headers as Record<string, string>;
      body = JSON.parse(String(init?.body));
      return new Response(
        JSON.stringify({
          content: [
            { type: "thinking", thinking: "", signature: "sig" },
            { type: "text", text: "Labeling." },
            { type: "tool_use", id: "toolu_1", name: "plaud_labels", input: { participants: ["Sam", 3, "Dana - Acme"] } }
          ]
        })
      );
    }) as unknown as typeof fetch;
    const labeler = new AnthropicLabeler({ apiKey: "k", baseUrl: "https://api.test/", model: "claude-haiku-5-5", fetchImpl });
    const out = await labeler.label(INPUT);
    expect(url).toBe("https://api.test/v1/messages");
    expect(headers["x-api-key"]).toBe("k");
    expect(headers["anthropic-version"]).toBe("2023-06-01");
    expect(body.model).toBe("claude-haiku-5-5");
    expect(body.output_config).toEqual({ effort: "high" });
    expect(body.max_tokens).toBe(8192);
    expect(body.tools).toMatchObject([{ name: "plaud_labels" }]);
    expect(body.tool_choice).toEqual({ type: "auto" });
    expect(out.participants).toEqual(["Sam", "Dana - Acme"]);
  });

  it("fails for good on a rejected key, and only for now on a busy server or a reply with no labels", async () => {
    for (const [status, transient] of [[401, false], [529, true], [429, true], [200, true]] as const) {
      const fetchImpl = (async () => new Response(JSON.stringify({ content: [{ type: "text", text: "hi" }] }), { status })) as unknown as typeof fetch;
      const labeler = new AnthropicLabeler({ apiKey: "k", baseUrl: "https://api.test", model: "claude-haiku-5-5", fetchImpl });
      await expect(labeler.label(INPUT), String(status)).rejects.toMatchObject({ name: "LlmError", transient });
    }
  });
});

describe("buildProfileRuntime labeler key", () => {
  const profile = parseConfig({
    profiles: { p: { owner: "Alex Example", notionDataSourceId: "0".repeat(32), startAfter: "2026-01-01T00:00:00Z" } }
  }).profiles.p;
  let claude = process.execPath;
  const build = async (llmModel: string, secrets: Record<string, string>) => {
    const store = new MemorySecretStore();
    await store.set("notion:p", "n");
    for (const [k, v] of Object.entries(secrets)) await store.set(k, v);
    const config = parseConfig({ llmModel });
    return buildProfileRuntime({ name: "p", profile, config, store, env: { HOME: "/nonexistent", CLAUDE_SUBSCRIPTION_BIN: claude }, needPlaud: false, needLabeler: true });
  };
  it("Haiku runs on the Claude subscription: the Anthropic key is optional (its limit fallback), Claude Code is required", async () => {
    await expect(build("claude-haiku-5-5", { openai: "o" })).resolves.toBeDefined();
    expect((await build("claude-haiku-5-5", { anthropic: "a" })).labeler).toBeInstanceOf(ClaudeLabeler);
    claude = "/nonexistent/claude";
    try {
      await expect(build("claude-haiku-5-5", { anthropic: "a" })).rejects.toThrow(/Claude Code is not runnable/);
    } finally {
      claude = process.execPath;
    }
  });
  it("names set-secret openai when Luna is configured and the key is missing", async () => {
    await expect(build("gpt-6-luna", { anthropic: "a" })).rejects.toThrow(/set-secret openai/);
    await expect(build("gpt-6-luna", { openai: "o" })).resolves.toBeDefined();
  });
});
