require("dotenv").config();

const express = require("express");
const multer = require("multer");
const OpenAI = require("openai");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { spawn } = require("child_process");

const app = express();
const PORT = process.env.PORT || 3000;
const MAX_VIDEO_MB = Number(process.env.MAX_VIDEO_MB || 200);
const MAX_VIDEO_MINUTES = Number(process.env.MAX_VIDEO_MINUTES || 60);
const MAX_VIDEO_BYTES = MAX_VIDEO_MB * 1024 * 1024;

const uploadDir = path.join(os.tmpdir(), "sublyai-uploads");
const outputDir = path.join(os.tmpdir(), "sublyai-outputs");
fs.mkdirSync(uploadDir, { recursive: true });
fs.mkdirSync(outputDir, { recursive: true });

const openai = process.env.OPENAI_API_KEY
  ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY })
  : null;
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, uploadDir),
  filename: (_req, _file, cb) =>
    cb(null, crypto.randomUUID() + path.extname(_file.originalname).toLowerCase())
});

const upload = multer({
  storage,
  limits: { fileSize: MAX_VIDEO_BYTES },
  fileFilter: (_req, file, cb) => {
    const allowed = [".mp4", ".mov", ".m4v", ".webm", ".mkv"];
    const ext = path.extname(file.originalname).toLowerCase();
    if (!allowed.includes(ext)) {
      return cb(new Error("Format video belum didukung. Gunakan MP4, MOV, M4V, WEBM, atau MKV."));
    }
    cb(null, true);
  }
});

app.use(express.static(path.join(__dirname, "public")));

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args);
    let stderr = "";
    child.stderr.on("data", chunk => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", code => {
      if (code === 0) resolve();
      else reject(new Error(stderr.slice(-1800) || `${command} gagal.`));
    });
  });
}

function srtTime(seconds) {
  const msTotal = Math.max(0, Math.round(Number(seconds || 0) * 1000));
  const h = Math.floor(msTotal / 3600000);
  const m = Math.floor((msTotal % 3600000) / 60000);
  const s = Math.floor((msTotal % 60000) / 1000);
  const ms = msTotal % 1000;
  return `${String(h).padStart(2,"0")}:${String(m).padStart(2,"0")}:${String(s).padStart(2,"0")},${String(ms).padStart(3,"0")}`;
}

function makeSrt(segments) {
  return segments.map((seg, i) => {
    const start = srtTime(seg.start);
    const end = srtTime(Math.max(seg.end, seg.start + 0.15));
    return `${i + 1}\n${start} --> ${end}\n${String(seg.text || "").trim()}\n`;
  }).join("\n");
}

function escapeFilterPath(filePath) {
  // Files are created with UUID names in a temp directory; escape FFmpeg filter syntax.
  return filePath
    .replace(/\\/g, "\\\\")
    .replace(/:/g, "\\:")
    .replace(/'/g, "\\'")
    .replace(/,/g, "\\,")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]");
}

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, service: "SublyAI" });
});

