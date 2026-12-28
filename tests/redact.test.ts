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

it("hides every parameter of an Authorization header, not only the first", () => {
  for (const [input, expected] of [
    ['Authorization: Token nonce="synthnonce", token="syntheticvalue"', 'Authorization: Token nonce="[REDACTED]", token="[REDACTED]"'],
    ['Authorization: Token nonce="synthnonce", realm="r", token=syntheticvalue', 'Authorization: Token nonce="[REDACTED]", realm="[REDACTED]", token=[REDACTED]'],
    ['Authorization: Digest username="u", response="syntheticvalue"', 'Authorization: Digest username="[REDACTED]", response="[REDACTED]"'],
    ['{"Authorization":"Token nonce=\\"n\\", token=\\"syntheticvalue\\""}', '{"Authorization":"Token [REDACTED]"}']
  ]) {
    expect(redactSecrets(input)).toBe(expected);
  }
});

it("hides a quoted token that holds a space, comma, brace or bracket", () => {
  for (const held of [" ", ",", "}", "]", '\\"']) {
    for (const [before, after] of [
      ['Authorization: Bearer "', '"'],
      ['Authorization: Token token="', '"'],
      ['Token token="', '" failed'],
      ['Authorization: "', '"'],
      ['{"Authorization":"Bearer ', '"}']
    ]) {
      if (held === '\\"' && before.startsWith("{")) continue;
      expect(redactSecrets(`${before}synthetic${held}value${after}`)).toBe(`${before}[REDACTED]${after}`);
    }
  }
  expect(redactSecrets('Authorization: Bearer "synthetic value')).toBe('Authorization: Bearer "[REDACTED]');
});

it("hides a padded token when the quote after it does not belong to it", () => {
  expect(redactSecrets('header "Authorization: Bearer syntheticvalue=" rejected "x"')).toBe('header "Authorization: Bearer [REDACTED]" rejected "x"');
  expect(redactSecrets("authorization=Basic syntheticvalue==, status=401")).toBe("authorization=Basic [REDACTED] status=401");
});

it("stays fast on long Authorization input that never closes", () => {
  for (const input of [
    `Authorization: Bearer "${"a ".repeat(500000)}`,
    `Authorization: Token token="${"a,".repeat(500000)}`,
    `Authorization: Bearer \\"${"\\".repeat(1000000)}`,
    'authorization: "'.repeat(60000),
    'authorization: Token token="\n'.repeat(40000),
    `Authorization: Token a="b"${', a="b"'.repeat(100000)}`,
    `Authorization: Bearer ${",a".repeat(300000)}`,
    `Authorization: Token x${" ".repeat(1000000)}`
  ]) {
    const started = performance.now();
    redactSecrets(input);
    expect(performance.now() - started).toBeLessThan(1000);
  }
});

it("hides what sits inside its own quotes when the whole header is quoted too", () => {
  for (const input of [
    'authorization: "Token token="syntheticvalue", nonce="syntheticnonce""',
    'authorization: "Bearer "syntheticvalue""',
    'authorization: "Token realm="", token="syntheticvalue""'
  ]) {
    expect(redactSecrets(input)).not.toContain("synthetic");
  }
});

it("hides what follows a comma, an empty parameter or another signing scheme", () => {
  for (const input of [
    "authorization=synthetic,signature=syntheticvalue",
    "Authorization: ApiKey synthetic,id=syntheticvalue",
    'Authorization: OAuth oauth_consumer_key="k", oauth_signature="syntheticvalue"',
    'Authorization: Signature keyId="k", signature="syntheticvalue"',
    "Authorization: AWS4-HMAC-SHA256 Credential=syntheticvalue, SignedHeaders=host, Signature=syntheticvalue",
    'Authorization: Token token=, nonce="syntheticvalue"',
    'Authorization: Digest username*=, response="syntheticvalue"'
  ]) {
    expect(redactSecrets(input)).not.toContain("synthetic");
  }
});

it("hides a whole spaced token when its closing quote is followed by an encoded line break", () => {
  for (const value of ["Bearer synthetic value", "Token synthetic value", "synthetic value"]) {
    for (const space of [2, 0]) {
      const logged = redactSecrets(JSON.stringify(JSON.stringify({ Authorization: value }, null, space)));
      expect(logged).not.toContain("synthetic");
      expect(logged).not.toContain("value");
    }
  }
});

it("hides the parameters left behind after Bearer or an unlisted Authorization scheme", () => {
  for (const [input, expected] of [
    ['Authorization: Bearer token="synthetic value"', 'Authorization: Bearer [REDACTED]"[REDACTED]"'],
    ['Authorization: Bearer token="syntheticone", signature="synthetictwo"', 'Authorization: Bearer [REDACTED]"[REDACTED]", signature="[REDACTED]"'],
    ['Authorization: Hawk id="syntheticid", mac="syntheticmac"', 'Authorization: [REDACTED] [REDACTED], mac="[REDACTED]"'],
    ['Authorization: Hawk id = "syntheticid", mac = "syntheticmac"', 'Authorization: [REDACTED] [REDACTED], mac = "[REDACTED]"'],
    ['Authorization: Bearer token = "synthetic value"', 'Authorization: Bearer [REDACTED] = "[REDACTED]"'],
    ["authorization=Hawk id=syntheticid, mac=syntheticmac", "authorization=[REDACTED] [REDACTED], mac=[REDACTED]"],
    ["Authorization: Example mac=syntheticvalue", "Authorization: [REDACTED] [REDACTED]"],
    ["Authorization: Example.V2 mac=syntheticvalue", "Authorization: [REDACTED] [REDACTED]"],
    ['Authorization: syntheticvalue Authorization=Digest realm="syntheticvalue"', 'Authorization: [REDACTED] Authorization=Digest realm="[REDACTED]"'],
    ['Authorization: Basic YTo= status=401', 'Authorization: Basic [REDACTED] status=401'],
    ["Authorization: syntheticvalue, status=401", "Authorization: [REDACTED] status=401"],
    ["Authorization: Digest realm = syntheticvalue", "Authorization: Digest [REDACTED]"],
    ["Authorization: Digest realm = syntheticvalue, nonce=syntheticnonce", "Authorization: Digest [REDACTED], nonce=[REDACTED]"],
    ['{"Authorization":"Bearer token=\\"synthetic value\\"","status":"x"}', '{"Authorization":"Bearer [REDACTED]","status":"x"}']
  ]) {
    expect(redactSecrets(input)).toBe(expected);
  }
});
