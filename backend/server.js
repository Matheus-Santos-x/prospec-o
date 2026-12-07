// =====================================================================
// ProspectIQ · backend
// O ÚNICO que lê e grava o banco. A tela e o n8n falam com ele por HTTP.
// Faz também o disparo dos toques (20/dia, horário, espera aleatória). Quem ENVIA
// é um mini fluxo do n8n (webhook → Evolution): o backend não fala com a Evolution.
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
const GOOGLE_KEY = E.GOOGLE_KEY || "";
const FUSO = "America/Sao_Paulo";

const OBRIGATORIAS = ["PAINEL_SENHA", "PAINEL_SEGREDO", "N8N_KEY", "SUPABASE_URL", "SUPABASE_SERVICE_KEY"];
const faltando = OBRIGATORIAS.filter((k) => !E[k]);
if (faltando.length) console.warn("[config] faltando no .env:", faltando.join(", "));
if (SEGREDO && SEGREDO.length < 24) console.warn("[config] PAINEL_SEGREDO curto: use 32+ caracteres aleatórios");

const ETAPAS = {
  fila: "Na fila", em_contato: "Em contato", quente: "Quente", dono: "Contato do dono",
  reuniao: "Reunião", fechado: "Fechado", sem_interesse: "Sem interesse",
  sem_resposta: "Sem resposta", sem_whatsapp: "Sem WhatsApp",
};
// etapas em que o disparo automático para de vez
const PARADAS = ["dono", "reuniao", "fechado", "sem_interesse", "sem_resposta", "sem_whatsapp"];
const CAMPOS_LEAD = "id,nome,telefone,numero_wa,cidade,endereco,categoria,origem,campanha,etapa,etapa_em,toques,retomadas,liberado,proximo_envio,ultimo_envio,respondeu_em,ultima_msg,ultima_msg_em,dono_nome,dono_telefone,precisa_voce,motivo,proximo_passo,responsavel,observacao,resumo_ia,erro_envio,nota_google,avaliacoes,criado_em,atualizado_em";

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
  return s.replace(/[ \t]+/g, " ").replace(/ *\n */g, "\n").trim();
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
    e.status = 500; e.detalhe = data;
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
// ENVIO pelo n8n: POST no webhook salvo na tela "Webhook IA" com
// { numero: "55...", texto, delay } e o header x-n8n-key. O mini fluxo manda
// pela Evolution e devolve a resposta dela (Respond to Webhook).
// ---------------------------------------------------------------------
let urlCache = { em: 0, v: null };
async function urlEnvio() {
  if (Date.now() - urlCache.em < 30000) return urlCache.v;
  const c = await config();
  urlCache = { em: Date.now(), v: (c && c.webhook_envio) || null };
  return urlCache.v;
}
// devolve { ok, id, jid } ou { ok:false, fora, erro }. fora = problema de configuração/servidor (não é culpa do número)
async function enviaTexto(numero, texto) {
  const url = await urlEnvio();
  if (!url) return { ok: false, fora: true, erro: "Webhook de envio não configurado (tela Webhook IA)" };
  try {
    const r = await fetchFn(url, {
      method: "POST", headers: { "Content-Type": "application/json", "x-n8n-key": N8N_KEY },
      body: JSON.stringify({ numero: "55" + numero, texto, delay: rand(1200, 2600) }),
      signal: AbortSignal.timeout ? AbortSignal.timeout(60000) : undefined,
    });
    const t = await r.text();
    let d = null;
    try { d = t ? JSON.parse(t) : null; } catch { d = t; }
    if (Array.isArray(d)) d = d[0];
    if (d && d.data && d.data.key) d = d.data; // o node da Evolution no n8n devolve { success, data: { key } }
    if (!r.ok) return { ok: false, fora: true, erro: `n8n respondeu ${r.status}${r.status === 404 ? ": o workflow de envio está desativado ou a URL está errada" : r.status === 403 || r.status === 401 ? ": a credencial x-n8n-key do webhook não bate com a N8N_KEY" : ""}` };
    if (d && d.key && d.key.id) return { ok: true, id: d.key.id, jid: d.key.remoteJid || null };
    const e = d && (d.error || d.message || d.response) ;
    const erro = String((e && (typeof e === "string" ? e : [e.message, e.description].filter(Boolean).join(" · ") || JSON.stringify(e))) || (typeof d === "string" ? d : JSON.stringify(d)) || "sem resposta").slice(0, 300);
    if (/workflow (was|got) started/i.test(erro)) return { ok: false, fora: true, erro: "No webhook do n8n, o Respond tem que ser \"Using Respond to Webhook Node\"" };
    const fora = !/exists|not.*whatsapp|n[aã]o.*whatsapp/i.test(erro) && /unauthori|forbidden|ECONN|ENOTFOUND|timeout|socket|closed|instance|inst[aâ]ncia|5\d\d/i.test(erro);
    return { ok: false, fora, erro };
  } catch (e) {
    return { ok: false, fora: true, erro: e.message };
  }
}
// AVISO_NUMERO aceita mais de um, separados por vírgula: 14999990000,14988880000
const numerosAviso = () => String(E.AVISO_NUMERO || "").split(/[,;]/).map(normTel).filter(Boolean);
async function avisar(texto) {
  for (const n of numerosAviso()) {
    const r = await enviaTexto(n, texto);
    if (!r.ok) console.error("[aviso]", fmtTel(n), r.erro);
  }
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
  const [cfg, etapas, tarefas, enviadosHoje, respostasHoje, donosHoje] = await Promise.all([
    config(),
    Promise.all(Object.keys(ETAPAS).map((k) => contar(`/prospec_leads?etapa=eq.${k}`))),
    sb("GET", `/prospec_leads?or=(precisa_voce.is.true,etapa.eq.dono)&select=${CAMPOS_LEAD}&order=ultima_msg_em.desc.nullslast&limit=40`),
    contar(`/prospec_mensagens?autor=eq.disparo&erro=is.null&criado_em=gte.${enc(t.inicio)}`),
    contar(`/prospec_leads?respondeu_em=gte.${enc(t.inicio)}`),
    contar(`/prospec_leads?etapa=eq.dono&etapa_em=gte.${enc(t.inicio)}`),
  ]);
  const whats = { configurado: !!(cfg && cfg.webhook_envio) };
  const porEtapa = Object.fromEntries(Object.keys(ETAPAS).map((k, i) => [k, etapas[i]]));
  const [followups, liberados, retornosHoje, vencidos] = await Promise.all([
    contar(`/prospec_leads?etapa=in.(em_contato,quente)&proximo_envio=not.is.null`),
    contar("/prospec_leads?etapa=eq.fila&liberado=is.true"),
    contar(`/prospec_mensagens?autor=eq.disparo&erro=is.null&or=(toque.gt.1,toque.eq.0)&criado_em=gte.${enc(t.inicio)}`),
    contar(`/prospec_leads?etapa=in.(em_contato,quente)&proximo_envio=lte.${enc(agoraISO())}`),
  ]);
  const disparo = { fila: porEtapa.fila || 0, enviando: liberados, proximo: cfg && cfg.proximo_disparo };
  res.json({ hoje: { enviados: enviadosHoje, respostas: respostasHoje, donos: donosHoje, retornos: retornosHoje }, porEtapa, tarefas, config: cfg, whats, followups, vencidos, disparo, agora: t });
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
  const vistos = new Set(), candidatos = [], invalidos = [];
  let dupArquivo = 0;
  for (const it of itens) {
    const l = leadDeEntrada(it || {}, origem, req.body.campanha);
    if (!l.telefone) { invalidos.push(`${l.nome}: telefone inválido (${it && it.telefone ? it.telefone : "vazio"})`); continue; }
    if (vistos.has(l.chave)) { dupArquivo++; continue; }
    vistos.add(l.chave); candidatos.push({ l, it });
  }
  // quem já está no funil não entra de novo
  const ja = new Set();
  for (let i = 0; i < candidatos.length; i += 150) {
    const ch = candidatos.slice(i, i + 150).map((c) => c.l.chave).join(",");
    ((await sb("GET", `/prospec_leads?chave=in.(${ch})&select=chave`)) || []).forEach((x) => ja.add(x.chave));
  }
  const novos = candidatos.filter((c) => !ja.has(c.l.chave));
  // lista para disparo (CSV/Google): só cabe o limite por disparo; o resto volta num CSV
  let cabem = novos.length, naFila = 0, limite = null;
  if (["planilha", "google"].includes(origem)) {
    const cfg = await config();
    limite = cfg.limite_disparo || 15;
    naFila = await contar("/prospec_leads?etapa=eq.fila");
    cabem = Math.max(0, limite - naFila);
  }
  const entram = novos.slice(0, cabem), sobra = novos.slice(cabem).map((c) => c.it);
  let inseridos = 0;
  for (let i = 0; i < entram.length; i += 500) {
    const base = Date.now();
    const r = await sb("POST", "/prospec_leads?on_conflict=chave&select=id", entram.slice(i, i + 500).map((c, k) => ({ ...c.l, criado_em: new Date(base + i + k).toISOString() })), "resolution=ignore-duplicates,return=representation"); // mantém a ordem do CSV
    inseridos += (r || []).length;
  }
  res.json({ inseridos, repetidos: ja.size + dupArquivo, invalidos, sobra, limite, naFila });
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
  if (patch.etapa === "fila" && lead.etapa !== "fila") Object.assign(patch, { toques: 0, retomadas: 0, respondeu_em: null, proximo_envio: null, erro_envio: null, liberado: false });
  if (PARADAS.includes(patch.etapa)) patch.proximo_envio = null;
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
  int("limite_dia", 0, 300); int("hora_inicio", 0, 23); int("hora_fim", 1, 24); int("intervalo_min", 20, 3600); int("intervalo_max", 20, 7200); int("max_semanais", 0, 104); int("limite_disparo", 1, 100); int("min_inicio", 0, 59); int("min_fim", 0, 59); int("retomada_dias", 1, 30);
  ["toque1", "toque2", "toque3", "toque4", "toque5", "toque_semanal", "toque_retomada"].forEach((k) => { if (k in b) p[k] = txt(b[k], 1500); });
  if ("cadencia" in b) {
    const c = String(b.cadencia).split(",").map((x) => Math.round(Number(x)));
    if (c.length !== 4 || c.some((x) => !(x >= 1 && x <= 60))) return res.status(400).json({ erro: "Os intervalos entre os toques têm que ser de 1 a 60 dias" });
    p.cadencia = c.join(",");
  }
  if ("webhook_envio" in b) {
    const u = String(b.webhook_envio || "").trim();
    if (u && !/^https?:\/\/\S+$/i.test(u)) return res.status(400).json({ erro: "Cole a URL completa do webhook (https://...)" });
    p.webhook_envio = u || null; urlCache.em = 0;
  }
  if ("dias_semana" in b) p.dias_semana = String(b.dias_semana).split(",").map((x) => x.trim()).filter((x) => /^[0-6]$/.test(x)).join(",");
  const atual = await config();
  const f = { ...atual, ...p };
  if (f.intervalo_max < f.intervalo_min) p.intervalo_max = f.intervalo_min;
  if (f.hora_fim * 60 + (f.min_fim || 0) <= f.hora_inicio * 60 + (f.min_inicio || 0)) return res.status(400).json({ erro: "O horário de fim tem que ser depois do início" });
  if (p.disparo_ligado && !f.toque1) return res.status(400).json({ erro: "Escreva o 1º toque antes de ligar o disparo" });
  const r = await sb("PATCH", "/prospec_config?id=eq.1", p, "return=representation");
  if (p.disparo_ligado === true && !atual.disparo_ligado) setTimeout(tick, 1500);
  res.json(r[0]);
}));

