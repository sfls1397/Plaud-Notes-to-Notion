import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll } from "vitest";

const scratchHome = fs.mkdtempSync(path.join(os.tmpdir(), "plaud-test-home-"));
process.env.HOME = scratchHome;
for (const name of Object.keys(process.env)) {
  if (name.startsWith("TOOLBOX_")) delete process.env[name];
}

afterAll(() => {
  fs.rmSync(scratchHome, { recursive: true, force: true });
});
