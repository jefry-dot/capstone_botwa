-- ============================================================================
-- Supabase Migration (v5.0 - Idempotent):
-- Video Sticker (/svideo), Native Sound Sticker (/ssound), & AI Meme Video (/aimemevideo)
-- Jalankan di Supabase SQL Editor -> New query -> Run
-- ============================================================================

ALTER TABLE public.sticker_logs
  DROP CONSTRAINT IF EXISTS sticker_logs_command_type_check;

ALTER TABLE public.sticker_logs
  ADD CONSTRAINT sticker_logs_command_type_check CHECK (
    command_type IN (
      'standard',
      'crop',
      'meme_text',
      'ai_meme',
      'quote_chat',
      'brat_text',
      'breaking_news',
      'video_sticker',
      'sound_sticker',
      'ai_meme_video'
    )
  );
