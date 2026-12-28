#!/usr/bin/env node
import { main } from "../dist/cli.js";
import { safeErrorMessage } from "../dist/redact.js";

main()
  .then((code) => {
    process.exit(code);
  })
  .catch((err) => {
    const message = safeErrorMessage(err) || safeErrorMessage(String(err));
    process.stderr.write(`${message}\n`);
    process.exit(1);
  });
