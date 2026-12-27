import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isAnthropicModel } from "./constants.js";
import { redactSecrets } from "./redact.js";

const SOL_FAMILY = /^gpt-\d+(?:\.\d+)*-sol$/;
const GROK_MODEL = /^grok-\d+(?:\.\d+)*$/;

export interface ServiceSelection {
  readonly engine: "sol" | "claude";
  readonly generation: string;
  readonly claudeApi?: true;
  readonly subscriptionOnly?: true;
  readonly route?: SwitchboardRoute;
}

export class ServiceModelError extends Error {
  constructor(message: string, readonly usageLimit = false) {
    super(message);
    this.name = "ServiceModelError";
  }
}

export class ServiceHoldError extends ServiceModelError {
  constructor(why: string) {
    super(`The switchboard is holding this service (${redactSecrets(why)}); notes wait until it hands out a route`);
    this.name = "ServiceHoldError";
  }
}

export function serviceSelection(env: NodeJS.ProcessEnv = process.env): ServiceSelection {
  const policy = policySelection(env);
  const route = switchboardRoute(env)?.route;
  if (!route) return policy;
  const engine = route.startsWith("claude-") ? "claude" : "sol";
  return engine === policy.engine ? policy : Object.freeze({ engine, generation: `${policy.generation}:${route}` });
}

function policySelection(env: NodeJS.ProcessEnv): ServiceSelection {
  const file = env.TOOLBOX_SERVICE_ENGINE_FILE || path.join(os.homedir(), ".toolbox", "service-engine.json");
  let descriptor: number;
  try {
    descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return Object.freeze({ engine: "claude", generation: "baseline" });
    }
    throw new ServiceModelError("Service engine policy is unreadable");
  }
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.size > 8192) throw new Error();
    const value = JSON.parse(fs.readFileSync(descriptor, "utf8"));
    if (!value || value.version !== 1 || !["sol", "claude"].includes(value.engine)
        || typeof value.generation !== "string" || !value.generation
        || typeof value.updated_at !== "string" || !Number.isFinite(Date.parse(value.updated_at))) throw new Error();
    return Object.freeze({ engine: value.engine, generation: value.generation });
  } catch {
    throw new ServiceModelError("Service engine policy is invalid");
  } finally {
    fs.closeSync(descriptor);
  }
}

export type ClaudeBilling = "default" | "api" | "subscription-only";

const BILLING_MARKERS: ReadonlyArray<readonly [string, ClaudeBilling]> = [
  ["claude-api\n", "api"],
  ["claude-subscription-only\n", "subscription-only"]
];

const ROUTES_FRESH_MS = 30 * 60_000;
const ROUTE_NAME = /^(?:claude-(sub|api)(@[a-z0-9][a-z0-9-]*)?|chatgpt-(?:sub|api)|grok-sub)$/;
const API_KEY_NAME = /^ANTHROPIC_[A-Z0-9_]*KEY[A-Z0-9_]*$/;

export interface SwitchboardRoute {
  readonly route: string;
  readonly billing: "api" | "subscription-only" | "grok" | "chatgpt";
  readonly configDir: string | null;
  readonly apiKeyName: string;
}

function publishedRoute(env: NodeJS.ProcessEnv, now: number): Record<string, unknown> | null {
  const file = path.join(env.HOME || os.homedir(), ".toolbox", "switchboard", "service-routes.json");
  let descriptor: number | undefined;
  try {
    descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.size > 65536 || stat.mode & 0o077 || (process.getuid && stat.uid !== process.getuid())) return null;
    const value = JSON.parse(fs.readFileSync(descriptor, "utf8"));
    if (value?.version !== 1 || !(now - Date.parse(value.at) <= ROUTES_FRESH_MS)) return null;
    const entry = value.services?.plaud;
    return entry && typeof entry === "object" ? entry : null;
  } catch {
    return null;
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

export function switchboardRoute(env: NodeJS.ProcessEnv, now = Date.now()): SwitchboardRoute | null {
  const entry = publishedRoute(env, now);
  if (entry?.held === true) throw new ServiceHoldError(typeof entry.why === "string" ? entry.why : "no reason given");
  const route = entry?.route;
  const named = typeof route === "string" ? ROUTE_NAME.exec(route) : null;
  if (!entry || !named) return null;
  const name = named[0];
  if (name === "grok-sub" || name === "chatgpt-sub" || name === "chatgpt-api") {
    return Object.freeze({ route: name, billing: name === "grok-sub" ? "grok" : "chatgpt", configDir: null, apiKeyName: "ANTHROPIC_API_KEY" });
  }
  const kind = named[1];
  const account = named[2];
  const configDir = account && kind === "sub" ? entry.claude_config_dir : null;
  const apiKeyName = account && kind === "api" ? entry.api_key_name : "ANTHROPIC_API_KEY";
  const folderMissing = configDir === null && account !== undefined && kind === "sub";
  if (folderMissing || (configDir !== null && (typeof configDir !== "string" || !path.isAbsolute(configDir)))
      || typeof apiKeyName !== "string" || !API_KEY_NAME.test(apiKeyName)) {
    throw new ServiceModelError(`The switchboard route ${name} for this service is incomplete`);
  }
  return Object.freeze({ route: name, billing: kind === "api" ? "api" : "subscription-only", configDir, apiKeyName });
}

export function claudeBilling(env: NodeJS.ProcessEnv): ClaudeBilling {
  const chosen = switchboardRoute(env);
  if (chosen && (chosen.billing === "api" || chosen.billing === "subscription-only")) return chosen.billing;
  const file = path.join(env.HOME || os.homedir(), ".toolbox", "claude-service-billing-plaud");
  let descriptor: number;
  try {
    descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "default";
    throw new ServiceModelError("Claude service billing policy is unreadable");
  }
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.mode & 0o077 || (process.getuid && stat.uid !== process.getuid())) throw new Error();
    const known = BILLING_MARKERS.find(([marker]) => marker.length === stat.size);
    if (!known) throw new Error();
    const data = Buffer.alloc(known[0].length + 1);
    if (fs.readSync(descriptor, data, 0, data.length, 0) !== known[0].length
        || data.toString("utf8", 0, known[0].length) !== known[0]) throw new Error();
    return known[1];
  } catch {
    throw new ServiceModelError("Claude service billing policy is invalid");
  } finally {
    fs.closeSync(descriptor);
  }
}

