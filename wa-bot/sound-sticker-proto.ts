import crypto from "crypto";
import pino from "pino";
import makeWASocket, {
  prepareWAMessageMedia,
  proto,
  type WAMessage,
} from "@whiskeysockets/baileys";

interface PendingSoundAudio {
  audioMessage: proto.Message.IAudioMessage;
  emoji?: string;
  expiresAt: number;
}

/**
 * Peta sementara (berdasarkan SHA-256 file WebP) agar sock.sendMessage({ sticker })
 * dapat berjalan normal (membuat messageContextInfo, messageSecret, stickerSentTs,
 * mediatype="sticker", & deviceSentMessage) sementara hook proto.Message.encode
 * membungkus ulang stickerMessage ke format Sound Sticker WhatsApp (field 134).
 */
const pendingSoundBySha256 = new Map<string, PendingSoundAudio>();
const PENDING_TTL_MS = 60_000;

let hookInstalled = false;

function toSha256Key(bytes?: Uint8Array | null): string | null {
  if (!bytes || bytes.length === 0) return null;
  return Buffer.from(bytes).toString("base64");
}

function pruneExpiredPending(): void {
  const now = Date.now();
  for (const [key, val] of pendingSoundBySha256.entries()) {
    if (val.expiresAt < now) {
      pendingSoundBySha256.delete(key);
    }
  }
}

/**
 * Pasang hook non-destruktif pada proto.Message.encode sesuai wire-format resmi
 * WhatsApp Sound Sticker (terverifikasi end-to-end pada Baileys Issue #2932):
 *
 *   proto.Message (outer)
 *   ├─ field 35 (messageContextInfo — dipertahankan dari sock.sendMessage)
 *   └─ field 134 (FutureProofMessage, wireType 2 -> tag 1074)
 *      └─ field 1 (inner proto.Message, wireType 2 -> tag 10)
 *         └─ field 26 (StickerMessage, wireType 2 -> tag 210)
 *            ├─ [seluruh field standar StickerMessage + isAnimated: true]
 *            ├─ field 24 (varint = 0 — wajib di semua sampel WA resmi)
 *            ├─ field 25 (bytes UTF-8 emoji, mis. "🎵")
 *            └─ field 26 (embedded AudioMessage: audio/ogg; codecs=opus, ptt unset)
 */
export function installSoundStickerProtoHook(): void {
  if (hookInstalled) return;
  hookInstalled = true;

  const originalEncode = proto.Message.encode.bind(proto.Message);

  proto.Message.encode = function patchedMessageEncode(
    message: proto.IMessage,
    writer?: Parameters<typeof proto.Message.encode>[1]
  ) {
    const shaKey = toSha256Key(message?.stickerMessage?.fileSha256);
    const pending = shaKey ? pendingSoundBySha256.get(shaKey) : undefined;

    if (!pending || !message?.stickerMessage) {
      return originalEncode(message, writer);
    }

    const w = writer ?? originalEncode({});

    // 1. Encode seluruh field outer selain stickerMessage (mis. field 35 messageContextInfo)
    const outerRest: proto.IMessage = { ...message };
    delete outerRest.stickerMessage;
    if (Object.keys(outerRest).length > 0) {
      originalEncode(outerRest, w);
    }

    // 2. Pastikan isAnimated aktif pada StickerMessage
    const normalizedSticker: proto.Message.IStickerMessage = {
      ...message.stickerMessage,
      mimetype: "image/webp",
      width: message.stickerMessage.width || 512,
      height: message.stickerMessage.height || 512,
      isAnimated: true,
    };

    const stickerBaseBytes = proto.Message.StickerMessage.encode(
      normalizedSticker
    ).finish();

    // 3. Encode AudioMessage (pastikan ptt unset & mimetype persis "audio/ogg; codecs=opus")
    const normalizedAudio: proto.Message.IAudioMessage = {
      ...pending.audioMessage,
      mimetype: "audio/ogg; codecs=opus",
    };
    delete normalizedAudio.ptt;

    const audioBytes = proto.Message.AudioMessage.encode(
      normalizedAudio
    ).finish();

    // 4. Tambah field 24 (varint 0), field 25 (emoji UTF-8), & field 26 (AudioMessage)
    const extraStickerWriter = originalEncode({})
      .uint32((24 << 3) | 0)
      .uint32(0);

    if (pending.emoji) {
      extraStickerWriter
        .uint32((25 << 3) | 2)
        .bytes(Buffer.from(pending.emoji, "utf8"));
    }

    extraStickerWriter.uint32((26 << 3) | 2).bytes(audioBytes);

    const combinedStickerBytes = Buffer.concat([
      stickerBaseBytes,
      extraStickerWriter.finish(),
    ]);

    // 5. Bungkus inner proto.Message { 26: combinedStickerBytes }
    const innerMessageBytes = originalEncode({})
      .uint32((26 << 3) | 2)
      .bytes(combinedStickerBytes)
      .finish();

    // 6. Bungkus FutureProofMessage { 1: innerMessageBytes }
    const futureProofBytes = originalEncode({})
      .uint32((1 << 3) | 2)
      .bytes(innerMessageBytes)
      .finish();

    // 7. Tulis ke outer proto.Message pada field 134
    w.uint32((134 << 3) | 2).bytes(futureProofBytes);

    return w;
  };
}

