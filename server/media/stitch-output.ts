import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { runCommand } from '../child-processes.ts';
import { link, lstat, rename, unlink } from '../projects/project-files.ts';

const key = 'opentv_srt_v1';

// A name alone never proves ownership. Bind the movie to these exact bytes
// and this file, so even a replacement with identical text is left alone.
async function fingerprint(file: string): Promise<string | undefined> {
  const info = await lstat(file, { bigint: true });
  if (!info.isFile() || info.nlink !== 1n || !info.ino) return;
  const hash = createHash('sha256').update([info.dev, info.ino, info.mtimeNs, ''].join(':'));
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

export async function sidecarMetadata(srt?: string): Promise<string[]> {
  const tag = srt && await fingerprint(srt);
  return tag ? ['-movflags', '+faststart+use_metadata_tags', '-metadata', key + '=' + tag]
    : ['-movflags', '+faststart', '-metadata', key + '='];
}

async function generatedSidecar(movie: string, srt: string, ffprobe?: string, signal?: AbortSignal) {
  try {
    if (!ffprobe || !(await lstat(srt)).isFile() || !(await lstat(movie)).isFile()) return;
    const { stdout } = await runCommand(ffprobe, [
      '-v', 'error', '-protocol_whitelist', 'file', '-f', 'mov',
      '-show_entries', 'format_tags=' + key, '-of', 'json', path.resolve(movie),
    ], { signal, timeout: 15_000, maxBuffer: 64 * 1024 });
    const tag = JSON.parse(stdout).format?.tags?.[key];
    if (typeof tag === 'string' && tag === await fingerprint(srt)) return tag;
  } catch {
    signal?.throwIfAborted();
    // Unknown, unreadable or legacy pair. Never infer ownership from SRT formatting.
  }
}

// Leave the original file in staging if both the movie write and rollback failed.
export class SubtitleRestoreError extends AggregateError {}

// Unlike rename, link atomically refuses an occupied destination. Drop the
// staging name afterwards so the original again has a single link.
async function restoreSubtitle(source: string, destination: string) {
  await link(source, destination);
  await unlink(source);
}

async function withdrawSubtitle(srt: string, staged: string, installedTag?: string) {
  // Check the file after moving it, so a concurrent save cannot be removed
  // between an ownership check and an unlink.
  try {
    await rename(srt, staged);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (!installedTag || await fingerprint(staged) !== installedTag) {
    await restoreSubtitle(staged, srt);
  }
}

// Only serialize publication. Encoding separate jobs can still run concurrently.
const publishing = new Map<string, Promise<void>>();

export async function publishStitch(
  stagedMovie: string, outputPath: string, stagedSrt: string | undefined, ffprobe?: string, signal?: AbortSignal,
): Promise<void> {
  const id = path.resolve(outputPath).toLowerCase();
  const pending = publishing.get(id);
  const { promise, resolve } = Promise.withResolvers<void>();
  publishing.set(id, promise);
  try {
    await pending;
    signal?.throwIfAborted();
    const srt = outputPath.replace(/\.mp4$/i, '.srt');
    const backup = path.join(path.dirname(stagedMovie), 'previous.srt');
    const retire = !stagedSrt && srt !== outputPath && await generatedSidecar(outputPath, srt, ffprobe, signal);
    const installedTag = stagedSrt && await fingerprint(stagedSrt);
    let moved = false;
    if (stagedSrt || retire) {
      try {
        const info = await lstat(srt);
        if (!info.isFile() && !(stagedSrt && info.isSymbolicLink())) {
          throw new Error('Expected a regular subtitle file');
        }
        signal?.throwIfAborted();
        await rename(srt, backup);
        moved = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || retire) throw error;
      }
    }
    let installed = false;
    try {
      if (retire && await fingerprint(backup) !== retire) throw new Error('Subtitles changed during export');
      if (stagedSrt) {
        await rename(stagedSrt, srt);
        installed = true;
      }
      signal?.throwIfAborted();
      await rename(stagedMovie, outputPath);
    } catch (error) {
      try {
        if (installed && stagedSrt) await withdrawSubtitle(srt, stagedSrt, installedTag);
        if (moved) await restoreSubtitle(backup, srt);
      } catch (restoreError) {
        throw new SubtitleRestoreError([error, restoreError], 'Could not restore subtitles from staging');
      }
      throw error;
    }
  } finally {
    resolve();
    if (publishing.get(id) === promise) publishing.delete(id);
  }
}
