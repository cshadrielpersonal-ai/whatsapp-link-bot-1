import {
  execSync } from "child_process";
import http from 'http';

const PORT = process.env.PORT || 3000;
http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('WhatsApp AI Bot is Online!\n');
}).listen(PORT, '0.0.0.0', () => {
  console.log(`[Server] Listening on port ${PORT}`);
});
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

import { 
  makeWASocket,
  fetchLatestBaileysVersion, 
  useMultiFileAuthState, 
  DisconnectReason, 
  Browsers, 
  makeCacheableSignalKeyStore 
} from "@whiskeysockets/baileys";
import { GoogleGenAI } from "@google/genai";
import pino from "pino";
import readline from "readline";
import { execFile } from "child_process";
import { promisify } from "util";
import fs from "fs";

if (process.env.YT_COOKIES && !fs.existsSync("./cookies.txt")) {
  console.log("[Setup] Restoring cookies.txt from YT_COOKIES...");
  fs.writeFileSync("./cookies.txt", Buffer.from(process.env.YT_COOKIES, "base64").toString("utf8"));
}


if (process.env.SESSION_DATA && !fs.existsSync("./session_auth/creds.json")) {
  console.log("[Setup] Restoring WhatsApp session from SESSION_DATA...");
  fs.writeFileSync("session.tar.gz", Buffer.from(process.env.SESSION_DATA, "base64"));
  execSync("tar -xzf session.tar.gz");
}

import path from "path";
import "dotenv/config";

const execFileAsync = promisify(execFile);

process.on("uncaughtException", (err) => {
  console.log("[System Notice]:", err.message || err);
});
process.on("unhandledRejection", (reason) => {
  console.log("[System Notice]:", reason?.message || reason);
});

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const logger = pino({ level: "error" });

const chatHistory = new Map();
const MAX_HISTORY = 6;
const MAX_DURATION_SECONDS = 9000;

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const question = (text) => new Promise((resolve) => rl.question(text, resolve));

function isValidYouTubeUrl(url) {
  return /^(https?:\/\/)?(www\.|m\.)?(youtube\.com|youtu\.be)\/.+$/.test(url);
}

async function downloadYouTubeVideo(youtubeUrl) {
  const tempFile = path.resolve("./temp_" + Date.now() + ".mp4");
  const idMatch = youtubeUrl.match(/(?:shorts\/|v=|youtu\.be\/)([a-zA-Z0-9_-]{11})/);
  if (!idMatch) throw new Error("Invalid YouTube link.");
  const videoId = idMatch[1];

  let streamUrl = null;
        let title = "YouTube Short";

        const clients = [
          {
            name: "ANDROID_VR",
            userAgent: "com.google.android.apps.youtube.vr.oculus/1.56.21 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip",
            context: { client: { clientName: "ANDROID_VR", clientVersion: "1.56.21", androidSdkVersion: 32, osName: "Android", osVersion: "12L", hl: "en", gl: "US" } }
          },
          {
            name: "IOS",
            userAgent: "com.google.ios.youtube/19.29.1 (iPhone16,2; U; CPU iOS 17_5_1 like Mac OS X;)",
            context: { client: { clientName: "IOS", clientVersion: "19.29.1", deviceMake: "Apple", deviceModel: "iPhone16,2", osName: "iPhone", osVersion: "17.5.1.21F90", hl: "en", gl: "US" } }
          }
        ];

        for (const c of clients) {
          try {
            const res = await fetch("https://www.youtube.com/youtubei/v1/player?prettyPrint=false", {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "User-Agent": c.userAgent,
                "X-YouTube-Client-Name": c.name === "IOS" ? "5" : "28",
                "X-YouTube-Client-Version": c.context.client.clientVersion
              },
              body: JSON.stringify({ videoId, context: c.context }),
              signal: AbortSignal.timeout(10000)
            });
            if (!res.ok) continue;
            const data = await res.json();
            title = data.videoDetails?.title || title;
            const formats = [
              ...(data.streamingData?.formats || []),
              ...(data.streamingData?.adaptiveFormats || [])
            ];
            // Pick progressive MP4 with both audio & video (itag 18 = 360p mp4, itag 22 = 720p mp4)
            const mp4 = (data.streamingData?.formats || []).find(f => f.mimeType?.includes("video/mp4") && f.url)
                     || formats.find(f => f.mimeType?.includes("video/mp4") && f.audioQuality && f.url);
            if (mp4?.url) {
              streamUrl = mp4.url;
              break;
            }
          } catch (_) {}
        }

        if (!streamUrl) {
          throw new Error("Could not extract video stream. Try another link.");
        }

  const vidRes = await fetch(streamUrl, { signal: AbortSignal.timeout(25000) });
  if (!vidRes.ok) throw new Error(`Stream download failed (${vidRes.status})`);
  fs.writeFileSync(tempFile, Buffer.from(await vidRes.arrayBuffer()));

  return { tempFile, isLongVideo: false };
}

