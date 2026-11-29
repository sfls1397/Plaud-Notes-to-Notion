import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { claudeBilling, serviceSelection } from "../src/service-engine.js";

it("runs every test against a scratch HOME so a live ~/.toolbox policy file never reaches the tests", () => {
  expect(path.basename(os.homedir())).toMatch(/^plaud-test-home-/);
  expect(process.env.HOME).toBe(os.homedir());
  expect(fs.existsSync(path.join(os.homedir(), ".toolbox"))).toBe(false);
});

it("reads the Claude billing marker and the engine policy from that scratch HOME", () => {
  expect(claudeBilling(process.env)).toBe("default");
  expect(serviceSelection(process.env).engine).toBe("claude");
  expect(Object.keys(process.env).filter((name) => name.startsWith("TOOLBOX_"))).toEqual([]);
});
