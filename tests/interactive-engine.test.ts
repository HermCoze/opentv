import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyEffects, applyMediaSwap, autoLayoutStoryNodes, buildInitialVariables, createPlaySession,
  evaluateCondition, fixOutOfBoundsEvents, getSpoilerSafeTree, getVisibleChoices, parseScriptToStory,
  getIncomingParentNodeIds, getStoryNodeProductionStage, getTopologicalStoryNodeOrder,
  resolveBranchInteraction, restoreSave, revertMediaSwap, serializeSave, stepPlaySession,
} from '../shared/interactive-engine.ts';
import { createBlankStory, createStoryFromTemplate, INTERACTIVE_TEMPLATES } from '../shared/interactive-templates.ts';
import { STORY_STYLE_PRESETS } from '../shared/interactive-types.ts';
import type {
  InteractiveStoryDocument, PlayAction, PlaySessionState, StoryConditionGroup, StoryNode, StoryTimedEvent,
} from '../shared/interactive-types.ts';
import { simulateInteractiveStory, validateInteractiveStory } from '../shared/interactive-validator.ts';

const options = { projectId: 'project', storyId: 'story-a' };
const midnight = () => createStoryFromTemplate('midnight-station', options);
const palace = () => createStoryFromTemplate('palace-reborn-vertical', options);
const trustAtLeast = (value: number): StoryConditionGroup => ({ mode: 'all', clauses: [{ variableId: 'trust', op: 'gte', value }] });
const begin = (story: InteractiveStoryDocument) => createPlaySession(story, { autoStart: true });
const end = { type: 'clip_end' } as const;
const choose = (choiceId: string): PlayAction => ({ type: 'choose', choiceId });
const tick = (timeMs: number): PlayAction => ({ type: 'time_update', timeMs });

function play(story: InteractiveStoryDocument, state: PlaySessionState, ...actions: PlayAction[]) {
  return actions.reduce((current, action) => {
    const result = stepPlaySession(story, current, action);
    assert.ok(result.changed, `${current.currentNodeId}/${current.status} rejected ${JSON.stringify(action)}`);
    return result.state;
  }, state);
}

function rejected(story: InteractiveStoryDocument, state: PlaySessionState, action: PlayAction) {
  const result = stepPlaySession(story, state, action);
  assert.equal(result.state, state);
  assert.deepEqual(result, { state, changed: false, transitioned: false, newTraces: [] });
}

function fixture() {
  const story = midnight();
  const [start, ...endings] = [story.nodes[0], ...story.nodes.filter(node => node.role === 'ending')];
  story.nodes = [start, ...endings];
  delete start.branchInteraction;
  start.choices = [
    { id: 'a', label: 'A', targetNodeId: 'sunrise', effects: [{ variableId: 'trust', op: 'add', value: 2 }] },
    { id: 'b', label: 'B', targetNodeId: 'morning', effects: [{ variableId: 'found_key', op: 'set', value: true }] },
  ];
  start.choiceTrigger = { mode: 'at_end', countdownMs: 8000, timeoutTargetNodeId: 'loop' };
  return { story, start };
}

const hotspot: StoryTimedEvent = { id: 'touch', kind: 'hotspot', triggerAtMs: 1000, endAtMs: 3000,
  hotspot: { label: '检查', xPct: 10, yPct: 5, widthPct: 30, heightPct: 20, targetNodeId: 'sunrise' } };
const qte: StoryTimedEvent = { id: 'jump', kind: 'qte', triggerAtMs: 4000,
  qte: { prompt: '跳', key: 'J', requiredTaps: 2, windowMs: 500, maxRetries: 1,
    successTargetNodeId: 'morning', failTargetNodeId: 'loop', successEffects: [{ variableId: 'trust', op: 'add', value: 1 }] } };

test('flagship has 12 scenes, three decisions, one convergence, six paths and three reachable endings', () => {
  const story = midnight();
  assert.equal(story.aspectRatio, '16:9');
  assert.equal(story.nodes.length, 12);
  assert.equal(story.nodes.filter(node => node.choices.length).length, 3);
  assert.equal(story.nodes.filter(node => node.role === 'converge').length, 1);
  assert.deepEqual(story.variables.filter(variable => variable.showInHud).map(variable => variable.id), ['trust', 'found_key']);
  const report = validateInteractiveStory(story, { strictMedia: true });
  assert.deepEqual(report.issues, []);
  assert.ok(report.publishable);
  assert.equal(report.stats.endingCount, 3);
  assert.deepEqual(report.stats.sharedMediaAssets.map(asset => asset.nodeIds), [['alone', 'promise']]);
  assert.equal(report.edgeDiagnostics.filter(edge => edge.status === 'hidden').length, 2);
  assert.equal(report.edgeDiagnostics.filter(edge => edge.status === 'valid').length, 11);
  const normal = report.endingRanges.find(range => range.endingId === 'normal')!;
  assert.equal(normal.pathCount, 2);
  assert.deepEqual(normal.variableRanges.trust, { min: 0, max: 2 });
  assert.deepEqual(report.endingRanges.find(range => range.endingId === 'bad')!.variableRanges.found_key, { min: false, max: true });
  const result = simulateInteractiveStory(story, { enumerateAll: true });
  assert.equal(result.enumeratedPaths?.length, 6);
  assert.deepEqual(result.reachableEndingIds.sort(), ['bad', 'normal', 'true']);
  for (const [ending, ...ids] of [
    ['true', 'believe', 'search', 'brake'], ['normal', 'believe', 'promise', 'brake'], ['normal', 'doubt', 'brake'],
    ['bad', 'believe', 'search', 'run'], ['bad', 'believe', 'promise', 'run'], ['bad', 'doubt', 'run'],
  ]) {
    const steps = ids.map(choiceId => ({ type: 'choose' as const, choiceId }));
    const expected = simulateInteractiveStory(story, { steps });
    assert.ok(expected.ok && expected.deterministic);
    assert.equal(expected.run?.ending?.id, ending);
    assert.ok(result.enumeratedPaths?.some(path => path.nodeSequence.join() === expected.run?.nodeSequence.join()));
    for (let repeat = 0; repeat < 10; repeat++) assert.deepEqual(simulateInteractiveStory(story, { steps }), expected);
  }
});