app.post("/api/burn-subtitles", upload.single("video"), async (req, res) => {
  if (!process.env.OPENAI_API_KEY) {
    if (req.file) fs.promises.unlink(req.file.path).catch(() => {});
    return res.status(503).json({ error: "API key AI belum dipasang di pengaturan hosting." });
  }
  if (!req.file) {
    return res.status(400).json({ error: "Pilih file video terlebih dahulu." });
  }

  const id = crypto.randomUUID();
  const audioPath = path.join(uploadDir, `${id}.mp3`);
  const srtPath = path.join(uploadDir, `${id}.srt`);
  const outputPath = path.join(outputDir, `${id}.mp4`);

  try {
    const probeArgs = [
      "-v", "error", "-show_entries", "format=duration",
      "-of", "default=noprint_wrappers=1:nokey=1", req.file.path
    ];
    const durationOutput = await new Promise((resolve, reject) => {
      const child = spawn("ffprobe", probeArgs);
      let out = "";
      let err = "";
      child.stdout.on("data", d => out += d.toString());
      child.stderr.on("data", d => err += d.toString());
      child.on("error", reject);
      child.on("close", code => code === 0 ? resolve(out.trim()) : reject(new Error(err || "Video tidak bisa dibaca.")));
    });

    const duration = Number(durationOutput);
    if (!Number.isFinite(duration) || duration <= 0) {
      throw new Error("Durasi video tidak terbaca.");
    }
    if (duration > MAX_VIDEO_MINUTES * 60) {
      throw new Error(`Durasi video maksimal ${MAX_VIDEO_MINUTES} menit untuk versi awal.`);
    }

    // Extract and compress audio so it fits Whisper's upload limit.
    await run("ffmpeg", [
      "-y", "-i", req.file.path, "-vn",
      "-ac", "1", "-ar", "16000", "-b:a", "32k",
      audioPath
    ]);

    const audioStat = await fs.promises.stat(audioPath);
    if (audioStat.size > 24 * 1024 * 1024) {
      throw new Error("Audio hasil ekstraksi masih terlalu besar untuk diproses. Coba video yang lebih pendek.");
    }

    const transcription = await openai.audio.transcriptions.create({
      file: fs.createReadStream(audioPath),
      model: "whisper-1",
      language: "id",
      response_format: "verbose_json",
      timestamp_granularities: ["segment"]
    });

    const segments = transcription.segments || [];
    if (!segments.length) {
      throw new Error("AI tidak menemukan ucapan yang bisa dijadikan subtitle.");
    }

    const srt = makeSrt(segments);
    await fs.promises.writeFile(srtPath, srt, "utf8");

    const fontSize = Math.max(18, Math.min(42, Number(req.body.fontSize || 28)));
    const marginV = Math.max(20, Math.min(180, Number(req.body.marginV || 55)));
    const color = ["&H00FFFFFF", "&H0000FFFF", "&H0000FF00"].includes(req.body.textColor)
      ? req.body.textColor : "&H00FFFFFF";

    const subtitleFilter =
      `subtitles='${escapeFilterPath(srtPath)}':force_style='FontName=DejaVu Sans,FontSize=${fontSize},Bold=1,PrimaryColour=${color},OutlineColour=&H00000000,BorderStyle=1,Outline=2,Shadow=1,Alignment=2,MarginV=${marginV}'`;

    await run("ffmpeg", [
      "-y", "-i", req.file.path,
      "-vf", subtitleFilter,
      "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
      "-c:a", "aac", "-b:a", "128k",
      "-pix_fmt", "yuv420p", "-movflags", "+faststart",
      outputPath
    ]);

    res.download(outputPath, "SublyAI-subtitle.mp4", async () => {
      await Promise.all([
        req.file && fs.promises.unlink(req.file.path).catch(() => {}),
        fs.promises.unlink(audioPath).catch(() => {}),
        fs.promises.unlink(srtPath).catch(() => {}),
        fs.promises.unlink(outputPath).catch(() => {})
      ]);
    });
  } catch (error) {
    console.error("SublyAI error:", error.message);
    await Promise.all([
      req.file && fs.promises.unlink(req.file.path).catch(() => {}),
      fs.promises.unlink(audioPath).catch(() => {}),
      fs.promises.unlink(srtPath).catch(() => {}),
      fs.promises.unlink(outputPath).catch(() => {})
    ]);
    res.status(500).json({ error: error.message || "Video gagal diproses." });
  }
});

app.use((err, _req, res, _next) => {
  if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") {
    return res.status(413).json({ error: `Ukuran video maksimal ${MAX_VIDEO_MB} MB.` });
  }
  res.status(400).json({ error: err.message || "Permintaan tidak valid." });
});

app.listen(PORT, () => {
  console.log(`SublyAI berjalan di port ${PORT}`);
});
