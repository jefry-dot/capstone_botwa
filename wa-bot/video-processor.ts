import { execFile } from "child_process";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { createRequire } from "module";
import { promisify } from "util";
import {
  injectWhatsAppStickerExif,
  type StickerExifOptions,
} from "../src/lib/sticker-processor";

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);

const FFMPEG_PATH: string = require("ffmpeg-static");

const MAX_ANIMATED_STICKER_BYTES = 490 * 1024; // Margin aman di bawah batas 500 KB WhatsApp
const FFMPEG_TIMEOUT_MS = 35_000;

export interface VideoStickerOptions {
  mode?: "contain" | "cover";
  maxDurationSec?: number;
  overlayPngBuffer?: Buffer;
  exif?: StickerExifOptions;
}

export interface VideoStickerResult {
  webpBuffer: Buffer;
  sizeKb: number;
  durationSec: number;
  processingTimeMs: number;
}

export interface StickerAudioResult {
  audioBuffer: Buffer;
  durationSec: number;
  sizeKb: number;
}

async function runFfmpeg(args: string[]): Promise<{ stdout: string; stderr: string }> {
  if (!FFMPEG_PATH) {
    throw new Error("Binary ffmpeg-static tidak ditemukan.");
  }
  const { stdout, stderr } = await execFileAsync(FFMPEG_PATH, args, {
    timeout: FFMPEG_TIMEOUT_MS,
    maxBuffer: 10 * 1024 * 1024,
    windowsHide: true,
  });
  return { stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
}

function parseDurationSecondsFromStderr(stderr: string, fallbackSec: number): number {
  const match = stderr.match(/Duration:\s*(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)/);
  if (!match) return fallbackSec;
  const hrs = Number(match[1]);
  const mins = Number(match[2]);
  const secs = Number(match[3]);
  const total = hrs * 3600 + mins * 60 + secs;
  if (!Number.isFinite(total) || total <= 0) return fallbackSec;
  return total;
}

/**
 * Ambil 1 frame JPEG dari video untuk dianalisis Gemini Vision (/aimemevideo).
 */
export async function extractVideoKeyFrame(videoBuffer: Buffer): Promise<Buffer> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ambabot-frame-"));
  const inputPath = path.join(tmpDir, "input.mp4");
  const outputPath = path.join(tmpDir, "frame.jpg");

  try {
    await fs.writeFile(inputPath, videoBuffer);

    // Coba ambil frame pada t=0.8s (lebih representatif daripada frame gelap t=0)
    try {
      await runFfmpeg([
        "-y",
        "-ss",
        "0.8",
        "-i",
        inputPath,
        "-frames:v",
        "1",
        "-vf",
        "scale='min(768,iw)':-2",
        "-q:v",
        "3",
        outputPath,
      ]);
      const stat = await fs.stat(outputPath).catch(() => null);
      if (stat && stat.size > 500) {
        return await fs.readFile(outputPath);
      }
    } catch {
      // Fallback ke frame awal jika video < 0.8 detik
    }

    await runFfmpeg([
      "-y",
      "-i",
      inputPath,
      "-frames:v",
      "1",
      "-vf",
      "scale='min(768,iw)':-2",
      "-q:v",
      "3",
      outputPath,
    ]);

    return await fs.readFile(outputPath);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Konversi video/GIF menjadi Animated WebP Sticker 512x512 (<500 KB) + EXIF Pack Branding.
 * Mendukung overlay PNG transparan (untuk /aimemevideo atau teks meme manual).
 */
export async function processVideoToAnimatedSticker(
  videoBuffer: Buffer,
  options: VideoStickerOptions = {}
): Promise<VideoStickerResult> {
  const startTime = Date.now();
  const mode = options.mode === "cover" ? "cover" : "contain";
  const maxDur = Math.max(2, Math.min(8, options.maxDurationSec ?? 5));

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ambabot-vid-"));
  const inputPath = path.join(tmpDir, "input.mp4");
  const overlayPath = path.join(tmpDir, "overlay.png");
  const outputPath = path.join(tmpDir, "sticker.webp");

  try {
    await fs.writeFile(inputPath, videoBuffer);
    const hasOverlay = Boolean(options.overlayPngBuffer?.length);
    if (hasOverlay && options.overlayPngBuffer) {
      await fs.writeFile(overlayPath, options.overlayPngBuffer);
    }

    // 4 tahap kompresi adaptif agar ukuran selalu aman di bawah 500 KB (termasuk EXIF)
    const passes = [
      { fps: 15, quality: 55, duration: maxDur, scaleSize: 512 },
      { fps: 12, quality: 38, duration: Math.min(maxDur, 5), scaleSize: 512 },
      { fps: 10, quality: 24, duration: Math.min(maxDur, 4), scaleSize: 384 },
      { fps: 8, quality: 16, duration: Math.min(maxDur, 3), scaleSize: 320 },
    ];

    let finalWebp: Buffer | null = null;
    let detectedDuration = maxDur;

    for (const pass of passes) {
      const baseScale =
        mode === "cover"
          ? `scale=${pass.scaleSize}:${pass.scaleSize}:force_original_aspect_ratio=increase,crop=${pass.scaleSize}:${pass.scaleSize}`
          : `scale=${pass.scaleSize}:${pass.scaleSize}:force_original_aspect_ratio=decrease,pad=${pass.scaleSize}:${pass.scaleSize}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`;

      const canvasNormalize =
        pass.scaleSize < 512
          ? `${baseScale},pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000`
          : baseScale;

      const args: string[] = ["-y", "-i", inputPath];

      if (hasOverlay) {
        args.push(
          "-i",
          overlayPath,
          "-t",
          String(pass.duration),
          "-filter_complex",
          `[0:v]fps=${pass.fps},format=rgba,${canvasNormalize}[bg];[bg][1:v]overlay=0:0:format=auto,format=rgba[out]`,
          "-map",
          "[out]"
        );
      } else {
        args.push(
          "-t",
          String(pass.duration),
          "-vf",
          `fps=${pass.fps},format=rgba,${canvasNormalize}`
        );
      }

      args.push(
        "-vcodec",
        "libwebp",
        "-lossless",
        "0",
        "-compression_level",
        "4",
        "-q:v",
        String(pass.quality),
        "-loop",
        "0",
        "-preset",
        "default",
        "-an",
        "-vsync",
        "0",
        outputPath
      );

      const { stderr } = await runFfmpeg(args);
      const sourceDur = parseDurationSecondsFromStderr(stderr, pass.duration);
      detectedDuration = Math.max(1, Math.min(pass.duration, Math.ceil(sourceDur)));

      const rawWebp = await fs.readFile(outputPath);
      const brandedWebp = injectWhatsAppStickerExif(rawWebp, options.exif);
      finalWebp = brandedWebp;

      if (brandedWebp.byteLength <= MAX_ANIMATED_STICKER_BYTES) {
        break;
      }
    }

    if (!finalWebp) {
      throw new Error("Gagal merender stiker animasi WebP.");
    }

    return {
      webpBuffer: finalWebp,
      sizeKb: Number((finalWebp.byteLength / 1024).toFixed(2)),
      durationSec: detectedDuration,
      processingTimeMs: Date.now() - startTime,
    };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Ekstrak track audio dari video ke format OGG/Opus mono untuk Native Sound Sticker WhatsApp.
 * Mengembalikan null secara aman jika video bisu / GIF tanpa track audio.
 */
export async function extractStickerOpusAudio(
  videoBuffer: Buffer,
  maxDurationSec = 6
): Promise<StickerAudioResult | null> {
  const clampedDur = Math.max(1, Math.min(10, maxDurationSec));
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ambabot-aud-"));
  const inputPath = path.join(tmpDir, "input.mp4");
  const outputPath = path.join(tmpDir, "audio.ogg");

  try {
    await fs.writeFile(inputPath, videoBuffer);

    const { stderr } = await runFfmpeg([
      "-y",
      "-i",
      inputPath,
      "-t",
      String(clampedDur),
      "-vn",
      "-map",
      "0:a:0",
      "-c:a",
      "libopus",
      "-b:a",
      "32k",
      "-ac",
      "1",
      "-ar",
      "48000",
      "-application",
      "audio",
      "-f",
      "ogg",
      outputPath,
    ]);

    const stat = await fs.stat(outputPath).catch(() => null);
    if (!stat || stat.size < 120) {
      return null;
    }

    const audioBuffer = await fs.readFile(outputPath);
    const sourceDur = parseDurationSecondsFromStderr(stderr, clampedDur);
    const durationSec = Math.max(1, Math.min(clampedDur, Math.ceil(sourceDur)));

    return {
      audioBuffer,
      durationSec,
      sizeKb: Number((audioBuffer.byteLength / 1024).toFixed(2)),
    };
  } catch (err) {
    const errText = err instanceof Error ? err.message : String(err);
    const stderrText =
      typeof err === "object" && err !== null && "stderr" in err
        ? String((err as { stderr?: unknown }).stderr ?? "")
        : "";
    const combined = `${errText}\n${stderrText}`.toLowerCase();

    // Video tanpa stream audio (GIF / muted video) -> return null agar fallback halus ke /svideo
    if (
      combined.includes("matches no streams") ||
      combined.includes("does not contain any stream") ||
      combined.includes("stream map '0:a:0'")
    ) {
      return null;
    }

    throw err;
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}
