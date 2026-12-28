import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { cleanupServerHome, createServer } from './fixtures/server.ts';
import { launchBrowser, resolveChromeBinary } from './helpers/browser.ts';

async function openCanvas(t: TestContext, width: number, height: number, type: 'image' | 'video', aspectRatio: '9:16' | '16:9') {
  const executablePath = resolveChromeBinary();
  const webDistDir = resolve('web/dist');
  if (!executablePath || !existsSync(join(webDistDir, 'index.html'))) {
    return t.skip('Requires built web/dist and local Chrome');
  }
  const root = await mkdtemp(join(tmpdir(), 'opentv-manual-pan-'));
  const cleanup = cleanupServerHome(t, root, 3);
  const handle = await createServer({
    port: 0, host: '127.0.0.1', webDistDir, enableWatcher: false, writeRuntimeState: false,
    projectsDir: join(root, 'projects'), configPath: join(root, 'config.json'),
    templatesPath: join(root, 'templates.json'), prismCatalog: { env: 'off' },
  });
  cleanup(() => handle.close());
  const { url } = await handle.listen(0, '127.0.0.1');
  const browser = await launchBrowser(t, { executablePath, headless: true, args: ['--no-sandbox'] });
  cleanup(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.setViewport({ width, height });
  const { project, canvas } = await handle.store.createProject({ name: 'Canvas composition' });
  await handle.store.updateCanvas(project.id, canvas.id, {
    nodes: [{ id: 'card', type, position: { x: 260, y: 160 },
      data: { label: type, nodeType: type, status: 'idle', aspectRatio, prompt: 'A lighthouse at dawn' } }],
  });
  await page.goto(`${url}/projects/${project.id}/canvas/${canvas.id}`);
  await page.locator('.react-flow__node').click({ offset: { x: 50, y: 22 } });
  await page.waitForFunction(() => {
    const card = document.querySelector('.react-flow__node.selected')?.getBoundingClientRect();
    const dock = document.querySelector('.otv-param-dock')?.getBoundingClientRect();
    return card && dock && dock.height >= 200 && dock.top >= card.bottom;
  });
  const expectOverlays = async (hidden: boolean) => {
    await page.waitForFunction(hide => ['.otv-param-dock-wrap', '.otv-node-actions'].every(selector => {
      const el = document.querySelector(selector);
      if (!el) return false;
      const style = getComputedStyle(el);
      return style.opacity === (hide ? '0' : '1') && (style.pointerEvents === 'none') === hide;
    }), { timeout: 2500 }, hidden);
  };
  const viewport = () => page.$eval('.react-flow__viewport', el => (el as HTMLElement).style.transform);
  const controls = () => page.evaluate(() => {
    const rect = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
    const dock = rect('.otv-param-dock');
    const visible = ['.otv-dock-prompt-input', '[data-testid="dock-run-btn"]'].every(selector => {
      const el = document.querySelector(selector)!;
      const box = el.getBoundingClientRect();
      return box.height > 0 && box.top >= dock.top && box.bottom <= dock.bottom &&
        el.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
    });
    return visible && dock.bottom <= rect('.otv-canvas-bottom-bar').top - 8;
  });
  return { browser, page, viewport, controls, expectOverlays };
}

test('manual panning keeps the viewport and restores usable controls on a narrow canvas', async t => {
  const context = await openCanvas(t, 900, 640, 'image', '9:16');
  if (!context) return;
  const { browser, page, viewport, controls, expectOverlays } = context;
  const stage = await page.$eval('.otv-flow-wrap', el => el.getBoundingClientRect().toJSON());
  const card = await page.$eval('.react-flow__node.selected', el => el.getBoundingClientRect().toJSON());
  const x = stage.left + 10;
  const y = stage.top + 48;
  const dx = stage.left + stage.width / 2 - card.left - card.width / 2;
  const dy = stage.bottom - 152 - card.bottom;
  const initial = await viewport();
  await page.mouse.move(x, y);
  await page.mouse.down({ button: 'middle' });
  await page.mouse.move(x + dx, y + dy, { steps: 8 });
  await expectOverlays(true);
  await page.mouse.up({ button: 'middle' });
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const panned = await viewport();
  assert.notEqual(panned, initial);
  // Wait past the delayed dock correction and React Flow's fit animation.
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(await viewport(), panned);
  assert.ok(await controls());
  await expectOverlays(false);

  // Start a node drag and interrupt it without a pointer release.
  const point = await page.$eval('.react-flow__node.selected', el => {
    const rect = el.getBoundingClientRect();
    return { x: rect.left + 40, y: rect.top + 18 };
  });
  await page.mouse.move(point.x, point.y);
  await page.mouse.down();
  await page.mouse.move(point.x + 30, point.y - 35, { steps: 4 });
  await expectOverlays(true);
  const other = await browser.newPage();
  await other.bringToFront();
  await page.bringToFront();
  await expectOverlays(false);
  await page.mouse.up();
});

for (const [type, width, height] of [['image', 800, 600], ['video', 760, 540]] as const) {
  test(`dropped ${type} stays reachable at ${width} × ${height}`, async t => {
    const context = await openCanvas(t, width, height, type, '16:9');
    if (!context) return;
    const { page, viewport, controls, expectOverlays } = context;
    const stage = await page.$eval('.otv-flow-wrap', el => el.getBoundingClientRect().toJSON());
    const card = await page.$eval('.react-flow__node.selected', el => el.getBoundingClientRect().toJSON());
    const initial = await viewport();
    await page.mouse.move(card.left + 40, card.top + 18);
    await page.mouse.down();
    await page.mouse.move(stage.left + (stage.width - card.width) / 2 + 40, stage.bottom - 224, { steps: 12 });
    await expectOverlays(true);
    await page.mouse.up();
    await expectOverlays(false);
    await new Promise(resolve => setTimeout(resolve, 400));
    const reachable = await page.$eval('.react-flow__node.selected', (el, startTop) => {
      const box = el.getBoundingClientRect();
      if (box.top < startTop + 100) return false;
      for (let y = box.top + 24; y <= box.bottom - 24; y += 8) {
        if ([-16, 0, 16].every(dy => [-16, 0, 16].every(dx =>
          el.contains(document.elementFromPoint(box.left + 40 + dx, y + dy))))) return true;
      }
      return false;
    }, card.top);
    assert.equal(await viewport(), initial);
    assert.ok(await controls());
    assert.ok(reachable, 'the restored dock must leave a grab area on the card');
  });
}
