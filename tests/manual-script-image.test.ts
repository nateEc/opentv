import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { exportProjectZip, importProjectZip } from '../server/projects/archive.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { buildTextNodeDataFromContent } from '../shared/asset-drop.ts';
import type { ScriptShot } from '../shared/types.ts';
import { upstreamTextParts } from '../shared/canvas-inputs.ts';
import { validateCanvasNodeInputs } from '../shared/node-validation.ts';
import { resolveNodeModeSwitchPatch } from '../web/src/components/canvas/nodeModeSelection.ts';
import { editShot, manualScript } from '../web/src/components/canvas/nodes/scriptShotEdit.ts';
import { VALID_PNG_BUFFER } from './fixtures/media.ts';

const original = 'A conductor in a copper coat. A red tram at dusk.';
const frame = 'Close-up of the ticket.';
const shots: ScriptShot[] = ['Arrival', 'Departure', 'Return'].map((title, index) => ({
  id: String(index), index: index + 1, title, durationSec: 5,
  scene: 'Platform ' + index, dialogue: 'Caption ' + index, visualPrompt: 'A distinct angle ' + index,
}));

async function storyboard(t: TestContext, imagePrompt = frame, generate = false) {
  const dir = await mkdtemp(join(tmpdir(), 'manual-script-image-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ProjectStore(dir);
  const { project, canvas } = await store.createProject({ name: 'Night train' });
  let ids: [string, string] = [project.id, canvas.id];
  const { node: script } = await store.addNode(...ids, {
    type: 'script', data: { mode: 'manual', prompt: original, scriptShots: shots },
  });
  const { node: image } = await store.addNode(...ids, { type: 'image', data: { prompt: imagePrompt } });
  await store.connectNodes(...ids, { source: script.id, sourceHandle: 'out_text', target: image.id, targetHandle: 'prompt' });
  const prompts: string[] = [];
  const unexpected = async () => assert.fail('Only the image provider should be called');
  const executor = (projects = store) => new WorkflowExecutor(projects, {
    generateText: generate ? async () => ({ model: 'text', text: JSON.stringify({ shots }) }) : unexpected,
    generateAudio: unexpected, generateVideo: unexpected,
    async generateImage(input) {
      prompts.push(input.prompt);
      return { model: 'image', outputs: [{ buffer: VALID_PNG_BUFFER, mimeType: 'image/png' }] };
    },
  });
  return {
    update: (data: Partial<typeof script.data>) => store.updateNode(...ids, script.id, { data }),
    runScript: () => executor().runNode(...ids, script.id),
    async transfer() {
      const { buffer } = await exportProjectZip(store, ids[0], { mode: 'lightweight' });
      const imported = await importProjectZip(store, buffer);
      ids = [imported.project.id, imported.canvas.id];
      assert.equal(imported.canvas.nodes.find(n => n.id === script.id)!.data.takeHistory, undefined);
    },
    async connectText() {
      const { node } = await store.addNode(...ids, { type: 'text', data: { prompt: 'Blue coat' } });
      await store.connectNodes(...ids, { source: node.id, sourceHandle: 'out_text', target: script.id, targetHandle: 'prompt' });
    },
    async render() {
      const reopened = new ProjectStore(dir);
      const saved = await reopened.getCanvas(...ids);
      assert.equal(validateCanvasNodeInputs(saved, saved.nodes.find(n => n.id === image.id)!), null);
      const count = prompts.length;
      await executor(reopened).runNode(...ids, image.id);
      assert.equal(prompts.length, count + 1);
      return prompts[count];
    },
  };
}

test('a lightweight transfer keeps the edited storyboard instead of the generation prompt', async t => {
  const { update, runScript, transfer, render, connectText } = await storyboard(t, '', true);
  await update({ mode: 'chat', prompt: 'Old idea', scriptShots: [] });
  const { node } = await runScript();
  const rows = node.data.scriptShots!;
  await update(resolveNodeModeSwitchPatch({
    nodeType: 'script', nodeData: node.data, modeId: 'manual', models: [], providers: [], accountStatus: null,
  }));
  const patch = manualScript(rows.with(0, editShot(rows[0], { ...rows[0], scene: 'Edited pier' })!));
  await update(patch);
  await transfer();
  const prompt = await render();
  assert.match(prompt, /Edited pier/);
  assert.doesNotMatch(prompt, /Old idea/);
  await connectText();
  assert.equal(await render(), patch.outputText + '\n\nBlue coat');
  await update({ prompt: 'New brief' });
  assert.equal(await render(), 'New brief\n\nBlue coat');
  await runScript();
  await update({ prompt: '' });
  assert.equal(await render(), 'Blue coat');
});

test('a cleared manual brief stays cleared after a lightweight transfer', async t => {
  const { update, runScript, transfer, render } = await storyboard(t);
  await runScript();
  await update({ prompt: '' });
  await transfer();
  assert.equal(await render(), frame);
});

test('a lightweight transfer preserves a separate brief through caption edits', async t => {
  const { update, runScript, transfer, render } = await storyboard(t, '');
  await runScript();
  await update(manualScript(shots));
  await transfer();
  assert.equal(await render(), original);
  await update({ prompt: 'Foggy station' });
  await update(manualScript(shots.with(0, editShot(shots[0], { ...shots[0], dialogue: 'Hello' })!)));
  assert.equal(await render(), 'Foggy station');
});

test('edited JSON shots include connected text and clearing the prompt keeps that text', async t => {
  const { update, connectText, render } = await storyboard(t, '');
  await connectText();
  const imported = buildTextNodeDataFromContent(JSON.stringify(shots), 'shots.json');
  const patch = manualScript(shots.with(0, editShot(shots[0], { ...shots[0], scene: 'Edited pier' })!));
  await update({ prompt: imported.prompt, ...patch });
  assert.equal(await render(), patch.outputText + '\n\nBlue coat');
  await update({ prompt: '' });
  assert.equal(await render(), 'Blue coat');
});

test('editing or clearing a caption keeps the independent visual brief in the outgoing image prompt', async t => {
  const { update, render } = await storyboard(t);
  const first = await render();
  assert.ok(first.includes(original) && first.includes(frame));
  for (const dialogue of ['Updated caption', '']) {
    const edited = editShot(shots[1], { ...shots[1], dialogue })!;
    const patch = manualScript(shots.with(1, edited));
    const { node: source } = await update(patch);
    assert.equal(source.data.scriptShots?.[1].dialogue, dialogue);
    assert.deepEqual(upstreamTextParts([{ source }]), [patch.outputText]);
    assert.equal(await render(), first);
  }
});

test('an executed storyboard uses the saved visual brief on the next image run', async t => {
  const { update, runScript, render } = await storyboard(t);
  await runScript();
  const revised = 'A pilot in a silver jacket. A blue airport lounge.';
  await update({ prompt: revised });
  const next = await render();
  assert.ok(next.includes(frame) && next.includes(revised), next);
  assert.ok(!next.includes(original));
  await runScript();
  assert.equal(await render(), next);
  await update({ prompt: '' });
  const cleared = await render();
  assert.ok(!cleared.includes(original) && !cleared.includes(revised));
});

test('a shots-only manual script still passes edited shots to images', async t => {
  const { update, render } = await storyboard(t);
  const patch = manualScript(shots);
  await update({ ...patch, prompt: '' });
  assert.ok((await render()).includes(patch.outputText));
});

test('the original shot list from a JSON import cannot override edits to those shots', async t => {
  const { update, render } = await storyboard(t);
  const imported = buildTextNodeDataFromContent(JSON.stringify(shots), 'shots.json');
  const rows = imported.scriptShots!;
  const edited = editShot(rows[1], { ...rows[1], scene: 'New platform', dialogue: '' })!;
  const patch = manualScript(rows.with(1, edited));
  await update({ prompt: imported.prompt, ...patch });
  const prompt = await render();
  assert.ok(prompt.includes(patch.outputText), prompt);
  assert.doesNotMatch(prompt, /Caption 1/);
});

test('other sources and non-image consumers retain the selected take', async t => {
  const { update, render } = await storyboard(t);
  const { node: source } = await update({ outputText: 'Selected take' });
  const input = [{ source }];
  for (const target of ['text', 'video', 'audio', 'editor'] as const) {
    assert.deepEqual(upstreamTextParts(input, undefined, target), ['Selected take']);
  }
  await update({ mode: 'chat' });
  assert.equal(await render(), frame + '\n\nSelected take');
});

for (const imagePrompt of [frame, '']) {
  const prefix = imagePrompt ? imagePrompt + '\n\n' : '';
  for (const local of ['', original]) {
    test(`connected text survives brief edits (local=${!!local}, image=${!!imagePrompt})`, async t => {
      const { update, connectText, runScript, render } = await storyboard(t, imagePrompt);
      await connectText();
      await update({ prompt: local });
      await runScript();
      assert.equal(await render(), prefix + (local ? local + '\n\n' : '') + 'Blue coat');
      await update({ prompt: '' });
      assert.equal(await render(), prefix + 'Blue coat');
      const edited = editShot(shots[0], { ...shots[0], dialogue: '' })!;
      await update({ ...manualScript(shots.with(0, edited)), prompt: 'New station' });
      assert.equal(await render(), prefix + 'New station\n\nBlue coat');
      await runScript();
      await update({ prompt: '' });
      assert.equal(await render(), prefix + 'Blue coat');
    });
  }

  for (const [index, title] of [[1, 'First\nstop'], [1.5, 'Halfway'], [-2, 'Before']] as const) {
    test(`imported shot ${index} uses edited text (image=${!!imagePrompt})`, async t => {
      const { update, runScript, render } = await storyboard(t, imagePrompt);
      const imported = buildTextNodeDataFromContent(JSON.stringify([{ ...shots[0], index, title }]), 'shots.json');
      const [row] = imported.scriptShots!;
      const patch = manualScript([editShot(row, { ...row, scene: 'New platform', dialogue: '' })!]);
      await update({ prompt: imported.prompt, ...patch });
      await runScript();
      assert.equal(await render(), prefix + patch.outputText);
    });
  }

  for (const mode of ['chat', 'director']) {
    test(`generated ${mode} shots supply the manual summary (image=${!!imagePrompt})`, async t => {
      const { update, runScript, render, connectText } = await storyboard(t, imagePrompt, true);
      await update({ mode, scriptShots: [] });
      const { node } = await runScript();
      const rows = node.data.scriptShots!;
      const switched = resolveNodeModeSwitchPatch({
        nodeType: 'script', nodeData: node.data, modeId: 'manual', models: [], providers: [], accountStatus: null,
      });
      await update(switched);
      assert.equal(await render(), prefix + manualScript(rows).outputText);
      const patch = manualScript(rows.with(0, editShot(rows[0], { ...rows[0], scene: 'New pier', dialogue: '' })!));
      await update(patch);
      assert.equal(await render(), prefix + patch.outputText);
      await runScript();
      assert.equal(await render(), prefix + patch.outputText);
      await update({ prompt: 'New visual brief' });
      assert.equal(await render(), prefix + 'New visual brief');
      await connectText();
      await update({ prompt: '' });
      assert.equal(await render(), prefix + 'Blue coat');
    });
  }
}
