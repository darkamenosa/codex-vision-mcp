import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  DEFAULT_IMAGE_DETAIL,
  DEFAULT_MAX_IMAGE_MB,
  DEFAULT_MAX_VIDEO_MB,
  DEFAULT_VIDEO_FRAMES
} from "../constants.js";
import type { ImageDetail, InputImage } from "../types.js";
import { FileNotFoundError, ValidationError } from "../utils/errors.js";

const execFileAsync = promisify(execFile);

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
const VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".m4v", ".webm", ".avi", ".wmv"]);

function isUrl(source: string): boolean {
  try {
    const url = new URL(source);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function isDataImageUrl(source: string): boolean {
  return /^data:image\//i.test(source);
}

function resolveUserPath(input: string): string {
  if (input === "~") {
    return os.homedir();
  }
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return path.join(os.homedir(), input.slice(2));
  }
  return input;
}

function resolveLocalPath(input: string): string {
  return path.resolve(resolveUserPath(input));
}

function detectImageMime(bytes: Buffer, imagePath = ""): string | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }

  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }

  if (bytes.length >= 6) {
    const gifHeader = bytes.subarray(0, 6).toString("ascii");
    if (gifHeader === "GIF87a" || gifHeader === "GIF89a") {
      return "image/gif";
    }
  }

  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }

  const ext = path.extname(imagePath).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".gif") return "image/gif";
  if (ext === ".webp") return "image/webp";
  return null;
}

function maxImageBytes(): number {
  const explicit = Number.parseFloat(process.env.CODEX_VISION_MAX_IMAGE_MB ?? "");
  const value = Number.isFinite(explicit) && explicit > 0 ? explicit : DEFAULT_MAX_IMAGE_MB;
  return value * 1024 * 1024;
}

function maxVideoBytes(): number {
  const explicit = Number.parseFloat(process.env.CODEX_VISION_MAX_VIDEO_MB ?? "");
  const value = Number.isFinite(explicit) && explicit > 0 ? explicit : DEFAULT_MAX_VIDEO_MB;
  return value * 1024 * 1024;
}

export function configuredImageDetail(detail?: ImageDetail | null): ImageDetail {
  const fromEnv = process.env.CODEX_VISION_IMAGE_DETAIL?.trim();
  const value = detail ?? fromEnv ?? DEFAULT_IMAGE_DETAIL;
  if (["auto", "low", "high", "original"].includes(value)) {
    return value as ImageDetail;
  }
  return DEFAULT_IMAGE_DETAIL;
}

export async function imageSourceToInputImage(
  imageSource: string,
  detail: ImageDetail = configuredImageDetail()
): Promise<InputImage> {
  if (isDataImageUrl(imageSource)) {
    return {
      imageUrl: imageSource,
      detail,
      source: "data:image/...",
      bytes: imageSource.length,
      mime: imageSource.slice(5, imageSource.indexOf(";")) || null
    };
  }

  if (isUrl(imageSource)) {
    return {
      imageUrl: imageSource,
      detail,
      source: imageSource,
      bytes: null,
      mime: null
    };
  }

  const absolutePath = resolveLocalPath(imageSource);
  let stats;
  try {
    stats = await fs.stat(absolutePath);
  } catch {
    throw new FileNotFoundError(absolutePath);
  }

  if (!stats.isFile()) {
    throw new ValidationError(`Image source is not a file: ${absolutePath}`);
  }
  if (stats.size > maxImageBytes()) {
    throw new ValidationError(
      `Image file too large: ${(stats.size / (1024 * 1024)).toFixed(2)}MB. ` +
        `Set CODEX_VISION_MAX_IMAGE_MB to override.`
    );
  }
  if (!IMAGE_EXTENSIONS.has(path.extname(absolutePath).toLowerCase())) {
    throw new ValidationError(`Unsupported image format: ${absolutePath}. Supported: PNG, JPEG, GIF, WebP.`);
  }

  const bytes = await fs.readFile(absolutePath);
  const mime = detectImageMime(bytes, absolutePath);
  if (!mime) {
    throw new ValidationError(`Unsupported image data in ${absolutePath}. Supported: PNG, JPEG, GIF, WebP.`);
  }

  return {
    imageUrl: `data:${mime};base64,${bytes.toString("base64")}`,
    detail,
    source: absolutePath,
    bytes: stats.size,
    mime
  };
}

