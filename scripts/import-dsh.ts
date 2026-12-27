// Brings the DeepSeek Harness (DSH) logins into ClaudeRipple. macOS only.
//
//   node scripts/import-dsh.ts [--dry-run]   accounts + providers + the 15-minute sync agent
//   node scripts/import-dsh.ts --sync        accounts only (what the agent runs)
//   node scripts/import-dsh.ts --stop-sync   remove the agent, keep the accounts
//   node scripts/import-dsh.ts --take-over   stop the sync, import WITH refresh tokens
//
// OpenAI rotates the refresh token at every use, so only one app may refresh. DSH is that app until
// --take-over: without it ClaudeRipple gets access tokens only. DSH is never written.
//
// Nothing here prints a token, a key or an account id.

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
// Types only from these two: at run time they pull in npm packages, and the checkout the agent runs
// from may have none. Hence the few lines of them repeated below.
import type { Launchctl } from "../packages/cli/src/launchd.ts";
import type { Config } from "../packages/router/src/config.ts";
import { writeJsonAtomic } from "../packages/router/src/locked-file.ts";
import { PRESETS } from "../packages/router/src/presets.ts";
import { chatgptAccountsPath, readChatGptAccounts, sameIdentity, saveChatGptAccount, updateChatGptAccount } from "../packages/router/src/providers/chatgpt/accounts.ts";
import { identityFromTokens } from "../packages/router/src/providers/chatgpt/auth.ts";

// shortcut: macOS's own Ruby reads the YAML, because the checkout this runs from has no YAML
// library installed; use one if ClaudeRipple ever depends on it.
const YAML_TO_JSON = 'require "yaml"; require "json"; require "date"; '
  + 'STDOUT.write(JSON.generate(YAML.safe_load(STDIN.read.force_encoding("UTF-8"), permitted_classes: [Date, Time], aliases: true)))';

/** The file goes in on stdin and Ruby's own messages, which quote it, are thrown away. */
function parseYaml(text: string): unknown {
  return JSON.parse(execFileSync("/usr/bin/ruby", ["-e", YAML_TO_JSON], {
    input: text, stdio: ["pipe", "pipe", "ignore"], encoding: "utf8", env: {}, timeout: 20_000, maxBuffer: 16 * 1024 * 1024,
  }));
}

export const SYNC_LABEL = "com.clauderipple.dsh-sync";

type Model = { id: string; name: string; effortLevels?: string[]; contextWindow?: number };
const LADDER = ["low", "medium", "high", "xhigh", "max"];
const chatgpt = (id: string, name: string, rawWindow = 272_000, effortLevels = LADDER): Model =>
  // Stored as a discovered model is: the 95% of the raw window that Codex runs with (chatgpt/catalog.ts).
  ({ id, name, effortLevels, contextWindow: Math.floor((rawWindow * 95) / 100) });
/** The list the owner uses in DSH. */
const CHATGPT_MODELS: Model[] = [
  chatgpt("gpt-6.3-astra", "GPT-6.3 Astra"),
  chatgpt("gpt-6.2-sol", "GPT-6.2 Sol", 1_000_000),
  chatgpt("gpt-6.1-terra", "GPT-6.1 Terra", 1_000_000),
  chatgpt("gpt-6.2-astra", "GPT-6.2 Astra"),
  chatgpt("gpt-6.1-sol", "GPT-6.1 Sol", 500_000),
  chatgpt("gpt-6-astra", "GPT-6 Astra"),
  chatgpt("gpt-6-sol", "GPT-6 Sol"),
  chatgpt("gpt-6-luna", "GPT-6 Luna"),
  chatgpt("gpt-5.6-luna", "GPT-5.6 Luna"),
  chatgpt("gpt-5.6-sol", "GPT-5.6 Sol"),
  chatgpt("gpt-5.6-terra", "GPT-5.6 Terra"),
  chatgpt("gpt-5.5", "GPT-5.5", 272_000, LADDER.filter((level) => level !== "max")),
];
const KEY_PROVIDERS: { preset: string; env: string; models: Model[] }[] = [
  { preset: "inferhub", env: "INFERHUB_API_KEY", models: [{ id: "minimax-m4", name: "MiniMax M4", effortLevels: LADDER, contextWindow: 1_000_000 }] },
  { preset: "lutheos", env: "LUTHEOS_API_KEY", models: [{ id: "deepseek-v4.1-flash-abliterated", name: "DeepSeek V4.1 Flash 1214 Abliterated", effortLevels: ["high", "max"] }] },
  {
    preset: "magpie",
    env: "MAGPIE_GATEWAY_KEY",
    models: [
      // An empty ladder means "no effort", which is not the same as leaving it unstated.
      { id: "freecode/free", name: "DeepSeek 4.1 Flash 12-14 (freecode)", effortLevels: [], contextWindow: 200_000 },
      { id: "freecode/muse-ember", name: "Muse Ember 1.1 (freecode)", effortLevels: ["minimal", ...LADDER], contextWindow: 200_000 },
      { id: "freecode/gemini-neon", name: "Gemini Helium (freecode)", effortLevels: [], contextWindow: 200_000 },
    ],
  },
];

