import axios from "axios";
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { TEMP_DIR } from "../config.js";
import { makeWhatsAppVideo } from "./media-processing.js";

const DOWNLOAD_TIMEOUT = 120000;
const execFileAsync = promisify(execFile);

function getYtDlpBinary() {
  if (process.env.YTDLP_PATH) return process.env.YTDLP_PATH;

  const localBinary = path.resolve(process.cwd(), ".bin", "yt-dlp");
  if (fs.existsSync(localBinary)) return localBinary;

  const systemCandidates = [
    "/usr/local/bin/yt-dlp",
    "/usr/bin/yt-dlp",
  ];
  return systemCandidates.find((candidate) => fs.existsSync(candidate)) || "yt-dlp";
}

function validateUrl(rawUrl, platform) {
  let parsedUrl;

  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    throw new Error("INVALID_URL");
  }

  if (!["http:", "https:"].includes(parsedUrl.protocol)) {
    throw new Error("INVALID_URL");
  }

  const host = parsedUrl.hostname.toLowerCase().replace(/^www\./, "");
  const allowed =
    platform === "instagram"
      ? host === "instagram.com" || host.endsWith(".instagram.com")
      : platform === "tiktok"
        ? host === "tiktok.com" || host.endsWith(".tiktok.com")
        : ["x.com", "twitter.com", "mobile.twitter.com"].includes(host);

  if (!allowed) {
    throw new Error("WRONG_PLATFORM");
  }

  return parsedUrl.toString();
}

async function resolveScraperUrl(url, platform) {
  if (platform === "tiktok") {
    // Fallback confiável via TikWM quando o yt-dlp sofre bloqueio de IP
    const { data } = await axios.post(
      "https://www.tikwm.com/api/",
      new URLSearchParams({ url, hd: "1" }),
      {
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        timeout: 20000,
      }
    );

    const videoUrl = data?.data?.hdplay || data?.data?.play;
    if (videoUrl) {
      return videoUrl.startsWith("http")
        ? videoUrl
        : `https://www.tikwm.com${videoUrl}`;
    }
  }

  if (platform === "x") {
    // Fallback via API pública vxtwitter / fxtwitter
    const apiUrl = url
      .replace("x.com", "api.vxtwitter.com")
      .replace("twitter.com", "api.vxtwitter.com");
    const { data } = await axios.get(apiUrl, { timeout: 15000 });
    const media = data?.media_extended?.find((m) => m.type === "video");
    if (media?.url) return media.url;
  }


  throw new Error("VIDEO_NOT_FOUND");
}



async function findCookiesFile() {
  const candidates = [
    process.env.YTDLP_COOKIES_FILE,
    path.resolve(process.cwd(), "cookies", "cookies.txt"),
    path.resolve(process.cwd(), "cookies.txt"),
    "/app/cookies/cookies.txt",
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      const stats = await fs.promises.stat(candidate);
      if (stats.isFile() && stats.size > 0) return candidate;
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    }
  }

  return null;
}

async function downloadWithYtDlp(url, outputDir) {
  const outputTemplate = path.join(outputDir, "%(id)s.%(ext)s");
  const args = [
    "--no-playlist",
    "--no-warnings",
    "--no-progress",
    "--no-write-info-json",
    "--user-agent",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    "--retries",
    "3",
    "--fragment-retries",
    "3",
    "-f",
    "bestvideo*+bestaudio/best",
    "-o",
    outputTemplate,
    url,
  ];
  const cookiesFile = await findCookiesFile();
  if (cookiesFile) {
    const writableCookieFile = path.join(outputDir, "cookies.txt");
    await fs.promises.copyFile(cookiesFile, writableCookieFile);
    args.unshift("--cookies", writableCookieFile);
  }

  try {
    await execFileAsync(
      getYtDlpBinary(),
      [
        ...args.slice(0, -1),
        "--extractor-args",
        "youtube:player_client=tv_embedded,android_vr,ios,mweb",
        args.at(-1),
      ],
      {
        timeout: DOWNLOAD_TIMEOUT,
        maxBuffer: 1024 * 1024,
      },
    );

    const files = (await fs.promises.readdir(outputDir)).filter(
      (file) => file !== "cookies.txt" && !file.endsWith(".part"),
    );
    if (!files.length) throw new Error("VIDEO_NOT_FOUND");
    const outputPath = path.join(outputDir, files[0]);
    console.info(
      `[media] yt-dlp social: bytes=${(await fs.promises.stat(outputPath)).size}`,
    );
    return outputPath;
  } catch (error) {
    const details = `${error.message || ""}\n${error.stderr || ""}`;
    console.error(`[media] yt-dlp social falhou: ${details}`);
    if (/no video|requested format|unable to download|not found/i.test(details)) {
      throw new Error("VIDEO_NOT_FOUND");
    }
    if (
      /http error 403|forbidden|sign in|not a bot|po token|login required/i.test(
        details,
      )
    ) {
      throw new Error("YTDLP_AUTH_REQUIRED");
    }
    if (error.code === "ENOENT") {
      throw new Error("YTDLP_NOT_FOUND");
    }
    if (error.code === "ETIMEDOUT" || error.killed) {
      throw new Error("DOWNLOAD_TIMEOUT");
    }
    throw error;
  }
}

