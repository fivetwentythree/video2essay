export const YOUTUBE_ORIGIN = "https://www.youtube.com";
export const YOUTUBE_NOCOOKIE_ORIGIN = "https://www.youtube-nocookie.com";
export const YOUTUBE_VIDEO_ID_LENGTH = 11;
export const YOUTUBE_PLAYER_READY_TIMEOUT_MS = 10_000;
export const YOUTUBE_PLAYER_STATE_ENDED = 0;
export const YOUTUBE_PLAYER_STATE_PLAYING = 1;
export const YOUTUBE_PLAYER_STATE_PAUSED = 2;
export const YOUTUBE_PLAYER_STATE_BUFFERING = 3;

export const NOEMBED_URL = "https://noembed.com/embed";
export const FREE_TRANSCRIPT_API_URL = "https://api.freetranscriptapi.com/v1/transcript";
export const OVERPOWERED_TRANSCRIPT_ORIGIN = "https://yt.overpowered.bot";
export const INVIDIOUS_INSTANCES_URL = "https://api.invidious.io/instances.json?sort_by=health";
export const INVIDIOUS_SEED_ORIGINS = ["https://yt.chocolatemoo53.com"] as const;
export const PIPED_INSTANCES_URL = "https://piped-instances.kavin.rocks/";
export const PIPED_INSTANCES_MARKDOWN_URL =
    "https://raw.githubusercontent.com/TeamPiped/documentation/main/content/docs/public-instances/index.md";
export const PIPED_MIN_UPTIME_PERCENT = 90;

export const TRANSCRIPT_INSTANCE_LIST_TIMEOUT_MS = 5_000;
export const TRANSCRIPT_BACKUP_TIMEOUT_MS = 20_000;
export const TRANSCRIPT_MIRROR_MAX_ATTEMPTS = 4;
export const METADATA_TIMEOUT_MS = 8_000;

export const VIDEO_ESSAY_DATABASE_NAME = "video2essay";
export const VIDEO_ESSAY_DATABASE_STORE = "sources";
export const VIDEO_ESSAY_LOCAL_CACHE_MAX_AGE_MS = 30 * 86_400_000;

export const SPOKEN_WORD_BASE_WEIGHT = 0.4;
export const SPOKEN_CLAUSE_PAUSE_WEIGHT = 1;
export const SPOKEN_SENTENCE_PAUSE_WEIGHT = 2;

export const VIDEO_ESSAY_MIN_PARAGRAPH_WORDS = 55;
export const VIDEO_ESSAY_TARGET_PARAGRAPH_WORDS = 95;
export const VIDEO_ESSAY_MAX_PARAGRAPH_WORDS = 150;
export const VIDEO_ESSAY_PUNCTUATED_WORDS_PER_SENTENCE = 40;
export const VIDEO_ESSAY_SENTENCE_BOUNDARY_BONUS_S = 0.6;
export const VIDEO_ESSAY_PARAGRAPH_LENGTH_WEIGHT_S = 0.4;
export const VIDEO_ESSAY_PARAGRAPH_TAIL_S = 0.25;

export const JUSTIFY_PREPARE_ROOT_MARGIN_PX = 1200;
export const JUSTIFY_OVERFLOW_TOLERANCE_PX = 12;

export const PLAYBACK_RATES = [1, 1.25, 1.5, 2, 0.75] as const;
export const SEEK_STEP_S = 5;
export const SEEK_PAGE_STEP_S = 30;

export const NARRATION_CLOCK_CORRECTION_FRACTION = 0.5;
export const NARRATION_CLOCK_RESYNC_S = 0.5;
export const NARRATION_SEEK_CONFIRM_TOLERANCE_S = 1;
export const NARRATION_SEEK_RETRY_MS = 1_000;
export const NARRATION_PLAY_CONFIRM_TIMEOUT_MS = 3_000;
export const NARRATION_MAX_FRAME_DELTA_S = 0.1;

export const NARRATION_BASE_ALPHA = 0.1;
export const NARRATION_HOVER_PREVIEW_ALPHA = 0.45;
export const NARRATION_HOVER_CHARACTER_STAGGER_S = 0.005;
export const NARRATION_HOVER_FADE_IN_S = 0.12;
export const NARRATION_CHARACTER_STAGGER_S = 0.03;
export const NARRATION_WAVE_COLOR = "#F93600";
export const NARRATION_PRE_WAVE_BASE_WEIGHT = 0.22;
export const NARRATION_PRE_WAVE_END_S = 0.084;
export const NARRATION_WAVE_END_S = 0.21;
export const NARRATION_REVEAL_DURATION_S = 0.7;
export const NARRATION_VOLUME_FADE_IN_S = 0.5;
export const NARRATION_VOLUME_FADE_OUT_S = 0.8;

export const ESSAY_FOLLOW_EDGE_MARGIN_PX = 24;
export const ESSAY_FOLLOW_BAND_BOTTOM_FRACTION = 0.7;
export const ESSAY_FOLLOW_TARGET_FRACTION = 0.25;
export const ESSAY_FOLLOW_SCROLL_COOLDOWN_MS = 700;

export const PAGE_SCROLL_FADE_HEIGHT_PX = 48;
export const PAGE_SCROLL_FADE_IDLE_DELAY_MS = 180;

export const ASR_MODEL_ID = "onnx-community/moonshine-tiny-ONNX";
export const ASR_SAMPLE_RATE = 16_000;
export const ASR_MIN_CHUNK_S = 10;
export const ASR_TARGET_CHUNK_S = 15;
export const ASR_MAX_CHUNK_S = 20;
export const ASR_SILENCE_WINDOW_MS = 50;
export const ASR_AUDIO_FETCH_TIMEOUT_MS = 30_000;
export const ASR_DTYPE_WEBGPU = "q4" as const;
export const ASR_DTYPE_WASM = "q8" as const;

export const VIDEO_ESSAY_SAMPLES = [
    {
        videoId: "8pTEmbeENF4",
        title: "The Future of Programming",
        speaker: "Bret Victor",
    },
    {
        videoId: "f-D4266zN_U",
        title: "Mr. Amodei, tear down this wall",
        speaker: "Dwarkesh Patel",
    },
    {
        videoId: "UF8uR6Z6KLc",
        title: "2005 Stanford Commencement Address",
        speaker: "Steve Jobs",
    },
] as const;
