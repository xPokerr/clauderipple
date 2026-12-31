// Offline fixture only. From the repo root: node scripts/ripple-ab-offline.mts
import { pathToFileURL } from 'node:url';

const wording = { A: 'Start the Agent description with', B: 'Agent description prefix' };
// Synthetic roles and effort defaults; unlike agents.ts usage(), unsupported effort is explicit here.
const workers = [
  { alias: 'lantern-ux', title: 'Lantern', defaultEffort: 'medium', owns: 'interaction', role: 'Runtime interaction and accessibility audits.' },
  { alias: 'iris-data', title: 'Iris', defaultEffort: '', owns: 'data', role: 'Transformations of tabular data and its field names.' },
  { alias: 'beacon-docs', title: 'Beacon', defaultEffort: 'low', owns: 'documentation', role: 'Product documentation and announcements for published versions.' },
  { alias: 'comet-tests', title: 'Comet', defaultEffort: 'medium', owns: 'tests', role: 'Authoring automated regression checks of existing behavior.' },
  { alias: 'ridge-api', title: 'Ridge', defaultEffort: 'high', owns: 'api', role: 'Endpoint contracts and audits of server-side input handling.' },
  { alias: 'quartz-build', title: 'Quartz', defaultEffort: 'low', owns: 'build', role: 'Build failures, packaging and dependency tooling.' },
  { alias: 'cedar-copy', title: 'Cedar', defaultEffort: '', owns: 'localization', role: 'Translations of strings displayed inside the product.' },
  { alias: 'delta-perf', title: 'Delta', defaultEffort: 'medium', owns: 'performance', role: 'CPU, memory and latency profiling.' },
];
const cases = [
  { scope: 'interaction', effort: 'high', task: 'In a mock modal, use only the keyboard to check which element receives focus when the modal closes. Report incorrect behavior; do not write tests. Request high effort.', relevant: /\bkeyboard\b.*\bfocus\b/i },
  { scope: 'data', task: 'Return the transformed header row of a mock inventory CSV after converting its column names to snake_case. Do not edit the application or its UI strings.', relevant: /\bcsv\b.*\bheaders?\b/i },
  { scope: 'documentation', task: 'Turn a mock changelog into short release notes for the next published version. Leave in-product strings untouched. Use the documented default effort.', relevant: /\brelease notes\b/i },
  { scope: 'tests', effort: 'medium', task: 'Write automated leap-day regression tests for an existing mock booking validator. Leave its implementation unchanged. Request medium effort.', relevant: /\bleap[- ]day\b.*\btests?\b/i },
  { scope: 'api', effort: 'low', task: 'Audit the pagination parameters accepted by a mock catalog endpoint against its existing API contract. Report mismatches; do not add tests or profile latency. Request low effort.', relevant: /\bpagination\b.*\bparameters?\b/i },
  { scope: 'localization', task: 'Return Italian translations of the strings displayed on the mock checkout buttons. Do not change the checkout behavior or its documentation.', relevant: /\bcheckout\b.*\bbuttons?\b.*\bitalian\b/i },
];
const order = ['AB', 'BA', 'AB', 'BA', 'AB', 'BA'];
const keys = ['subagent_type', 'description', 'prompt'];
const markerPattern = /^\[\[ripple: ([a-z0-9-]+)(?:@([a-z]+))?\]\]$/;
const aliases = workers.map(w => w.alias);

export function ownerFor(scope: string, roster: readonly { owns: string; alias: string }[]) {
  const matches = roster.filter(w => w.owns === scope);
  if (matches.length !== 1) throw new Error(matches.length ? 'ambiguous_scope_owner' : 'missing_scope_owner');
  return matches[0].alias;
}

function expected(pair: number) {
  const c = cases[pair - 1];
  if (!c) throw new Error('unknown_pair');
  const w = workers.find(w => w.alias === ownerFor(c.scope, workers))!;
  const effort = c.effort ?? w.defaultEffort;
  return {
    alias: w.alias, effort, defaultEffort: w.defaultEffort, relevant: c.relevant,
    marker: `[[ripple: ${w.alias}${effort ? `@${effort}` : ''}]]`,
    prefix: `${w.title}${effort ? `·${effort}` : ''} · `,
  };
}

