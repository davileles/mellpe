'use strict';
/*
 * Proxy do Dashboard Mellpe Alimentos.
 * Node 20+, sem dependências (http, crypto, zlib e fetch nativos).
 *
 * - Login por código enviado por e-mail (Resend) para os e-mails de ALLOWED_EMAILS.
 * - Leitura e gravação dos dados (vendas/compras) num repositório PRIVADO do GitHub
 *   (GITHUB_REPO_DADOS) via Contents API. Um arquivo por mês: <tipo>/AAAA-MM.json
 *   no formato {cols, rows}. meta.json guarda o período coberto e quem atualizou.
 *
 * Nunca registrar em log tokens, códigos ou dados.
 */

const http = require('http');
const crypto = require('crypto');
const zlib = require('zlib');

// ---------------------------------------------------------------------------
// Configuração (variáveis de ambiente)
// ---------------------------------------------------------------------------
const PORT = Number(process.env.PORT) || 3000;
const RESEND_API_KEY = process.env.RESEND_API_KEY || '';
const EMAIL_FROM = process.env.EMAIL_FROM || '';
const SESSION_SECRET = process.env.SESSION_SECRET || '';
const GITHUB_TOKEN = process.env.GITHUB_TOKEN || '';
const GITHUB_REPO_DADOS = process.env.GITHUB_REPO_DADOS || '';
const GITHUB_API = 'https://api.github.com';
const RESEND_API = 'https://api.resend.com/emails';

const lista = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
const ALLOWED_EMAILS = new Set(lista(process.env.ALLOWED_EMAILS).map((e) => e.toLowerCase()));
const ALLOWED_ORIGINS = new Set(lista(process.env.ALLOWED_ORIGINS));

if (!SESSION_SECRET) {
  console.error('[mellpe] SESSION_SECRET não definido: o servidor não sobe sem ele.');
  process.exit(1);
}

const LIMITE_CORPO = 25 * 1024 * 1024; // 25 MB
const VALIDADE_CODIGO_MS = 10 * 60 * 1000; // 10 min
const INTERVALO_ENVIO_MS = 60 * 1000; // 1 envio por e-mail a cada 60 s
const MAX_TENTATIVAS = 5;
const VALIDADE_TOKEN_MS = 30 * 24 * 60 * 60 * 1000; // 30 dias

const COLUNAS = {
  vendas: ['d', 'ped', 'prod', 'un', 'qt', 'pu', 'sub', 'desc', 'tot', 'cli', 'forn', 'cid', 'ent'],
  compras: ['d', 'orc', 'nf', 'forn', 'origem', 'tot', 'vol'],
};
const RE_DATA = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

// ---------------------------------------------------------------------------
// Utilidades HTTP
// ---------------------------------------------------------------------------
function cabecalhosCors(req) {
  const origem = req.headers.origin;
  const h = { Vary: 'Origin' };
  if (origem && ALLOWED_ORIGINS.has(origem)) {
    h['Access-Control-Allow-Origin'] = origem;
    h['Access-Control-Allow-Methods'] = 'GET, POST, PUT, OPTIONS';
    h['Access-Control-Allow-Headers'] = 'Authorization, Content-Type';
    h['Access-Control-Max-Age'] = '600';
  }
  return h;
}

function responder(req, res, status, obj, extra) {
  const corpo = Buffer.from(JSON.stringify(obj));
  enviarBuffer(req, res, status, corpo, null, extra);
}

// Envia JSON já serializado; usa gzip quando o cliente aceita.
function enviarBuffer(req, res, status, corpo, corpoGzip, extra) {
  const h = Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, cabecalhosCors(req), extra || {});
  const aceita = String(req.headers['accept-encoding'] || '');
  if (/\bgzip\b/.test(aceita) && corpo.length > 1024) {
    const gz = corpoGzip || zlib.gzipSync(corpo);
    h['Content-Encoding'] = 'gzip';
    h['Vary'] = 'Origin, Accept-Encoding';
    res.writeHead(status, h);
    res.end(gz);
    return;
  }
  res.writeHead(status, h);
  res.end(corpo);
}