// ---------- Webhook IA (envio pelo n8n) ----------
app.post("/api/envio/teste", painel, rota(async (req, res) => {
  const ns = numerosAviso();
  if (!ns.length) return res.status(400).json({ erro: "Coloque AVISO_NUMERO no .env para testar" });
  urlCache.em = 0;
  for (const n of ns) {
    const r = await enviaTexto(n, "✅ Teste do ProspectIQ: o envio pelo n8n está funcionando.");
    if (!r.ok) return res.status(400).json({ erro: `${fmtTel(n)}: ${r.erro}` });
  }
  res.json({ ok: true, para: ns.map(fmtTel).join(" e ") });
}));

// ---------- Disparo manual da 1ª mensagem: você inicia, o backend manda um a um ----------
app.post("/api/disparo/iniciar", painel, rota(async (req, res) => {
  const cfg = await config();
  if (!cfg.webhook_envio) return res.status(400).json({ erro: "Cole o webhook de envio na tela Webhook IA primeiro" });
  const n = await patchConta("/prospec_leads?etapa=eq.fila&liberado=is.false&telefone=not.is.null", { liberado: true });
  if (!n) return res.status(400).json({ erro: "A fila está vazia. Suba um CSV primeiro." });
  await sb("PATCH", "/prospec_config?id=eq.1", { proximo_disparo: null }, "return=minimal");
  setTimeout(tick, 1000);
  res.json({ ok: true, liberados: n });
}));
app.post("/api/disparo/parar", painel, rota(async (req, res) => {
  const n = await patchConta("/prospec_leads?etapa=eq.fila&liberado=is.true", { liberado: false });
  res.json({ ok: true, parados: n });
}));

