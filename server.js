// =====================================================================
// ProspectIQ · backend
// O ÚNICO que lê e grava o banco. A tela e o n8n falam com ele por HTTP.
// Faz também o disparo dos toques pela Evolution (20/dia, horário, espera aleatória).
// Todas as chaves vêm do .env (EasyPanel → Environment). Nada fica no código.
// =====================================================================
"use strict";
const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
const fetchFn = globalThis.fetch ? globalThis.fetch.bind(globalThis) : require("cross-fetch");

const E = process.env;
const SENHA = E.PAINEL_SENHA || "";
const SEGREDO = E.PAINEL_SEGREDO || "";
const N8N_KEY = E.N8N_KEY || "";
const SB_URL = (E.SUPABASE_URL || "").replace(/\/+$/, "") + "/rest/v1";
const SB_KEY = E.SUPABASE_SERVICE_KEY || "";
const EVO_URL = (E.EVOLUTION_URL || "").replace(/\/+$/, "");
const EVO_KEY = E.EVOLUTION_KEY || "";
const EVO_INST = E.EVOLUTION_INSTANCIA || "";
const GOOGLE_KEY = E.GOOGLE_KEY || "";
const FUSO = "America/Sao_Paulo";

const OBRIGATORIAS = ["PAINEL_SENHA", "PAINEL_SEGREDO", "N8N_KEY", "SUPABASE_URL", "SUPABASE_SERVICE_KEY", "EVOLUTION_URL", "EVOLUTION_KEY", "EVOLUTION_INSTANCIA"];
const faltando = OBRIGATORIAS.filter((k) => !E[k]);
if (faltando.length) console.warn("[config] faltando no .env:", faltando.join(", "));
if (SEGREDO && SEGREDO.length < 24) console.warn("[config] PAINEL_SEGREDO curto: use 32+ caracteres aleatórios");

const ETAPAS = {
  fila: "Na fila", em_contato: "Em contato", quente: "Quente", dono: "Contato do dono",
  reuniao: "Reunião", fechado: "Fechado", sem_interesse: "Sem interesse",
  sem_resposta: "Sem resposta", sem_whatsapp: "Sem WhatsApp",
};
const CAMPOS_LEAD = "id,nome,telefone,numero_wa,cidade,endereco,categoria,origem,campanha,etapa,etapa_em,toques,proximo_envio,ultimo_envio,respondeu_em,ultima_msg,ultima_msg_em,dono_nome,dono_telefone,precisa_voce,motivo,proximo_passo,responsavel,observacao,resumo_ia,erro_envio,nota_google,avaliacoes,criado_em,atualizado_em";

// ---------------------------------------------------------------------
// utilidades
// ---------------------------------------------------------------------
const dig = (s) => String(s == null ? "" : s).replace(/\D/g, "");
// Telefone padrão do sistema: só números, DDD + número, SEM o 55 (igual ao node "infos" do n8n)
function normTel(s) {
  let d = dig(s);
  if (d.startsWith("00")) d = d.slice(2);
  if ((d.length === 12 || d.length === 13) && d.startsWith("55")) d = d.slice(2);
  if (d.length === 11 && d.startsWith("0")) d = d.slice(1);
  if (d.length === 12 && d.startsWith("0")) d = d.slice(1);
  return d.length === 10 || d.length === 11 ? d : null;
}
// DDD + 8 últimos: o mesmo número com ou sem o 9 da frente vira a mesma chave
const chaveTel = (t) => (t ? t.slice(0, 2) + t.slice(-8) : null);
const fmtTel = (t) => (!t ? "" : t.length === 11 ? `(${t.slice(0, 2)}) ${t.slice(2, 7)}-${t.slice(7)}` : t.length === 10 ? `(${t.slice(0, 2)}) ${t.slice(2, 6)}-${t.slice(6)}` : t);
const txt = (v, max = 500) => (v == null ? null : String(v).trim().slice(0, max) || null);
const agoraISO = () => new Date().toISOString();
const emSeg = (s) => new Date(Date.now() + s * 1000).toISOString();
const rand = (a, b) => Math.floor(a + Math.random() * (Math.max(a, b) - a + 1));
const enc = encodeURIComponent;
const vazio = (v) => v == null || String(v).trim() === "" || ["null", "undefined", "nenhum", "-"].includes(String(v).trim().toLowerCase());
const verdade = (v) => v === true || ["true", "sim", "1", "yes"].includes(String(v).trim().toLowerCase());

function limpaNome(n) {
  let s = String(n || "").replace(/\s+/g, " ").trim();
  s = s.split(/\s[-|–—]\s/)[0].trim(); // "Pizzaria X - Delivery" → "Pizzaria X"
  if (s.length > 3 && s === s.toUpperCase()) s = s.toLowerCase().replace(/(^|\s)\S/g, (c) => c.toUpperCase());
  return s.slice(0, 120) || "Sem nome";
}

function agoraSP() {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: FUSO, hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short",
  }).formatToParts(new Date()).map((x) => [x.type, x.value]));
  const dow = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[p.weekday];
  const data = `${p.year}-${p.month}-${p.day}`;
  return { hora: Number(p.hour) % 24, minuto: Number(p.minute), dow, data, inicio: new Date(`${data}T00:00:00-03:00`).toISOString() };
}
const saudacao = () => { const h = agoraSP().hora; return h < 12 ? "bom dia" : h < 18 ? "boa tarde" : "boa noite"; };