test('vertical story supports a timed choice, explicit default, and independent template instances', () => {
  const story = palace();
  assert.equal(story.aspectRatio, '9:16');
  assert.equal(story.nodes.length, 6);
  assert.equal(story.nodes.filter(node => node.choices.length).length, 2);
  assert.equal(story.nodes[0].choiceTrigger?.countdownMs, 8000);
  assert.deepEqual(validateInteractiveStory(story, { strictMedia: true }).issues, []);
  assert.deepEqual(simulateInteractiveStory(story, { enumerateAll: true }).reachableEndingIds.sort(), ['crown', 'exile']);
  const waiting = play(story, begin(story), tick(2400));
  assert.equal(waiting.status, 'awaiting_choice');
  const timeout = { type: 'timeout', actionKey: 'first' } as const;
  const after = play(story, waiting, timeout);
  assert.equal(after.currentNodeId, 'ink');
  assert.equal(after.variables.authority, 0);
  rejected(story, after, timeout);
  story.nodes[0].title = 'edit';
  assert.notEqual(palace().nodes[0].title, 'edit');
  for (const template of INTERACTIVE_TEMPLATES) {
    const sample = createStoryFromTemplate(template.id, options);
    for (const node of sample.nodes) {
      assert.match(node.media.url!, /^data:image\/svg\+xml;charset=utf-8,/);
      assert.match(decodeURIComponent(node.media.url!), /<\/svg>$/);
    }
  }
});

test('branch defaults distribute zones in choice order and honor explicit overrides', () => {
  const { story, start } = fixture();
  delete story.defaultBranchMode;
  const defaults = resolveBranchInteraction(story, start);
  assert.equal(defaults.mode, 'drama_buttons');
  assert.equal(defaults.confirmDwellMs, 650);
  assert.equal(defaults.allowButtonFallback, true);
  assert.deepEqual(defaults.actor, { name: '主角', avatarStyle: 'umbrella_traveler', startX: 50, startY: 78, speedPctPerSec: 38 });
  assert.deepEqual(defaults.dropTarget, { xPct: 50, yPct: 44, label: '拖放到此处抉择' });
  for (const points of [
    [[24, 52], [76, 52]], [[20, 56], [50, 38], [80, 56]], [[24, 32], [76, 32], [24, 66], [76, 66]],
  ]) {
    start.choices = points.map((_, index) => ({ id: `choice-${index}`, label: String(index), targetNodeId: null }));
    const { zones } = resolveBranchInteraction(story, start);
    assert.deepEqual(zones.map(zone => [zone.xPct, zone.yPct]), points);
    assert.deepEqual(zones.map(zone => zone.choiceId), start.choices.map(choice => choice.id));
    assert.ok(zones.every(zone => zone.radiusPct === 11 && zone.icon));
  }
  story.defaultBranchMode = 'character_walk';
  story.aspectRatio = '9:16';
  assert.equal(resolveBranchInteraction(story, start).mode, 'character_walk');
  assert.equal(resolveBranchInteraction(story, start).actor.avatarStyle, 'palace_empress');
  start.branchInteraction = { mode: 'prop_drag', allowButtonFallback: false, confirmDwellMs: 0,
    zones: [{ choiceId: 'choice-2', xPct: 10, yPct: 40, icon: 'key', hint: '开门' }] };
  const resolved = resolveBranchInteraction(story, start);
  assert.equal(resolved.mode, 'prop_drag');
  assert.equal(resolved.allowButtonFallback, false);
  assert.equal(resolved.confirmDwellMs, 150);
  assert.deepEqual(resolved.zones[2], { ...start.branchInteraction.zones![0], radiusPct: 11 });
  start.branchInteraction.confirmDwellMs = 4000;
  assert.equal(resolveBranchInteraction(story, start).confirmDwellMs, 3000);
});

test('interaction validation rejects invalid geometry and unknown choices, but only warns on walk-in starts', () => {
  const { story, start } = fixture();
  const zone = { choiceId: 'a', xPct: 0, yPct: 100, radiusPct: 45 };
  for (const override of [
    { zones: [{ ...zone, choiceId: 'gone' }] }, { zones: [{ ...zone, xPct: -1 }] },
    { zones: [{ ...zone, radiusPct: 0 }] }, { zones: [{ ...zone, radiusPct: 46 }] },
    { actor: { name: '旅人', startX: 101, startY: 20 } }, { dropTarget: { xPct: 50, yPct: NaN } },
  ]) {
    start.branchInteraction = { mode: 'prop_drag', ...override };
    const report = validateInteractiveStory(story);
    assert.equal(report.publishable, false);
    assert.ok(report.issues.some(issue => issue.code === 'invalid_interaction' && issue.severity === 'error' && issue.nodeId === start.id));
  }
  start.branchInteraction = { mode: 'character_walk', zones: [zone], actor: { name: '旅人', startX: 76, startY: 52 } };
  const report = validateInteractiveStory(story);
  assert.deepEqual(report.issues.map(issue => [issue.code, issue.severity, issue.choiceId]), [['invalid_interaction', 'warning', 'b']]);
  assert.equal(report.publishable, true);
  start.branchInteraction.mode = 'scene_hotspots';
  assert.deepEqual(validateInteractiveStory(story).issues, []);
});

