import fs from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const MIN_MEDIA_SIZE = 1024;

export function detectMediaContainer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < MIN_MEDIA_SIZE) {
    return null;
  }

  if (buffer.subarray(4, 8).toString() === "ftyp") return "mp4";
  if (buffer.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) {
    return "ebml";
  }
  if (buffer.subarray(0, 4).toString() === "OggS") return "ogg";
  if (
    buffer.subarray(0, 4).toString() === "RIFF" &&
    buffer.subarray(8, 12).toString() === "AVI "
  ) {
    return "avi";
  }
  if (buffer.subarray(0, 3).toString() === "FLV") return "flv";
  if (
    buffer[0] === 0x47 &&
    (buffer[188] === 0x47 || buffer[192] === 0x47 || buffer[376] === 0x47)
  ) {
    return "mpegts";
  }
  if (
    buffer.subarray(0, 3).toString() === "ID3" ||
    (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0)
  ) {
    return "mp3";
  }

  return null;
}

async function readFileHeader(filePath) {
  const file = await fs.promises.open(filePath, "r");
  try {
    const header = Buffer.alloc(MIN_MEDIA_SIZE);
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    return header.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

async function probeMedia(filePath) {
  const { stdout } = await execFileAsync(
    process.env.FFPROBE_PATH || "ffprobe",
    [
      "-v",
      "error",
      "-show_entries",
      "format=format_name,duration,size:stream=codec_type,codec_name,pix_fmt",
      "-of",
      "json",
      filePath,
    ],
    { timeout: 30000, maxBuffer: 1024 * 1024 },
  );
  return JSON.parse(stdout);
}

async function hasFastStart(filePath, fileSize) {
  const file = await fs.promises.open(filePath, "r");
  let offset = 0;
  let moovOffset = -1;
  let mdatOffset = -1;

  try {
    for (let count = 0; offset + 8 <= fileSize && count < 100; count++) {
      const atomHeader = Buffer.alloc(16);
      const { bytesRead } = await file.read(
        atomHeader,
        0,
        atomHeader.length,
        offset,
      );
      if (bytesRead < 8) break;

      let atomSize = atomHeader.readUInt32BE(0);
      const atomType = atomHeader.toString("ascii", 4, 8);
      let headerSize = 8;

      if (atomSize === 1) {
        if (bytesRead < 16) break;
        const extendedSize = atomHeader.readBigUInt64BE(8);
        if (extendedSize > BigInt(Number.MAX_SAFE_INTEGER)) break;
        atomSize = Number(extendedSize);
        headerSize = 16;
      } else if (atomSize === 0) {
        atomSize = fileSize - offset;
      }

      if (atomSize < headerSize || offset + atomSize > fileSize) break;
      if (atomType === "moov") moovOffset = offset;
      if (atomType === "mdat") mdatOffset = offset;
      offset += atomSize;
    }
  } finally {
    await file.close();
  }

  return moovOffset >= 0 && mdatOffset >= 0 && moovOffset < mdatOffset;
}

function logProbe(label, filePath, stats, container, probe) {
  const streams = probe.streams || [];
  const codecs = streams
    .map((stream) =>
      [
        stream.codec_type,
        stream.codec_name,
        stream.pix_fmt ? `pix_fmt=${stream.pix_fmt}` : "",
      ]
        .filter(Boolean)
        .join(":"),
    )
    .join(", ") || "nenhum";

  console.info(
    `[media] ${label}: bytes=${stats.size}, container=${container}, codecs=${codecs}`,
  );
}

async function inspectInput(filePath, expectedType, label) {
  const stats = await fs.promises.stat(filePath);
  if (!stats.isFile() || stats.size < MIN_MEDIA_SIZE) {
    console.error(
      `[media] ${label}: arquivo muito pequeno/inválido (${stats.size} bytes; mínimo ${MIN_MEDIA_SIZE})`,
    );
    throw new Error("MEDIA_INVALID");
  }

  const container = detectMediaContainer(await readFileHeader(filePath));
  if (!container) {
    console.error(
      `[media] ${label}: assinatura inválida; conteúdo não é um contêiner de mídia suportado (${stats.size} bytes)`,
    );
    throw new Error("MEDIA_INVALID");
  }

  let probe;
  try {
    probe = await probeMedia(filePath);
  } catch (error) {
    console.error(
      `[media] ${label}: ffprobe rejeitou arquivo (${stats.size} bytes, container=${container}): ${error.message}`,
    );
    throw new Error("MEDIA_INVALID", { cause: error });
  }

  const streamType = expectedType === "video" ? "video" : "audio";
  if (!probe.streams?.some((stream) => stream.codec_type === streamType)) {
    console.error(
      `[media] ${label}: stream ${streamType} ausente; codecs detectados: ${
        probe.streams?.map((stream) => stream.codec_name).join(", ") || "nenhum"
      }`,
    );
    throw new Error("MEDIA_INVALID");
  }

  logProbe(label, filePath, stats, container, probe);
  return { stats, container, probe };
}

export async function makeWhatsAppVideo(inputPath, outputPath) {
  const { stats, container, probe } = await inspectInput(
    inputPath,
    "video",
    "vídeo de entrada",
  );
  const video = probe.streams.find((stream) => stream.codec_type === "video");
  const audio = probe.streams.find((stream) => stream.codec_type === "audio");
  const compatible =
    container === "mp4" &&
    video.codec_name === "h264" &&
    video.pix_fmt === "yuv420p" &&
    (!audio || audio.codec_name === "aac") &&
    (await hasFastStart(inputPath, stats.size));

  if (compatible) return inputPath;

  console.info(
    `[media] convertendo vídeo para MP4/H.264/AAC (motivo: contêiner/codecs incompatíveis ou moov atom não está no início)`,
  );
  try {
    await execFileAsync(
      process.env.FFMPEG_PATH || "ffmpeg",
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-i",
        inputPath,
        "-map",
        "0:v:0",
        "-map",
        "0:a:0?",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-preset",
        "veryfast",
        "-crf",
        "23",
        "-c:a",
        "aac",
        "-b:a",
        "128k",
        "-movflags",
        "+faststart",
        "-f",
        "mp4",
        outputPath,
      ],
      { timeout: 300000, maxBuffer: 1024 * 1024 },
    );
  } catch (error) {
    console.error(`[media] conversão de vídeo falhou: ${error.message}`);
    throw new Error("MEDIA_CONVERSION_FAILED", { cause: error });
  }

  const result = await inspectInput(outputPath, "video", "vídeo normalizado");
  const normalizedVideo = result.probe.streams.find(
    (stream) => stream.codec_type === "video",
  );
  const normalizedAudio = result.probe.streams.find(
    (stream) => stream.codec_type === "audio",
  );
  if (
    result.container !== "mp4" ||
    normalizedVideo.codec_name !== "h264" ||
    normalizedVideo.pix_fmt !== "yuv420p" ||
    (normalizedAudio && normalizedAudio.codec_name !== "aac") ||
    !(await hasFastStart(outputPath, result.stats.size))
  ) {
    console.error("[media] arquivo normalizado não passou na validação MP4/H.264/AAC");
    throw new Error("MEDIA_CONVERSION_FAILED");
  }

  return outputPath;
}

export async function makeWhatsAppAudio(inputPath, outputPath) {
  await inspectInput(inputPath, "audio", "áudio de entrada");
  console.info("[media] convertendo áudio para OGG/Opus mono");

  try {
    await execFileAsync(
      process.env.FFMPEG_PATH || "ffmpeg",
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-i",
        inputPath,
        "-map",
        "0:a:0",
        "-vn",
        "-ac",
        "1",
        "-c:a",
        "libopus",
        "-b:a",
        "64k",
        "-avoid_negative_ts",
        "make_zero",
        "-f",
        "ogg",
        outputPath,
      ],
      { timeout: 300000, maxBuffer: 1024 * 1024 },
    );
  } catch (error) {
    console.error(`[media] conversão de áudio falhou: ${error.message}`);
    throw new Error("MEDIA_CONVERSION_FAILED", { cause: error });
  }

  const result = await inspectInput(outputPath, "audio", "áudio normalizado");
  if (
    result.container !== "ogg" ||
    !result.probe.streams.some(
      (stream) =>
        stream.codec_type === "audio" && stream.codec_name === "opus",
    )
  ) {
    console.error("[media] arquivo normalizado não passou na validação OGG/Opus");
    throw new Error("MEDIA_CONVERSION_FAILED");
  }

  return outputPath;
}
