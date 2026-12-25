import { expect, it } from "vitest";
import { redactSecrets } from "../src/redact.js";

const NAMES = ["NOTION_TOKEN", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"];

it("hides keys and tokens, whatever the profile suffix or separator", () => {
  for (const name of NAMES) {
    for (const suffix of ["", "_TEAM_1", `_${"A".repeat(256)}`]) {
      for (const separator of ["=", ": ", " \t= "]) {
        expect(redactSecrets(`${name}${suffix}${separator}syntheticvalue`)).toBe(`${name}${suffix}${separator}[REDACTED]`);
      }
    }
    expect(redactSecrets(`${name.toLowerCase()}_team=syntheticvalue`)).not.toContain("syntheticvalue");
  }
  const bareKey = ["sk", "ant", "api03", "FAKETESTONLY".repeat(2)].join("-");
  expect(redactSecrets(`request with ${bareKey} failed`)).not.toContain(bareKey);
});

it("hides an unprefixed token that follows the Authorization scheme word", () => {
  for (const [header, scheme] of [["Authorization: ", "Bearer "], ["authorization=", "Basic "], ['"Authorization":"', "Token "]]) {
    expect(redactSecrets(`${header}${scheme}syntheticvalue`)).toBe(`${header}${scheme}[REDACTED]`);
  }
  expect(redactSecrets("Authorization: syntheticvalue")).toBe("Authorization: [REDACTED]");
  expect(redactSecrets("authorization: Token access_token='syntheticvalue'")).not.toContain("syntheticvalue");
  expect(redactSecrets('{"Authorization":"Bearer syntheticvalue="}')).toBe('{"Authorization":"Bearer [REDACTED]"}');
});

it("hides an Authorization token that is quoted, escaped, named or under ApiKey", () => {
  for (const [before, after] of [
    ['Authorization: Bearer "', '"'],
    ["Authorization: ApiKey ", ""],
    ['Authorization: Token token="', '"'],
    ['Token token="', '"'],
    ['{\\"Authorization\\":\\"Basic ', '\\"}']
  ]) {
    expect(redactSecrets(`${before}synthetic\\/value${after}`)).toBe(`${before}[REDACTED]${after}`);
  }
});

it("hides the token when a second rule also matches inside the same header", () => {
  for (const header of ["Authorization: ApiKey Bearer ", "Authorization: ApiKey refresh_token: ", "Authorization: \\\"Token access_token='"]) {
    expect(redactSecrets(`${header}syntheticvalue`)).not.toContain("syntheticvalue");
  }
});

it("stays fast on a quoted parameter that never closes", () => {
  for (const after of ["", ", nonce", ' expired"', "}"]) {
    const started = performance.now();
    redactSecrets(`Authorization: Token token="${"a".repeat(40)}${after}`);
    expect(performance.now() - started).toBeLessThan(1000);
  }
});

it("stays fast and still redacts after a long run of repeated names", () => {
  for (const name of NAMES) {
    const repeated = `${name}_`.repeat(22000);
    const started = performance.now();
    expect(redactSecrets(`${repeated}\n${name}_TEAM=syntheticvalue`)).toBe(`${repeated}\n${name}_TEAM=[REDACTED]`);
    expect(performance.now() - started).toBeLessThan(1000);
  }
});