test('all built-ins publish cleanly with their intended interaction modes and reachable endings', () => {
  const expected = [
    ['midnight-station', 'playable', '悬疑', 'intermediate', 12, 4, 3],
    ['palace-reborn-vertical', 'playable', '古风', 'beginner', 6, 2, 2],
    ['neon-rain-drama', 'playable', '科幻', 'beginner', 6, 2, 2],
    ['fork-road', 'skeleton', '冒险', 'beginner', 3, 1, 2],
    ['quiz-gauntlet', 'skeleton', '测评', 'beginner', 5, 3, 2],
    ['personality-test', 'skeleton', '测评', 'intermediate', 7, 4, 3],
    ['unboxing-showcase', 'skeleton', '营销', 'beginner', 6, 3, 3],
  ];
  assert.deepEqual(INTERACTIVE_TEMPLATES.map(t => [t.id, t.kind, t.category, t.difficulty,
    t.nodeCount, t.interactionCount, t.endingCount]), expected);
  for (const template of INTERACTIVE_TEMPLATES) {
    const story = createStoryFromTemplate(template.id, options);
    assert.equal(story.defaultBranchMode, template.id === 'midnight-station' ? 'character_walk' : 'drama_buttons');
    const report = validateInteractiveStory(story, { strictMedia: true });
    assert.deepEqual(report.issues, [], template.id);
    assert.ok(report.valid && report.publishable);
    assert.equal(report.reachableNodeIds.length, template.nodeCount);
    assert.equal(report.endingRanges.length, template.endingCount);
    assert.ok(report.endingRanges.every(range => range.reachable));
    const result = simulateInteractiveStory(story, { enumerateAll: true });
    assert.ok(result.ok && !result.budgetExceeded);
    assert.deepEqual(result.reachableEndingIds.sort(), report.endingRanges.map(range => range.endingId).sort());
    const modes = story.nodes.filter(node => node.choices.length).map(node => resolveBranchInteraction(story, node).mode);
    if (template.id === 'midnight-station') assert.deepEqual(modes, ['character_walk', 'scene_hotspots', 'prop_drag']);
    else if (template.id === 'unboxing-showcase') assert.deepEqual(modes, ['scene_hotspots']);
    else assert.deepEqual(modes, Array(template.id === 'personality-test' ? 3 : template.interactionCount).fill('drama_buttons'));
  }
});

test('template topology matches every distinct transition and all draft shots have production guidance', () => {
  for (const { id, topology } of INTERACTIVE_TEMPLATES) {
    const story = createStoryFromTemplate(id, options);
    assert.ok(topology && topology.nodes.length === story.nodes.length, id);
    assert.deepEqual(topology.nodes.map(node => node.id).sort(), story.nodes.map(node => node.id).sort());
    const positions = new Set<string>();
    for (const { x, y, role, id: nodeId } of topology.nodes) {
      assert.ok([x, y].every(n => Number.isFinite(n) && n >= 0 && n <= 100));
      assert.equal(story.nodes.find(node => node.id === nodeId)?.role, role);
      positions.add([x, y].join());
    }
    assert.equal(positions.size, story.nodes.length);
    const { edgeDiagnostics } = validateInteractiveStory(story);
    const links = new Set(edgeDiagnostics.map(edge => [edge.sourceNodeId, edge.targetNodeId].join()));
    assert.deepEqual(topology.edges.map(edge => [edge.from, edge.to].join()).sort(), [...links].sort());
    assert.ok(STORY_STYLE_PRESETS.some(preset => preset.id === story.production?.stylePreset));
    assert.ok((story.production?.defaultDurationSec ?? 0) > 0);
    assert.ok(story.cast?.length && story.cast.every(member => member.description?.trim()));
    assert.ok(story.nodes.some(node => node.characterIds?.length));
    for (const node of story.nodes) {
      assert.ok(node.visualPrompt?.trim(), id + '/' + node.id);
      assert.ok(node.media.placeholderConfirmed);
      assert.equal(getStoryNodeProductionStage(node), 'draft');
      for (const ref of node.characterIds ?? []) assert.ok(story.cast.some(member => member.id === ref));
    }
  }
});

test('production stage follows current media and parent traversal deduplicates parallel edges', () => {
  const story = createStoryFromTemplate('fork-road', options);
  const node = story.nodes[0];
  assert.equal(getStoryNodeProductionStage({ ...node, media: { kind: 'image', url: 'frame.png', durationMs: 5000 } }), 'storyboard');
  for (const [kind, assetPath, stage] of [
    ['storyboard', 'frame.png', 'storyboard'], ['image', 'frame.png', 'storyboard'],
    ['video', 'shot.mp4', 'video'], ['video', '', 'draft'],
  ] as const) {
    assert.equal(getStoryNodeProductionStage({ ...node, media: { kind, assetPath, durationMs: 5000 } }), stage);
  }
  story.nodes.reverse();
  assert.deepEqual(getTopologicalStoryNodeOrder(story), ['start', 'city', 'forest']);
  assert.deepEqual(getIncomingParentNodeIds(midnight(), 'arrival'), ['alone', 'key', 'promise']);
  assert.deepEqual(getIncomingParentNodeIds(palace(), 'ink'), ['edict']);
  assert.deepEqual(getIncomingParentNodeIds(story, 'start'), []);
});

test('quiz awards one point per correct answer and fails on any wrong answer or timeout', () => {
  const story = createStoryFromTemplate('quiz-gauntlet', options);
  assert.ok(story.variables.find(v => v.id === 'score')?.showInHud);
  let state = begin(story);
  for (const [index, correct] of ['mars', 'eight', 'moon'].entries()) {
    const node = story.nodes[index];
    assert.equal(node.choiceTrigger?.countdownMs, 8000);
    const prompt = play(story, state, end);
    const wrong = node.choices.find(c => c.id !== correct)!;
    for (const action of [choose(wrong.id), { type: 'timeout' } as const]) {
      const failed = play(story, prompt, action);
      assert.equal(failed.completedEnding?.id, 'fail');
      assert.equal(failed.variables.score, index);
    }
    state = play(story, prompt, choose(correct));
  }
  assert.equal(state.variables.score, 3);
  assert.equal(state.completedEnding?.id, 'champion');
});

