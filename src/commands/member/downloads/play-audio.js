import { PREFIX } from "../../../config.js";
import { InvalidParameterError } from "../../../errors/index.js";
import fs from "node:fs";
import path from "node:path";
import {
  downloadYouTubeAudio,
  resolveYouTubeUrl,
} from "../../../services/youtube-audio.js";

export default {
  name: "play-audio",
  description: "Faço o download de músicas",
  commands: ["play-audio", "play", "pa"],
  usage: `${PREFIX}play-audio MC Hariel`,
  /**
   * @param {CommandHandleProps} props
   */
  handle: async ({
    socket,
    remoteJid,
    webMessage,
    fullArgs,
    sendWaitReact,
    sendErrorReply,
  }) => {
    if (!fullArgs.length) {
      throw new InvalidParameterError(
        "Você precisa me dizer o que deseja buscar!",
      );
    }

    await sendWaitReact();

    let outputPath;

    try {
      const youtubeUrl = await resolveYouTubeUrl(fullArgs);
      const download = await downloadYouTubeAudio(youtubeUrl);
      outputPath = download.outputPath;

      await socket.sendMessage(
        remoteJid,
        {
          audio: await fs.promises.readFile(outputPath),
          mimetype: "audio/ogg; codecs=opus",
          ptt: false,
        },
        { quoted: webMessage },
      );
    } catch (error) {
      if (error.message === "SEARCH_NO_RESULTS") {
        await sendErrorReply("Não encontrei resultados para essa busca no YouTube.");
      } else if (error.message === "AUDIO_FORMAT_NOT_FOUND") {
        await sendErrorReply("Não encontrei um formato de áudio compatível para esse vídeo.");
      } else if (error.message === "YOUTUBE_AUTH_REQUIRED") {
        await sendErrorReply(
          "O YouTube bloqueou este download. O cookie pode estar expirado ou o IP da VM foi marcado para verificação. Renove o cookies.txt, copie-o para a VM e reinicie o container; se continuar, tente outro vídeo público.",
        );
      } else if (error.message === "YTDLP_NOT_FOUND") {
        await sendErrorReply(
          "O yt-dlp não está instalado ou não pode ser executado no servidor.",
        );
      } else if (error.message === "YTDLP_TIMEOUT") {
        await sendErrorReply(
          "A hospedagem demorou demais para baixar o áudio. Tente novamente.",
        );
      } else if (error.message === "MEDIA_INVALID") {
        await sendErrorReply(
          "O YouTube retornou um arquivo de áudio inválido ou incompleto. Tente outro vídeo.",
        );
      } else if (error.message === "MEDIA_CONVERSION_FAILED") {
        await sendErrorReply(
          "Não consegui converter o áudio para OGG/Opus compatível. Tente novamente mais tarde.",
        );
      } else {
        console.error("Erro no comando play:", error);
        await sendErrorReply("Não consegui baixar o áudio agora. Tente outro link ou outra música.");
      }
    } finally {
      if (outputPath) {
        await fs.promises.rm(path.dirname(outputPath), {
          recursive: true,
          force: true,
        });
      }
    }
  },
};