function videoFrameCount(requested?: number | null): number {
  const fromEnv = Number.parseInt(process.env.CODEX_VISION_VIDEO_FRAMES ?? "", 10);
  const value = requested ?? (Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : DEFAULT_VIDEO_FRAMES);
  return Math.min(Math.max(value, 1), 12);
}

async function downloadVideoToTemp(videoUrl: string, tempDir: string): Promise<string> {
  const response = await fetch(videoUrl);
  if (!response.ok) {
    throw new ValidationError(`Failed to download video: HTTP ${response.status} ${response.statusText}`);
  }

  const contentLength = Number.parseInt(response.headers.get("content-length") ?? "", 10);
  if (Number.isFinite(contentLength) && contentLength > maxVideoBytes()) {
    throw new ValidationError(
      `Remote video is too large: ${(contentLength / (1024 * 1024)).toFixed(2)}MB. ` +
        `Set CODEX_VISION_MAX_VIDEO_MB to override.`
    );
  }

  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > maxVideoBytes()) {
    throw new ValidationError(
      `Remote video is too large: ${(bytes.length / (1024 * 1024)).toFixed(2)}MB. ` +
        `Set CODEX_VISION_MAX_VIDEO_MB to override.`
    );
  }

  let ext = ".mp4";
  try {
    const parsed = new URL(videoUrl);
    const urlExt = path.extname(parsed.pathname).toLowerCase();
    if (VIDEO_EXTENSIONS.has(urlExt)) {
      ext = urlExt;
    }
  } catch {
    // The caller already validated this as a URL.
  }

  const localPath = path.join(tempDir, `source${ext}`);
  await fs.writeFile(localPath, bytes);
  return localPath;
}

async function validateLocalVideo(videoSource: string): Promise<string> {
  const absolutePath = resolveLocalPath(videoSource);
  let stats;
  try {
    stats = await fs.stat(absolutePath);
  } catch {
    throw new FileNotFoundError(absolutePath);
  }

  if (!stats.isFile()) {
    throw new ValidationError(`Video source is not a file: ${absolutePath}`);
  }
  if (stats.size > maxVideoBytes()) {
    throw new ValidationError(
      `Video file too large: ${(stats.size / (1024 * 1024)).toFixed(2)}MB. ` +
        `Set CODEX_VISION_MAX_VIDEO_MB to override.`
    );
  }
  if (!VIDEO_EXTENSIONS.has(path.extname(absolutePath).toLowerCase())) {
    throw new ValidationError(`Unsupported video format: ${absolutePath}. Supported: MP4, MOV, M4V, WebM, AVI, WMV.`);
  }

  return absolutePath;
}

async function extractFrames(videoPath: string, tempDir: string, frameCount: number): Promise<string[]> {
  const outputPattern = path.join(tempDir, "frame-%03d.jpg");
  try {
    await execFileAsync("ffmpeg", [
      "-hide_banner",
      "-loglevel",
      "error",
      "-i",
      videoPath,
      "-vf",
      "fps=1",
      "-frames:v",
      String(frameCount),
      outputPattern
    ]);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new ValidationError(
      `Video analysis requires ffmpeg to extract frames. Install ffmpeg or extract frames manually and use analyze_image. ${detail}`
    );
  }

  const files = (await fs.readdir(tempDir))
    .filter((file) => /^frame-\d+\.jpg$/.test(file))
    .sort()
    .map((file) => path.join(tempDir, file));

  if (files.length === 0) {
    throw new ValidationError("No frames could be extracted from the video.");
  }

  return files;
}

export async function videoSourceToInputImages(
  videoSource: string,
  requestedFrameCount?: number | null,
  detail: ImageDetail = configuredImageDetail()
): Promise<InputImage[]> {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-vision-video-"));
  try {
    const localVideo = isUrl(videoSource)
      ? await downloadVideoToTemp(videoSource, tempDir)
      : await validateLocalVideo(videoSource);
    const frames = await extractFrames(localVideo, tempDir, videoFrameCount(requestedFrameCount));
    const images: InputImage[] = [];
    for (const frame of frames) {
      images.push(await imageSourceToInputImage(frame, detail));
    }
    return images.map((image, index) => ({
      ...image,
      source: `${videoSource} frame ${index + 1}`
    }));
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
