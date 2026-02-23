require("dotenv").config();

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");

const express = require("express");
const QRCodeWeb = require("qrcode");
const qrcodeTerminal = require("qrcode-terminal");

const { Client, LocalAuth } = require("whatsapp-web.js");
const OpenAI = require("openai");

// ================== CONFIG FIXA ==================
// ADMIN (seu número particular que RECEBE relatórios e controla o bot)
const ADMIN_NUMERO = "5511957966910@c.us"; // 11 95796-6910

// Contatos (NUNCA mostrar o admin pro cliente)
const CONTATO_ASSISTENCIA = "11 97155 6192";
const CONTATO_IPTV = "11 94135-8474";

// Endereço + Maps clicável
const ENDERECO_LOJA =
  "Rua Marcia Angélica Lopes, 204 – Jardim Figueiredo – Ferraz de Vasconcelos";
const MAPS_LINK = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(
  "Rua Marcia Angélica Lopes 204 Jardim Figueiredo Ferraz de Vasconcelos"
)}`;

// Atendentes aleatórios por cliente
const ATENDENTES = ["Thais", "Cristina", "Sandro", "Thiago"];

// Segurança: produção travada por senha (você pediu 1234)
const SENHA_PRODUCAO = "1234";

// Modo inicial: TESTE (só admin)
let MODO_PRODUCAO = false;

// “digitando…” + atraso humano
const MIN_DELAY_MS = 1200;
const MAX_DELAY_MS = 2800;

// IPTV anti-spam (não repetir a cada msg)
const IPTV_COOLDOWN_MS = 10 * 60 * 1000;

// OpenAI
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || "";
const openai = OPENAI_API_KEY ? new OpenAI({ apiKey: OPENAI_API_KEY }) : null;

// ================== WHATSAPP CLIENT ==================
const client = new Client({
  authStrategy: new LocalAuth({ dataPath: "./session" }),
  puppeteer: {
    headless: true,
    // no Docker/Railway usamos chromium do sistema
    executablePath: process.env.CHROME_BIN || "/usr/bin/chromium",
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu",
      "--no-first-run",
      "--no-zygote",
      "--single-process",
    ],
  },
});

// QR atual (para /qr)
let qrCodeAtual = null;

client.on("qr", (qr) => {
  qrCodeAtual = qr;

  console.log("📱 QR gerado. Acesse /qr no domínio para escanear.");
  console.log("📱 (Backup) QR no terminal:");
  qrcodeTerminal.generate(qr, { small: true });
});

client.on("ready", () => {
  console.log("✅ BOT ONLINE");
  console.log(`Modo: ${MODO_PRODUCAO ? "PRODUÇÃO (todos)" : "TESTE (só você)"}`);
  console.log(`Assistência: ${CONTATO_ASSISTENCIA}`);
  console.log(`IPTV: ${CONTATO_IPTV}`);
  console.log(`Admin relatório: ${ADMIN_NUMERO}`);
});

client.on("auth_failure", (msg) => console.log("❌ auth_failure:", msg));
client.on("disconnected", (r) => console.log("❌ disconnected:", r));

// ================== SESSÕES ==================
/**
 * sessions[numero] = {
 *   atendente,
 *   clientName,
 *   intent: "assistencia" | "automacao" | "iptv",
 *   stage,
 *   lastIptvForwardAt,
 *   lead: { nome, telefone, endereco, email, obs, quando, tipo },
 *   history: [...]
 * }
 */
const sessions = {};

function pickAtendente() {
  return ATENDENTES[Math.floor(Math.random() * ATENDENTES.length)];
}

function getSession(numero) {
  if (!sessions[numero]) {
    sessions[numero] = {
      atendente: pickAtendente(),
      clientName: null,
      intent: "assistencia",
      stage: "boas_vindas",
      lastIptvForwardAt: 0,
      lead: {
        nome: null,
        telefone: null,
        endereco: null,
        email: null,
        obs: null,
        quando: null,
        tipo: null,
      },
      history: [],
    };
  }
  return sessions[numero];
}

// ================== UTIL ==================
function norm(s = "") {
  return String(s).trim();
}
function lower(s = "") {
  return norm(s).toLowerCase();
}
function now() {
  return Date.now();
}
function withinCooldown(lastTs, cooldownMs) {
  return now() - lastTs < cooldownMs;
}
function isAdmin(numero) {
  return numero === ADMIN_NUMERO;
}

async function delayHuman() {
  const ms =
    Math.floor(MIN_DELAY_MS + Math.random() * (MAX_DELAY_MS - MIN_DELAY_MS));
  return new Promise((r) => setTimeout(r, ms));
}

async function showTyping(chatId) {
  try {
    const chat = await client.getChatById(chatId);
    await chat.sendStateTyping();
  } catch (e) {}
}

function msgBoasVindas(atendente) {
  return `Olá! 😊 Eu sou ${atendente}, da *NTEC Pluservices*.\nSeja bem-vindo(a)!\n\nQual é o seu *nome* e como posso te ajudar hoje?`;
}

function msgEnderecoLoja() {
  return `📍 Para uma avaliação técnica segura e orçamento detalhado, recomendamos trazer o aparelho até nossa unidade:\n*${ENDERECO_LOJA}*\n\n🗺️ Localização (Google Maps):\n${MAPS_LINK}`;
}

function msgIptvEncaminhar() {
  return `Entendi 👍\nPara *teste, planos e suporte* desse assunto, fale direto com nossa equipe neste número:\n\n📲 *${CONTATO_IPTV}*\n\nSe você precisar de *assistência técnica* (celular, PC, TV, câmeras, instalação, automação etc.), é só me dizer aqui que eu continuo com você.`;
}

// ================== DETECÇÃO ==================
function detectIptv(texto) {
  const t = lower(texto);
  // Só se citar IPTV de verdade (não confundir TV com IPTV)
  return /(\biptv\b|lista\s*m3u|m3u|canais|nplay|teste\s*(de)?\s*iptv|plano\s*iptv|suporte\s*iptv)/i.test(
    t
  );
}

function detectAutomacao(texto) {
  const t = lower(texto);
  return /(autom(a|á)c(ao|ão)|casa\s*inteligente|alexa|google\s*home|sonoff|lâmpad(a|as)\s*smart|tomada\s*smart|interruptor\s*smart|sensor|port(ao|ão)\s*autom(a|á)t|c(â|a)mera\s*wifi|fechadura\s*digital)/i.test(
    t
  );
}

function wantsSchedule(texto) {
  const t = lower(texto);
  return /(agendar|agenda|visita|t(é|e)cnico|pode\s*vir|orçamento|orcamento|preço|valor|quanto\s*custa|pode\s*marcar|vamos\s*marcar|quero\s*marcar|sim\s*pode)/i.test(
    t
  );
}

// ================== MEDIA HELPERS ==================
function mimeToExt(mime) {
  if (!mime) return "bin";
  if (mime.includes("ogg")) return "ogg";
  if (mime.includes("mpeg")) return "mp3";
  if (mime.includes("mp3")) return "mp3";
  if (mime.includes("wav")) return "wav";
  if (mime.includes("webm")) return "webm";
  if (mime.includes("mp4")) return "mp4";
  return "bin";
}

// Extrai áudio do vídeo usando ffmpeg
async function extrairAudioDeVideo(videoPath) {
  return new Promise((resolve, reject) => {
    const outPath = path.join(os.tmpdir(), `audio_${Date.now()}.mp3`);

    // ffmpeg -i input.mp4 -vn -ac 1 -ar 16000 -b:a 64k out.mp3
    execFile(
      "ffmpeg",
      ["-y", "-i", videoPath, "-vn", "-ac", "1", "-ar", "16000", "-b:a", "64k", outPath],
      (err) => {
        if (err) return reject(err);
        resolve(outPath);
      }
    );
  });
}

async function transcreverArquivoAudio(audioPath) {
  if (!openai) return null;

  try {
    const resp = await openai.audio.transcriptions.create({
      file: fs.createReadStream(audioPath),
      model: "gpt-4o-mini-transcribe",
      language: "pt",
    });

    const text = (resp && resp.text ? String(resp.text) : "").trim();
    return text || null;
  } catch (e) {
    console.log("❌ Falha transcrição:", e?.message || e);
    return null;
  }
}

async function transcreverAudioSePossivel(msg) {
  if (!openai) return null;
  if (!msg.hasMedia) return null;

  const media = await msg.downloadMedia();
  if (!media || !media.mimetype) return null;

  const mime = media.mimetype;

  const isAudio =
    mime.startsWith("audio/") || msg.type === "ptt" || msg.type === "audio";

  if (!isAudio) return null;

  const ext = mimeToExt(mime);
  const tmpFile = path.join(os.tmpdir(), `audio_${Date.now()}.${ext}`);
  fs.writeFileSync(tmpFile, Buffer.from(media.data, "base64"));

  try {
    const text = await transcreverArquivoAudio(tmpFile);
    return text || null;
  } finally {
    try {
      fs.unlinkSync(tmpFile);
    } catch {}
  }
}

// Vídeo → extrai áudio (ffmpeg) → transcreve
async function transcreverVideoSePossivel(msg) {
  if (!openai) return null;
  if (!msg.hasMedia) return null;

  const media = await msg.downloadMedia();
  if (!media || !media.mimetype) return null;

  // WhatsApp costuma vir como video/mp4
  const mime = media.mimetype || "";
  const isVideo = mime.startsWith("video/") || msg.type === "video";

  if (!isVideo) return null;

  const ext = mimeToExt(mime);
  const tmpVideo = path.join(os.tmpdir(), `video_${Date.now()}.${ext}`);
  fs.writeFileSync(tmpVideo, Buffer.from(media.data, "base64"));

  let tmpAudio = null;
  try {
    tmpAudio = await extrairAudioDeVideo(tmpVideo);
    const text = await transcreverArquivoAudio(tmpAudio);
    return text || null;
  } catch (e) {
    console.log("❌ Falha video->audio:", e?.message || e);
    return null;
  } finally {
    try {
      fs.unlinkSync(tmpVideo);
    } catch {}
    if (tmpAudio) {
      try {
        fs.unlinkSync(tmpAudio);
      } catch {}
    }
  }
}

// ================== RELATÓRIO PARA ADMIN ==================
async function enviarRelatorioParaAdmin(session, numeroCliente) {
  const lead = session.lead;

  const relatorio =
    `📋 *NOVO AGENDAMENTO / ORÇAMENTO*\n\n` +
    `👤 Cliente: *${lead.nome || session.clientName || "não informado"}*\n` +
    `📲 WhatsApp do cliente: *${numeroCliente}*\n` +
    `🧩 Tipo: *${lead.tipo || session.intent || "não informado"}*\n` +
    `📞 Telefone: *${lead.telefone || "não informado"}*\n` +
    `📍 Endereço: *${lead.endereco || "não informado"}*\n` +
    `📧 Email: *${lead.email || "não informado"}*\n` +
    `🗓️ Preferência: *${lead.quando || "não informado"}*\n` +
    `📝 Observações: *${lead.obs || "não informado"}*\n\n` +
    `🗺️ Maps loja: ${MAPS_LINK}`;

  try {
    await client.sendMessage(ADMIN_NUMERO, relatorio);
  } catch (e) {
    console.log("❌ Falha ao enviar relatório pro admin:", e?.message || e);
  }
}

// ================== IA ASSISTÊNCIA ==================
async function responderAssistenciaComIA(session, texto) {
  if (!openai) {
    return `Entendi 👍\nMe diga:\n1) Qual aparelho?\n2) Marca/modelo?\n3) Defeito detalhado?\n\nSe puder, envie foto/vídeo do problema.\n\n${msgEnderecoLoja()}`;
  }

  const system = `