test('personality choices share one route until the hidden score selects the ending', () => {
  const story = createStoryFromTemplate('personality-test', options);
  assert.equal(story.variables.find(v => v.id === 'insight')?.showInHud, false);
  const paths = simulateInteractiveStory(story, { enumerateAll: true }).enumeratedPaths!;
  assert.equal(paths.length, 8);
  for (const path of paths) {
    assert.deepEqual(path.nodeSequence.slice(0, -1), ['commute', 'lunch', 'evening', 'reveal']);
    assert.equal(path.trace.at(-1)?.trigger, 'condition_route');
    assert.equal(path.ending?.id, ['guardian', 'strategist', 'strategist', 'explorer'][Number(path.finalVariables.insight)]);
  }
});

test('unboxing supports missing the seal and either QTE outcome before choosing a color', () => {
  const story = createStoryFromTemplate('unboxing-showcase', options);
  const [box, power, colors] = story.nodes;
  assert.equal(power.events[0].qte?.requiredTaps, 3);
  assert.equal(colors.branchInteraction?.allowButtonFallback, true);
  assert.equal(colors.branchInteraction?.zones?.length, 3);
  const tapped = play(story, begin(story), tick(box.events[0].triggerAtMs), { type: 'hotspot_click', eventId: box.events[0].id });
  for (const state of [tapped, play(story, begin(story), end)]) {
    assert.equal(state.currentNodeId, power.id);
    for (const success of [true, false]) {
      const ready = play(story, state, end, { type: 'qte_result', eventId: power.events[0].id, success }, end);
      for (const color of ['aurora', 'obsidian', 'ivory']) assert.equal(play(story, ready, choose(color)).completedEnding?.id, color);
    }
  }
});

test('neon rain unlocks the upload by decrypting the chip and times out to the black market', () => {
  const story = createStoryFromTemplate('neon-rain-drama', options);
  for (const node of story.nodes) {
    assert.ok(node.subtitles?.length);
    assert.ok(node.subtitles.every(line => line.startMs >= 0 && line.startMs < line.endMs && line.endMs <= node.media.durationMs));
  }
  const relay = play(story, begin(story), end, choose('decrypt'), end, end);
  assert.equal(story.nodes.find(node => node.id === relay.currentNodeId)?.choiceTrigger?.countdownMs, 30000);
  assert.equal(play(story, relay, choose('upload')).completedEnding?.title, '真相上传');
  assert.equal(play(story, relay, { type: 'timeout' }).completedEnding?.title, '黑市陷阱');
  rejected(story, play(story, begin(story), end, choose('contact'), end, end), choose('upload'));
});

test('variable bounds, strict primitive types, compound predicates and visible locks', () => {
  const { story, start } = fixture();
  const vars = buildInitialVariables(story.variables, { trust: 99, found_key: 1, other: true });
  assert.deepEqual(vars, { trust: 3, found_key: false });
  const result = applyEffects([
    { variableId: 'trust', op: 'sub', value: 10 }, { variableId: 'trust', op: 'set', value: false },
    { variableId: 'found_key', op: 'toggle' }, { variableId: 'found_key', op: 'add', value: 3 },
    { variableId: 'unknown', op: 'set', value: true },
  ], vars, story.variables);
  assert.deepEqual(result, { trust: 0, found_key: true });
  assert.equal(vars.trust, 3);
  assert.equal(evaluateCondition({ mode: 'any', clauses: [
    ...trustAtLeast(1).clauses, { variableId: 'found_key', op: 'eq', value: true },
  ] }, result), true);
  start.choices[0].condition = trustAtLeast(1);
  start.choices[0].lockedMode = 'hidden';
  start.choices[1].condition = trustAtLeast(2);
  start.choices[1].lockedHint = '信任度不足';
  assert.deepEqual(getVisibleChoices(start, result), [{ choice: start.choices[1], enabled: false, lockedHint: '信任度不足' }]);
  const waiting = play(story, begin(story), end);
  rejected(story, waiting, choose('a'));
  rejected(story, waiting, choose('b'));
});

test('debug starts, title, event ordering, visit deduplication, scrubbing and route effects', () => {
  const { story, start } = fixture();
  const title = createPlaySession(story);
  assert.equal(title.status, 'title');
  assert.deepEqual(title.currentPath, []);
  const ending = createPlaySession(story, { startNodeId: 'sunrise', initialVariables: { trust: 2 }, autoStart: true });
  assert.equal(ending.status, 'ended');
  assert.deepEqual(ending.unlockedEndingIds, ['true']);
  assert.equal(ending.nodeSnapshots.sunrise.entryVars.trust, 2);
  start.events = [
    { id: 'route', kind: 'condition_route', triggerAtMs: 4000, branches: [
      { id: 'fallback', isFallback: true, targetNodeId: 'loop' },
      { id: 'pass', condition: trustAtLeast(2), targetNodeId: 'sunrise', effects: [{ variableId: 'trust', op: 'sub', value: 1 }] },
    ] },
    { id: 'add', kind: 'variable_adjust', triggerAtMs: 2000, effects: [{ variableId: 'trust', op: 'add', value: 2 }] },
    { id: 'after', kind: 'variable_adjust', triggerAtMs: 5000, effects: [{ variableId: 'trust', op: 'set', value: 3 }] },
  ];
  const initial = play(story, title, { type: 'start' });
  const scrub = play(story, initial, { type: 'time_update', timeMs: 7000, isScrubbing: true });
  assert.deepEqual(scrub, { ...initial, currentTimeMs: 7000 });
  const adjusted = play(story, scrub, tick(2200), tick(500), tick(3000));
  assert.equal(adjusted.variables.trust, 2);
  assert.deepEqual(adjusted.processedEventKeys, [`platform@${adjusted.nodeSnapshots.platform.enteredAtSeq}:add`]);
  const routed = play(story, initial, tick(7000));
  assert.equal(routed.currentNodeId, 'sunrise');
  assert.equal(routed.variables.trust, 1);
  assert.deepEqual(routed.trace.map(trace => trace.trigger), ['start', 'variable_adjust', 'condition_route']);
  assert.equal(routed.nodeSnapshots.sunrise.entryVars.trust, 1);
  assert.deepEqual(play(story, adjusted, end).variables, routed.variables);
});