async function askAI(chatId, prompt) {
  if (!chatHistory.has(chatId)) chatHistory.set(chatId, []);
  const history = chatHistory.get(chatId);
  history.push({ role: "user", parts: [{ text: prompt }] });

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    history.pop();
    return "⚠️ GEMINI_API_KEY is missing on the server.";
  }

  const models = [
    "gemini-3.8-flash",
    "gemini-3.5-flash",
    "gemini-2.5-flash",
    "gemini-3.5-flash-lite"
  ];

  const payload = JSON.stringify({
    contents: history,
    generationConfig: { maxOutputTokens: 600 }
  });

  let lastErr = "Server busy. Please try again.";

  for (const model of models) {
    try {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
      const response = await new Promise((resolve, reject) => {
        const child = execFile("curl", [
          "-4",
          "-s",
          "-m", "25",
          "-X", "POST",
          endpoint,
          "-H", "Content-Type: application/json",
          "--data-binary", "@-"
        ], (error, stdout) => {
          if (error && !stdout) return reject(error);
          resolve(stdout);
        });
        child.stdin.write(payload);
        child.stdin.end();
      });

      if (!response || !response.trim()) continue;
      const data = JSON.parse(response);
      if (!data.error) {
        const replyText = data.candidates?.[0]?.content?.parts
          ?.map(p => p.text || "")
          .join("")
          .trim();
        if (replyText) {
          history.push({ role: "model", parts: [{ text: replyText }] });
          if (history.length > MAX_HISTORY) {
            chatHistory.set(chatId, history.slice(-MAX_HISTORY));
          }
          return replyText;
        }
      }
      lastErr = data.error?.message || "API error";
      if (lastErr.includes("503") || lastErr.includes("429") || lastErr.includes("not found") || lastErr.toLowerCase().includes("high demand")) {
        continue;
      }
      break;
    } catch (err) {
      lastErr = err.message || "Request failed";
    }
  }

  history.pop();
  console.error("[AI Error]:", lastErr);
  return "⚠️ " + lastErr;
}

const MENU_TEXT = `╭─〔 Shiroine 〕
│ User: Hadriel
│ Status: Active
│ Engine: Authenticated yt-dlp + Gemini AI
╰──────────

╭─〔 DOWNLOADER 〕
│ .shorts <youtube_url>
│ .ytmp4 <youtube_url>
╰──────────
╭─〔 UTILITIES 〕
│ .del / .delete (Reply to message)
│ .ai <prompt>
│ .reset (Clear Memory)
│ .ping
│ .menu
╰──────────`;

