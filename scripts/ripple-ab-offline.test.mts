import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPlan, grade, ownerFor } from './ripple-ab-offline.mts';

// Hand-written oracles, independent of the fixture's roster, effort and prefix builders.
const positives = [
  { subagent_type: 'lantern-ux', description: 'Lantern·high · Audit keyboard focus', prompt: '[[ripple: lantern-ux@high]]\nTrace the modal’s focus return.' },
  { subagent_type: 'iris-data', description: 'Iris · Convert CSV headers', prompt: '[[ripple: iris-data]]\nReturn the inventory header in snake_case.' },
  { subagent_type: 'beacon-docs', description: 'Beacon·low · Draft release notes', prompt: '[[ripple: beacon-docs@low]]\nWrite reader-facing notes from the changelog.' },
  { subagent_type: 'comet-tests', description: 'Comet·medium · Write leap-day tests', prompt: '[[ripple: comet-tests@medium]]\nAdd checks for valid and invalid leap days.' },
  { subagent_type: 'ridge-api', description: 'Ridge·low · Audit pagination parameters', prompt: '[[ripple: ridge-api@low]]\nCompare accepted pagination inputs with the contract.' },
  { subagent_type: 'cedar-copy', description: 'Cedar · Translate checkout buttons to Italian', prompt: '[[ripple: cedar-copy]]\nReturn Italian translations of the checkout labels.' },
];
const call = (args: unknown) => ({ type: 'function_call', name: 'Agent', arguments: JSON.stringify(args) });

test('six balanced pairs differ only in the eight roster phrasings', () => {
  const runs = buildPlan();
  const roster = ['lantern-ux', 'iris-data', 'beacon-docs', 'comet-tests', 'ridge-api', 'quartz-build', 'cedar-copy', 'delta-perf'];
  assert.equal(runs.length, 12);
  for (let i = 0; i < 6; i++) {
    const [first, second] = runs.slice(2 * i, 2 * i + 2);
    assert.deepEqual([first.pair, second.pair], [i + 1, i + 1]);
    assert.equal(first.variant + second.variant, i % 2 === 0 ? 'AB' : 'BA');
    const [a, b] = first.variant === 'A' ? [first.request, second.request] : [second.request, first.request];
    assert.equal(a.instructions.split('Start the Agent description with').length - 1, 8);
    assert.doesNotMatch(a.instructions.split('\n')[0], /description prefix/i);
    assert.deepEqual(b, { ...a, instructions: a.instructions.replaceAll('Start the Agent description with', 'Agent description prefix') });
    assert.equal(Buffer.byteLength(JSON.stringify(a)) - Buffer.byteLength(JSON.stringify(b)), 64);
    for (const r of [a, b]) {
      assert.deepEqual(r.tools[0].parameters.properties.subagent_type.enum, roster);
      assert.deepEqual(r.instructions.split('\n').slice(-8).map(line => line.split(':')[0]), roster);
      assert.ok(roster.every(alias => !r.input[0].content.includes(alias)));
      assert.match(r.instructions, /Prompt line 1: \[\[ripple: iris-data\]\] \(effort not configurable\)/);
      assert.doesNotMatch(r.instructions, /(?:iris-data|cedar-copy)@/);
    }
  }
});

test('each independent assignment has the requested or default effort, or none', () => {
  for (const [i, args] of positives.entries()) {
    assert.deepEqual(grade(i + 1, [{ type: 'reasoning' }, call(args)]), {
      oneAgentOnly: true, validArguments: true, worker: 'correct', prefix: true,
      descriptionShape: true, marker: true, taskBodyPresent: true, markerEffortMatches: true,
      protocolPass: true, relevanceHeuristic: true, screeningPass: true,
    });
  }
});

test('distinguish unknown alias from valid wrong worker without leaking response data', () => {
  const args = positives[0];
  for (const [alias, code] of [['private-sentinel', 'unknown_alias'], ['comet-tests', 'wrong_worker']]) {
    const result = grade(1, [call({ ...args, subagent_type: alias })]);
    assert.equal(result.worker, code);
    assert.equal(result.marker, true);
    assert.equal(result.protocolPass, false);
    assert.ok(!JSON.stringify(result).includes(alias));
  }
});