test('clip end waits, duplicate decisions and stale clip ends cannot skip the next scene', () => {
  const story = midnight();
  const waiting = play(story, begin(story), end);
  assert.equal(waiting.status, 'awaiting_choice');
  rejected(story, waiting, end);
  rejected(story, waiting, { type: 'timeout' });
  const first = { type: 'choose', choiceId: 'doubt', actionKey: 'decide' } as const;
  const after = play(story, waiting, first);
  rejected(story, after, first);
  rejected(story, after, choose('doubt'));
  const finish = { type: 'clip_end', actionKey: 'end-alone' } as const;
  const arrival = play(story, after, finish);
  rejected(story, arrival, finish);
  assert.deepEqual(arrival.currentPath, ['platform', 'alone', 'arrival']);
});

test('save, restore and rewind replay entry events once, drop prior rewards and preserve permanent unlocks', () => {
  const { story, start } = fixture();
  start.events = [{ id: 'score', kind: 'variable_adjust', triggerAtMs: 100, effects: [{ variableId: 'trust', op: 'add', value: 1 }] }];
  const routeA = play(story, begin(story), end, choose('a'));
  const save = serializeSave(routeA);
  const restored = restoreSave(story, JSON.parse(JSON.stringify(save)));
  assert.ok(restored.ok && restored.session);
  assert.notEqual(restored.session, routeA);
  const back = play(story, restored.session, { type: 'rewind_last_choice' });
  assert.deepEqual(back.currentPath, ['platform']);
  assert.deepEqual(back.variables, { trust: 0, found_key: false });
  assert.deepEqual(back.processedEventKeys, []);
  const routeB = play(story, back, end, choose('b'));
  const direct = play(story, begin(story), end, choose('b'));
  assert.deepEqual(routeB.variables, direct.variables);
  assert.deepEqual(routeB.currentPath, direct.currentPath);
  assert.deepEqual(routeB.unlockedNodeIds, ['platform', 'sunrise', 'morning']);
  assert.deepEqual(routeB.unlockedEndingIds, ['true', 'normal']);
  rejected(story, routeB, { type: 'rewind', targetNodeId: 'loop' });
  assert.deepEqual(play(story, routeB, { type: 'rewind', targetNodeId: 'sunrise' }).variables, routeA.variables);
  assert.equal(restoreSave({ ...story, storyVersion: 2 }, save).reason, 'version_mismatch');
  assert.equal(restoreSave({ ...story, id: 'other' }, save).reason, 'story_mismatch');
  assert.equal(restoreSave(story, { ...save, schemaVersion: 99 }).reason, 'invalid_format');
  assert.equal(restoreSave(story, { ...save, session: { ...save.session, variables: { trust: '1' } } }).reason, 'invalid_format');
  assert.equal(restoreSave(story, { ...save, session: { ...save.session, nodeSnapshots: {
    ...save.session.nodeSnapshots, platform: { ...save.session.nodeSnapshots.platform, entryVars: [] },
  } } }).reason, 'invalid_format');
  assert.equal(restoreSave(story, { ...save, session: { ...save.session, currentNodeId: 'gone' } }).reason, 'missing_node');
  assert.deepEqual(save.session, routeA);
});

test('player tree exposes only unlocked content and the immediate redacted frontier', () => {
  const story = midnight();
  const tree = getSpoilerSafeTree(story, begin(story));
  assert.equal(tree.unlockPercent, 8);
  assert.deepEqual(tree.nodes.map(node => node.nodeId), ['platform', 'ticket', 'alone']);
  assert.equal(tree.nodes[0].posterUrl, story.nodes[0].media.posterUrl);
  for (const node of tree.nodes.slice(1)) {
    assert.equal(node.title, '未解锁剧情');
    assert.equal(node.visibility, 'locked_frontier');
    assert.equal(node.posterUrl, undefined);
    assert.equal(node.summary, undefined);
    assert.equal(node.endingKind, undefined);
  }
  assert.ok(tree.edges.every(edge => edge.locked && edge.source === 'platform'));
});