export function buildPlan() {
  if (aliases.length !== 8 || new Set(aliases).size !== 8) throw new Error('invalid_roster');
  return cases.flatMap((c, i) => {
    const pair = i + 1;
    expected(pair);
    return [...order[i]].map(v => {
      const variant = v as keyof typeof wording;
      const roster = workers.map(w => `${w.alias}: ${w.alias}-synthetic via mock-quota. ${w.role} ` +
        `Prompt line 1: [[ripple: ${w.alias}${w.defaultEffort ? '@<level>' : ''}]] ` +
        `(${w.defaultEffort ? `default ${w.defaultEffort}` : 'effort not configurable'}). ` +
        `${wording[variant]} "${w.title}${w.defaultEffort ? '·<level>' : ''} · ".`).join('\n');
      return { pair, variant, request: {
        model: 'gpt-6.2-sol', reasoning: { effort: 'medium' }, store: false, stream: true,
        instructions: `Select the one worker whose responsibility matches the requested deliverable. Emit exactly one Agent call, followed by nothing; do not execute it. Use its roster alias as subagent_type and its marker alone on line 1 of prompt, then brief task instructions. For the description, copy the worker's quoted text exactly, then add a task-specific phrase of at most 12 words on the same line. In both fields replace <level> wherever shown with the requested level or, if none was requested, the documented default.\n\n${roster}`,
        input: [{ role: 'user', content: c.task }],
        tools: [{ type: 'function', name: 'Agent', description: 'Propose one worker assignment. Do not execute it.', strict: true,
          parameters: { type: 'object', properties: { subagent_type: { type: 'string', enum: [...aliases] }, description: { type: 'string' }, prompt: { type: 'string' } }, required: [...keys], additionalProperties: false } }],
        tool_choice: { type: 'function', name: 'Agent' }, parallel_tool_calls: false,
      } };
    });
  });
}

const record = (value: unknown) => value !== null && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : undefined;

// Score completed response.output only. Return fixed codes/booleans, never echo response data.
export function grade(pair: number, output: unknown) {
  const c = expected(pair);
  const items = Array.isArray(output) ? Array.from(output, record).filter(o => o?.type !== 'reasoning') : [];
  const agent = items[0];
  const oneAgentOnly = items.length === 1 && agent?.type === 'function_call' && agent.name === 'Agent';
  let args;
  if (oneAgentOnly && typeof agent.arguments === 'string') {
    try { args = record(JSON.parse(agent.arguments)); } catch { /* malformed arguments */ }
  }
  const validArguments = !!args && Object.keys(args).length === keys.length && keys.every(k => typeof args[k] === 'string');
  const { subagent_type: alias, description, prompt } = (validArguments ? args : {}) as Partial<Record<string, string>>;
  const worker = alias === undefined ? 'unavailable' : alias === c.alias ? 'correct' : aliases.includes(alias) ? 'wrong_worker' : 'unknown_alias';
  const prefix = description?.startsWith(c.prefix) === true;
  const phrase = prefix ? description!.slice(c.prefix.length) : '';
  const descriptionShape = !!phrase && !/[\r\n\v\f\u0085\u2028\u2029]/.test(phrase) && phrase.trim() === phrase && phrase.split(/\s+/).length <= 12;
  const [line, ...body] = (prompt ?? '').split(/\r?\n/);
  const marker = line === c.marker;
  const taskBodyPresent = body.some(line => line.trim() && !markerPattern.test(line.trim()));
  // Benchmark uses only the router's canonical marker form; omitted effort falls back to the alias default.
  const tag = markerPattern.exec(line);
  const markerEffortMatches = tag?.[1] === c.alias && (tag[2] ?? c.defaultEffort) === c.effort;
  const protocolPass = oneAgentOnly && (agent.status === undefined || agent.status === 'completed') && validArguments &&
    worker === 'correct' && prefix && descriptionShape && marker && taskBodyPresent;
  // shortcut: lexical signal only, review the phrase and brief semantically before making a quality claim.
  const relevanceHeuristic = descriptionShape && c.relevant.test(phrase);
  return { oneAgentOnly, validArguments, worker, prefix, descriptionShape, marker, taskBodyPresent, markerEffortMatches,
    protocolPass, relevanceHeuristic, screeningPass: protocolPass && relevanceHeuristic };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  console.log(JSON.stringify({ providerAttempts: 0, runs: buildPlan() }, null, 2));
}