const homeDir = (): string => process.env.CLAUDERIPPLE_HOME ?? path.join(os.homedir(), ".clauderipple");

const launchctl: Launchctl = (args) => {
  try {
    execFileSync(process.env.CLAUDERIPPLE_LAUNCHCTL ?? "launchctl", args, { stdio: "ignore", timeout: 20_000 });
    return { ok: true, out: "" };
  } catch {
    return { ok: false, out: "" };
  }
};

/** An error whose message is written here, so it is safe to print. */
class Stop extends Error {}

type Rec = Record<string, unknown>;
const rec = (value: unknown): Rec => (value && typeof value === "object" && !Array.isArray(value) ? (value as Rec) : {});
const str = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined);

type DshAccount = {
  label: string | undefined;
  email: string | undefined;
  accountId: string;
  access: string;
  refresh: string | undefined;
  expiresAt: number;
  invalid: boolean;
};

export function readDsh(dir: string): { accounts: DshAccount[]; keys: Rec } {
  let text: string;
  try {
    text = fs.readFileSync(path.join(dir, ".credentials.yaml"), "utf8");
  } catch (error) {
    throw new Stop(`Non riesco a leggere le credenziali di DSH (${(error as NodeJS.ErrnoException).code ?? "errore"}).`);
  }
  let doc: Rec;
  try {
    doc = rec(parseYaml(text));
  } catch {
    // No detail: a parser's message quotes the lines around the fault, secrets included.
    throw new Stop("Il file delle credenziali di DSH non è YAML valido, oppure /usr/bin/ruby non funziona.");
  }
  if (doc.version !== 1) throw new Stop("Versione del file delle credenziali di DSH non supportata (serve la 1).");
  if (doc.refs !== undefined && doc.refs !== null && rec(doc.refs) !== doc.refs) throw new Stop("La sezione `refs` di DSH ha un formato inatteso.");
  const records = rec(doc.records);
  const route = rec(rec(records["llm-pi-ai/openai-codex"]).payload);
  const active = str(rec(rec(records["multi-account/active"]).payload)["openai-codex"]);
  const found: (DshAccount & { order: number })[] = [];
  for (const [key, record] of Object.entries(records)) {
    if (!/^multi-account\/openai-codex-/.test(key)) continue;
    const payload = rec(rec(record).payload);
    let grant = rec(payload.grant);
    const accountId = str(grant.accountId) ?? str(payload.accountId);
    // DSH refreshes the active account under its route record, which can be the newer grant.
    if ((key === active || key === `multi-account/${active}`) && str(route.accountId) === accountId
      && Number(route.expires) > Number(grant.expires)) grant = route;
    const access = str(grant.access);
    const expiresAt = Number(grant.expires);
    found.push({
      order: Number(payload.order) || 0,
      label: str(payload.label),
      email: str(grant.email) ?? str(payload.email),
      accountId: accountId ?? "",
      access: access ?? "",
      refresh: str(grant.refresh),
      expiresAt,
      invalid: payload.valid === false || payload.expired === true || !access || !accountId || !Number.isFinite(expiresAt),
    });
  }
  return { accounts: found.sort((a, b) => a.order - b.order), keys: rec(doc.refs) };
}

const statePath = (home: string): string => path.join(home, "dsh-import.json");