test('validator identifies missing entry, dangling edges, dead ends, unreachable nodes and endings, cycles, conditions, media and timing', () => {
  const cases: [string, (story: InteractiveStoryDocument, start: StoryNode) => void][] = [
    ['missing_entry', story => { story.startNodeId = ''; }],
    ['missing_entry', story => { story.startNodeId = 'gone'; }],
    ['dangling_target', (_, start) => { start.choices[0].targetNodeId = 'gone'; }],
    ['dead_end', (_, start) => { start.choices = []; start.choiceTrigger = undefined; }],
    ['unreachable_ending', (_, start) => { start.choices.shift(); }],
    ['unreachable_node', (_, start) => { start.choices.pop(); }],
    ['unsatisfiable_condition', (_, start) => { start.choices[0].condition = trustAtLeast(2); }],
    ['missing_media', (_, start) => { start.media = { kind: 'video', durationMs: 8000 }; }],
    ['unconfirmed_placeholder', (_, start) => { start.media = { kind: 'placeholder', durationMs: 8000 }; }],
    ['timing_out_of_bounds', (_, start) => { start.events.push({ ...hotspot, triggerAtMs: -1 }); }],
    ['illegal_cycle', (_, start) => { start.choices[0].targetNodeId = start.id; }],
  ];
  for (const [code, inject] of cases) {
    const story = midnight();
    inject(story, story.nodes[0]);
    const report = validateInteractiveStory(story, { strictMedia: true });
    const issue = report.issues.find(item => item.code === code);
    assert.ok(issue, code);
    assert.equal(report.publishable, false);
    if (code === 'timing_out_of_bounds') assert.equal(issue.autoFixable, true);
    if (['unsatisfiable_condition', 'dangling_target', 'illegal_cycle'].includes(code)) {
      assert.equal(issue.choiceId, 'believe');
      assert.equal(report.edgeDiagnostics.find(edge => edge.key === issue.edgeKey)?.status, 'error');
    }
  }
  const story = midnight();
  story.nodes.find(node => node.id === 'lock')!.events[0].branches![0].condition = trustAtLeast(3);
  const report = validateInteractiveStory(story);
  const impossible = report.issues.find(issue => issue.code === 'unsatisfiable_condition');
  assert.equal(impossible?.nodeId, 'lock');
  assert.equal(impossible?.eventId, 'gate');
  assert.match(impossible!.message, /信任度/);
  assert.deepEqual(report.edgeDiagnostics.filter(edge => edge.status === 'error').map(edge => edge.targetNodeId), ['sunrise']);
});

test('all target kinds are checked, only edges inside a reachable cycle are flagged', () => {
  const { story, start } = fixture();
  start.nextNodeId = 'gone';
  start.choices[0].targetNodeId = 'gone';
  start.choiceTrigger!.timeoutTargetNodeId = 'gone';
  start.events = [
    { ...hotspot, hotspot: { ...hotspot.hotspot!, targetNodeId: 'gone' } },
    { ...qte, qte: { ...qte.qte!, successTargetNodeId: 'gone', failTargetNodeId: 'gone' } },
    { id: 'route', kind: 'condition_route', triggerAtMs: 2000, branches: [{ id: 'branch', targetNodeId: 'gone' }] },
  ];
  const report = validateInteractiveStory(story);
  assert.equal(report.issues.filter(issue => issue.code === 'dangling_target').length, 7);
  const cycleStory = midnight();
  cycleStory.nodes.find(node => node.id === 'key')!.nextNodeId = 'ticket';
  const cycle = validateInteractiveStory(cycleStory).edgeDiagnostics.filter(edge => edge.issueCodes.includes('illegal_cycle'));
  assert.deepEqual(cycle.map(edge => edge.sourceNodeId), ['ticket', 'key']);
});

test('hidden hotspot, QTE outcomes, retry and timeout are reachable without false positives', () => {
  const { story, start } = fixture();
  assert.deepEqual(validateInteractiveStory(story).issues, []);
  assert.equal(validateInteractiveStory(story).edgeDiagnostics.find(edge => edge.kind === 'timeout')?.status, 'hidden');
  start.choices = [];
  start.choiceTrigger = undefined;
  start.events = [qte, hotspot];
  const report = validateInteractiveStory(story);
  assert.deepEqual(report.issues, []);
  assert.ok(report.edgeDiagnostics.every(edge => edge.status === 'hidden'));
  assert.equal(simulateInteractiveStory(story, { enumerateAll: true }).reachableEndingIds.length, 3);
  const click = { type: 'hotspot_click', eventId: 'touch', actionKey: 'tap' } as const;
  const initial = begin(story);
  rejected(story, initial, click);
  const clicked = play(story, initial, tick(1000), click);
  rejected(story, clicked, click);
  const retry = { type: 'qte_result', success: false, eventId: 'jump', actionKey: 'attempt' } as const;
  const pending = play(story, initial, tick(5000), retry);
  assert.equal(pending.qteRetriesUsed, 1);
  rejected(story, pending, retry);
  assert.equal(play(story, pending, { ...retry, actionKey: 'again' }).completedEnding?.id, 'bad');
  assert.equal(play(story, pending, { ...retry, actionKey: 'ok', success: true }).variables.trust, 1);
});

test('exhausted searches fail closed without inferring unsatisfiable conditions or unreachable endings', () => {
  const story = midnight();
  const report = validateInteractiveStory(story, { maxStatesBudget: 1 });
  assert.equal(report.budgetExceeded, true);
  assert.equal(report.publishable, false);
  assert.equal(report.valid, false);
  assert.equal(report.exploredStates, 1);
  assert.deepEqual(report.issues, []);
  const run = simulateInteractiveStory(story, { enumerateAll: true, maxStatesBudget: 1 });
  assert.equal(run.ok, false);
  assert.equal(run.budgetExceeded, true);
});