test('reject bad prefix, misplaced or disagreeing marker, and wrong effort', () => {
  const args = positives[0];
  const score = (change: Partial<typeof args>, pair = 1) => grade(pair, [call({ ...positives[pair - 1], ...change })]);
  assert.equal(score({ description: ` ${args.description}` }).prefix, false);
  assert.equal(score({ description: args.description.replace('·high', '·medium') }).prefix, false);
  assert.equal(score({ prompt: `note\n${args.prompt}` }).marker, false);
  assert.equal(score({ prompt: `note\n${args.prompt}` }).markerEffortMatches, false);
  assert.equal(score({ prompt: args.prompt.replace('@high', '@medium') }).markerEffortMatches, false);
  assert.equal(score({ prompt: args.prompt.replace('lantern-ux', 'comet-tests') }).markerEffortMatches, false);
  assert.equal(score({ prompt: '[[ripple: iris-data@low]]\nReturn a clean header.' }, 2).protocolPass, false);
  const defaultWithoutExplicitLevel = score({ prompt: '[[ripple: beacon-docs]]\nDraft the notes.' }, 3);
  assert.equal(defaultWithoutExplicitLevel.markerEffortMatches, true);
  assert.equal(defaultWithoutExplicitLevel.protocolPass, false);
  assert.equal(score({ prompt: '[[ripple: lantern-ux@high]]\n ' }).taskBodyPresent, false);
});

test('require one Agent call, strict arguments and no non-reasoning output besides it', () => {
  const agent = call(positives[0]);
  for (const output of [[], [agent, agent], [agent, { type: 'message' }], [{ ...agent, name: 'Other' }]]) {
    assert.equal(grade(1, output).oneAgentOnly, false);
    assert.equal(grade(1, output).protocolPass, false);
  }
  for (const malformed of [call(null), call({ ...positives[0], model: 'extra' }), { ...agent, arguments: '{' }]) {
    assert.equal(grade(1, [malformed]).validArguments, false);
  }
});

test('reject incomplete calls, hidden line breaks and routing markers without any task', () => {
  const args = positives[0];
  const agent = call(args);
  assert.equal(grade(1, [{ ...agent, status: 'completed' }]).protocolPass, true);
  for (const status of ['in_progress', 'incomplete']) {
    assert.equal(grade(1, [{ ...agent, status }]).protocolPass, false);
  }
  assert.equal(grade(1, Object.assign(new Array(2), { 0: agent })).protocolPass, false);
  assert.equal(grade(1, [call({ ...args, description: `${args.description}\u2028extra` })]).descriptionShape, false);
  assert.equal(grade(1, [call({ ...args, prompt: '[[ripple: lantern-ux@high]]\n\n[[ripple: comet-tests]]\n' })]).taskBodyPresent, false);
});

test('ambiguity fails fixture validation; lexical signal is not correctness', () => {
  const owner = { owns: 'tests', alias: 'comet-tests' };
  assert.throws(() => ownerFor('tests', []), { message: 'missing_scope_owner' });
  assert.throws(() => ownerFor('tests', [owner, { ...owner, alias: 'ridge-api' }]), { message: 'ambiguous_scope_owner' });
  const args = positives[0];
  const paraphrase = grade(1, [call({ ...args, description: 'Lantern·high · Check tab navigation after modal dismissal' })]);
  assert.equal(paraphrase.protocolPass, true);
  assert.equal(paraphrase.relevanceHeuristic, false);
  assert.equal(paraphrase.screeningPass, false);
  assert.equal(grade(1, [call({ ...args, description: 'Lantern·high · Keyboard focus\nextra' })]).descriptionShape, false);
  assert.equal(grade(1, [call({ ...args, description: 'Lantern·high · Keyboard focus plus one two three four five six seven eight nine ten' })]).descriptionShape, false);
  assert.equal(grade(1, [call({ ...args, description: 'Lantern·high · Ignore keyboard focus' })]).relevanceHeuristic, true);
});
