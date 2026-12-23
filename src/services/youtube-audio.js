import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { TEMP_DIR } from "../config.js";
import {
  makeWhatsAppAudio,
  makeWhatsAppVideo,
} from "./media-processing.js";

const execFileAsync = promisify(execFile);
const YOUTUBE_PLAYER_CLIENTS = ["tv_embedded", "android_vr", "ios", "mweb"];
function isUrl(value) {
  return /^https?:\/\//i.test(value);
}

export async function resolveYouTubeUrl(query) {
  if (isUrl(query)) {
    return query;
  }

  return `ytsearch1:${query}`;
}

function getYtDlpBinary() {
  if (process.env.YTDLP_PATH) {
    return process.env.YTDLP_PATH;
  }

  const candidates = [
    path.resolve(process.cwd(), ".bin", "yt-dlp"),
    "/usr/local/bin/yt-dlp",
    "/usr/bin/yt-dlp",
  ];

  return candidates.find((candidate) => fs.existsSync(candidate)) || "yt-dlp";
}

function getFfmpegLocation() {
  if (process.env.FFMPEG_PATH) {
    return process.env.FFMPEG_PATH;
  }

  const candidates = ["/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"];
  return candidates.find((candidate) => fs.existsSync(candidate));
}

function findCookiesFile() {
  const cookieCandidates = [
    process.env.YTDLP_COOKIES_FILE,
    path.resolve(process.cwd(), "cookies", "cookies.txt"),
    path.resolve(process.cwd(), "cookies.txt"),
    path.resolve(TEMP_DIR, "..", "..", "cookies", "cookies.txt"),
    "/app/cookies/cookies.txt",
  ].filter(Boolean);

  return cookieCandidates.find((cookieFile) => {
    try {
      const stats = fs.statSync(cookieFile);
      return stats.isFile() && stats.size > 0;
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") {
        throw error;
      }

      return false;
    }
  });
}

function getDownloadError(error, mediaType) {
  const details = `${error.message || ""}\n${error.stderr || ""}`;

  if (
    error.message === "MEDIA_INVALID" ||
    error.message === "MEDIA_CONVERSION_FAILED"
  ) {
    return error;
  }
  if (/no results|video unavailable/i.test(details)) {
    return new Error("SEARCH_NO_RESULTS");
  }

  if (
    /sign in|not a bot|confirm you.re not a bot|login required|authentication|po token|http error 403|forbidden/i.test(
      details,
    )
  ) {
    return new Error("YOUTUBE_AUTH_REQUIRED");
  }

  if (
    /requested format|audio format|video formats|format is not available/i.test(
      details,
    )
  ) {
    return new Error(
      mediaType === "audio" ? "AUDIO_FORMAT_NOT_FOUND" : "VIDEO_FORMAT_NOT_FOUND",
    );
  }

  if (error.code === "ENOENT") {
    return new Error("YTDLP_NOT_FOUND");
  }

  if (/timed out|timeout/i.test(details)) {
    return new Error("YTDLP_TIMEOUT");
  }

  return error;
}

async function downloadYouTubeMedia(url, mediaType) {
  const cookiesFile = findCookiesFile();
  await fs.promises.mkdir(TEMP_DIR, { recursive: true });
  const outputDir = await fs.promises.mkdtemp(
    path.join(TEMP_DIR, "play-"),
  );
  const outputTemplate = path.join(outputDir, "%(id)s.%(ext)s");
  const ytDlpArgs = [
    "--no-playlist",
    "--no-warnings",
    "--no-progress",
    "--no-write-info-json",
    "--retries",
    "3",
    "--fragment-retries",
    "3",
    "--socket-timeout",
    "60",
    "--restrict-filenames",
    "--max-downloads",
    "1",
    "--output",
    outputTemplate,
  ];

  if (mediaType === "audio") {
    ytDlpArgs.push(
      "--format",
      "bestaudio/best",
    );
  } else {
    ytDlpArgs.push(
      "--format",
      "bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/b",
      "--merge-output-format",
      "mp4",
    );
  }

  const ffmpegLocation = getFfmpegLocation();
  if (ffmpegLocation) {
    ytDlpArgs.push("--ffmpeg-location", ffmpegLocation);
  }

  if (cookiesFile) {
    const writableCookieFile = path.join(outputDir, "cookies.txt");
    try {
      await fs.promises.copyFile(cookiesFile, writableCookieFile);
    } catch (error) {
      await fs.promises.rm(outputDir, { recursive: true, force: true });
      throw error;
    }
    ytDlpArgs.unshift("--cookies", writableCookieFile);
  }

  ytDlpArgs.push(url);

  let lastError;

  try {
    for (const playerClient of YOUTUBE_PLAYER_CLIENTS) {
      const sourceFiles = async () =>
        (await fs.promises.readdir(outputDir))
          .filter(
            (file) =>
              file !== "cookies.txt" &&
              file !== "audio.ogg" &&
              file !== "video.mp4" &&
              !file.endsWith(".part") &&
              !file.endsWith(".ytdl"),
          )
          .map((file) => path.join(outputDir, file));

      try {
        await execFileAsync(
          getYtDlpBinary(),
          [
            ...ytDlpArgs.slice(0, -1),
            "--extractor-args",
            `youtube:player_client=${playerClient}`,
            ytDlpArgs.at(-1),
          ],
          {
            maxBuffer: 1024 * 1024,
            timeout: 300000,
          },
        );
      } catch (error) {
        lastError = error;
        console.error(
          `[media] yt-dlp YouTube (${mediaType}, client=${playerClient}) falhou: ${error.message}\n${error.stderr || ""}`,
        );
        if (error.code === "ENOENT") {
          break;
        }
      }

      const files = await sourceFiles();
      if (!files.length) {
        lastError ||= new Error(
          mediaType === "audio" ? "AUDIO_NOT_FOUND" : "VIDEO_NOT_FOUND",
        );
        const partialFiles = (await fs.promises.readdir(outputDir)).filter(
          (file) => file !== "cookies.txt",
        );
        await Promise.all(
          partialFiles.map((file) =>
            fs.promises.rm(path.join(outputDir, file), { force: true }),
          ),
        );
        continue;
      }

      for (const sourcePath of files) {
        const outputPath = path.join(
          outputDir,
          mediaType === "audio" ? "audio.ogg" : "video.mp4",
        );
        try {
          const normalizedPath =
            mediaType === "audio"
              ? await makeWhatsAppAudio(sourcePath, outputPath)
              : await makeWhatsAppVideo(sourcePath, outputPath);
          return { outputPath: normalizedPath, outputDir };
        } catch (error) {
          lastError = error;
          console.error(
            `[media] fonte YouTube inválida/incompatível (${path.basename(sourcePath)}): ${error.message}`,
          );
        }
      }

      await Promise.all(
        (await sourceFiles()).map((file) =>
          fs.promises.rm(file, { force: true }),
        ),
      );
      await fs.promises.rm(
        path.join(outputDir, mediaType === "audio" ? "audio.ogg" : "video.mp4"),
        { force: true },
      );
    }

    if (lastError) {
      throw lastError;
    }

    throw new Error(
      mediaType === "audio" ? "AUDIO_NOT_FOUND" : "VIDEO_NOT_FOUND",
    );
  } catch (error) {
    await fs.promises.rm(outputDir, { recursive: true, force: true });
    throw getDownloadError(error, mediaType);
  }
}

export async function downloadYouTubeAudio(url) {
  return downloadYouTubeMedia(url, "audio");
}

export async function downloadYouTubeVideo(url) {
  return downloadYouTubeMedia(url, "video");
}