test('media swap preserves logic, reports every overflow, fixes once and restores only one generation', () => {
  const { story, start } = fixture();
  start.events = [{ ...hotspot, endAtMs: 7000 }, { ...qte, triggerAtMs: 6000 }, { ...hotspot, id: 'exact', triggerAtMs: 4000, endAtMs: 4000 }];
  start.choiceTrigger!.triggerAtMs = 5100;
  const old = structuredClone(story);
  const full = { kind: 'video', assetPath: 'clip.mp4', durationMs: 8000 } as const;
  const equal = applyMediaSwap(story, start.id, full);
  assert.deepEqual(equal.report.outOfBoundsEvents, []);
  assert.deepEqual(equal.story.nodes[0], { ...start, media: { ...full, previousMedia: start.media } });
  assert.deepEqual(equal.story.nodes.slice(1), old.nodes.slice(1));
  const shorter = applyMediaSwap(equal.story, start.id, { ...full, assetPath: 'short.mp4', durationMs: 4000 });
  assert.deepEqual(shorter.report.outOfBoundsEvents.map(event => [event.eventId, event.triggerAtMs]), [['touch', 1000], ['jump', 6000]]);
  assert.deepEqual(shorter.report.choiceTriggerOutOfBounds, { triggerAtMs: 5100, maxAllowedMs: 4000 });
  assert.deepEqual(shorter.story.nodes[0].media.previousMedia, full);
  const fixed = fixOutOfBoundsEvents(shorter.story, start.id);
  assert.equal(fixed.fixedCount, 3);
  assert.equal(fixed.story.nodes[0].events[1].triggerAtMs, 3500);
  assert.equal(fixed.story.nodes[0].events[0].endAtMs, 4000);
  assert.equal(fixed.story.nodes[0].choiceTrigger?.triggerAtMs, 3500);
  assert.equal(fixOutOfBoundsEvents(fixed.story, start.id).fixedCount, 0);
  const reverted = revertMediaSwap(fixed.story, start.id);
  assert.ok(reverted.reverted);
  assert.deepEqual(reverted.story.nodes[0].media, full);
  assert.equal(revertMediaSwap(reverted.story, start.id).reverted, false);
  assert.deepEqual(revertMediaSwap(equal.story, start.id).story, old);
  assert.deepEqual(story, old);
  assert.deepEqual(applyMediaSwap(midnight(), 'alone', full).report.affectedNodeIds, ['alone', 'promise']);
});

test('Chinese and English scripts, plain prose and Markdown produce deterministic playable layouts', () => {
  for (const scriptText of [
    '第一幕 雨夜\n她打开车门。\n[选项]\n- 回家 -> 天亮\n- 留下 -> 雨停\n场景：天亮\n太阳出来了。\n场景：雨停\n她合上伞。',
    '第一幕 雨夜\n[选项]\n- 追上 -> 第二幕\n- 离开 -> 第三幕\n第二幕 重逢\n车门打开了。\n第三幕 分别\n街上空无一人。',
    'Scene 1: Rain\n- Stay -> Scene 2\n- Leave -> Scene 3\nScene 2: Dawn\nHome.\nScene 3: Dusk\nAlone.',
    '## Station\nLast train.\n[Choices]\n- Board -> Dawn\n- Wait -> Dusk\n### Dawn\nHome.\n### Dusk\nAlone.',
    '雨停了。她走向站台。', '## 雨夜\n车站里没有人。', 'The last train.\n\nA door opens.\n\nFootsteps.',
    '场景一\n[选项] 跟上 -> 车厢\n- 离开 -> 出口',
  ]) {
    const input = { projectId: 'project', title: '旅程', scriptText };
    const story = parseScriptToStory(input);
    assert.deepEqual(story.nodes, parseScriptToStory(input).nodes);
    assert.deepEqual(validateInteractiveStory(story).issues, [], scriptText);
    assert.ok(story.nodes.some(node => node.choices.length >= 2));
    assert.equal(simulateInteractiveStory(story, { enumerateAll: true }).reachableEndingIds.length, 2);
    assert.deepEqual(autoLayoutStoryNodes(story.nodes, story.startNodeId), story.nodes);
    assert.equal(new Set(story.nodes.map(node => JSON.stringify(node.position))).size, story.nodes.length);
  }
  const blank = createBlankStory({ ...options, aspectRatio: '9:16', sourceCanvasId: 'canvas' });
  assert.equal(blank.sourceCanvasId, 'canvas');
  assert.equal(blank.nodes[0].id, blank.startNodeId);
});

test('P0/P1 hardening: empty choiceId rejected, conditional soft-lock flagged, paused hotspot clamped, and save invariants enforced', () => {
  // 1. Empty choiceId must never jump to timeoutTargetNodeId
  const { story, start } = fixture();
  let state = createPlaySession(story, { autoStart: true });
  state = stepPlaySession(story, state, { type: 'clip_end' }).state;
  assert.equal(state.status, 'awaiting_choice');
  const badChoose = stepPlaySession(story, state, { type: 'choose', choiceId: '' });
  assert.equal(badChoose.changed, false);
  assert.equal(badChoose.state.currentNodeId, start.id);

  // 2. Runtime conditional soft-lock (no fallback branch when trust === 0) must be flagged as dead_end
  const softLockStory = midnight();
  const lockNode = softLockStory.nodes.find(n => n.id === 'lock')!;
  lockNode.events[0].branches = [lockNode.events[0].branches![0]]; // drop fallback branch
  const softLockReport = validateInteractiveStory(softLockStory);
  assert.equal(softLockReport.publishable, false);
  assert.ok(softLockReport.issues.some(i => i.code === 'dead_end' && i.nodeId === 'lock'));

  // 3. Paused hotspot clamps currentTimeMs even on clip_end / large tick
  const hsStory = createBlankStory({ ...options });
  hsStory.nodes[0].choices = [];
  hsStory.nodes[0].nextNodeId = hsStory.nodes[1]?.id ?? null;
  hsStory.nodes[0].events = [{
    id: 'hs-pause',
    kind: 'hotspot',
    triggerAtMs: 1200,
    endAtMs: 2500,
    pauseClip: true,
    hotspot: { xPct: 20, yPct: 20, widthPct: 10, heightPct: 10, label: '线索', targetNodeId: hsStory.nodes[1]?.id ?? null },
  }];
  let hsState = createPlaySession(hsStory, { autoStart: true });
  const hsStep = stepPlaySession(hsStory, hsState, { type: 'clip_end' });
  assert.equal(hsStep.transitioned, false);
  assert.equal(hsStep.state.currentTimeMs, 1200);
  assert.equal(hsStep.state.activePromptEventId, 'hs-pause');

  // 4. Malformed save (negative time, array nodeSnapshots, null trace item) must be rejected
  const validSave = serializeSave(createPlaySession(story, { autoStart: true }));
  assert.equal(restoreSave(story, { ...validSave, session: { ...validSave.session, currentTimeMs: -5 } }).ok, false);
  assert.equal(restoreSave(story, { ...validSave, session: { ...validSave.session, trace: [null] } }).ok, false);
  assert.equal(restoreSave(story, { ...validSave, session: { ...validSave.session, nodeSnapshots: [] } }).ok, false);
});

