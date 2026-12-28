import { remakeFormats, resolveMediaBinaries } from '../media/ffmpeg.ts';
import { withMediaBuffer } from '../media/media-buffer.ts';
import { runFfprobe, validateMediaFile } from '../media/validate-media.ts';

const mediaExtensions = new Set(('3g2 3gp aac ac3 aif aiff amr ape asf au avi caf dts eac3 f4v flac flv h264 h265 hevc ivf m2ts m2v m4a m4b m4v ' +
  'mid midi mka mkv mov mp2 mp3 mp4 mpa mpeg mpg mts mxf oga ogg ogv opus rm rmvb tak tta ts vob w64 wav webm wma wmv wv y4m')
  .split(' ').map(extension => '.' + extension));

const signatures = [
  // Containers: RIFF, AIFF, QuickTime and MP4, Matroska, ASF, Ogg, FLV, MXF, RealMedia, CAF, IVF.
  /^(?:RIFF|RF64|BW64)[\s\S]{4}(?:WAVE|AVI )/, /^riff\x2e\x91\xcf\x11/, /^FORM[\s\S]{4}AIF[FC]/,
  /^\0[\s\S]{3}(?:ftyp|moov|mdat|wide|free|skip)/, /^\x1a\x45\xdf\xa3/, /^\x30\x26\xb2\x75/, /^OggS\0/, /^FLV\x01/,
  /^\x06\x0e\x2b\x34/, /^\.RMF\0/, /^caff\0/, /^DKIF\0/, /^YUV4MPEG2 /,
  // Audio: FLAC, MPEG layers and AAC, AC-3, DTS, AMR, MIDI, AU, WavPack, Monkey's Audio, TTA, TAK.
  /^fLaC[\0\x80]/, /^ID3[\x02-\x04]/, /^\xff[\xe2-\xe7\xf0-\xf7\xf8-\xfd]/, /^\x0b\x77/, /^\x7f\xfe\x80\x01/, /^#!AMR/, /^MThd\0/,
  /^\.snd\0/, /^wvpk[\s\S]{4}[\s\S]\x04/, /^MAC [\s\S]\x0f/, /^TTA[12][\x01-\x03]\0/, /^tBaK[\0-\x07]/,
  // MPEG program and elementary streams, then H.264 and H.265.
  /^\0\0\x01[\xb0\xb3\xba]/, /^\0\0\0?\x01[\x06\x09\x27\x40\x42\x46\x67]/,
];

/** The file name alone identifies video or audio. */
export function hasMediaExtension(filename: string) {
  return mediaExtensions.has(/\.[^.\\/]+$/.exec(filename.toLowerCase())?.[0] ?? '');
}

/** Recognizes real video and audio by content, because an error response can carry any label. */
export function isMediaContent(buffer: Buffer) {
  const head = buffer.toString('latin1', 0, 16);
  if (signatures.some(signature => signature.test(head))) return true;
  // Repeated text can put ASCII 'G' at every sync position. Look for binary data
  // in the sampled packets too. M2TS adds four bytes before each TS packet.
  return [[0, 188], [4, 192]].some(([start, size]) => buffer.length >= start + size * 2 &&
    [0, 1, 2, 3].every(index => start + size * index >= buffer.length || buffer[start + size * index] === 0x47) &&
    /[\x00-\x08\x0b\x0e-\x1f\x7f\ufffd]/.test(buffer.toString('utf8', 0, size * 4)));
}

/** Image workflows can add a movie named .gif. A label that says picture or GIF means that it replaces one. */
export async function isExtraMovie(
  { filename, format }: { filename: string; format?: unknown }, type: string, buffer: Buffer, signal?: AbortSignal,
) {
  if (!/\.gif$/i.test(filename) || !isMediaContent(buffer) ||
      [type, format].some(label => /^\s*image\/|gif/i.test(String(label)))) return false;
  const binaries = await resolveMediaBinaries();
  // Only a movie that can be decoded to its end is sure not to be a failed picture. Without FFprobe a missing decoder passes.
  return !!binaries.ffmpeg && !!binaries.ffprobe && (await withMediaBuffer(buffer, 'video', file =>
    validateMediaFile(file, 'video', { signal, binaries, selfContained: true }))).ok;
}

// A MIME type is a hint, not proof. ASF and Matroska can both start with
// an audio stream and still contain a video track.
const probeFormats = remakeFormats.audio + ',avi,asf,aiff,caf,ac3,eac3,amr,ape,au,dts,w64,wv,tta';
export async function probeOutputKind(buffer: Buffer, signal?: AbortSignal) {
  // Avoid a temporary file and a process for silent MP4s. A handler box
  // carries its track type after the flags and component type. Any possible
  // sound track still needs FFprobe to distinguish video from cover art.
  if (buffer.toString('latin1', 4, 8) === 'ftyp') {
    if (buffer.readUInt32BE(0) === buffer.length) return; // File type box alone has no tracks.
    const handler = buffer.indexOf('hdlr');
    if (handler >= 0 && buffer.toString('latin1', handler + 12, handler + 16) === 'vide' &&
        !buffer.includes('soun')) return;
  }
  const { ffprobe } = await resolveMediaBinaries();
  if (!ffprobe) return;
  const probe = await withMediaBuffer(buffer, 'audio', file => runFfprobe(ffprobe, file, buffer, signal, probeFormats));
  const streams = probe?.streams ?? [];
  // A cover image is reported as a video stream, even for an audio-only file.
  const video = streams.find(stream => stream.codec_type === 'video' && stream.disposition?.attached_pic !== 1);
  if (!video) {
    if (streams.some(stream => stream.codec_type === 'audio' && stream.codec_name && stream.codec_name !== 'none')) return 'audio';
    return;
  }
  // A generic /view header can hide an audio-first movie. Reuse this probe
  // to identify the container rather than dropping the movie with the sidecars.
  if (!video.codec_name || video.codec_name === 'none') return;
  const formats = probe?.format?.format_name?.split(',');
  if (formats?.includes('matroska')) return 'video/x-matroska';
  if (formats?.includes('avi')) return 'video/x-msvideo';
}

const tensorSidecars = new Set(['.pt', '.pth', '.ckpt', '.pkl']);

/** A completed torch.save zip or binary pickle saved beside video clips. */
export function isTensorSidecar(buffer: Buffer, filename: string) {
  const ext = /\.[^.\\/]+$/.exec(filename.toLowerCase())?.[0] ?? '';
  if (!tensorSidecars.has(ext)) return false;
  if (buffer.length >= 4 && buffer.toString('latin1', 0, 4) === 'PK\x03\x04') return true;
  return buffer.length >= 2 && buffer[0] === 0x80 && buffer[1]! >= 2 && buffer[1]! <= 5;
}