/**
 * Helper pendaftaran pending audio (juga digunakan oleh automated wire test).
 */
export function registerPendingSoundAudio(
  fileSha256: Uint8Array,
  audioMessage: proto.Message.IAudioMessage,
  emoji = "🎵"
): () => void {
  pruneExpiredPending();
  const key = Buffer.from(fileSha256).toString("base64");
  pendingSoundBySha256.set(key, {
    audioMessage,
    emoji,
    expiresAt: Date.now() + PENDING_TTL_MS,
  });
  return () => {
    pendingSoundBySha256.delete(key);
  };
}

export interface SendSoundStickerParams {
  webpBuffer: Buffer;
  audioBuffer: Buffer;
  durationSec: number;
  quotedMsg?: WAMessage;
  emoji?: string;
}

/**
 * Unggah Audio OGG/Opus via prepareWAMessageMedia lalu kirim stiker via sock.sendMessage({ sticker })
 * agar seluruh metadata stanza (mediatype="sticker", messageSecret, stickerSentTs, deviceSentMessage)
 * dibuat utuh oleh Baileys dan otomatis dibungkus ke Sound Sticker field 134 saat encode.
 */
export async function sendSoundSticker(
  sock: ReturnType<typeof makeWASocket>,
  remoteJid: string,
  params: SendSoundStickerParams
): Promise<void> {
  installSoundStickerProtoHook();

  const silentLogger = pino({ level: "silent" });
  const audioUpload = await prepareWAMessageMedia(
    {
      audio: params.audioBuffer,
      mimetype: "audio/ogg; codecs=opus",
      ptt: false,
    },
    {
      upload: sock.waUploadToServer,
      logger: silentLogger,
    }
  );

  if (!audioUpload.audioMessage) {
    throw new Error("Gagal mengunggah audio OGG/Opus ke server WhatsApp.");
  }

  const audioMessage: proto.Message.IAudioMessage = {
    ...audioUpload.audioMessage,
    mimetype: "audio/ogg; codecs=opus",
    seconds: Math.max(1, Math.round(params.durationSec)),
  };
  delete audioMessage.ptt;

  // Hitung SHA-256 WebP yang persis sama dengan fileSha256 yang akan dihasilkan sock.sendMessage
  const webpSha256 = crypto.createHash("sha256").update(params.webpBuffer).digest();
  const unregister = registerPendingSoundAudio(
    webpSha256,
    audioMessage,
    params.emoji ?? "🎵"
  );

  try {
    await sock.sendMessage(
      remoteJid,
      { sticker: params.webpBuffer },
      params.quotedMsg ? { quoted: params.quotedMsg } : undefined
    );
  } finally {
    unregister();
  }
}