function readState(home: string): Set<string> {
  try {
    const parsed = rec(JSON.parse(fs.readFileSync(statePath(home), "utf8")));
    if (Array.isArray(parsed.imported)) return new Set(parsed.imported.filter((v): v is string => typeof v === "string"));
  } catch (error) {
    // Unreadable is not empty: an empty set would bring back accounts the owner removed.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Set();
  }
  throw new Stop("Il file di stato dsh-import.json è illeggibile: cancellalo per ripartire.");
}

type Mode = "setup" | "sync" | "take-over";

function importAccounts(home: string, accounts: DshAccount[], mode: Mode, dryRun: boolean, say: (line: string) => void): void {
  const state = readState(home);
  const before = state.size;
  // readChatGptAccounts answers [] for a damaged store, which here would read as "all removed".
  if (fs.existsSync(chatgptAccountsPath(home))) {
    try { JSON.parse(fs.readFileSync(chatgptAccountsPath(home), "utf8")); } catch { throw new Stop("L'archivio degli account ChatGPT è illeggibile."); }
  }
  const tell = mode === "sync" ? () => {} : say;
  let added = 0;
  let updated = 0;
  accounts.forEach((account, index) => {
    const name = account.label ?? account.email ?? `account ${index + 1}`;
    if (account.invalid) return tell(`${name}: non valido o scaduto in DSH, saltato.`);
    // The email the store will see: the token's own.
    const email = identityFromTokens({ accessToken: account.access }).email;
    const mine = { accountId: account.accountId, ...(email ? { email } : {}) };
    const stored = readChatGptAccounts(home);
    const shares = (other: { accountId: string }) => other !== account && other.accountId === account.accountId;
    // Without an email the store matches on workspace alone and could overwrite a colleague's login.
    if (!email && (accounts.some(shares) || stored.some(shares))) return tell(`${name}: token senza email in un workspace condiviso, saltato.`);
    const identity = crypto.createHash("sha256").update(`${account.accountId}\n${email ?? account.email?.toLowerCase() ?? ""}`).digest("hex");
    const current = stored.find((other) => sameIdentity(other, mine));
    if (current?.refreshToken) {
      state.add(identity);
      return tell(`${name}: ClaudeRipple ha già un suo login, lasciato com'è.`);
    }
    if (!current && mode === "sync" && state.has(identity)) return;
    if (mode === "take-over") {
      if (!account.refresh) return tell(`${name}: senza token di rinnovo in DSH, saltato.`);
    } else {
      if (Date.now() >= account.expiresAt) return tell(`${name}: token scaduto, saltato (usalo una volta in DSH).`);
      if (current && account.expiresAt <= current.expiresAt) {
        state.add(identity);
        return tell(`${name}: già aggiornato.`);
      }
    }
    if (current) updated++;
    else added++;
    state.add(identity);
    if (dryRun) return tell(`${name}: verrebbe ${current ? "aggiornato" : "aggiunto"}.`);
    const saved = saveChatGptAccount(home, {
      accessToken: account.access,
      ...(mode === "take-over" ? { refreshToken: account.refresh! } : {}),
      accountId: account.accountId,
      expiresAt: account.expiresAt,
    });
    if (saved.added && account.label) updateChatGptAccount(home, saved.id, { label: account.label });
    tell(`${name}: ${saved.added ? "aggiunto" : "aggiornato"}.`);
  });
  if (dryRun) return;
  if (state.size !== before) writeJsonAtomic(statePath(home), { version: 1, imported: [...state] });
  if (mode === "sync" && added + updated > 0) say(`${new Date().toISOString()} sync: ${added} aggiunti, ${updated} aggiornati.`);
}