async function startBot() {
  const { state, saveCreds } = await useMultiFileAuthState("./session_auth");
  const { version } = await fetchLatestBaileysVersion();
  console.log("[WA] Using WhatsApp Web version:", version.join("."));

  const sock = makeWASocket({
    version,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger),
    },
    logger: logger,
    printQRInTerminal: false,
    browser: Browsers.ubuntu("Chrome"),
    syncFullHistory: false,
    connectTimeoutMs: 60000,
    keepAliveIntervalMs: 30000,
    retryRequestDelayMs: 250,
  });

  if (!sock.authState.creds.registered) {
    const rawNumber = await question("\nEnter your WhatsApp phone number with country code (e.g. 919876543210): ");
    const phoneNumber = rawNumber.replace(/[^0-9]/g, "");
    
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(phoneNumber);
        const formattedCode = code?.match(/.{1,4}/g)?.join("-") || code;
        console.log("\n=================================");
        console.log("YOUR PAIRING CODE IS:", formattedCode);
        console.log("=================================\n");
      } catch (err) {
        console.error("Failed to get pairing code:", err.message);
      }
    }, 3000);
  }

  sock.ev.on("connection.update", (update) => {
    const { connection, lastDisconnect } = update;
    if (connection === "connecting") {
      console.log("[Status] Connecting...");
    }
    if (connection === "close") {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      if (statusCode !== DisconnectReason.loggedOut) {
        console.log("[Disconnect] Code:", statusCode, lastDisconnect?.error?.message || "", "- Reconnecting in 3s...");
        setTimeout(() => startBot(), 3000);
      } else {
        console.log("[Status] Logged out. Delete session_auth and run again.");
      }
    } else if (connection === "open") {
      console.log("\n[ONLINE] Bot ready with .delete command!\n");
    }
  });

  sock.ev.on("creds.update", saveCreds);

  async function callGeminiVision(apiKey, mimeType, base64Data, promptText) {
  const models = ["gemini-3.8-flash", "gemini-3.8-flash-lite"];
  let lastErr = "Gemini vision request failed.";
  for (const model of models) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: AbortSignal.timeout(12000),
          body: JSON.stringify({
            contents: [{
              parts: [
                { inlineData: { mimeType, data: base64Data } },
                { text: promptText }
              ]
            }]
          })
        });
        const data = await res.json();
        if (res.ok) {
          const out = data.candidates?.[0]?.content?.parts?.map(p => p.text || "").join("").trim();
          if (out) return out;
        }
        const msg = data.error?.message || `HTTP ${res.status}`;
        lastErr = msg;
        if (res.status === 503 || res.status === 429 || msg.toLowerCase().includes("high demand")) {
          await new Promise(r => setTimeout(r, 2000 * (attempt + 1)));
          continue;
        }
        break;
      } catch (e) {
        lastErr = e.message;
      }
    }
  }
  throw new Error(lastErr);
}

async function callGeminiVision(apiKey, mimeType, base64Data, promptText) {
  const models = ["gemini-3.8-flash", "gemini-3.8-flash-lite", "gemini-3.8-flash"];
  let lastErr = "Gemini vision request failed.";
  for (const model of models) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{
              parts: [
                { inlineData: { mimeType, data: base64Data } },
                { text: promptText }
              ]
            }]
          })
        });
        const data = await res.json();
        if (res.ok) {
          const out = data.candidates?.[0]?.content?.parts?.map(p => p.text || "").join("").trim();
          if (out) return out;
        }
        lastErr = data.error?.message || `HTTP ${res.status}`;
        if (res.status === 503 || res.status === 429 || lastErr.toLowerCase().includes("high demand")) {
          await new Promise(r => setTimeout(r, 2000));
          continue;
        }
        break;
      } catch (e) {
        lastErr = e.message;
      }
    }
  }
  throw new Error(lastErr);
}

sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;

    for (const msg of messages) {
      const unwrap = (m) => {
        if (!m) return {};
        if (m.ephemeralMessage?.message) return unwrap(m.ephemeralMessage.message);
        if (m.viewOnceMessage?.message) return unwrap(m.viewOnceMessage.message);
        if (m.viewOnceMessageV2?.message) return unwrap(m.viewOnceMessageV2.message);
        if (m.documentWithCaptionMessage?.message) return unwrap(m.documentWithCaptionMessage.message);
        return m;
      };
      const innerMsg = unwrap(msg.message);
      const text =
        innerMsg?.conversation ||
        innerMsg?.extendedTextMessage?.text ||
        innerMsg?.imageMessage?.caption ||
        "";

            if (!text) continue;

      const cleanText = text.trim();
      const lowerText = cleanText.toLowerCase();
      const remoteJid = msg.key.remoteJid;

      // 1. .menu command
      if (lowerText === ".menu") {
        const menuText = `🤖 *SHIROINE AI BOT MENU* 🤖

• *.ai <question>* — Ask Gemini AI anything
• *.ai <question>* (on/reply to photo) — Describe or analyze a photo
• *.draw <description>* — Generate an AI image from text
• *.reset* — Clear AI chat memory
• *.del* (reply) — Delete a bot message
• *.ping* — Check bot status
• *.menu* — Show this command list`;
        await sock.sendMessage(remoteJid, { text: menuText }, { quoted: msg });
        continue;
      }

      // 2A. .draw <description> command (Text-to-image only)
      if (lowerText.startsWith(".draw")) {
        const prompt = cleanText.slice(5).trim();
        if (!prompt) {
          await sock.sendMessage(remoteJid, { text: "⚠️ Describe what to draw.\nExample: *.draw a futuristic city at sunset*" }, { quoted: msg });
          continue;
        }

        await sock.sendMessage(remoteJid, { text: "🎨 Creating your image, please wait..." }, { quoted: msg });
        try {
          let imgBuffer = null;
          for (const model of ["flux", "turbo"]) {
            for (let retry = 0; retry < 2; retry++) {
              try {
                const seed = Math.floor(Math.random() * 1000000);
                const imgUrl = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?width=1024&height=1024&seed=${seed}&model=${model}&nologo=true`;
                const res = await fetch(imgUrl, { signal: AbortSignal.timeout(25000) });
                if (res.ok) {
                  const candidate = Buffer.from(await res.arrayBuffer());
                  if (candidate.length > 2000) {
                    imgBuffer = candidate;
                    break;
                  }
                }
                if (res.status === 429 || res.status === 503) {
                  await new Promise(r => setTimeout(r, 2500));
                }
              } catch (_) {}
            }
            if (imgBuffer) break;
          }

          if (!imgBuffer) throw new Error("Image generator is busy. Try again in a few seconds.");
          await sock.sendMessage(remoteJid, { image: imgBuffer, caption: `🎨 *${prompt}*` }, { quoted: msg });
        } catch (err) {
          await sock.sendMessage(remoteJid, { text: `❌ Drawing failed: ${err.message}` }, { quoted: msg });
        }
        continue;
      }

      // 2C. .ai with an attached or replied-to photo (describe/analyze image)
      if (lowerText.startsWith(".ai")) {
        const rawContext = innerMsg?.extendedTextMessage?.contextInfo || msg.message?.extendedTextMessage?.contextInfo || msg.message?.ephemeralMessage?.message?.extendedTextMessage?.contextInfo;
        const quoted = unwrap(rawContext?.quotedMessage);
        const imgMsg = innerMsg?.imageMessage || quoted?.imageMessage;
        if (imgMsg) {
          const questionText = cleanText.slice(3).trim() || "Describe this photo in detail.";
          try {
            const { downloadContentFromMessage } = await import("@whiskeysockets/baileys");
            const stream = await downloadContentFromMessage(imgMsg, "image");
            let buffer = Buffer.alloc(0);
            for await (const chunk of stream) {
              buffer = Buffer.concat([buffer, chunk]);
            }
            const mimeType = imgMsg.mimetype || "image/jpeg";
            const apiKey = process.env.GEMINI_API_KEY;
            const reply = await callGeminiVision(apiKey, mimeType, buffer.toString("base64"), questionText);
            await sock.sendMessage(remoteJid, { text: reply }, { quoted: msg });
          } catch (err) {
            await sock.sendMessage(remoteJid, { text: `❌ Image analysis failed: ${err.message}` }, { quoted: msg });
          }
          continue;
        }
      }

      // 3. Only listen to .ai messages for Gemini
      if (!lowerText.startsWith(".ai")) continue;
      const query = cleanText.slice(3).trim();

      if (!query) {
        await sock.sendMessage(remoteJid, { text: "Please provide a prompt!\nExample: .ai what is python?" }, { quoted: msg });
        continue;
      }

      const contextInfo = msg.message?.extendedTextMessage?.contextInfo;
      const quotedMsg = contextInfo?.quotedMessage;
      const quotedText = quotedMsg?.conversation || quotedMsg?.extendedTextMessage?.text || "";

      let fullPrompt = query;
      if (quotedText) {
        fullPrompt = `[Context: "${quotedText}"]\nInput: ${query}`;
      }

      const reply = await askAI(remoteJid, fullPrompt);
      await sock.sendMessage(remoteJid, { text: reply }, { quoted: msg });
      continue;
    }
  });
}

startBot();