export function selectionBilling(selection: ServiceSelection): ClaudeBilling {
  if (selection.claudeApi) return "api";
  return selection.subscriptionOnly ? "subscription-only" : "default";
}

export function labelerSelection(model: string, env: NodeJS.ProcessEnv = process.env): ServiceSelection {
  const selection = serviceSelection(env);
  if (selection.engine !== "claude" || !isAnthropicModel(model)) return selection;
  const route = switchboardRoute(env);
  if (route) {
    return Object.freeze(route.billing === "api"
      ? { ...selection, route, claudeApi: true as const }
      : { ...selection, route, subscriptionOnly: true as const });
  }
  const billing = claudeBilling(env);
  if (billing === "api") return Object.freeze({ ...selection, claudeApi: true });
  if (billing === "subscription-only") return Object.freeze({ ...selection, subscriptionOnly: true });
  return selection;
}

export interface ServiceRequest {
  service: string;
  system: string;
  prompt: string;
  schema: object;
  timeoutMs?: number;
  route?: string | null;
}

export function serviceModel(request: ServiceRequest, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const timeoutMs = request.timeoutMs ?? 300000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600000) {
    return Promise.reject(new ServiceModelError("Invalid service model timeout"));
  }
  const input = JSON.stringify({ version: 1, service: request.service, system: request.system,
    prompt: request.prompt, schema: request.schema, timeout_ms: timeoutMs });
  const bound = 2 * 1024 * 1024;
  if (Buffer.byteLength(input) > bound) return Promise.reject(new ServiceModelError("Service request exceeded bound"));
  const route = switchboardRoute(env)?.route ?? null;
  if (request.route !== undefined && request.route !== route) {
    return Promise.reject(new ServiceModelError("The switchboard route for this service changed; holding"));
  }
  const transport = route === "grok-sub" ? "grok" : route === "chatgpt-api" ? "codex-api" : "codex";
  const engine = transport === "grok" ? "grok" : "codex";
  const limit = { codex: "Codex subscription usage limit", "codex-api": "ChatGPT API usage limit", grok: "Grok Build usage limit" }[transport];
  return new Promise((resolve, reject) => {
    const binary = env.TOOLBOX_SERVICE_MODEL_BIN || path.join(os.homedir(), ".local", "bin", "service-model");
    const childEnv = Object.fromEntries(Object.entries(env).filter(([name]) =>
      !/^(?:NOTION_TOKEN|OPENAI_API_KEY|ANTHROPIC_[A-Z0-9_]*KEY)/i.test(name)));
    const child = spawn(binary, [transport], { env: childEnv, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let failure: ServiceModelError | undefined;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    const kill = (signal: NodeJS.Signals) => {
      try { if (child.pid) process.kill(-child.pid, signal); } catch {}
    };
    const stop = (message: string) => {
      if (failure) return;
      failure ??= new ServiceModelError(message);
      kill("SIGTERM");
      escalation = setTimeout(() => kill("SIGKILL"), 1000);
    };
    const timer = setTimeout(() => stop("Service model timed out"), timeoutMs + 2000);
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > bound) stop("Service response exceeded bound");
      else chunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > bound) stop("Service response exceeded bound");
    });
    child.stdin.on("error", () => {});
    child.on("error", () => {
      clearTimeout(timer);
      clearTimeout(escalation);
      reject(new ServiceModelError("Service model transport unavailable"));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      clearTimeout(escalation);
      kill("SIGKILL");
      if (failure) return reject(failure);
      if (code !== 0) return reject(new ServiceModelError(code === 2 ? limit : "Service model failed", code === 2));
      try {
        const reply = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!reply || reply.version !== 1 || reply.engine !== engine || !(engine === "grok" ? GROK_MODEL : SOL_FAMILY).test(String(reply.model))
            || typeof reply.text !== "string" || !reply.text.trim()) throw new Error();
        resolve(reply.text);
      } catch {
        reject(new ServiceModelError("Invalid service model response"));
      }
    });
    child.stdin.end(input);
  });
}