// {a|b|c} vira uma das opções; {restaurante} {cidade} {saudacao} viram os dados
function montaTexto(modelo, lead) {
  let s = String(modelo || "")
    .replace(/\{\s*sauda[cç][aã]o\s*\}/gi, saudacao())
    .replace(/\{\s*restaurante\s*\}/gi, lead.nome || "")
    .replace(/\{\s*cidade\s*\}/gi, lead.cidade || "sua cidade");
  for (let i = 0; i < 5 && /\{[^{}]*\|[^{}]*\}/.test(s); i++) {
    s = s.replace(/\{([^{}]*\|[^{}]*)\}/g, (_, g) => { const op = g.split("|"); return op[Math.floor(Math.random() * op.length)]; });
  }
  return s.replace(/[ \t]+/g, " ").trim();
}

function igual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// ---------------------------------------------------------------------
// Supabase (REST com a service_role)
// ---------------------------------------------------------------------
async function sbRaw(method, path, body, prefer) {
  const h = { apikey: SB_KEY, "Content-Type": "application/json" };
  if (SB_KEY.startsWith("eyJ")) h.Authorization = "Bearer " + SB_KEY; // chave antiga (JWT). A nova sb_secret_ vai só no apikey
  if (prefer) h.Prefer = prefer;
  const r = await fetchFn(SB_URL + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const t = await r.text();
  let data = null;
  try { data = t ? JSON.parse(t) : null; } catch { data = t; }
  if (!r.ok) {
    const e = new Error("Banco: " + ((data && (data.message || data.msg)) || r.status));
    e.status = 502; e.detalhe = data;
    throw e;
  }
  return { data, headers: r.headers };
}
const sb = async (method, path, body, prefer) => (await sbRaw(method, path, body, prefer)).data;
const sbUm = async (path) => ((await sb("GET", path)) || [])[0] || null;
async function contar(path) {
  const { headers } = await sbRaw("GET", path + (path.includes("?") ? "&" : "?") + "select=id&limit=1", undefined, "count=exact");
  const cr = headers.get("content-range") || "";
  return Number(cr.split("/")[1]) || 0;
}
// PATCH que devolve quantas linhas mudou (serve de trava entre réplicas)
async function patchConta(path, body) {
  const { headers } = await sbRaw("PATCH", path, body, "return=minimal, count=exact");
  return Number(String(headers.get("content-range") || "").split("/")[1]) || 0;
}
// o Supabase devolve no máximo 1000 linhas por vez: busca em páginas
async function sbTodos(path, max = 20000) {
  const todos = [];
  for (let de = 0; de < max; de += 1000) {
    const p = await sb("GET", `${path}&limit=1000&offset=${de}`);
    todos.push(...(p || []));
    if (!p || p.length < 1000) break;
  }
  return todos;
}
async function config() { return sbUm("/prospec_config?id=eq.1"); }

async function achaLead(numero) {
  if (!numero) return null;
  return sbUm(`/prospec_leads?chave=eq.${chaveTel(numero)}&select=*`);
}
async function registra(lead_id, direcao, autor, texto, extra = {}) {
  try {
    await sb("POST", "/prospec_mensagens", [{ lead_id, direcao, autor, texto: txt(texto, 6000), ...extra }], "return=minimal");
  } catch (e) { console.error("[registra]", e.message); }
}
// muda os campos do lead; se a etapa mudou, marca quando
async function atualizaLead(lead, patch) {
  if (patch.etapa && patch.etapa !== lead.etapa) patch.etapa_em = agoraISO();
  const r = await sb("PATCH", `/prospec_leads?id=eq.${lead.id}`, patch, "return=representation");
  return (r && r[0]) || { ...lead, ...patch };
}
async function statusIA(numero, status) {
  if (!numero) return;
  await sb("POST", "/prospec_base_clientes?on_conflict=numero", [{ numero, Status: status }], "resolution=merge-duplicates,return=minimal");
}

// ---------------------------------------------------------------------
// Evolution API
// ---------------------------------------------------------------------
async function evo(method, path, body) {
  if (!EVO_URL || !EVO_KEY || !EVO_INST) return { ok: false, status: 0, data: { message: "Evolution não configurada no .env" } };
  try {
    const r = await fetchFn(EVO_URL + path, {
      method, headers: { apikey: EVO_KEY, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout ? AbortSignal.timeout(25000) : undefined,
    });
    const t = await r.text();
    let data = null;
    try { data = t ? JSON.parse(t) : null; } catch { data = t; }
    return { ok: r.ok, status: r.status, data };
  } catch (e) {
    return { ok: false, status: 0, data: { message: e.message } };
  }
}
const INST = () => enc(EVO_INST);
const erroEvo = (r) => { const d = r.data || {}; const m = d.response && d.response.message; return String((Array.isArray(m) ? JSON.stringify(m) : m) || d.message || d.error || `HTTP ${r.status}`).slice(0, 300); };
const evoFora = (r) => r.status === 0 || r.status >= 500 || r.status === 401 || r.status === 403;

async function enviaTexto(numero, texto) {
  return evo("POST", `/message/sendText/${INST()}`, { number: "55" + numero, text: texto, delay: rand(1200, 2600) });
}
async function avisar(texto) {
  const n = normTel(E.AVISO_NUMERO);
  if (!n) return;
  const r = await enviaTexto(n, texto);
  if (!r.ok) console.error("[aviso]", erroEvo(r));
}
let estadoCache = { em: 0, v: null };
async function estadoWhats(forcar) {
  if (!forcar && estadoCache.v && Date.now() - estadoCache.em < 60000) return estadoCache.v;
  const v = { configurado: !!(EVO_URL && EVO_KEY && EVO_INST), instancia: EVO_INST || null, estado: "desconhecido", numero: null, nome: null };
  if (v.configurado) {
    const r = await evo("GET", `/instance/fetchInstances?instanceName=${INST()}`);
    const it = r.ok && (Array.isArray(r.data) ? r.data[0] : r.data);
    if (it && (it.connectionStatus || it.instance)) {
      const i = it.instance || it;
      v.estado = i.connectionStatus || i.state || i.status || "desconhecido";
      v.numero = normTel(String(i.ownerJid || i.owner || "").split("@")[0]);
      v.nome = i.profileName || null;
    } else {
      const s = await evo("GET", `/instance/connectionState/${INST()}`);
      v.estado = s.ok ? (s.data && s.data.instance && s.data.instance.state) || "desconhecido" : "erro";
      if (!s.ok) v.erro = erroEvo(s);
    }
  }
  estadoCache = { em: Date.now(), v };
  return v;
}

// ---------------------------------------------------------------------
// app
// ---------------------------------------------------------------------
const app = express();
app.set("trust proxy", 1); // EasyPanel: 1 proxy na frente
app.use(cors({ origin: E.CORS_ORIGEM ? E.CORS_ORIGEM.split(",").map((s) => s.trim()) : "*" }));
app.use(express.json({ limit: "6mb" }));

app.get("/health", (req, res) => res.json({ ok: true, faltando }));

// ---------- login do painel (uma senha só) ----------
function criaToken(dias = 30) {
  const corpo = Buffer.from(JSON.stringify({ exp: Date.now() + dias * 864e5 })).toString("base64url");
  return corpo + "." + crypto.createHmac("sha256", SEGREDO).update(corpo).digest("base64url");
}
function tokenOk(t) {
  if (!t || !SEGREDO) return false;
  const [corpo, ass] = String(t).split(".");
  if (!corpo || !ass) return false;
  if (!igual(ass, crypto.createHmac("sha256", SEGREDO).update(corpo).digest("base64url"))) return false;
  try { return JSON.parse(Buffer.from(corpo, "base64url").toString()).exp > Date.now(); } catch { return false; }
}
const tentativas = new Map();
app.post("/api/login", (req, res) => {
  if (!SENHA || !SEGREDO) return res.status(503).json({ erro: "Defina PAINEL_SENHA e PAINEL_SEGREDO no .env" });
  const ip = req.ip || "x", t = tentativas.get(ip) || { n: 0, ate: 0 };
  if (t.ate > Date.now()) return res.status(429).json({ erro: "Muitas tentativas. Espere 15 minutos." });
  if (!igual(String((req.body && req.body.senha) || ""), SENHA)) {
    t.n++; if (t.n >= 8) { t.ate = Date.now() + 15 * 60000; t.n = 0; }
    tentativas.set(ip, t);
    return res.status(401).json({ erro: "Senha errada" });
  }
  tentativas.delete(ip);
  res.json({ token: criaToken() });
});
function painel(req, res, next) {
  const h = req.headers.authorization || "";
  const t = h.startsWith("Bearer ") ? h.slice(7) : req.query.t;
  if (!tokenOk(t)) return res.status(401).json({ erro: "Entre de novo" });
  next();
}
function n8n(req, res, next) {
  if (!N8N_KEY) return res.status(503).json({ erro: "N8N_KEY não definida" });
  if (!igual(String(req.headers["x-n8n-key"] || ""), N8N_KEY)) return res.status(401).json({ erro: "chave n8n errada" });
  next();
}
const rota = (fn) => (req, res) => fn(req, res).catch((e) => {
  console.error("[erro]", req.method, req.path, e.message, e.detalhe ? JSON.stringify(e.detalhe) : "");
  res.status(e.status || 500).json({ erro: e.message || "Erro" });
});

// ---------- resumo (tela Hoje) ----------
app.get("/api/resumo", painel, rota(async (req, res) => {
  const t = agoraSP();
  const [cfg, etapas, tarefas, enviadosHoje, respostasHoje, donosHoje, whats] = await Promise.all([
    config(),
    Promise.all(Object.keys(ETAPAS).map((k) => contar(`/prospec_leads?etapa=eq.${k}`))),
    sb("GET", `/prospec_leads?or=(precisa_voce.is.true,etapa.eq.dono)&select=${CAMPOS_LEAD}&order=ultima_msg_em.desc.nullslast&limit=40`),
    contar(`/prospec_mensagens?autor=eq.disparo&erro=is.null&criado_em=gte.${enc(t.inicio)}`),
    contar(`/prospec_leads?respondeu_em=gte.${enc(t.inicio)}`),
    contar(`/prospec_leads?etapa=eq.dono&etapa_em=gte.${enc(t.inicio)}`),
    estadoWhats(),
  ]);
  const porEtapa = Object.fromEntries(Object.keys(ETAPAS).map((k, i) => [k, etapas[i]]));
  const followups = await contar(`/prospec_leads?etapa=eq.em_contato&respondeu_em=is.null&toques=gte.1&toques=lt.3`);
  res.json({ hoje: { enviados: enviadosHoje, respostas: respostasHoje, donos: donosHoje }, porEtapa, tarefas, config: cfg, whats, followups, agora: t });
}));

// ---------- leads ----------
app.get("/api/leads", painel, rota(async (req, res) => {
  const [leads, pausados] = await Promise.all([
    sbTodos(`/prospec_leads?select=${CAMPOS_LEAD}&order=atualizado_em.desc,id.asc`),
    sbTodos(`/prospec_base_clientes?Status=eq.DESATIVO&select=numero&order=id.asc`),
  ]);
  const p = new Set((pausados || []).map((x) => chaveTel(x.numero)));
  res.json((leads || []).map((l) => ({ ...l, ia_pausada: p.has(chaveTel(l.numero_wa || l.telefone)) })));
}));

function leadDeEntrada(it, origem, campanha) {
  const telefone = normTel(it.telefone);
  const nota = Number(String(it.nota_google == null ? "" : it.nota_google).replace(",", "."));
  return {
    nome: limpaNome(it.nome),
    telefone, chave: chaveTel(telefone),
    cidade: txt(it.cidade, 80), endereco: txt(it.endereco, 300), categoria: txt(it.categoria, 80),
    origem, campanha: txt(campanha || it.campanha, 80),
    etapa: ETAPAS[it.etapa] ? it.etapa : "fila",
    observacao: txt(it.observacao, 2000), responsavel: txt(it.responsavel, 40),
    nota_google: Number.isFinite(nota) && nota > 0 ? Math.min(5, nota) : null,
    avaliacoes: Number.isFinite(Number(it.avaliacoes)) && it.avaliacoes !== "" ? Math.round(Number(it.avaliacoes)) : null,
    place_id: txt(it.place_id, 200),
  };
}

app.post("/api/leads/importar", painel, rota(async (req, res) => {
  const itens = Array.isArray(req.body.itens) ? req.body.itens.slice(0, 3000) : [];
  const origem = ["google", "planilha", "manual", "antigo"].includes(req.body.origem) ? req.body.origem : "planilha";
  const vistos = new Set(), novos = [], invalidos = [];
  for (const it of itens) {
    const l = leadDeEntrada(it || {}, origem, req.body.campanha);
    if (!l.telefone) { invalidos.push(`${l.nome}: telefone inválido (${it && it.telefone ? it.telefone : "vazio"})`); continue; }
    if (vistos.has(l.chave)) continue;
    vistos.add(l.chave); novos.push(l);
  }
  let inseridos = 0;
  for (let i = 0; i < novos.length; i += 500) {
    const r = await sb("POST", "/prospec_leads?on_conflict=chave&select=id", novos.slice(i, i + 500), "resolution=ignore-duplicates,return=representation");
    inseridos += (r || []).length;
  }
  res.json({ inseridos, repetidos: itens.length - invalidos.length - inseridos, invalidos });
}));

app.post("/api/leads", painel, rota(async (req, res) => {
  const l = leadDeEntrada(req.body || {}, "manual", req.body.campanha);
  if (!l.telefone && req.body.telefone) return res.status(400).json({ erro: "Telefone inválido. Use DDD + número." });
  if (l.chave && (await achaLead(l.telefone))) return res.status(409).json({ erro: "Esse telefone já está no funil." });
  const r = await sb("POST", `/prospec_leads?select=${CAMPOS_LEAD}`, [l], "return=representation");
  res.json(r[0]);
}));

const EDITAVEIS = ["nome", "cidade", "endereco", "categoria", "campanha", "etapa", "dono_nome", "dono_telefone", "precisa_voce", "motivo", "proximo_passo", "responsavel", "observacao", "telefone"];
app.patch("/api/leads/:id", painel, rota(async (req, res) => {
  const lead = await sbUm(`/prospec_leads?id=eq.${enc(req.params.id)}&select=*`);
  if (!lead) return res.status(404).json({ erro: "Não achei esse restaurante" });
  const b = req.body || {}, patch = {};
  for (const k of EDITAVEIS) if (k in b) patch[k] = typeof b[k] === "string" ? txt(b[k], k === "observacao" ? 4000 : 300) : b[k];
  if ("precisa_voce" in patch) { patch.precisa_voce = !!patch.precisa_voce; if (!patch.precisa_voce) patch.motivo = null; }
  if ("nome" in patch) patch.nome = limpaNome(patch.nome);
  if ("etapa" in patch && !ETAPAS[patch.etapa]) return res.status(400).json({ erro: "Etapa inválida" });
  if ("telefone" in patch) {
    const t = normTel(patch.telefone);
    if (!t) return res.status(400).json({ erro: "Telefone inválido" });
    if (chaveTel(t) !== lead.chave) {
      if (await achaLead(t)) return res.status(409).json({ erro: "Esse telefone já está em outro card" });
      Object.assign(patch, { telefone: t, chave: chaveTel(t), numero_wa: null });
    }
  }
  if ("dono_telefone" in patch && patch.dono_telefone) patch.dono_telefone = normTel(patch.dono_telefone) || patch.dono_telefone;
  // voltar para a fila = começa os toques do zero
  if (patch.etapa === "fila" && lead.etapa !== "fila") Object.assign(patch, { toques: 0, respondeu_em: null, proximo_envio: null, erro_envio: null });
  const novo = await atualizaLead(lead, patch);
  if (patch.etapa && patch.etapa !== lead.etapa) await registra(lead.id, "evento", "sistema", `Você moveu para ${ETAPAS[patch.etapa]}`);
  res.json(novo);
}));

app.delete("/api/leads/:id", painel, rota(async (req, res) => {
  await sb("DELETE", `/prospec_leads?id=eq.${enc(req.params.id)}`, undefined, "return=minimal");
  res.json({ ok: true });
}));

app.get("/api/leads/:id/mensagens", painel, rota(async (req, res) => {
  res.json(await sb("GET", `/prospec_mensagens?lead_id=eq.${enc(req.params.id)}&order=criado_em.asc,id.asc&limit=400`));
}));

// pausar / voltar a IA numa conversa (é o mesmo Status que o n8n usa)
app.post("/api/leads/:id/ia", painel, rota(async (req, res) => {
  const lead = await sbUm(`/prospec_leads?id=eq.${enc(req.params.id)}&select=*`);
  if (!lead) return res.status(404).json({ erro: "Não achei" });
  const pausada = !!(req.body && req.body.pausada);
  const numero = lead.numero_wa || lead.telefone;
  if (!numero) return res.status(400).json({ erro: "Sem telefone" });
  // apaga variações do mesmo número (com e sem o 9) e grava uma só
  const outras = (await sb("GET", `/prospec_base_clientes?numero=like.${enc(numero.slice(0, 2) + "*" + numero.slice(-8))}&select=numero`)) || [];
  for (const o of outras) if (o.numero !== numero) await statusIA(o.numero, pausada ? "DESATIVO" : "ATIVO");
  await statusIA(numero, pausada ? "DESATIVO" : "ATIVO");
  await registra(lead.id, "evento", "sistema", pausada ? "Você pausou a IA nesta conversa" : "Você ligou a IA de novo nesta conversa");
  res.json({ ok: true, ia_pausada: pausada });
}));

// ---------- configurações ----------
app.get("/api/config", painel, rota(async (req, res) => res.json(await config())));
app.patch("/api/config", painel, rota(async (req, res) => {
  const b = req.body || {}, p = {};
  const int = (k, a, z) => { if (k in b) { const n = Math.round(Number(b[k])); if (!Number.isFinite(n) || n < a || n > z) throw Object.assign(new Error(`Valor inválido: ${k}`), { status: 400 }); p[k] = n; } };
  ["disparo_ligado", "ia_ligada", "resumo_diario"].forEach((k) => { if (k in b) p[k] = !!b[k]; });
  int("limite_dia", 0, 300); int("hora_inicio", 0, 23); int("hora_fim", 1, 24); int("intervalo_min", 20, 3600); int("intervalo_max", 20, 7200); int("dias_entre_toques", 1, 30);
  ["toque1", "toque2", "toque3"].forEach((k) => { if (k in b) p[k] = txt(b[k], 1500); });
  if ("dias_semana" in b) p.dias_semana = String(b.dias_semana).split(",").map((x) => x.trim()).filter((x) => /^[0-6]$/.test(x)).join(",");
  const atual = await config();
  const f = { ...atual, ...p };
  if (f.intervalo_max < f.intervalo_min) p.intervalo_max = f.intervalo_min;
  if (f.hora_fim <= f.hora_inicio) return res.status(400).json({ erro: "O horário de fim tem que ser depois do início" });
  if (p.disparo_ligado && !f.toque1) return res.status(400).json({ erro: "Escreva o 1º toque antes de ligar o disparo" });
  const r = await sb("PATCH", "/prospec_config?id=eq.1", p, "return=representation");
  if (p.disparo_ligado === true && !atual.disparo_ligado) setTimeout(tick, 1500);
  res.json(r[0]);
}));

// ---------- WhatsApp (Evolution) ----------
app.get("/api/whatsapp", painel, rota(async (req, res) => res.json(await estadoWhats(req.query.forcar === "1"))));
app.get("/api/whatsapp/qr", painel, rota(async (req, res) => {
  const r = await evo("GET", `/instance/connect/${INST()}`);
  if (!r.ok) return res.status(502).json({ erro: erroEvo(r) });
  estadoCache.em = 0;
  res.json({ base64: (r.data && (r.data.base64 || (r.data.qrcode && r.data.qrcode.base64))) || null, pairingCode: (r.data && r.data.pairingCode) || null, estado: r.data && r.data.instance && r.data.instance.state });
}));
app.post("/api/whatsapp/teste", painel, rota(async (req, res) => {
  const n = normTel(E.AVISO_NUMERO);
  if (!n) return res.status(400).json({ erro: "Coloque AVISO_NUMERO no .env para testar" });
  const r = await enviaTexto(n, "✅ Teste do ProspectIQ: o disparo está chegando certinho.");
  if (!r.ok) return res.status(502).json({ erro: erroEvo(r) });
  res.json({ ok: true, para: fmtTel(n) });
}));

// ---------- Google (Buscar contatos) ----------
app.post("/api/places/search", painel, rota(async (req, res) => {
  if (!GOOGLE_KEY) return res.status(503).json({ erro: "GOOGLE_KEY não definida" });
  const b = req.body || {};
  const r = await fetchFn("https://places.googleapis.com/v1/places:searchText", {
    method: "POST",
    headers: {
      "Content-Type": "application/json", "X-Goog-Api-Key": GOOGLE_KEY,
      "X-Goog-FieldMask": "places.id,places.displayName,places.formattedAddress,places.nationalPhoneNumber,places.internationalPhoneNumber,places.rating,places.userRatingCount,places.photos,places.businessStatus,nextPageToken",
    },
    body: JSON.stringify({ textQuery: String(b.textQuery || "").slice(0, 200), languageCode: "pt-BR", regionCode: "BR", maxResultCount: 20, ...(b.pageToken ? { pageToken: String(b.pageToken) } : {}) }),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) return res.status(502).json({ erro: (d.error && d.error.message) || "Erro no Google" });
  res.json(d);
}));
app.get("/api/places/photo", painel, rota(async (req, res) => {
  const name = String(req.query.name || "");
  if (!/^places\/[\w-]+\/photos\/[\w-]+$/.test(name)) return res.status(400).json({ erro: "foto inválida" });
  const r = await fetchFn(`https://places.googleapis.com/v1/${name}/media?maxWidthPx=480&skipHttpRedirect=true&key=${GOOGLE_KEY}`);
  const d = await r.json().catch(() => ({}));
  if (d.photoUri) return res.redirect(d.photoUri);
  res.status(404).end();
}));

// =====================================================================
// ROTAS DO n8n (header x-n8n-key)
// =====================================================================

// 1) Chegou mensagem do restaurante (já juntada). Registra, para os toques e
//    devolve o contexto para o prompt + se a IA deve responder.
app.post("/api/n8n/contexto", n8n, rota(async (req, res) => {
  const numero = normTel(req.body.numero);
  const texto = txt(req.body.texto, 4000) || "";
  const nomeWa = txt(req.body.nome, 80);
  if (!numero) return res.json({ responder: false, motivo: "número inválido", contexto: "" });
  if (normTel(E.AVISO_NUMERO) && chaveTel(numero) === chaveTel(normTel(E.AVISO_NUMERO))) {
    return res.json({ responder: false, motivo: "é o número de avisos", contexto: "" });
  }
  const cfg = await config();
  let lead = await achaLead(numero);
  if (!lead) {
    const novo = { nome: nomeWa && !/^\d+$/.test(nomeWa) ? limpaNome(nomeWa) : `Contato ${fmtTel(numero)}`, telefone: numero, chave: chaveTel(numero), numero_wa: numero, origem: "entrada", etapa: "em_contato", respondeu_em: agoraISO() };
    await sb("POST", "/prospec_leads?on_conflict=chave", [novo], "resolution=ignore-duplicates,return=minimal");
    lead = await achaLead(numero);
  }
  const patch = { ultima_msg: texto.slice(0, 300) || "[mensagem]", ultima_msg_em: agoraISO(), numero_wa: numero };
  if (!lead.respondeu_em) patch.respondeu_em = agoraISO();
  if (["fila", "sem_resposta", "sem_whatsapp", "em_contato"].includes(lead.etapa)) { patch.etapa = "em_contato"; patch.proximo_envio = null; }
  const base = await sbUm(`/prospec_base_clientes?numero=eq.${numero}&select=Status`);
  const pausada = !!(base && base.Status === "DESATIVO");
  const responder = !!(cfg && cfg.ia_ligada) && !pausada;
  if (!responder && !lead.precisa_voce) Object.assign(patch, { precisa_voce: true, motivo: pausada ? "Respondeu (IA pausada nesta conversa)" : "Respondeu e a IA está desligada" });
  lead = await atualizaLead(lead, patch);
  if (texto) await registra(lead.id, "entrada", "cliente", texto);

  const enviados = (await sb("GET", `/prospec_mensagens?lead_id=eq.${lead.id}&autor=eq.disparo&erro=is.null&select=texto,criado_em&order=criado_em.asc&limit=3`)) || [];
  const data = (d) => new Date(d).toLocaleString("pt-BR", { timeZone: FUSO, weekday: "long", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  const linhas = [
    `Restaurante: ${lead.nome}${lead.cidade ? " · " + lead.cidade : ""}`,
    `Etapa no funil: ${ETAPAS[lead.etapa] || lead.etapa}`,
    lead.dono_nome || lead.dono_telefone ? `Dono já informado: ${lead.dono_nome || "sem nome"} ${fmtTel(lead.dono_telefone || "")}`.trim() : "Dono: ainda não sabemos quem é",
    lead.resumo_ia ? `O que já sabemos: ${lead.resumo_ia}` : null,
    lead.observacao ? `Anotação do Matheus: ${lead.observacao}` : null,
    enviados.length ? "Mensagens automáticas que já enviamos para esse número (foram enviadas por nós, antes desta conversa):\n" + enviados.map((m, i) => `${i + 1}) ${data(m.criado_em)}: "${m.texto}"`).join("\n") : "Nós não mandamos mensagem antes: foi o restaurante que chamou primeiro.",
    `Agora: ${data(new Date())}`,
  ].filter(Boolean);
  res.json({ responder, lead_id: lead.id, etapa: lead.etapa, nome: lead.nome, contexto: linhas.join("\n") });
}));

// 2) Registra a resposta da IA (autor "ia") ou o que você mandou pelo celular (autor "voce")
app.post("/api/n8n/mensagem", n8n, rota(async (req, res) => {
  const numero = normTel(req.body.numero);
  const autor = req.body.autor === "voce" ? "voce" : "ia";
  const texto = txt(req.body.texto, 6000);
  if (!numero || !texto) return res.json({ ok: false });
  let lead = await achaLead(numero);
  if (!lead) {
    if (autor === "ia") return res.json({ ok: false });
    // você chamou um número novo pelo celular: vira card também
    await sb("POST", "/prospec_leads?on_conflict=chave", [{ nome: `Contato ${fmtTel(numero)}`, telefone: numero, chave: chaveTel(numero), numero_wa: numero, origem: "entrada", etapa: "em_contato" }], "resolution=ignore-duplicates,return=minimal");
    lead = await achaLead(numero);
  }
  if (autor === "voce") {
    // trava de segurança: se for o eco de uma mensagem que NÓS mandamos (IA ou disparo), não é você → religa a IA
    const desde = new Date(Date.now() - 15 * 60000).toISOString();
    const nossas = (await sb("GET", `/prospec_mensagens?lead_id=eq.${lead.id}&direcao=eq.saida&autor=in.(ia,disparo)&criado_em=gte.${enc(desde)}&select=texto`)) || [];
    const limpo = (s) => String(s || "").replace(/\s+/g, " ").trim();
    if (nossas.some((m) => limpo(m.texto).includes(limpo(texto)))) {
      await statusIA(numero, "ATIVO");
      return res.json({ ok: true, eco: true });
    }
  }
  await registra(lead.id, "saida", autor, texto, { wa_id: txt(req.body.wa_id, 120) });
  const patch = { ultima_msg: texto.slice(0, 300), ultima_msg_em: agoraISO() };
  if (autor === "voce") Object.assign(patch, { proximo_envio: null, precisa_voce: false, motivo: null }); // você assumiu: para os toques automáticos
  if (autor === "voce" && lead.etapa === "fila") patch.etapa = "em_contato";
  await atualizaLead(lead, patch);
  res.json({ ok: true });
}));

// 3) Ferramenta da IA: muda a etapa e/ou salva o dono. Uma chamada só.
const ETAPA_IA = { em_contato: "em_contato", contato: "em_contato", quente: "quente", interessado: "quente", dono: "dono", contato_dono: "dono", contato_do_dono: "dono", reuniao: "reuniao", "reunião": "reuniao", sem_interesse: "sem_interesse", perdido: "sem_interesse" };
app.post("/api/n8n/lead", n8n, rota(async (req, res) => {
  const b = req.body || {};
  const numero = normTel(b.numero);
  let lead = await achaLead(numero);
  if (!lead) return res.json({ ok: false, mensagem: "Não achei esse restaurante. Siga a conversa normalmente." });
  const patch = {}, feito = [];
  const etapaPedida = vazio(b.etapa) ? null : ETAPA_IA[String(b.etapa).trim().toLowerCase().replace(/\s+/g, "_")];
  if (!vazio(b.dono_nome)) { patch.dono_nome = txt(b.dono_nome, 80); feito.push("nome do dono salvo"); }
  if (!vazio(b.dono_telefone)) {
    const t = normTel(b.dono_telefone);
    if (!t) return res.json({ ok: false, mensagem: "Esse telefone do dono parece incompleto. Peça o número com DDD antes de salvar." });
    patch.dono_telefone = t; feito.push("telefone do dono salvo");
  }
  let etapa = etapaPedida;
  if (!etapa && patch.dono_telefone) etapa = "dono";
  if (etapa === "dono" && !patch.dono_telefone && !lead.dono_telefone) patch.dono_telefone = lead.numero_wa || lead.telefone; // quem está falando é o dono
  if (etapa && !["reuniao", "fechado"].includes(lead.etapa) && etapa !== lead.etapa) { patch.etapa = etapa; feito.push(`etapa: ${ETAPAS[etapa]}`); }
  if (!vazio(b.resumo)) patch.resumo_ia = txt(b.resumo, 600);
  const precisa = verdade(b.precisa_voce) || etapa === "dono" || etapa === "reuniao";
  if (precisa) { patch.precisa_voce = true; patch.motivo = txt(vazio(b.motivo) ? (etapa === "dono" ? "Chamar o dono" : etapa === "reuniao" ? "Confirmar a reunião" : "A IA pediu sua ajuda") : b.motivo, 200); }
  if (!Object.keys(patch).length) return res.json({ ok: true, mensagem: "Nada para salvar. Siga a conversa." });
  const antes = lead;
  lead = await atualizaLead(lead, patch);
  await registra(lead.id, "evento", "sistema", `🤖 IA: ${feito.join(" · ") || "anotou a conversa"}${patch.motivo ? " · precisa de você: " + patch.motivo : ""}`);

  // aviso no seu WhatsApp
  const mudouDono = patch.etapa === "dono" || (patch.dono_telefone && patch.dono_telefone !== antes.dono_telefone);
  if (mudouDono || patch.etapa === "reuniao" || (precisa && !antes.precisa_voce)) {
    const tel = lead.dono_telefone || lead.numero_wa || lead.telefone;
    const msg = mudouDono
      ? `📇 *Contato do dono!*\n${lead.nome}${lead.cidade ? " · " + lead.cidade : ""}\n👤 ${lead.dono_nome || "Dono"} · ${fmtTel(tel)}\nhttps://wa.me/55${tel}${lead.resumo_ia ? "\n\n" + lead.resumo_ia : ""}`
      : `🙋 *Precisa de você:* ${lead.nome}\n${lead.motivo || ""}\nhttps://wa.me/55${lead.numero_wa || lead.telefone}`;
    avisar(msg).catch(() => {});
  }
  res.json({ ok: true, mensagem: `Salvo (${feito.join(", ") || "resumo"}). Continue a conversa normalmente, sem citar sistema.` });
}));

// =====================================================================
// DISPARO (roda aqui dentro, a cada 20 s). Com várias réplicas, só uma
// consegue a trava da vez (proximo_disparo na prospec_config).
// =====================================================================
let rodando = false, ultimaVarredura = 0;

async function varreSemResposta(cfg) {
  if (Date.now() - ultimaVarredura < 10 * 60000) return;
  ultimaVarredura = Date.now();
  // 3 toques sem resposta e passou o prazo → Sem resposta
  await sb("PATCH", `/prospec_leads?etapa=eq.em_contato&respondeu_em=is.null&toques=gte.3&proximo_envio=lte.${enc(agoraISO())}`, { etapa: "sem_resposta", etapa_em: agoraISO(), proximo_envio: null }, "return=minimal");
}

async function talvezResumo(cfg) {
  const t = agoraSP();
  if (!cfg.resumo_diario || !normTel(E.AVISO_NUMERO) || t.hora !== 8 || cfg.ultimo_resumo === t.data) return;
  if (!(await patchConta(`/prospec_config?id=eq.1&or=(ultimo_resumo.is.null,ultimo_resumo.neq.${t.data})`, { ultimo_resumo: t.data }))) return;
  const ontem = new Date(new Date(t.inicio).getTime() - 864e5).toISOString();
  const [env, resp, donos, tarefas, fila] = await Promise.all([
    contar(`/prospec_mensagens?autor=eq.disparo&erro=is.null&criado_em=gte.${enc(ontem)}&criado_em=lt.${enc(t.inicio)}`),
    contar(`/prospec_leads?respondeu_em=gte.${enc(ontem)}&respondeu_em=lt.${enc(t.inicio)}`),
    contar(`/prospec_leads?etapa=eq.dono&etapa_em=gte.${enc(ontem)}`),
    sb("GET", "/prospec_leads?precisa_voce=is.true&select=nome,motivo&order=ultima_msg_em.desc.nullslast&limit=6"),
    contar("/prospec_leads?etapa=eq.fila"),
  ]);
  const lista = (tarefas || []).map((x) => `• ${x.nome}${x.motivo ? " — " + x.motivo : ""}`).join("\n");
  await avisar(`☀️ *Bom dia! Resumo do ProspectIQ*\nOntem: ${env} enviados · ${resp} responderam · ${donos} contatos de dono\nNa fila: ${fila}\n${lista ? "\n*Para fazer:*\n" + lista : "\nNada pendente com você."}`);
}

async function proximoLead() {
  const agora = enc(agoraISO());
  const f = await sbUm(`/prospec_leads?etapa=eq.em_contato&respondeu_em=is.null&toques=gte.1&toques=lt.3&proximo_envio=lte.${agora}&order=proximo_envio.asc&limit=1&select=*`);
  if (f) return f;
  return sbUm(`/prospec_leads?etapa=eq.fila&telefone=not.is.null&order=criado_em.asc&limit=1&select=*`);
}

// devolve: "enviou" | "pulou" | "fora" (Evolution fora do ar)
async function dispara(lead, cfg) {
  const fresco = await sbUm(`/prospec_leads?id=eq.${lead.id}&select=*`);
  if (!fresco || fresco.respondeu_em || !["fila", "em_contato"].includes(fresco.etapa)) return "pulou";
  lead = fresco;
  const n = (lead.toques || 0) + 1;
  const modelo = cfg["toque" + n];
  if (!modelo) { // toque vazio: encerra a sequência
    await atualizaLead(lead, { toques: 3, proximo_envio: agoraISO() });
    return "pulou";
  }
  let numero = lead.numero_wa;
  if (!numero) {
    const chk = await evo("POST", `/chat/whatsappNumbers/${INST()}`, { numbers: ["55" + lead.telefone] });
    if (!chk.ok) { if (evoFora(chk)) return "fora"; await atualizaLead(lead, { erro_envio: erroEvo(chk) }); return "pulou"; }
    const it = Array.isArray(chk.data) ? chk.data[0] : null;
    if (!it || !it.exists) {
      await atualizaLead(lead, { etapa: "sem_whatsapp", erro_envio: null, proximo_envio: null });
      await registra(lead.id, "evento", "sistema", `O número ${fmtTel(lead.telefone)} não tem WhatsApp`);
      return "pulou";
    }
    numero = normTel(String(it.jid || it.number || "").split("@")[0]) || lead.telefone;
  }
  const texto = montaTexto(modelo, lead);
  const env = await enviaTexto(numero, texto);
  if (!env.ok) {
    if (evoFora(env)) return "fora";
    const erro = erroEvo(env);
    await registra(lead.id, "saida", "disparo", texto, { erro });
    const semWa = /exists|not.*whatsapp|jid/i.test(erro);
    await atualizaLead(lead, semWa ? { etapa: "sem_whatsapp", erro_envio: "Número sem WhatsApp", proximo_envio: null } : { erro_envio: erro, proximo_envio: emSeg(6 * 3600) });
    return "pulou";
  }
  await registra(lead.id, "saida", "disparo", texto, { wa_id: env.data && env.data.key && env.data.key.id });
  await atualizaLead(lead, {
    toques: n, etapa: "em_contato", numero_wa: numero, ultimo_envio: agoraISO(), erro_envio: null,
    proximo_envio: emSeg((cfg.dias_entre_toques || 1) * 86400), ultima_msg: texto.slice(0, 300), ultima_msg_em: agoraISO(),
  });
  // já deixa a base do n8n pronta para a resposta (não mexe se você pausou)
  await sb("POST", "/prospec_base_clientes?on_conflict=numero", [{ numero, Status: "ATIVO" }], "resolution=ignore-duplicates,return=minimal").catch(() => {});
  return "enviou";
}

async function tick() {
  if (rodando || faltando.length) return;
  rodando = true;
  try {
    const cfg = await config();
    if (!cfg) return;
    await varreSemResposta(cfg).catch((e) => console.error("[varredura]", e.message));
    await talvezResumo(cfg).catch((e) => console.error("[resumo]", e.message));
    if (!cfg.disparo_ligado) return;
    const t = agoraSP();
    const dias = String(cfg.dias_semana || "").split(",").map(Number);
    if (!dias.includes(t.dow) || t.hora < cfg.hora_inicio || t.hora >= cfg.hora_fim) return;
    if (cfg.proximo_disparo && new Date(cfg.proximo_disparo) > new Date()) return;
    const hoje = await contar(`/prospec_mensagens?autor=eq.disparo&erro=is.null&criado_em=gte.${enc(t.inicio)}`);
    if (hoje >= cfg.limite_dia) return;
    // trava: só quem conseguir mudar o proximo_disparo segue
    const espera = rand(cfg.intervalo_min || 60, cfg.intervalo_max || 180);
    if (!(await patchConta(`/prospec_config?id=eq.1&or=(proximo_disparo.is.null,proximo_disparo.lte.${enc(agoraISO())})`, { proximo_disparo: emSeg(espera) }))) return;
    const lead = await proximoLead();
    if (!lead) { await sb("PATCH", "/prospec_config?id=eq.1", { proximo_disparo: emSeg(60) }, "return=minimal"); return; }
    const r = await dispara(lead, cfg);
    if (r === "pulou") await sb("PATCH", "/prospec_config?id=eq.1", { proximo_disparo: emSeg(8) }, "return=minimal");
    if (r === "fora") {
      console.error("[disparo] Evolution fora do ar ou chave errada. Tento de novo em 10 min.");
      await sb("PATCH", "/prospec_config?id=eq.1", { proximo_disparo: emSeg(600) }, "return=minimal");
    }
    if (r === "enviou") console.log(`[disparo] toque ${lead.toques + 1} → ${lead.nome} · próximo em ${espera}s`);
  } catch (e) {
    console.error("[disparo]", e.message, e.detalhe ? JSON.stringify(e.detalhe) : "");
  } finally {
    rodando = false;
  }
}

const PORT = process.env.PORT || 3000;
const server = app.listen(PORT, "0.0.0.0", () => console.log(`ProspectIQ backend na porta ${PORT}`));
const relogio = setInterval(tick, 20000);
setTimeout(tick, 8000);
process.on("SIGTERM", () => { clearInterval(relogio); server.close(() => process.exit(0)); });
