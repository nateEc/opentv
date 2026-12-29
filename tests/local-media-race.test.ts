import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs, { mkdtemp, readFile, readdir, realpath, rename, rm, writeFile, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { saveLocalMedia } from '../server/providers/local-media-save.ts';
import { makeValidPng, VALID_MP4_BUFFER } from './fixtures/media.ts';

const competitor = `
  import { readFile } from 'node:fs/promises';
  import { saveLocalMedia } from './server/providers/local-media-save.ts';
  const [target, mimeType, ...files] = process.argv.slice(1);
  const outputs = await Promise.all(files.map(async file => ({ buffer: await readFile(file), mimeType })));
  await saveLocalMedia({ modelId: 'local', providerId: 'local', outputs }, target);
`;

for (const ext of ['png', 'mp4']) {
  const mimeType = ext === 'png' ? 'image/png' : 'video/mp4';
  const media = (id: number) => ext === 'png' ? makeValidPng(id) :
    Buffer.concat([VALID_MP4_BUFFER, Buffer.from('0000000966726565', 'hex'), Buffer.of(id)]);
  for (const existing of [false, true]) {
    const races = ['publication', 'numbered path failure', 'rollback'];
    if (existing) races.push('hard-linked publication');
    for (const race of races) {
      test(`concurrent ${ext} saves to ${existing ? 'existing' : 'new'} files during ${race}`, async t => {
        const fail = race === 'numbered path failure' || race === 'rollback';
        const dir = await realpath(await mkdtemp(join(tmpdir(), 'media race-')));
        t.after(() => rm(dir, { recursive: true, force: true }));
        const first = join(dir, 'take.' + ext), second = join(dir, 'take-2.' + ext);
        const target = fail ? second : first;
        const last = fail ? join(dir, 'take-2-2.' + ext) : second;
        const inputs = [join(dir, 'a'), join(dir, 'b')];
        const other = [media(3), media(4)];
        await Promise.all(inputs.map((file, i) => writeFile(file, other[i])));
        if (existing) {
          await writeFile(first, media(5));
          await writeFile(second, media(6));
        }
        let competingTarget = first;
        if (race === 'hard-linked publication') {
          const alias = await mkdtemp(join(tmpdir(), 'linked media-'));
          t.after(() => rm(alias, { recursive: true, force: true }));
          competingTarget = join(alias, 'take.' + ext);
          await fs.link(first, competingTarget);
          await fs.link(second, join(alias, 'take-2.' + ext));
        }

        // Pause after the final guard on the shared path. Give the other process
        // time to finish, but let a serialized writer wait for us to release.
        let child: Promise<unknown> | undefined;
        async function compete() {
          child = promisify(execFile)(process.execPath, ['--experimental-strip-types', '--input-type=module',
            '-e', competitor, competingTarget, mimeType, ...inputs]);
          await Promise.race([child, delay(750, undefined, { ref: false })]);
        }
        const outputs = [media(1), media(2)].map(buffer => ({ buffer, mimeType }));
        if (existing) {
          const sample = await fs.open(second);
          const proto = Object.getPrototypeOf(sample);
          await sample.close();
          const { write } = proto;
          t.mock.method(proto, 'write', async function(this: FileHandle, data: Buffer, ...args: number[]) {
            const shared = race === 'rollback' ? data.equals(media(6)) : data === outputs[fail ? 0 : 1].buffer;
            if (shared && !child) await compete();
            return write.call(this, data, ...args);
          });
        }
        t.mock.method(fs, 'rename', async (from: string, to: string) => {
          if ((race === 'rollback' ? from : to) === second && !child) await compete();
          if (fail && to === last) throw Object.assign(new Error('publish failed'), { code: 'EIO' });
          await rename(from, to);
        });
        const save = saveLocalMedia({ modelId: 'local', providerId: 'local', outputs }, target);
        if (fail) await assert.rejects(save, { code: 'EIO' });
        else await save;
        assert.ok(child);
        await child;
        assert.deepEqual((await readdir(dir)).sort(), ['a', 'b', 'take-2.' + ext, 'take.' + ext]);
        const actual = await Promise.all([readFile(first), readFile(second)]);
        const expected = !fail && actual[0].equals(outputs[0].buffer) ? outputs.map(o => o.buffer) : other;
        assert.ok(actual.every((bytes, i) => bytes.equals(expected[i])), 'completed batch was mixed or overwritten by rollback');
      });
    }
  }
}
