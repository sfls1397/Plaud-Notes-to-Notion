import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { anthropicKey, buildProfileRuntime, openaiKey } from "../src/runtime.js";
import { MemorySecretStore, readSecret, secretEnvName } from "../src/secrets.js";

const FAKE_ENV_TOKEN = "fake-env-notion-token";
const FAKE_KEYCHAIN_TOKEN = "fake-keychain-notion-token";

const profile = parseConfig({
  profiles: { peter: { owner: "Alex Example", notionDataSourceId: "0".repeat(32), startAfter: "2026-01-01T00:00:00Z" } }
}).profiles.peter;

async function notionTokenUsed(env: NodeJS.ProcessEnv, keychain: Record<string, string>): Promise<string> {
  const store = new MemorySecretStore();
  for (const [k, v] of Object.entries(keychain)) await store.set(k, v);
  const rt = await buildProfileRuntime({ name: "peter", profile, config: parseConfig({}), store, env, needPlaud: false, needLabeler: false });
  return (rt.notion as unknown as { options: { token: string } }).options.token;
}

describe("secrets", () => {
  it("come from the profile's own variable before the Keychain, and never from another profile's", async () => {
    const store = new MemorySecretStore();
    await store.set("notion:peter", FAKE_KEYCHAIN_TOKEN);
    expect(await readSecret(store, "notion:peter", { NOTION_TOKEN_PETER: FAKE_ENV_TOKEN })).toBe(FAKE_ENV_TOKEN);
    for (const blank of [undefined, "", "  \n"]) {
      expect(await readSecret(store, "notion:peter", { NOTION_TOKEN_PETER: blank })).toBe(FAKE_KEYCHAIN_TOKEN);
    }
    expect(await readSecret(store, "notion:work-2", { NOTION_TOKEN_WORK_2: FAKE_ENV_TOKEN })).toBe(FAKE_ENV_TOKEN);
    expect(await readSecret(store, "notion:tim", { NOTION_TOKEN_PETER: FAKE_ENV_TOKEN })).toBeNull();
  });

  it("never take a Plaud session from the environment", () => {
    expect(secretEnvName("plaud:peter")).toBeNull();
  });

  it("give the daemon its Notion token, or an error that names the command that sets it", async () => {
    expect(await notionTokenUsed({ NOTION_TOKEN_PETER: FAKE_ENV_TOKEN }, {})).toBe(FAKE_ENV_TOKEN);
    expect(await notionTokenUsed({}, { "notion:peter": FAKE_KEYCHAIN_TOKEN })).toBe(FAKE_KEYCHAIN_TOKEN);
    await expect(notionTokenUsed({}, {})).rejects.toThrow(/set-secret notion --profile peter/);
  });

  it.each([["anthropic", anthropicKey], ["openai", openaiKey]] as const)("take the %s key in order: the profile's variable, its Keychain key, the shared variable, the shared Keychain key", async (kind, read) => {
    const name = `${kind.toUpperCase()}_API_KEY`;
    const sources = [
      { env: { [`${name}_PETER`]: "own variable" } }, { keychain: { [`${kind}:peter`]: "own keychain" } },
      { env: { [name]: "shared variable" } }, { keychain: { [kind]: "shared keychain" } }
    ];
    const found: Array<string | undefined> = [];
    for (let first = 0; first < sources.length; first++) {
      const store = new MemorySecretStore();
      let env = {};
      for (const source of sources.slice(first)) {
        env = { ...env, ...source.env };
        for (const [account, value] of Object.entries(source.keychain ?? {})) await store.set(account, value);
      }
      found.push(await read(store, "peter", env));
    }
    expect(found).toEqual(["own variable", "own keychain", "shared variable", "shared keychain"]);
  });
});
