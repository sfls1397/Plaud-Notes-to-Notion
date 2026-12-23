import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

it("runs every test against a scratch HOME so a live ~/.toolbox policy file never reaches the tests", () => {
  expect(path.basename(os.homedir())).toMatch(/^plaud-test-home-/);
  expect(process.env.HOME).toBe(os.homedir());
  expect(fs.existsSync(path.join(os.homedir(), ".toolbox"))).toBe(false);
  expect(Object.keys(process.env).filter((name) => name.startsWith("TOOLBOX_"))).toEqual([]);
});
