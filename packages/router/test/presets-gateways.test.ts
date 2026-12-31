import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { startAdmin } from "../src/admin.ts";
import { DEFAULTS, type Config, type OpenAiCompatibleProvider, type ProviderModel as ModelEntry } from "../src/config.ts";
import { Logger } from "../src/log.ts";
import { PRESETS } from "../src/presets.ts";
import { OpenAiCompatibleAdapter } from "../src/providers/openai/index.ts";
import { RequestLog } from "../src/requestlog.ts";

// Trimmed from the live lists, 2026-12-27.
const INFERHUB = { object: "list", data: [
  { id: "cbcn/minimax-m4", owned_by: "cbcn", input_token_limit: 1000000, max_output_tokens: 128000, reasoning_levels: ["low", "medium", "high", "xhigh", "max"] },
  { id: "ocg/minimax-m4", owned_by: "ocg", input_token_limit: 1000000, reasoning_levels: ["low", "medium", "high", "xhigh", "max"] },
  { id: "minimax-m4", owned_by: "alias", supports_cache: false },
  { id: "a/mixed", owned_by: "a", input_token_limit: 200, reasoning_levels: ["low"] },
  { id: "b/mixed", owned_by: "b", input_token_limit: 100, reasoning_levels: ["high"] },
  { id: "mixed", owned_by: "alias" },
  { id: "lonely", owned_by: "alias" },
] };
const MAGPIE = { data: [
  { id: "auto/claude-opus-5-6", name: "Claude Opus 5.6", context_length: 1000000, reasoning: true, supported_parameters: ["tools", "tool_choice", "reasoning"], reasoning_levels: ["low", "medium", "high", "xhigh", "max"] },
  { id: "auto/no-levels", reasoning: true, supported_parameters: ["tools", "tool_choice", "reasoning"], reasoning_levels: [] },
  { id: "auto/odd", reasoning_levels: ["none", "turbo", "max"] },
] };
const OPENROUTER = { data: [
  { id: "v/effort", name: "E", context_length: 128000, supported_parameters: ["reasoning_effort"] },
  { id: "v/none", supported_parameters: ["tools"] },
  { id: "v/bare" },
] };

const seen: Record<string, unknown>[] = [];
let list: unknown = INFERHUB;
const upstream = http.createServer((req, res) => {
  if (req.method === "GET") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(list));
  let raw = "";
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", () => {
    seen.push(JSON.parse(raw));
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end([{ choices: [{ delta: { content: "Hi" }, finish_reason: "stop" }] }, { choices: [], usage: { prompt_tokens: 3, completion_tokens: 1 } }].map((r) => `data: ${JSON.stringify(r)}\n\n`).join("") + "data: [DONE]\n\n");
  });
});
await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${(upstream.address() as { port: number }).port}/v1`;

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ripple-gateways-"));
process.env.CLAUDERIPPLE_HOME = home;
process.env.CLAUDE_SETTINGS_PATH = path.join(home, "claude-settings.json");
const cfg: Config = { ...DEFAULTS, admin: { port: 0 }, providers: {} };
const configFile = path.join(home, "config.json");
fs.writeFileSync(configFile, JSON.stringify(cfg));
const log = new Logger(null, 1_000_000, 1, false);
const admin = await startAdmin({ config: () => cfg, configFile, log, stats: () => ({ inFlight: 0, messagesInFlight: 0, started: 0, completed: 0, failed: 0 }), health: () => 0, version: "0.0.0-test", requests: new RequestLog(path.join(home, "requests.jsonl")) });
after(() => { admin.close(); upstream.close(); fs.rmSync(home, { recursive: true, force: true }); });

async function probe(payload: unknown, preset: string): Promise<ModelEntry[]> {
  list = payload;
  const response = await fetch(`http://127.0.0.1:${admin.port}/api/providers/probe`, { method: "POST", headers: { "content-type": "application/json", origin: `http://127.0.0.1:${admin.port}` }, body: JSON.stringify({ type: "openai-compatible", url: base, modelsUrl: `${base}/models`, preset }) });
  const body = await response.json() as { models: ModelEntry[] };
  seen.length = 0; // the probe's own test request
  return body.models;
}
const by = (models: ModelEntry[], id: string) => models.find((m) => m.id === id)!;

