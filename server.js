
require("dotenv").config();

const express = require("express");
const multer = require("multer");
const OpenAI = require("openai");
const fs = require("fs");

const app = express();
const upload = multer({
  dest: "uploads/",
  limits: { fileSize: 25 * 1024 * 1024 }
});

const client = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY
});

app.use(express.static("public"));

app.post("/api/transcribe", upload.single("audio"), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "File tidak ditemukan." });
  }

  try {
    const result = await client.audio.transcriptions.create({
      file: fs.createReadStream(req.file.path),
      model: "whisper-1",
      language: "id",
      response_format: "verbose_json",
      timestamp_granularities: ["segment"]
    });

    res.json({
      text: result.text,
      segments: result.segments || []
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({
      error: "Gagal memproses audio."
    });
  } finally {
    fs.unlink(req.file.path, () => {});
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`SublyAI berjalan di port ${PORT}`);
});