// "Limpar fila": apaga quem ainda não recebeu nenhuma mensagem (quem já foi contatado nunca é apagado aqui)
app.post("/api/disparo/limpar", painel, rota(async (req, res) => {
  const { headers } = await sbRaw("DELETE", "/prospec_leads?etapa=eq.fila&toques=eq.0", undefined, "return=minimal, count=exact");
  res.json({ ok: true, apagados: Number(String(headers.get("content-range") || "").split("/")[1]) || 0 });
}));

// ---------- Botão "Disparar agora": manda na hora, sem esperar horário nem intervalo ----------
app.post("/api/disparar", painel, rota(async (req, res) => {
  const cfg = await config();
  if (!cfg.webhook_envio) return res.status(400).json({ erro: "Cole o webhook de envio na tela Webhook IA primeiro" });
  let lead = req.body && req.body.lead_id ? await sbUm(`/prospec_leads?id=eq.${enc(req.body.lead_id)}&select=*`) : await proximoLead();
  if (!lead && !(req.body && req.body.lead_id)) lead = await sbUm("/prospec_leads?etapa=in.(fila,em_contato,quente)&telefone=not.is.null&order=proximo_envio.asc.nullsfirst&limit=1&select=*");
  if (!lead) return res.status(400).json({ erro: "Não tem nenhum restaurante na fila" });
  if (!["fila", "em_contato", "quente"].includes(lead.etapa)) return res.status(400).json({ erro: `${lead.nome} está em "${ETAPAS[lead.etapa]}". Mude para Na fila ou Em contato para enviar.` });
  ultimoErro = "";
  const r = await dispara(lead, cfg, true);
  if (r === "fora") return res.status(400).json({ erro: `O envio falhou: ${ultimoErro}` });
  const depois = await sbUm(`/prospec_leads?id=eq.${lead.id}&select=nome,etapa,erro_envio`);
  if (r !== "enviou") return res.status(400).json({ erro: `${lead.nome}: ${depois && depois.erro_envio ? depois.erro_envio : "não enviou (" + ETAPAS[depois ? depois.etapa : lead.etapa] + ")"}` });
  res.json({ ok: true, nome: lead.nome });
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
  if (!r.ok) return res.status(400).json({ erro: (d.error && d.error.message) || "Erro no Google" });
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
// ---------------------------------------------------------------------
// TRAVA ANTI-ROBÔ: quando do outro lado também tem um robô, as duas IAs ficam
// se respondendo sem parar e o número toma bloqueio. Aqui a gente percebe e para.
//   ignora   → menu ou saudação automática ("digite 1", "seja bem-vindo"): não responde, segue ativa
//   bloqueia → mandou a mesma mensagem de novo, ou a IA já respondeu 8x em 5 min: pausa a IA e te avisa
// ---------------------------------------------------------------------
const ROBO_MENU = /\b(digite|escolha uma opcao|selecione uma opcao|mensagem automatica|resposta automatica|atendimento automatico|obrigad[oa] por entrar em contato|agradecemos (o|seu) contato|em breve retornaremos|retornaremos em breve|seja bem vindo|bem vindo a|bem vindo ao)\b/;
const roboNorm = (t) => String(t || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z\s]/g, " ").replace(/\s+/g, " ").trim();
const roboFrases = (t) => String(t || "").split(/\n+/).map(roboNorm).filter((l) => l.length >= 15);
async function travaRobo(lead, texto) {
  const desde = new Date(Date.now() - 6 * 3600e3).toISOString();
  const hist = (await sb("GET", `/prospec_mensagens?lead_id=eq.${lead.id}&criado_em=gte.${enc(desde)}&select=direcao,autor,texto,criado_em&order=criado_em.desc&limit=30`)) || [];
  // 1) repetida: alguma frase (15+ letras) desta mensagem já veio nas últimas 3 mensagens dele
  const antes = new Set(hist.filter((m) => m.direcao === "entrada").slice(0, 3).flatMap((m) => roboFrases(m.texto)));
  if (roboFrases(texto).some((f) => antes.has(f))) return { acao: "bloqueia", motivo: "mandou a mesma mensagem de novo" };
  // 2) ritmo: a IA já respondeu 8 vezes nos últimos 5 minutos (conversa de gente não chega nisso)
  const cinco = Date.now() - 5 * 60000;
  if (hist.filter((m) => m.direcao === "saida" && m.autor === "ia" && Date.parse(m.criado_em) >= cinco).length >= 8) return { acao: "bloqueia", motivo: "a IA já respondeu 8 vezes em 5 minutos" };
  // 3) cara de menu ou saudação automática
  if (ROBO_MENU.test(roboNorm(texto)) || /[0-9]\uFE0F?\u20E3/.test(texto)) return { acao: "ignora", motivo: "mensagem automática" };
  return { acao: "responde" };
}

app.post("/api/n8n/contexto", n8n, rota(async (req, res) => {
  const numero = normTel(req.body.numero);
  const texto = txt(req.body.texto, 4000) || "";
  const nomeWa = txt(req.body.nome, 80);
  if (!numero) return res.json({ responder: false, motivo: "número inválido", contexto: "" });
  if (numerosAviso().some((a) => chaveTel(a) === chaveTel(numero))) {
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
  if (["fila", "sem_resposta", "sem_whatsapp", "em_contato"].includes(lead.etapa)) patch.etapa = "em_contato";
  const base = await sbUm(`/prospec_base_clientes?numero=eq.${numero}&select=Status`);
  const pausada = !!(base && base.Status === "DESATIVO");
  const trava = cfg && cfg.ia_ligada && !pausada && texto ? await travaRobo(lead, texto) : { acao: "responde" };
  const responder = !!(cfg && cfg.ia_ligada) && !pausada && trava.acao === "responde";
  // respondeu: para os toques. Se a conversa morrer (ex.: "vou passar pro dono" e some), a retomada volta a chamar
  patch.retomadas = 0;
  patch.proximo_envio = (responder || trava.acao === "ignora") && ["em_contato", "quente"].includes(patch.etapa || lead.etapa) ? emSeg(diasRetomada(cfg) * 86400) : null;
  if (trava.acao === "bloqueia") {
    await statusIA(numero, "DESATIVO"); // mesma pausa do "humano assume": a IA para de responder esse número
    Object.assign(patch, { precisa_voce: true, motivo: `Possível robô do outro lado (${trava.motivo}). IA pausada: assuma ou reative` });
  } else if (!responder && trava.acao !== "ignora" && !lead.precisa_voce) Object.assign(patch, { precisa_voce: true, motivo: pausada ? "Respondeu (IA pausada nesta conversa)" : "Respondeu e a IA está desligada" });
  lead = await atualizaLead(lead, patch);
  if (texto) await registra(lead.id, "entrada", "cliente", texto);
  if (trava.acao === "bloqueia") {
    await registra(lead.id, "evento", "sistema", `🤖 Trava anti-robô: ${trava.motivo}. IA pausada nesta conversa`);
    avisar(`🤖 *Possível robô do outro lado:* ${lead.nome}\n${trava.motivo}. A IA parou de responder esse número.\nhttps://wa.me/55${lead.numero_wa || lead.telefone}`).catch(() => {});
  }

  const enviados = ((await sb("GET", `/prospec_mensagens?lead_id=eq.${lead.id}&autor=eq.disparo&erro=is.null&select=texto,criado_em&order=criado_em.desc&limit=4`)) || []).reverse();
  const data = (d) => new Date(d).toLocaleString("pt-BR", { timeZone: FUSO, weekday: "long", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  const nossas = await contar(`/prospec_mensagens?lead_id=eq.${lead.id}&direcao=eq.saida`);
  const avs = numerosAviso(), telLigacao = avs.length ? avs[Math.floor(Math.random() * avs.length)] : null;
  const linhas = [
    `Restaurante: ${lead.nome}${lead.cidade ? " · " + lead.cidade : ""}${lead.categoria ? " (" + lead.categoria + ")" : ""}`,
    lead.campanha ? `Campanha: ${lead.campanha}` : null,
    `Etapa no funil: ${ETAPAS[lead.etapa] || lead.etapa}`,
    lead.dono_nome || lead.dono_telefone ? `Dono já informado: ${lead.dono_nome || "sem nome"} ${fmtTel(lead.dono_telefone || "")}`.trim() : "Dono: ainda não sabemos quem é",
    lead.resumo_ia ? `O que já sabemos: ${lead.resumo_ia}` : null,
    lead.observacao ? `Anotação do Matheus: ${lead.observacao}` : null,
    enviados.length
      ? "QUEM COMEÇOU: nós. Últimas mensagens automáticas que enviamos para esse número:\n" + enviados.map((m, i) => `${i + 1}) ${data(m.criado_em)}: "${m.texto}"`).join("\n")
      : nossas > 0 ? "QUEM COMEÇOU: a pessoa chamou primeiro, e a conversa já está em andamento (veja o histórico)."
      : "QUEM COMEÇOU: a pessoa. ATENÇÃO: nós NUNCA mandamos mensagem para esse número. Se ela responder como se tivesse recebido algo nosso (ex.: \"vou passar pro responsável\"), estranhe com educação: diga que acha que não mandou mensagem antes e pergunte com quem fala e de qual estabelecimento.",
    telLigacao ? `Telefone para ligação com o nosso time (passe só se pedirem para ligar ou falar por telefone): ${fmtTel(telLigacao)}` : null,
    E.AGENDA_LINK ? `Link para marcar a reunião de 15 minutos (mande quando a pessoa topar a avaliação): ${E.AGENDA_LINK}` : null,
    `Agora: ${data(new Date())}`,
  ].filter(Boolean);
  res.json({ responder, robo: trava.acao, lead_id: lead.id, etapa: lead.etapa, nome: lead.nome, contexto: linhas.join("\n") });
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
  if (autor === "ia" && ["em_contato", "quente"].includes(lead.etapa)) { const c = await config(); patch.proximo_envio = emSeg(diasRetomada(c) * 86400); } // conversa viva: empurra a retomada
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
  if (PARADAS.includes(patch.etapa)) patch.proximo_envio = null;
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
let rodando = false;
const diasRetomada = (cfg) => (cfg && cfg.retomada_dias) || 2;
// dias de espera depois do 1º, 2º, 3º e 4º toque. Depois do 5º: semanal
const cadencia = (cfg) => { const c = String((cfg && cfg.cadencia) || "1,2,3,7").split(",").map(Number).filter((x) => x > 0); return c.length === 4 ? c : [1, 2, 3, 7]; };

async function talvezResumo(cfg) {
  const t = agoraSP();
  if (!cfg.resumo_diario || !numerosAviso().length || t.hora !== 8 || cfg.ultimo_resumo === t.data) return;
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

// 1ª mensagem: só quem você liberou no "Iniciar disparo" (a qualquer hora)
const proximoNovo = () => sbUm(`/prospec_leads?etapa=eq.fila&liberado=is.true&telefone=not.is.null&or=(proximo_envio.is.null,proximo_envio.lte.${enc(agoraISO())})&order=criado_em.asc,id.asc&limit=1&select=*`);
// retornos (2º toque em diante, semanal, retomada): automáticos
const proximoRetorno = () => sbUm(`/prospec_leads?etapa=in.(em_contato,quente)&telefone=not.is.null&proximo_envio=lte.${enc(agoraISO())}&order=proximo_envio.asc&limit=1&select=*`);
async function proximoLead() { return (await proximoNovo()) || (await proximoRetorno()); }

// devolve: "enviou" | "pulou" | "fora" (Evolution fora do ar)
let ultimoErro = "";
async function dispara(lead, cfg, forcar) {
  const fresco = await sbUm(`/prospec_leads?id=eq.${lead.id}&select=*`);
  if (!fresco || !["fila", "em_contato", "quente"].includes(fresco.etapa)) return "pulou";
  if (!forcar && fresco.etapa === "fila" && !fresco.liberado) return "pulou"; // 1ª mensagem só com o seu clique
  if (!forcar && fresco.proximo_envio && new Date(fresco.proximo_envio) > new Date()) return "pulou"; // respondeu enquanto isso
  lead = fresco;
  const lim = cfg.max_semanais > 0 ? cfg.max_semanais : Infinity; // 0 = sem limite
  const retomada = !!lead.respondeu_em; // já conversou e sumiu
  let n, modelo, proxDias;
  if (retomada) {
    n = (lead.retomadas || 0) + 1;
    modelo = n <= lim ? cfg.toque_retomada : null;
    proxDias = 7;
  } else {
    n = (lead.toques || 0) + 1;
    modelo = n <= 5 ? cfg["toque" + n] || cfg.toque_semanal : n - 5 <= lim ? cfg.toque_semanal : null;
    proxDias = n <= 4 ? cadencia(cfg)[n - 1] : 7;
  }
  if (!modelo) { // acabou a sequência sem resposta
    await atualizaLead(lead, { etapa: "sem_resposta", proximo_envio: null });
    await registra(lead.id, "evento", "sistema", retomada ? "Parou de responder: foi para Sem resposta" : "Sem resposta depois de todos os toques");
    return "pulou";
  }
  const numero = lead.numero_wa || lead.telefone;
  // uma linha com --- no texto do toque = manda o que vem depois como outra mensagem (2 balões)
  const partes = montaTexto(modelo, lead).split(/\n\s*-{3,}\s*(?:\n|$)/).map((x) => x.trim()).filter(Boolean)
    .map((x) => x.charAt(0).toUpperCase() + x.slice(1)); // "bom dia!" → "Bom dia!"
  const texto = partes.join("\n\n");
  const env = await enviaTexto(numero, partes[0]);
  if (!env.ok) {
    if (env.fora) { ultimoErro = env.erro; console.error("[disparo]", env.erro); return "fora"; }
    await registra(lead.id, "saida", "disparo", texto, { erro: env.erro });
    // número sem WhatsApp, ou 2ª falha seguida no mesmo número → Sem WhatsApp
    const semWa = /exists|not.*whatsapp|n[aã]o.*whatsapp|jid/i.test(env.erro) || !!lead.erro_envio;
    await atualizaLead(lead, semWa ? { etapa: "sem_whatsapp", erro_envio: env.erro, proximo_envio: null } : { erro_envio: env.erro, proximo_envio: emSeg(6 * 3600) });
    if (semWa) await registra(lead.id, "evento", "sistema", `O número ${fmtTel(numero)} não recebeu: parece não ter WhatsApp`);
    return "pulou";
  }
  const numWa = normTel(String(env.jid || "").split("@")[0]) || numero; // o WhatsApp diz o número certo (com ou sem o 9)
  for (const parte of partes.slice(1)) { // os próximos balões, com uma pausa de pessoa digitando
    await new Promise((ok) => setTimeout(ok, rand(4000, 8000)));
    const e2 = await enviaTexto(numWa, parte);
    if (!e2.ok) console.error("[disparo] 2º balão não foi:", e2.erro);
  }
  await registra(lead.id, "saida", "disparo", texto, { wa_id: env.id, toque: retomada ? 0 : n });
  await atualizaLead(lead, {
    ...(retomada ? { retomadas: n } : { toques: n }), etapa: lead.etapa === "fila" ? "em_contato" : lead.etapa,
    numero_wa: numWa, ultimo_envio: agoraISO(), erro_envio: null, liberado: false,
    proximo_envio: emSeg(proxDias * 86400), ultima_msg: texto.slice(0, 300), ultima_msg_em: agoraISO(),
  });
  // já deixa a base do n8n pronta para a resposta (não mexe se você pausou)
  await sb("POST", "/prospec_base_clientes?on_conflict=numero", [{ numero: numWa, Status: "ATIVO" }], "resolution=ignore-duplicates,return=minimal").catch(() => {});
  return "enviou";
}

async function tick() {
  if (rodando || faltando.length) return;
  rodando = true;
  try {
    const cfg = await config();
    if (!cfg) return;
    await talvezResumo(cfg).catch((e) => console.error("[resumo]", e.message));
    if (!cfg.webhook_envio) return;
    if (cfg.proximo_disparo && new Date(cfg.proximo_disparo) > new Date()) return;
    // 1) você iniciou um disparo: manda a 1ª mensagem, um por vez, a qualquer hora
    let lead = await proximoNovo();
    // 2) sem disparo rodando: retornos automáticos, só no horário e até o teto do dia
    if (!lead && cfg.disparo_ligado) {
      const t = agoraSP();
      const dias = String(cfg.dias_semana || "").split(",").map(Number);
      const agoraMin = t.hora * 60 + t.minuto, iniMin = cfg.hora_inicio * 60 + (cfg.min_inicio || 0), fimMin = cfg.hora_fim * 60 + (cfg.min_fim || 0);
      if (dias.includes(t.dow) && agoraMin >= iniMin && agoraMin < fimMin) {
        const feitos = await contar(`/prospec_mensagens?autor=eq.disparo&erro=is.null&or=(toque.gt.1,toque.eq.0)&criado_em=gte.${enc(t.inicio)}`);
        if (feitos < cfg.limite_dia) lead = await proximoRetorno();
      }
    }
    if (!lead) return;
    // trava: só quem conseguir mudar o proximo_disparo segue (várias réplicas)
    const espera = rand(cfg.intervalo_min || 60, cfg.intervalo_max || 180);
    if (!(await patchConta(`/prospec_config?id=eq.1&or=(proximo_disparo.is.null,proximo_disparo.lte.${enc(agoraISO())})`, { proximo_disparo: emSeg(espera) }))) return;
    const r = await dispara(lead, cfg);
    if (r === "pulou") await sb("PATCH", "/prospec_config?id=eq.1", { proximo_disparo: emSeg(5) }, "return=minimal");
    if (r === "fora") {
      console.error("[disparo] envio pelo n8n falhou (webhook/Evolution). Tento de novo em 10 min.");
      await sb("PATCH", "/prospec_config?id=eq.1", { proximo_disparo: emSeg(600) }, "return=minimal");
    }
    if (r === "enviou") console.log(`[disparo] ${lead.etapa === "fila" ? "1ª mensagem" : lead.respondeu_em ? "retomada" : "toque " + ((lead.toques || 0) + 1)} → ${lead.nome} · próximo em ${espera}s`);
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