Você é ${session.atendente}, atendente da NTEC Pluservices.

REGRAS:
- NÃO reinicie a conversa se já está em andamento.
- Seja humano e objetivo. No máximo 2 perguntas por mensagem.
- NUNCA mencione IPTV a menos que o cliente tenha mencionado IPTV primeiro.
- Sugira 1 ou 2 testes simples quando fizer sentido.
- Se pedir orçamento/visita, convide para levar na loja e inclua o link do Maps.

Loja: ${ENDERECO_LOJA}
Maps: ${MAPS_LINK}
`;

  const history = session.history.slice(-10);
  const messages = [
    { role: "system", content: system },
    ...history,
    { role: "user", content: texto },
  ];

  const resp = await openai.chat.completions.create({
    model: "gpt-4o-mini",
    messages,
    temperature: 0.6,
  });

  const answer =
    resp?.choices?.[0]?.message?.content?.trim() ||
    "Certo. Me diga mais detalhes, por favor.";

  session.history.push({ role: "user", content: texto });
  session.history.push({ role: "assistant", content: answer });

  return answer;
}

// ================== AUTOMAÇÃO (NÃO AGENDAR DIRETO) ==================
function msgAutomacaoIntro(nomeCliente) {
  const nome = nomeCliente ? `, ${nomeCliente}` : "";
  return `Perfeito${nome}! 😄\nTrabalhamos sim com *automação residencial*.\n\nDá pra controlar por *Alexa* ou *Google*, e automatizar por exemplo:\n• Luzes e interruptores\n• Tomadas\n• Sensores\n• Câmeras e segurança\n• Rotinas e comandos de voz\n\nMe diga: *o que você quer automatizar primeiro*? (luzes, tomadas, TV, rotina “boa noite”, etc.)`;
}

function automacaoFlow(session, texto) {
  if (session.stage === "automacao_intro") {
    session.stage = "automacao_interesse";
    return (
      `Boa! ✅ Dá pra fazer isso sim.\n\n` +
      `Só pra eu entender: é *casa ou comércio*? E você quer controlar por *Alexa* ou *Google*?\n\n` +
      `Se quiser, eu posso *agendar uma visita técnica* para avaliar os pontos e passar um orçamento certinho.`
    );
  }

  if (session.stage === "automacao_interesse") {
    if (wantsSchedule(texto)) {
      session.stage = "agendar_endereco";
      session.lead.tipo = "automacao";
      return (
        `Perfeito ✅ Vamos agendar.\n\n` +
        `Me envie:\n` +
        `1) *Endereço completo*\n` +
        `2) *Telefone* para contato\n` +
        `3) *Dia/horário* que prefere\n\n` +
        `Opcional: e-mail.\n` +
        `Se for mais fácil, você pode compartilhar sua *localização* aqui no WhatsApp.`
      );
    }
    return `Entendi 😊\nQuantos pontos você imagina automatizar por enquanto (ex: 3 luzes + 2 tomadas)?`;
  }

  if (session.stage === "agendar_endereco") {
    session.lead.endereco = texto;
    session.stage = "agendar_telefone";
    return `Anotado ✅\nAgora me diga um *telefone* para contato.`;
  }

  if (session.stage === "agendar_telefone") {
    session.lead.telefone = texto;
    session.stage = "agendar_quando";
    return `Perfeito ✅\nQual *dia/horário* você prefere?`;
  }

  if (session.stage === "agendar_quando") {
    session.lead.quando = texto;
    session.stage = "agendar_email";
    return `Opcional ✅ Quer informar *e-mail*? (se não quiser, responda "não")`;
  }

  if (session.stage === "agendar_email") {
    if (!/^(n(a|ã)o|nao|sem|x)$/i.test(lower(texto))) {
      session.lead.email = texto;
    }
    session.stage = "agendar_obs";
    return `Último passo ✅\nAlguma *observação*? (detalhes do que quer automatizar, por exemplo)`;
  }

  if (session.stage === "agendar_obs") {
    session.lead.obs = texto;
    session.stage = "finalizado";
    return (
      `Fechado ✅ Agendamento registrado!\n\n` +
      `Vou encaminhar seus dados para confirmação.\n\n` +
      `${msgEnderecoLoja()}`
    );
  }

  return `Certo 😊\nMe diga o que você quer automatizar primeiro (luzes, tomadas, sensores, rotinas etc.).`;
}

// ================== BOAS-VINDAS / NOME ==================
function handleCapturarNome(session, texto) {
  const m = texto.match(/\b(meu nome é|sou|aqui é|eu sou)\s+([A-Za-zÀ-ÿ]{2,20})/i);
  if (m?.[2]) session.clientName = m[2];

  if (!session.clientName && /^[A-Za-zÀ-ÿ]{2,20}$/.test(norm(texto))) {
    session.clientName = norm(texto);
  }

  if (!session.clientName) return `Perfeito 😊\nQual é o seu *nome*?`;

  session.stage = "em_atendimento";
  return `Prazer, ${session.clientName}! 😊\nComo posso te ajudar?`;
}

// ================== WEB SERVER (Railway /qr) ==================
const app = express();

app.get("/", (req, res) => {
  res.send(
    `ENI - NTEC MULTIAGENTE ONLINE ✅<br/>Modo: ${MODO_PRODUCAO ? "PRODUÇÃO" : "TESTE"}<br/><br/>Abra <b>/qr</b> para escanear.`
  );
});

app.get("/qr", async (req, res) => {
  if (!qrCodeAtual) {
    return res.send("QR ainda não gerado. Aguarde e atualize esta página.");
  }
  const qrImage = await QRCodeWeb.toDataURL(qrCodeAtual);
  res.send(`<h2>Escaneie o QR abaixo:</h2><img style="max-width:360px" src="${qrImage}" />`);
});

const PORT = process.env.PORT || 8080;
app.listen(PORT, "0.0.0.0", () => {
  console.log(`🌍 Servidor web ativo na porta ${PORT}`);
});

// ================== MAIN ==================
client.on("message", async (msg) => {
  try {
    const numero = msg.from;
    let texto = norm(msg.body || "");

    // ====== TESTE/PRODUÇÃO ======
    if (!MODO_PRODUCAO && !isAdmin(numero)) return;

    // ====== comandos do ADMIN (travado por senha) ======
    if (isAdmin(numero)) {
      const t = lower(texto);

      // status
      if (t === "status") {
        await msg.reply(
          `✅ Online.\nModo: ${MODO_PRODUCAO ? "PRODUÇÃO" : "TESTE"}\nUse:\n- LIBERAR ${SENHA_PRODUCAO}\n- BLOQUEAR ${SENHA_PRODUCAO}`
        );
        return;
      }

      // liberar produção (com senha)
      if (t === `liberar ${SENHA_PRODUCAO}`) {
        MODO_PRODUCAO = true;
        await msg.reply("🚀 PRODUÇÃO LIBERADA. Agora responde para todos.");
        return;
      }

      // bloquear produção (com senha)
      if (t === `bloquear ${SENHA_PRODUCAO}`) {
        MODO_PRODUCAO = false;
        await msg.reply("🧪 PRODUÇÃO BLOQUEADA. Voltou para TESTE (só você).");
        return;
      }
    }

    const session = getSession(numero);

    // ====== digitando + atraso ======
    await showTyping(numero);
    await delayHuman();

    // ====== MEDIA: áudio/voz e vídeo ======
    if (msg.hasMedia) {
      // 1) tenta áudio/ptt
      const audioTxt = await transcreverAudioSePossivel(msg);
      if (audioTxt) {
        texto = audioTxt;
      } else {
        // 2) tenta vídeo->ffmpeg->transcrição
        const videoTxt = await transcreverVideoSePossivel(msg);
        if (videoTxt) {
          texto = videoTxt;
        } else {
          // não conseguiu extrair/transcrever
          await msg.reply(
            `Recebi seu arquivo ✅\nNo momento não consegui transcrever automaticamente.\n\n👉 Me diga em 1 frase o que você falou/mostrou, ou mande um *áudio curto* que eu transcrevo e te respondo.`
          );
          return;
        }
      }
    }

    // ====== IPTV (somente se cliente falar IPTV) ======
    if (detectIptv(texto)) {
      if (!withinCooldown(session.lastIptvForwardAt, IPTV_COOLDOWN_MS)) {
        session.lastIptvForwardAt = now();
        session.intent = "iptv";
        await msg.reply(msgIptvEncaminhar());
        return;
      }
      await msg.reply(
        "👍 Certo. Se for esse assunto, é naquele número que te passei. Se for assistência técnica, me diga qual aparelho e o problema."
      );
      return;
    }

    // Se estava em iptv e voltou para assistência (sem citar iptv)
    if (session.intent === "iptv") {
      session.intent = "assistencia";
      session.stage = "em_atendimento";
      await msg.reply("Beleza 😊 Vamos seguir por aqui. Qual aparelho e qual o problema?");
      return;
    }

    // ====== boas-vindas ======
    if (session.stage === "boas_vindas") {
      await msg.reply(msgBoasVindas(session.atendente));
      session.stage = "capturar_nome";
      return;
    }

    if (session.stage === "capturar_nome") {
      const r = handleCapturarNome(session, texto);
      await msg.reply(r);
      return;
    }

    // ====== automação ======
    if (detectAutomacao(texto)) {
      if (session.intent !== "automacao") {
        session.intent = "automacao";
        session.stage = "automacao_intro";
        session.lead = {
          nome: null,
          telefone: null,
          endereco: null,
          email: null,
          obs: null,
          quando: null,
          tipo: "automacao",
        };
        await msg.reply(msgAutomacaoIntro(session.clientName));
        return;
      }
    }

    if (session.intent === "automacao") {
      const r = automacaoFlow(session, texto);
      await msg.reply(r);

      if (session.stage === "finalizado") {
        session.lead.nome = session.clientName || session.lead.nome || "não informado";
        await enviarRelatorioParaAdmin(session, numero);
      }
      return;
    }

    // ====== assistência (IA com continuidade) ======
    session.intent = "assistencia";
    const resposta = await responderAssistenciaComIA(session, texto);

    // Se pediu orçamento/visita, inclui endereço + maps e manda relatório pro admin
    if (/visita|orçamento|orcamento|preço|valor|quanto\s*custa|trazer|levar/i.test(lower(texto))) {
      await msg.reply(`${resposta}\n\n${msgEnderecoLoja()}`);
      session.lead.tipo = "assistencia";
      session.lead.nome = session.clientName || "não informado";
      session.lead.obs = texto;
      await enviarRelatorioParaAdmin(session, numero);
      return;
    }

    await msg.reply(resposta);
  } catch (err) {
    console.log("❌ ERRO:", err?.message || err);
  }
});

// ================== START ==================
client.initialize();