test("the three gateway presets speak Chat Completions with a bearer key", () => {
  for (const [id, url] of [["inferhub", "https://api.inferhub.dev/v1"], ["lutheos", "https://lutheos.com/v1"], ["magpie", "http://127.0.0.1:3425/v1"]]) {
    const preset = PRESETS.find((p) => p.id === id)!;
    assert.equal(preset.kind, "openai-compatible", id);
    assert.equal(preset.anthropicBaseUrl, url);
    assert.equal(preset.modelsUrl, `${url}/models`);
    assert.equal(preset.authHeader, "authorization-bearer");
    assert.equal(preset.wire, undefined);
  }
});

test("discovery reads InferHub's levels and limits, and an alias takes what its pool agrees on", async () => {
  const models = await probe(INFERHUB, "inferhub");
  for (const id of ["cbcn/minimax-m4", "minimax-m4"]) {
    assert.deepEqual(by(models, id).effortLevels, ["low", "medium", "high", "xhigh", "max"], id);
    assert.equal(by(models, id).contextWindow, 1000000, id);
  }
  assert.equal(by(models, "mixed").effortLevels, undefined);
  assert.equal(by(models, "mixed").contextWindow, 100);
  assert.equal(by(models, "lonely").effortLevels, undefined);
});

test("a stated ladder wins over supported_parameters; vendors without it are unchanged", async () => {
  const magpie = await probe(MAGPIE, "magpie");
  assert.deepEqual(by(magpie, "auto/claude-opus-5-6").effortLevels, ["low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(by(magpie, "auto/no-levels").effortLevels, []);
  assert.deepEqual(by(magpie, "auto/odd").effortLevels, ["none", "max"]);
  const router = await probe(OPENROUTER, "openrouter");
  assert.deepEqual(by(router, "v/effort"), { id: "v/effort", name: "E", effortLevels: ["low", "medium", "high"], contextWindow: 128000 });
  assert.deepEqual(by(router, "v/none").effortLevels, []);
  assert.equal(by(router, "v/bare").effortLevels, undefined);
});

/** The provider as the dashboard's form builds it from a preset (ui/app.js `draftProvider`). */
async function turn(presetId: string, model: ModelEntry, effort: string): Promise<string> {
  const levels = PRESETS.find((p) => p.id === presetId)!.effortLevels;
  const provider: OpenAiCompatibleProvider = { type: "openai-compatible", url: base, preset: presetId, caps: { effortLevels: levels, reasoning: levels.length ? "effort" : "none" }, models: [model] };
  const adapter = new OpenAiCompatibleAdapter(presetId, provider, log);
  const front = http.createServer((req, res) => void adapter.handle(req, res, "/v1/messages", { model: "claude", stream: true, messages: [{ role: "user", content: "hi" }] }, model.id, effort));
  await new Promise<void>((resolve) => front.listen(0, "127.0.0.1", resolve));
  const text = await (await fetch(`http://127.0.0.1:${(front.address() as { port: number }).port}/`, { method: "POST" })).text();
  front.close();
  return text;
}

test("a probed model's chosen effort reaches Chat Completions and the answer streams back", async () => {
  for (const [preset, payload, id] of [["inferhub", INFERHUB, "minimax-m4"], ["magpie", MAGPIE, "auto/claude-opus-5-6"]] as const) {
    const model = by(await probe(payload, preset), id);
    const text = await turn(preset, model, "xhigh");
    assert.equal(seen.at(-1)!.reasoning_effort, "xhigh", preset);
    assert.equal(seen.at(-1)!.model, id);
    assert.match(text, /event: message_start/);
    assert.match(text, /"text":"Hi"/);
    assert.match(text, /event: message_stop/);
  }
  // Lutheos states no levels in its list, so the preset's ladder carries the effort.
  const lutheos = by(await probe({ data: [{ id: "deepseek-v4.1-flash-abliterated" }] }, "lutheos"), "deepseek-v4.1-flash-abliterated");
  await turn("lutheos", lutheos, "max");
  assert.equal(seen.at(-1)!.reasoning_effort, "max");
});
