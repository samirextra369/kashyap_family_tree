import { Injectable } from '@nestjs/common';
import { execFile, ExecFileOptions } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

export const REEL_MAX_BYTES = 20 * 1024 * 1024;
export const REEL_MAX_DURATION_SECONDS = 300;

const execute = promisify(execFile);

export type ExecRunner = (
  file: string,
  args: string[],
  options: ExecFileOptions,
) => Promise<{ stdout: string | Buffer; stderr: string | Buffer }>;

export interface TranscodedReel {
  buffer: Buffer;
  durationSeconds: number;
}

export class ReelPermanentError extends Error {
  constructor(readonly errorCode: string, message: string) {
    super(message);
    this.name = 'ReelPermanentError';
  }
}

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  duration?: string | number;
  disposition?: { attached_pic?: number };
}

interface FfprobeOutput {
  format?: { duration?: string | number };
  streams?: FfprobeStream[];
}

export async function transcodeReelBuffer(
  buffer: Buffer,
  run: ExecRunner = execute,
): Promise<TranscodedReel> {
  if (!buffer?.length || buffer.length < 12 || buffer.length > REEL_MAX_BYTES || buffer.toString('ascii', 4, 8) !== 'ftyp') {
    throw new ReelPermanentError('REEL_INVALID_CONTAINER', 'Choose an MP4 video up to 20 MiB');
  }
  const dir = await mkdtemp(join(tmpdir(), 'community-reel-'));
  try {
    const input = join(dir, 'source.mp4');
    const output = join(dir, 'transcoded.mp4');
    await writeFile(input, buffer, { mode: 0o600 });

    let probeStdout: string | Buffer;
    try {
      const probed = await run('ffprobe', [
        '-v', 'error', '-protocol_whitelist', 'file', '-f', 'mov', '-enable_drefs', '0',
        '-show_entries', 'format=duration:stream=codec_type,codec_name,duration:stream_disposition=attached_pic',
        '-of', 'json', input,
      ], { timeout: 8000, maxBuffer: 64 * 1024 });
      probeStdout = probed.stdout;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ETIMEDOUT') {
        throw new Error('Video inspection unavailable');
      }
      throw new ReelPermanentError('REEL_INVALID_MEDIA', 'Could not inspect the MP4 video');
    }

    let parsed: FfprobeOutput;
    try {
      parsed = JSON.parse(String(probeStdout)) as FfprobeOutput;
    } catch {
      throw new ReelPermanentError('REEL_INVALID_MEDIA', 'Could not parse MP4 stream metadata');
    }

    const streams = parsed.streams;
    if (
      !Array.isArray(streams) ||
      !streams.some(s => s.codec_type === 'video' && s.disposition?.attached_pic === 0) ||
      streams.some(s => s.codec_type !== 'video' && s.codec_type !== 'audio')
    ) {
      throw new ReelPermanentError('REEL_UNSUPPORTED_STREAMS', 'Use MP4 video with optional audio');
    }

    const duration = Math.max(
      Number(parsed.format?.duration ?? 0),
      ...streams.map(s => Number(s.duration ?? 0)),
    );
    if (!Number.isFinite(duration) || duration <= 0 || duration > REEL_MAX_DURATION_SECONDS) {
      throw new ReelPermanentError('REEL_DURATION_INVALID', 'Reel duration must be between 0 and 300 seconds');
    }

    await run('ffmpeg', [
      '-v', 'error', '-protocol_whitelist', 'file', '-f', 'mov', '-enable_drefs', '0',
      '-i', input,
      '-map', '0:v:0', '-map', '0:a?',
      '-map_metadata', '-1',
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-movflags', '+faststart',
      '-f', 'mp4', output,
    ], { timeout: 60000, maxBuffer: 64 * 1024 });

    const outBuffer = await readFile(output);
    if (!outBuffer.length || outBuffer.length > REEL_MAX_BYTES) {
      throw new ReelPermanentError('REEL_OUTPUT_TOO_LARGE', 'Transcoded reel exceeds 20 MiB limit');
    }
    return { buffer: outBuffer, durationSeconds: duration };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

@Injectable()
export class ReelTranscoderService {
  transcode(buffer: Buffer): Promise<TranscodedReel> {
    return transcodeReelBuffer(buffer);
  }
}