/** The config with the missing providers added, in the shape the dashboard's forms save. */
function withProviders(config: Config, keys: Rec, say: (line: string) => void): { next: Config; added: string[] } {
  const next = structuredClone(config);
  const providers = next.providers as Record<string, Rec>;
  const added: string[] = [];
  const declares = (provider: Rec, id: string) => ((provider.models ?? []) as (string | { id: string })[]).some((m) => (typeof m === "string" ? m : m.id) === id);
  const add = (name: string, provider: Rec, models: Model[]) => {
    for (const model of models) {
      const owner = Object.keys(providers).find((other) => declares(providers[other]!, model.id));
      if (owner) {
        // Two providers with one id: the router needs a rule, and it keeps going where it went.
        if (!next.direct?.some((rule) => model.id.startsWith(rule.prefix))) next.direct = [...(next.direct ?? []), { prefix: model.id, provider: owner }];
      } else if (!next.cli.extraModels.some((entry) => entry.model === model.id)) {
        next.cli.extraModels.push({ model: model.id, name: model.name, ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}) });
      }
    }
    providers[name] = { ...provider, models: structuredClone(models) };
    added.push(name);
  };

  if (Object.values(providers).some((p) => p.type === "chatgpt") || providers.chatgpt) say("Provider ChatGPT: c'è già, lasciato com'è.");
  else add("chatgpt", { type: "chatgpt", auth: "auto", defaultEffort: "high", identity: true, limits: true, fast: { main: false, subagent: false } }, CHATGPT_MODELS);

  for (const wanted of KEY_PROVIDERS) {
    const preset = PRESETS.find((entry) => entry.id === wanted.preset)!;
    // The key the dashboard derives from the preset's name ("Magpie (local)" → "magpie-local").
    const name = preset.name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
    if (providers[name] || providers[preset.id] || Object.values(providers).some((p) => p.preset === preset.id)) {
      say(`Provider ${preset.name}: c'è già, lasciato com'è.`);
      continue;
    }
    const raw = keys[wanted.env];
    if (raw !== undefined && raw !== null && typeof raw !== "string") throw new Stop(`La chiave ${wanted.env} in DSH non è una stringa.`);
    const key = (raw ?? "").replace(/^\s*bearer\s+/i, "").replace(/\s+/g, "");
    if (!key || /[^\x21-\x7e]/.test(key)) {
      say(`Provider ${preset.name}: chiave ${wanted.env} ${key ? "non valida" : "mancante"}, saltato.`);
      continue;
    }
    add(name, {
      type: "openai-compatible",
      url: preset.anthropicBaseUrl,
      identity: true,
      limits: true,
      preset: preset.id,
      ...(preset.sessionHeader ? { sessionHeader: preset.sessionHeader } : {}),
      wire: preset.wire ?? "chat",
      caps: { effortLevels: preset.effortLevels, reasoning: preset.effortLevels.length ? "effort" : "none" },
      headers: { authorization: `Bearer ${key}` },
      label: preset.name,
    }, wanted.models);
  }
  return { next, added };
}

type Admin = { read(): Promise<Config & { configRevision?: string }>; write(config: Config): Promise<number> };

function adminClient(home: string): Admin {
  const file = path.join(home, "config.json");
  // Without a config there is no installation to talk to, and the default port must not be guessed.
  if (!fs.existsSync(file)) throw new Stop("Configurazione di ClaudeRipple non trovata: installalo e avvialo prima.");
  let port: number;
  try {
    const config = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<Config>;
    port = config.admin?.port ?? (config.listen?.port ?? 8790) + 1;
  } catch {
    throw new Stop("La configurazione di ClaudeRipple è illeggibile.");
  }
  const url = `http://127.0.0.1:${port}/api/config`;
  const call = async (init?: RequestInit) => {
    try {
      return await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
    } catch {
      throw new Stop("Il router di ClaudeRipple non risponde: avvialo e riprova.");
    }
  };
  return {
    async read() {
      const res = await call();
      if (!res.ok) throw new Stop(`Il router ha risposto ${res.status}.`);
      return (await res.json()) as Config & { configRevision?: string };
    },
    async write(config) {
      const res = await call({ method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(config) });
      // The body can echo what was sent, so only the status is reported.
      if (!res.ok && res.status !== 409) throw new Stop(`Il router ha rifiutato la configurazione (HTTP ${res.status}).`);
      return res.status;
    },
  };
}

