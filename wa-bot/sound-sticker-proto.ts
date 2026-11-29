import pino from "pino";
import makeWASocket, {
  prepareWAMessageMedia,
  proto,
  type WAMessage,
} from "@whiskeysockets/baileys";

/**
 * Simbol internal agar hook proto.Message.encode hanya memodifikasi payload Sound Sticker
 * tanpa mengganggu pengiriman pesan WhatsApp standar lainnya.
 */
const SOUND_STICKER_PAYLOAD = Symbol("AMBABOT_SOUND_STICKER_PAYLOAD");

interface SoundStickerProtoPayload {
  stickerMessage: proto.Message.IStickerMessage;
  audioMessage: proto.Message.IAudioMessage;
}

type SoundStickerEnvelope = proto.IMessage & {
  [SOUND_STICKER_PAYLOAD]?: SoundStickerProtoPayload;
};

let hookInstalled = false;

/**
 * Pasang hook non-destruktif pada proto.Message.encode untuk menyusun struktur Protobuf
 * WhatsApp Sound Sticker (2026 — Baileys Issue #2932):
 *
 *   proto.Message (outer)
 *   └─ field 134 (FutureProofMessage, wireType 2 -> tag 1074)
 *      └─ field 1 (inner proto.Message, wireType 2 -> tag 10)
 *         └─ field 26 (StickerMessage, wireType 2 -> tag 210)
 *            └─ field 26 (embedded AudioMessage Opus, wireType 2 -> tag 210)
 */
export function installSoundStickerProtoHook(): void {
  if (hookInstalled) return;
  hookInstalled = true;

  const originalEncode = proto.Message.encode.bind(proto.Message);

  proto.Message.encode = function patchedMessageEncode(
    message: proto.IMessage,
    writer?: Parameters<typeof proto.Message.encode>[1]
  ) {
    const envelope = message as SoundStickerEnvelope | null | undefined;
    const payload = envelope?.[SOUND_STICKER_PAYLOAD];

    if (!payload) {
      return originalEncode(message, writer);
    }

    const w = writer ?? originalEncode({});

    const stickerBaseBytes = proto.Message.StickerMessage.encode(
      payload.stickerMessage
    ).finish();
    const audioBytes = proto.Message.AudioMessage.encode(
      payload.audioMessage
    ).finish();

    // Sisipkan field 26 (AudioMessage) ke dalam StickerMessage
    const audioFieldBytes = originalEncode({})
      .uint32((26 << 3) | 2)
      .bytes(audioBytes)
      .finish();
    const combinedStickerBytes = Buffer.concat([
      stickerBaseBytes,
      audioFieldBytes,
    ]);

    // Bungkus StickerMessage pada field 26 di inner proto.Message
    const innerMessageBytes = originalEncode({})
      .uint32((26 << 3) | 2)
      .bytes(combinedStickerBytes)
      .finish();

    // Bungkus inner proto.Message pada field 1 di FutureProofMessage
    const futureProofBytes = originalEncode({})
      .uint32((1 << 3) | 2)
      .bytes(innerMessageBytes)
      .finish();

    // Tulis FutureProofMessage pada field 134 di outer proto.Message
    w.uint32((134 << 3) | 2).bytes(futureProofBytes);

    // Pertahankan messageContextInfo (deviceListMetadata / messageSecret) bila disisipkan Baileys
    if (message.messageContextInfo) {
      originalEncode({ messageContextInfo: message.messageContextInfo }, w);
    }

    return w;
  };
}

/**
 * Helper untuk membuat objek pesan Sound Sticker (juga dipakai unit test encoder).
 */
export function buildSoundStickerMessageObject(
  stickerMessage: proto.Message.IStickerMessage,
  audioMessage: proto.Message.IAudioMessage
): SoundStickerEnvelope {
  const envelope: SoundStickerEnvelope = {};
  Object.defineProperty(envelope, SOUND_STICKER_PAYLOAD, {
    value: { stickerMessage, audioMessage } satisfies SoundStickerProtoPayload,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return envelope;
}

export interface SendSoundStickerParams {
  webpBuffer: Buffer;
  audioBuffer: Buffer;
  durationSec: number;
  quotedMsg?: WAMessage;
}

/**
 * Unggah Animated WebP & Audio OGG/Opus ke CDN WhatsApp lalu kirim sebagai Native Sound Sticker
 * melalui sock.relayMessage().
 */
export async function sendSoundSticker(
  sock: ReturnType<typeof makeWASocket>,
  remoteJid: string,
  params: SendSoundStickerParams
): Promise<void> {
  installSoundStickerProtoHook();

  const silentLogger = pino({ level: "silent" });
  const uploadOpts = {
    upload: sock.waUploadToServer,
    logger: silentLogger,
  };

  const [stickerUpload, audioUpload] = await Promise.all([
    prepareWAMessageMedia({ sticker: params.webpBuffer }, uploadOpts),
    prepareWAMessageMedia(
      {
        audio: params.audioBuffer,
        mimetype: "audio/ogg; codecs=opus",
        ptt: false,
      },
      uploadOpts
    ),
  ]);

  if (!stickerUpload.stickerMessage || !audioUpload.audioMessage) {
    throw new Error("Gagal mengunggah media stiker atau audio ke server WhatsApp.");
  }

  const contextInfo: proto.IContextInfo | undefined = params.quotedMsg?.key?.id
    ? {
        stanzaId: params.quotedMsg.key.id,
        participant:
          params.quotedMsg.key.participant ||
          (!remoteJid.endsWith("@g.us") ? remoteJid : undefined),
        quotedMessage: params.quotedMsg.message ?? undefined,
      }
    : undefined;

  const stickerMessage: proto.Message.IStickerMessage = {
    ...stickerUpload.stickerMessage,
    mimetype: "image/webp",
    width: 512,
    height: 512,
    isAnimated: true,
    ...(contextInfo ? { contextInfo } : {}),
  };

  const audioMessage: proto.Message.IAudioMessage = {
    ...audioUpload.audioMessage,
    mimetype: "audio/ogg; codecs=opus",
    seconds: Math.max(1, Math.round(params.durationSec)),
    ptt: false,
  };

  const envelope = buildSoundStickerMessageObject(stickerMessage, audioMessage);

  await sock.relayMessage(remoteJid, envelope, {
    additionalAttributes: { mediatype: "sticker" },
  });
}