function lerCorpo(req) {
  return new Promise((resolve, reject) => {
    const partes = [];
    let total = 0;
    let estourou = false;
    req.on('data', (c) => {
      if (estourou) return;
      total += c.length;
      if (total > LIMITE_CORPO) {
        estourou = true;
        const e = new Error('Corpo maior que 25 MB.');
        e.status = 413;
        reject(e);
        return;
      }
      partes.push(c);
    });
    req.on('end', () => {
      if (estourou) return;
      const txt = Buffer.concat(partes).toString('utf8');
      if (!txt) return resolve({});
      try {
        resolve(JSON.parse(txt));
      } catch (_) {
        const e = new Error('JSON inválido.');
        e.status = 400;
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function erro(status, mensagem) {
  const e = new Error(mensagem);
  e.status = status;
  return e;
}

// ---------------------------------------------------------------------------
// Autenticação: códigos por e-mail e token assinado
// ---------------------------------------------------------------------------
const codigos = new Map(); // email -> {codigo, expira, tentativas}
const ultimoEnvio = new Map(); // email -> timestamp

function normalizarEmail(v) {
  return String(v || '').trim().toLowerCase();
}

// Limpeza periódica da memória.
setInterval(() => {
  const agora = Date.now();
  for (const [e, c] of codigos) if (c.expira < agora) codigos.delete(e);
  for (const [e, t] of ultimoEnvio) if (agora - t > INTERVALO_ENVIO_MS) ultimoEnvio.delete(e);
}, 60 * 1000).unref();

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function assinar(texto) {
  return b64url(crypto.createHmac('sha256', SESSION_SECRET).update(texto).digest());
}

function criarToken(email) {
  const exp = Date.now() + VALIDADE_TOKEN_MS;
  const payload = b64url(JSON.stringify({ e: email, exp }));
  return { token: payload + '.' + assinar(payload), exp };
}

function iguais(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function validarToken(req) {
  const m = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || ''));
  if (!m) return null;
  const partes = m[1].trim().split('.');
  if (partes.length !== 2) return null;
  const [payload, assinatura] = partes;
  if (!iguais(assinatura, assinar(payload))) return null;
  let dados;
  try {
    dados = JSON.parse(Buffer.from(payload.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
  } catch (_) {
    return null;
  }
  if (!dados || typeof dados.e !== 'string' || typeof dados.exp !== 'number') return null;
  if (dados.exp < Date.now()) return null;
  if (!ALLOWED_EMAILS.has(dados.e)) return null; // e-mail removido da lista perde o acesso
  return dados.e;
}

async function enviarEmailCodigo(email, codigo) {
  const html =
    '<div style="font-family:Arial,Helvetica,sans-serif;color:#1E2A1F;max-width:420px">' +
    '<p style="font-size:15px">Seu código de acesso ao painel da <b>Mellpe Alimentos</b>:</p>' +
    '<p style="font-size:32px;letter-spacing:6px;font-weight:bold;color:#2F6B3A;margin:16px 0">' + codigo + '</p>' +
    '<p style="font-size:13px;color:#5F6B5C">Ele vale por 10 minutos. Se você não pediu, ignore este e-mail.</p></div>';
  const r = await fetch(RESEND_API, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + RESEND_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: EMAIL_FROM,
      to: [email],
      subject: 'Código de acesso — Painel Mellpe: ' + codigo,
      html,
      text: 'Seu código de acesso ao painel da Mellpe Alimentos: ' + codigo + ' (vale por 10 minutos).',
    }),
  });
  if (!r.ok) console.error('[mellpe] Falha ao enviar e-mail pelo Resend: HTTP ' + r.status);
}

async function rotaEnviarCodigo(req, res) {
  const corpo = await lerCorpo(req);
  const email = normalizarEmail(corpo.email);
  // Resposta sempre igual: não revela se o e-mail é permitido.
  if (email && ALLOWED_EMAILS.has(email)) {
    const agora = Date.now();
    const ultimo = ultimoEnvio.get(email) || 0;
    if (agora - ultimo >= INTERVALO_ENVIO_MS) {
      ultimoEnvio.set(email, agora);
      const codigo = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
      codigos.set(email, { codigo, expira: agora + VALIDADE_CODIGO_MS, tentativas: 0 });
      try {
        await enviarEmailCodigo(email, codigo);
      } catch (_) {
        console.error('[mellpe] Erro de rede ao enviar e-mail.');
      }
    }
  }
  responder(req, res, 200, { ok: true });
}

async function rotaVerificarCodigo(req, res) {
  const corpo = await lerCorpo(req);
  const email = normalizarEmail(corpo.email);
  const codigo = String(corpo.codigo || '').replace(/\D/g, '');
  const reg = codigos.get(email);
  if (!reg || reg.expira < Date.now()) {
    codigos.delete(email);
    return responder(req, res, 401, { erro: 'Código inválido ou expirado. Peça um novo código.' });
  }
  reg.tentativas += 1;
  const ok = codigo.length === 6 && iguais(codigo, reg.codigo);
  if (!ok) {
    if (reg.tentativas >= MAX_TENTATIVAS) {
      codigos.delete(email);
      return responder(req, res, 401, { erro: 'Muitas tentativas. Peça um novo código.' });
    }
    return responder(req, res, 401, { erro: 'Código incorreto.', restam: MAX_TENTATIVAS - reg.tentativas });
  }
  codigos.delete(email);
  const { token, exp } = criarToken(email);
  responder(req, res, 200, { token, email, expiraEm: new Date(exp).toISOString() });
}

// ---------------------------------------------------------------------------
// GitHub (Contents API) — repositório privado de dados
// ---------------------------------------------------------------------------
function caminhoApi(path) {
  return GITHUB_API + '/repos/' + GITHUB_REPO_DADOS + '/contents/' + path.split('/').map(encodeURIComponent).join('/');
}

async function gh(url, opcoes) {
  const o = opcoes || {};
  const r = await fetch(url, {
    method: o.method || 'GET',
    headers: Object.assign(
      {
        Authorization: 'Bearer ' + GITHUB_TOKEN,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'mellpe-proxy',
      },
      o.body ? { 'Content-Type': 'application/json' } : {}
    ),
    body: o.body ? JSON.stringify(o.body) : undefined,
  });
  let json = null;
  const txt = await r.text();
  if (txt) {
    try {
      json = JSON.parse(txt);
    } catch (_) {
      json = null;
    }
  }
  return { status: r.status, json };
}

// Lê um arquivo JSON do repo. Retorna {sha, dados} ou null se não existir.
async function lerArquivo(path) {
  const r = await gh(caminhoApi(path));
  if (r.status === 404) return null;
  if (r.status !== 200 || !r.json) throw erro(502, 'Falha ao ler ' + path + ' do repositório de dados (HTTP ' + r.status + ').');
  let base64 = r.json.content || '';
  // Arquivos acima de 1 MB vêm sem conteúdo pela Contents API: buscar o blob.
  if (!base64 || r.json.encoding === 'none') {
    const b = await gh(GITHUB_API + '/repos/' + GITHUB_REPO_DADOS + '/git/blobs/' + r.json.sha);
    if (b.status !== 200 || !b.json) throw erro(502, 'Falha ao ler o blob de ' + path + ' (HTTP ' + b.status + ').');
    base64 = b.json.content || '';
  }
  const texto = Buffer.from(base64.replace(/\n/g, ''), 'base64').toString('utf8');
  let dados;
  try {
    dados = JSON.parse(texto);
  } catch (_) {
    throw erro(502, 'Arquivo ' + path + ' com JSON inválido no repositório de dados.');
  }
  return { sha: r.json.sha, dados };
}

// Grava um arquivo JSON. Retorna o status HTTP (200/201 = ok).
async function gravarArquivo(path, dados, sha, mensagem) {
  const body = {
    message: mensagem,
    content: Buffer.from(JSON.stringify(dados)).toString('base64'),
  };
  if (sha) body.sha = sha;
  const r = await gh(caminhoApi(path), { method: 'PUT', body });
  return r.status;
}

// Lê, aplica a transformação e grava; em conflito de SHA (409/422) relê e tenta mais 1 vez.
async function atualizarArquivo(path, transformar, mensagem) {
  for (let tentativa = 0; tentativa < 2; tentativa++) {
    const atual = await lerArquivo(path);
    const novo = transformar(atual ? atual.dados : null);
    if (novo === null) return false; // nada a gravar
    const st = await gravarArquivo(path, novo, atual ? atual.sha : undefined, mensagem);
    if (st === 200 || st === 201) return true;
    if ((st === 409 || st === 422) && tentativa === 0) continue;
    throw erro(502, 'Falha ao gravar ' + path + ' no repositório de dados (HTTP ' + st + ').');
  }
  throw erro(409, 'Conflito ao gravar ' + path + '. Tente novamente.');
}

async function listarMeses(tipo) {
  const r = await gh(caminhoApi(tipo));
  if (r.status === 404) return [];
  if (r.status !== 200 || !Array.isArray(r.json)) throw erro(502, 'Falha ao listar ' + tipo + ' no repositório de dados (HTTP ' + r.status + ').');
  return r.json
    .filter((f) => f.type === 'file' && /^\d{4}-\d{2}\.json$/.test(f.name))
    .map((f) => f.name)
    .sort();
}

// Cache em memória por tipo: {cols, rows, json (Buffer), gzip (Buffer)}
const cache = new Map();

async function carregarTipo(tipo) {
  if (cache.has(tipo)) return cache.get(tipo);
  const nomes = await listarMeses(tipo);
  const rows = [];
  for (const nome of nomes) {
    const arq = await lerArquivo(tipo + '/' + nome);
    if (arq && arq.dados && Array.isArray(arq.dados.rows)) for (const l of arq.dados.rows) rows.push(l);
  }
  rows.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const json = Buffer.from(JSON.stringify({ cols: COLUNAS[tipo], rows }));
  const item = { cols: COLUNAS[tipo], rows, json, gzip: zlib.gzipSync(json) };
  cache.set(tipo, item);
  return item;
}

// Lista de meses 'AAAA-MM' entre duas datas (inclusive).
function mesesEntre(de, ate) {
  let a = Number(de.slice(0, 4));
  let m = Number(de.slice(5, 7));
  const fimA = Number(ate.slice(0, 4));
  const fimM = Number(ate.slice(5, 7));
  const out = [];
  while (a < fimA || (a === fimA && m <= fimM)) {
    out.push(a + '-' + String(m).padStart(2, '0'));
    m += 1;
    if (m > 12) {
      m = 1;
      a += 1;
    }
  }
  return out;
}

function validarCarga(tipo, corpo) {
  const { de, ate, rows } = corpo || {};
  if (typeof de !== 'string' || !RE_DATA.test(de)) throw erro(400, 'Campo "de" deve estar no formato AAAA-MM-DD.');
  if (typeof ate !== 'string' || !RE_DATA.test(ate)) throw erro(400, 'Campo "ate" deve estar no formato AAAA-MM-DD.');
  if (de > ate) throw erro(400, '"de" é maior que "ate".');
  if (!Array.isArray(rows)) throw erro(400, 'Campo "rows" deve ser uma lista.');
  if (mesesEntre(de, ate).length > 36) throw erro(400, 'Intervalo maior que 36 meses.');
  const n = COLUNAS[tipo].length;
  for (let i = 0; i < rows.length; i++) {
    const l = rows[i];
    if (!Array.isArray(l) || l.length !== n) throw erro(400, 'Linha ' + (i + 1) + ': esperado ' + n + ' colunas.');
    if (typeof l[0] !== 'string' || !RE_DATA.test(l[0])) throw erro(400, 'Linha ' + (i + 1) + ': data inválida.');
    if (l[0] < de || l[0] > ate) throw erro(400, 'Linha ' + (i + 1) + ': data fora do intervalo informado.');
  }
  return { de, ate, rows };
}

async function rotaGravarDados(req, res, tipo, email) {
  const corpo = await lerCorpo(req);
  const { de, ate, rows } = validarCarga(tipo, corpo);

  const porMes = new Map();
  for (const l of rows) {
    const m = l[0].slice(0, 7);
    if (!porMes.has(m)) porMes.set(m, []);
    porMes.get(m).push(l);
  }

  try {
    for (const mes of mesesEntre(de, ate)) {
      const novas = porMes.get(mes) || [];
      await atualizarArquivo(
        tipo + '/' + mes + '.json',
        (atual) => {
          if (!atual && !novas.length) return null; // mês sem arquivo e sem linhas: nada a fazer
          const antigas = atual && Array.isArray(atual.rows) ? atual.rows : [];
          const mantidas = antigas.filter((l) => !(l[0] >= de && l[0] <= ate));
          const todas = mantidas.concat(novas);
          todas.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
          return { cols: COLUNAS[tipo], rows: todas };
        },
        'dados: ' + tipo + ' ' + mes + ' (substitui ' + de + ' a ' + ate + ')'
      );
    }
  } finally {
    cache.delete(tipo);
  }

  // Recarrega o tipo (aquece o cache) e atualiza o meta.json.
  const tudo = await carregarTipo(tipo);
  const info = {
    de: tudo.rows.length ? tudo.rows[0][0] : null,
    ate: tudo.rows.length ? tudo.rows[tudo.rows.length - 1][0] : null,
    linhas: tudo.rows.length,
    atualizadoEm: new Date().toISOString(),
    por: email,
  };
  await atualizarArquivo(
    'meta.json',
    (atual) => Object.assign({}, atual || {}, { [tipo]: info }),
    'meta: ' + tipo + ' atualizado'
  );

  responder(req, res, 200, { ok: true, tipo, recebidas: rows.length, meta: info });
}

// ---------------------------------------------------------------------------
// Roteamento
// ---------------------------------------------------------------------------
async function tratar(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const caminho = url.pathname.replace(/\/+$/, '') || '/';

  if (req.method === 'OPTIONS') {
    res.writeHead(204, cabecalhosCors(req));
    return res.end();
  }

  if (req.method === 'GET' && caminho === '/saude') return responder(req, res, 200, { ok: true });
  if (req.method === 'POST' && caminho === '/auth/enviar-codigo') return rotaEnviarCodigo(req, res);
  if (req.method === 'POST' && caminho === '/auth/verificar-codigo') return rotaVerificarCodigo(req, res);

  if (caminho === '/dados/meta' || caminho.startsWith('/dados/')) {
    const email = validarToken(req);
    if (!email) return responder(req, res, 401, { erro: 'Sessão inválida ou expirada.' });
    if (!GITHUB_TOKEN || !GITHUB_REPO_DADOS) throw erro(500, 'Repositório de dados não configurado.');

    if (req.method === 'GET' && caminho === '/dados/meta') {
      const arq = await lerArquivo('meta.json');
      return responder(req, res, 200, arq && arq.dados ? arq.dados : {});
    }
    const m = /^\/dados\/([a-z]+)$/.exec(caminho);
    if (m) {
      const tipo = m[1];
      if (!COLUNAS[tipo]) return responder(req, res, 400, { erro: 'Tipo inválido. Use vendas ou compras.' });
      if (req.method === 'GET') {
        const item = await carregarTipo(tipo);
        return enviarBuffer(req, res, 200, item.json, item.gzip);
      }
      if (req.method === 'PUT') return rotaGravarDados(req, res, tipo, email);
    }
  }

  responder(req, res, 404, { erro: 'Rota não encontrada.' });
}

const servidor = http.createServer((req, res) => {
  tratar(req, res).catch((e) => {
    const status = e && e.status ? e.status : 500;
    if (status >= 500) console.error('[mellpe] Erro ' + status + ' em ' + req.method + ' ' + req.url.split('?')[0] + ': ' + (e && e.message));
    if (!res.headersSent) responder(req, res, status, { erro: (e && e.status && e.message) || 'Erro interno.' });
    else res.end();
  });
});

servidor.listen(PORT, () => {
  console.log('[mellpe] Proxy ouvindo na porta ' + PORT);
});