const plistFile = (): string => path.join(process.env.CLAUDERIPPLE_LAUNCH_AGENTS_DIR ?? path.join(os.homedir(), "Library", "LaunchAgents"), `${SYNC_LABEL}.plist`);
const domain = (): string => `gui/${process.getuid?.() ?? 501}`;
const xml = (value: string): string => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function renderSyncPlist(home: string): string {
  const node = fs.existsSync("/opt/homebrew/bin/node") ? "/opt/homebrew/bin/node" : process.execPath;
  const log = path.join(home, "logs", "dsh-sync.log");
  const env = { CLAUDERIPPLE_HOME: home, ...(process.env.DSH_HOME ? { DSH_HOME: process.env.DSH_HOME } : {}) };
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${SYNC_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(node)}</string>
    <string>${xml(import.meta.filename)}</string>
    <string>--sync</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(env).map(([k, v]) => `    <key>${k}</key><string>${xml(v)}</string>`).join("\n")}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>900</integer>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict>
</plist>
`;
}

function stopSync(run: Launchctl): void {
  const target = `${domain()}/${SYNC_LABEL}`;
  // A failed bootout is fine only if launchd no longer knows the job.
  if (!run(["bootout", target]).ok && run(["print", target]).ok) throw new Stop("Non riesco a fermare la sincronizzazione (launchctl).");
  fs.rmSync(plistFile(), { force: true });
}

function startSync(home: string, run: Launchctl): void {
  fs.mkdirSync(path.join(home, "logs"), { recursive: true });
  fs.mkdirSync(path.dirname(plistFile()), { recursive: true });
  fs.writeFileSync(plistFile(), renderSyncPlist(home));
  run(["bootout", `${domain()}/${SYNC_LABEL}`]); // may not be loaded
  if (!run(["bootstrap", domain(), plistFile()]).ok) throw new Stop("launchctl non ha caricato la sincronizzazione.");
}

export async function main(args: string[], io: { say?: (line: string) => void; launchctl?: Launchctl } = {}): Promise<number> {
  const say = io.say ?? ((line: string) => console.log(line));
  const run = io.launchctl ?? launchctl;
  try {
    const dryRun = args.includes("--dry-run");
    const modes = args.filter((arg) => arg !== "--dry-run");
    const mode = modes[0];
    if (modes.length > 1 || (mode !== undefined && !["--sync", "--stop-sync", "--take-over"].includes(mode)) || (dryRun && mode)) {
      throw new Stop("Uso: node scripts/import-dsh.ts [--dry-run | --sync | --stop-sync | --take-over]");
    }
    if (mode === "--stop-sync") {
      stopSync(run);
      say("Sincronizzazione fermata. Gli account restano in ClaudeRipple.");
      return 0;
    }
    const home = homeDir();
    const dsh = readDsh(process.env.DSH_HOME ?? path.join(os.homedir(), ".dsh"));
    if (mode === "--sync") {
      importAccounts(home, dsh.accounts, "sync", false, say);
      return 0;
    }
    if (mode === "--take-over") {
      stopSync(run);
      importAccounts(home, dsh.accounts, "take-over", false, say);
      say("Ora rimuovi questi account da DSH: se li rinnovano in due, uno dei due perde l'accesso.");
      return 0;
    }

    // Ask the router first: with no answer nothing at all is changed.
    const admin = adminClient(home);
    let config = await admin.read();
    importAccounts(home, dsh.accounts, "setup", dryRun, say);
    for (let attempt = 1; ; attempt++) {
      const lines: string[] = [];
      const { next, added } = withProviders(config, dsh.keys, (line) => lines.push(line));
      if (!dryRun && added.length > 0 && (await admin.write(next)) === 409) {
        if (attempt >= 3) throw new Stop("La configurazione continua a cambiare: riprova.");
        config = await admin.read();
        continue;
      }
      lines.forEach(say);
      if (added.length) say(`Provider ${dryRun ? "che verrebbero aggiunti" : "aggiunti"}: ${added.join(", ")}.`);
      if (added.length && !config.picker?.enabled) say("Il model picker è spento: accendilo dalla dashboard per vedere i modelli.");
      break;
    }
    if (dryRun) say("Verrebbe installata la sincronizzazione ogni 15 minuti. Nessuna modifica fatta.");
    else {
      startSync(home, run);
      say("Sincronizzazione attiva ogni 15 minuti.");
    }
    return 0;
  } catch (error) {
    // Anything not written here may quote a secret, so only its code is shown.
    say(error instanceof Stop ? error.message : `Errore imprevisto (${(error as NodeJS.ErrnoException).code ?? (error as Error).name}).`);
    return 1;
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === import.meta.filename) process.exitCode = await main(process.argv.slice(2));