export async function downloadSocialVideo(url, platform) {
  const validUrl = validateUrl(url, platform);
  await fs.promises.mkdir(TEMP_DIR, { recursive: true });
  const workDir = await fs.promises.mkdtemp(
    path.join(TEMP_DIR, "social-"),
  );

  try {
    let ytDlpError;
    try {
      const sourcePath = await downloadWithYtDlp(validUrl, workDir);
      const outputPath = path.join(workDir, "whatsapp-video.mp4");
      const validatedPath = await makeWhatsAppVideo(sourcePath, outputPath);
      return await fs.promises.readFile(validatedPath);
    } catch (error) {
      ytDlpError = error;
      console.warn(
        `[media] vídeo de ${platform} via yt-dlp inválido/indisponível: ${error.message}`,
      );
    }

    try {
      const downloadUrl = await resolveScraperUrl(validUrl, platform);
      const response = await axios({
        method: "get",
        url: downloadUrl,
        responseType: "stream",
        timeout: DOWNLOAD_TIMEOUT,
        maxRedirects: 5,
        validateStatus: (status) => status >= 200 && status < 300,
        headers: {
          "User-Agent":
            "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131 Safari/537.36",
          Accept: "video/*,application/octet-stream;q=0.9,*/*;q=0.8",
        },
      });

      const contentType = response.headers["content-type"] || "desconhecido";
      const sourcePath = path.join(workDir, "social-source");
      await pipeline(response.data, fs.createWriteStream(sourcePath));
      const { size } = await fs.promises.stat(sourcePath);
      console.info(
        `[media] HTTP ${response.status} social ${platform}: content-type=${contentType}, bytes=${size}`,
      );
      const outputPath = path.join(workDir, "whatsapp-video.mp4");
      const validatedPath = await makeWhatsAppVideo(sourcePath, outputPath);
      return await fs.promises.readFile(validatedPath);
    } catch (error) {
      error.response?.data?.destroy?.();
      const status = error.response?.status || "sem status";
      const contentType =
        error.response?.headers?.["content-type"] || "desconhecido";
      console.error(
        `[media] download direto social falhou: HTTP ${status}, content-type=${contentType}, motivo=${error.message}`,
      );
      if (error.message === "MEDIA_INVALID") {
        throw error;
      }
      if (
        error.message === "MEDIA_CONVERSION_FAILED" &&
        ytDlpError?.message === "YTDLP_NOT_FOUND"
      ) {
        throw error;
      }
      if (ytDlpError?.message === "YTDLP_NOT_FOUND") {
        throw ytDlpError;
      }
      if (ytDlpError?.message === "YTDLP_AUTH_REQUIRED") {
        throw ytDlpError;
      }
      if (ytDlpError?.message === "VIDEO_NOT_FOUND") {
        throw ytDlpError;
      }
      throw error;
    }
  } finally {
    await fs.promises.rm(workDir, { recursive: true, force: true });
  }
}

export function socialDownloadError(error, platformName) {
  if (error.message === "INVALID_URL") return "O link enviado não é válido.";
  if (error.message === "WRONG_PLATFORM") return `Esse link não pertence ao ${platformName}.`;
  if (error.message === "VIDEO_NOT_FOUND") return `Não encontrei vídeo disponível no ${platformName}.`;
  if (error.message === "MEDIA_INVALID") {
    return `O ${platformName} retornou um arquivo inválido ou incompleto. Tente outro link mais tarde.`;
  }
  if (error.message === "MEDIA_CONVERSION_FAILED") {
    return `O vídeo do ${platformName} foi encontrado, mas não pôde ser convertido para um formato compatível com o WhatsApp.`;
  }
  if (error.message === "YTDLP_NOT_FOUND") {
    return "O componente de download não está instalado no servidor. Reconstrua o Docker ou execute o instalador atualizado.";
  }
  if (error.message === "YTDLP_AUTH_REQUIRED") {
    return "A plataforma bloqueou o download por verificação/limite de IP. Use cookies atualizados ou tente novamente mais tarde.";
  }
  if (
    error.message === "DOWNLOAD_TIMEOUT" ||
    error.code === "ETIMEDOUT" ||
    error.code === "ECONNABORTED"
  ) {
    return "O download demorou demais e foi cancelado.";
  }
  return `Não consegui baixar o vídeo do ${platformName}. Tente novamente.`;
}