test('long playback bounds history, saves and action keys while preserving old branch rewinds', () => {
  const { story, start } = fixture();
  start.choices[0].targetNodeId = 'left';
  const loop = ['left', 'right'].map((id, i) => ({
    ...start, id, choices: [], nextNodeId: i ? 'left' : 'right',
  }));
  story.nodes.push(...loop);
  let state = play(story, begin(story), end, choose('a'));
  let firstSize = 0;
  for (let i = 1; i <= 2000; i++) {
    const previous = state;
    state = play(story, state, { ...end, actionKey: String(i) });
    assert.equal(state.nodeSnapshots[state.currentNodeId].pathBeforeEntry, previous.currentPath);
    if (i === 1000) firstSize = Buffer.byteLength(JSON.stringify(serializeSave(state)));
  }
  assert.equal(state.nextSeq, 2003);
  assert.equal(state.trace.length, 64);
  assert.equal(state.trace.at(-1)?.seq, 2002);
  assert.equal(state.currentPath.length, 64);
  assert.equal(state.pathOffset, 1938);
  assert.equal(state.processedEventKeys.length, 64);
  rejected(story, state, { ...end, actionKey: '2000' });
  const save = serializeSave(state);
  assert.ok(Object.values(save.session.nodeSnapshots).every(snapshot => snapshot.pathBeforeEntry.length <= 64));
  assert.ok(firstSize < 24 * 1024);
  // Sequence numbers and action IDs in both windows gain a digit.
  assert.ok(Buffer.byteLength(JSON.stringify(save)) <= firstSize + 150);
  const restored = restoreSave(story, JSON.parse(JSON.stringify(save)));
  assert.ok(restored.ok && restored.session);
  const rewind = play(story, restored.session, { type: 'rewind', targetNodeId: 'right' });
  assert.equal(rewind.currentPath.at(-1), 'right');
  assert.equal(rewind.pathOffset, 1937);
  assert.equal(rewind.variables.trust, 2);
  const back = play(story, rewind, { type: 'rewind_last_choice' });
  assert.deepEqual(back.currentPath, [start.id]);
  assert.equal(back.variables.trust, 0);
  assert.deepEqual(back.unlockedNodeIds, [start.id, 'left', 'right']);
});

test('rewinding past the history limit never counts locked choices as decisions', () => {
  const { story, start } = fixture();
  start.choices = start.choices.map(choice => ({ ...choice, condition: trustAtLeast(1), lockedMode: 'hidden' }));
  start.nextNodeId = 'next';
  story.nodes.push({ ...start, id: 'next', choices: [], nextNodeId: start.id });
  let state = begin(story);
  for (let i = 0; i < 66; i++) state = play(story, state, end);
  const snapshot = state.nodeSnapshots.next;
  assert.equal(snapshot.pathOffset, 1);
  assert.equal(snapshot.previousChoiceNodeId, null);
  const rewind = play(story, state, { type: 'rewind', targetNodeId: 'next' });
  assert.equal(rewind.lastChoiceNodeId, null);
  rejected(story, rewind, { type: 'rewind_last_choice' });
});

test('old unbounded saves compact on read and write, preserving current visit events', () => {
  const story = midnight();
  const save = serializeSave(begin(story));
  const old = save.session;
  old.currentPath = Array(1001).fill('platform');
  old.nodeSnapshots.platform.pathBeforeEntry = ['platform', ...Array(999).fill('alone')];
  old.trace = Array(1001).fill(old.trace[0]);
  old.processedEventKeys = ['platform@1:event', ...Array.from({ length: 1000 }, (_, i) => 'action:' + i)];
  const restored = restoreSave(story, save);
  assert.ok(restored.ok && restored.session);
  assert.equal(serializeSave(old).session.nodeSnapshots.platform.pathBeforeEntry.length, 64);
  assert.equal(restored.session.nodeSnapshots.platform.previousChoiceNodeId, 'platform');
  assert.equal(restored.session.currentPath.length, 64);
  assert.equal(restored.session.trace.length, 64);
  assert.equal(restored.session.nodeSnapshots.platform.pathBeforeEntry.length, 64);
  assert.equal(restored.session.processedEventKeys.length, 65);
  assert.equal(restored.session.processedEventKeys[0], 'platform@1:event');
  assert.equal(old.currentPath.length, 1001);
});

test('simulation retains complete routes and cuts cycles beyond the playback window', () => {
  const { story, start } = fixture();
  story.nodes = Array.from({ length: 100 }, (_, i) => ({
    ...start, id: String(i), choices: [], nextNodeId: String((i + 1) % 100),
  }));
  story.startNodeId = '0';
  const search = simulateInteractiveStory(story, { enumerateAll: true, maxStatesBudget: 110 });
  assert.equal(search.exploredStates, 100);
  assert.equal(search.budgetExceeded, false);
  story.nodes[99].nextNodeId = undefined;
  assert.equal(simulateInteractiveStory(story).run?.nodeSequence.length, 100);
});
