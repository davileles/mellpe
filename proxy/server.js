'use strict';
/*
 * Proxy do Dashboard Mellpe Alimentos.
 * Node 20+, sem dependências (http, crypto, zlib e fetch nativos).
 *
 * - Login por e-mail: com código enviado pelo Resend (validação ligada) ou só com o e-mail
 *   autorizado (validação desligada). Quem pode entrar e com que papel fica em config.json.
 * - Leitura e gravação dos dados (vendas/compras) e da configuração (config.json) num
 *   repositório PRIVADO do GitHub (GITHUB_REPO_DADOS). Leitura e config.json pela Contents API;
 *   upload de dados em UM ÚNICO commit atômico pela Git Data API (todos os meses + meta.json).
 *   Dados: um arquivo por mês, <tipo>/AAAA-MM.json no formato {cols, rows}; meta.json com o
 *   período coberto e quem atualizou.
 * - Emite custom tokens do Firebase (POST /auth/firebase-token) para o módulo Entregas, cujos
 *   dados ficam no Firestore. Conta de serviço em FIREBASE_SERVICE_ACCOUNT (JSON), lida sob demanda.
 *
 * Nunca registrar em log tokens, códigos, e-mails tentados ou dados.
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
// Branch do repo de dados (opcional). Vazio = branch padrão do repo (descoberto pela API).
const GITHUB_BRANCH_DADOS = (process.env.GITHUB_BRANCH_DADOS || '').trim();
const GITHUB_API = 'https://api.github.com';
// JSON inteiro da conta de serviço do Firebase (custom tokens do módulo Entregas). Lido e
// validado na subida do servidor (e guardado em memória). Nunca registrar o conteúdo em log.
const FIREBASE_SERVICE_ACCOUNT = process.env.FIREBASE_SERVICE_ACCOUNT || '';
const FIREBASE_AUD = 'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit';
const VALIDADE_TOKEN_FIREBASE_S = 3600; // máximo permitido pelo Firebase para o custom token
const RESEND_API = 'https://api.resend.com/emails';
// Identificação curta da implantação que respondeu (Railway define RAILWAY_DEPLOYMENT_ID). Não é
// segredo: vai no corpo de /saude e de /auth/firebase-token para diagnosticar resposta de
// implantação antiga durante a troca de versão.
const IMPLANTACAO = String(process.env.RAILWAY_DEPLOYMENT_ID || 'local').slice(0, 8);

const lista = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
// E-mails do servidor: SEMPRE administradores autorizados (admins de emergência).
const EMAILS_SERVIDOR = Array.from(new Set(lista(process.env.ALLOWED_EMAILS).map((e) => e.toLowerCase())));
const ALLOWED_ORIGINS = new Set(lista(process.env.ALLOWED_ORIGINS));

if (!SESSION_SECRET) {
  console.error('[mellpe] SESSION_SECRET não definido: o servidor não sobe sem ele.');
  process.exit(1);
}

const LIMITE_CORPO = 25 * 1024 * 1024; // 25 MB
const LIMITE_CORPO_CONFIG = 512 * 1024; // 512 KB
const VALIDADE_CODIGO_MS = 10 * 60 * 1000; // 10 min
const INTERVALO_ENVIO_MS = 60 * 1000; // 1 envio por e-mail a cada 60 s
const MAX_TENTATIVAS = 5;
const VALIDADE_TOKEN_MS = 30 * 24 * 60 * 60 * 1000; // 30 dias
const CACHE_CONFIG_MS = 60 * 1000; // config recarregada a cada 60 s
const JANELA_ENTRAR_MS = 10 * 60 * 1000; // limites do login sem código
const LIMITE_ENTRAR_IP = 10;
const LIMITE_ENTRAR_EMAIL = 5;

const COLUNAS = {
  vendas: ['d', 'ped', 'prod', 'un', 'qt', 'pu', 'sub', 'desc', 'tot', 'cli', 'forn', 'cid', 'ent'],
  compras: ['d', 'orc', 'nf', 'forn', 'origem', 'tot', 'vol'],
};
const RE_DATA = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const RE_EMAIL = /^[^@\s,;]+@[^@\s,;]+\.[^@\s,;]+$/;
const RE_COR = /^#[0-9A-Fa-f]{6}$/;
// admin: tudo; usuario: painéis e envio de dados; conferente: só o módulo Entregas (sem /dados/*).
const PAPEIS = ['admin', 'conferente', 'usuario'];
const MACROS = ['Batata-doce', 'Outros produtos'];
const TIPOS_REGRA = ['comeca', 'contem', 'palavra'];

// SEMENTE DOS GRUPOS — cópia idêntica de GRUPOS_PADRAO no index.html.
// Mudou aqui, mude lá (e vice-versa). Reproduz o agrupamento da versão 1.
// Atenção: o texto "BETE " termina com espaço de propósito (começa com "BETE ").
const GRUPOS_PADRAO = [
  { nome: 'Batata-doce roxa', macro: 'Batata-doce', cor: '#7A3E7E', regras: [{ tipo: 'comeca', texto: 'ROXA' }, { tipo: 'contem', texto: 'BATATA DOCE ROXA' }] },
  { nome: 'Batata-doce branca', macro: 'Batata-doce', cor: '#D9B77A', regras: [{ tipo: 'comeca', texto: 'BRANCA' }, { tipo: 'contem', texto: 'BATATA DOCE BRANCA' }] },
  { nome: 'Batata-doce (outras)', macro: 'Batata-doce', cor: '#B58DB8', regras: [{ tipo: 'comeca', texto: 'CANADENSE' }, { tipo: 'comeca', texto: 'PERUANA' }, { tipo: 'contem', texto: 'BATATA DOCE' }] },
  { nome: 'Beterraba', macro: 'Outros produtos', cor: '#9E2A4A', regras: [{ tipo: 'comeca', texto: 'BETERRABA' }, { tipo: 'comeca', texto: 'BETE ' }] },
  { nome: 'Baroa', macro: 'Outros produtos', cor: '#E8C547', regras: [{ tipo: 'comeca', texto: 'CENOURA BAROA' }] },
  { nome: 'Cenoura', macro: 'Outros produtos', cor: '#E07B2A', regras: [{ tipo: 'comeca', texto: 'CENOURA' }] },
  { nome: 'Abóbora', macro: 'Outros produtos', cor: '#C9892B', regras: [{ tipo: 'contem', texto: 'ABOBORA' }] },
  { nome: 'Repolho', macro: 'Outros produtos', cor: '#7DAA4B', regras: [{ tipo: 'contem', texto: 'REPOLHO' }] },
  { nome: 'Cará', macro: 'Outros produtos', cor: '#8A6A4E', regras: [{ tipo: 'palavra', texto: 'CARA' }] },
  { nome: 'Pepino', macro: 'Outros produtos', cor: '#3F8F5A', regras: [{ tipo: 'contem', texto: 'PEPINO' }] },
  { nome: 'Mandioca', macro: 'Outros produtos', cor: '#B48A5C', regras: [{ tipo: 'contem', texto: 'MANDIOCA' }] },
  { nome: 'Chuchu', macro: 'Outros produtos', cor: '#A9C46C', regras: [{ tipo: 'contem', texto: 'CHUCHU' }] },
  { nome: 'Berinjela', macro: 'Outros produtos', cor: '#4B2E5C', regras: [{ tipo: 'contem', texto: 'BERINJELA' }] },
  { nome: 'Alho-poró', macro: 'Outros produtos', cor: '#6FA58F', regras: [{ tipo: 'contem', texto: 'ALHO-PORO' }, { tipo: 'contem', texto: 'ALHO PORO' }] },
  { nome: 'Quiabo', macro: 'Outros produtos', cor: '#5E7F3A', regras: [{ tipo: 'contem', texto: 'QUIABO' }] },
  { nome: 'Vagem', macro: 'Outros produtos', cor: '#93B85A', regras: [{ tipo: 'contem', texto: 'VAGEM' }] },
];
const CUSTO_POR_VOLUME_PADRAO = 10;

// SEMENTE DE ENTREGAS — cópia idêntica de ENTREGAS_PADRAO no index.html.
// Mudou aqui, mude lá (e vice-versa). Etiqueta do lote, unidades das linhas da carga, janela (em dias)
// da lista de cargas recentes, janela dos pedidos pendentes de dias anteriores, o que fazer quando a
// conferência passa do saldo do lote e o derivado da senha de liberação (null = não definida).
// diasDiferencasMax = maior período (em dias) de uma consulta da lista de diferenças (etapa 4).
// leituraAutomatica = leitura automática da pasta do robô (ligada; intervaloMin 1–60 = de quanto em quanto
// tempo olha a pasta para os pedidos do dia; dashboardMin 0–1440 = intervalo mínimo entre envios automáticos
// das vendas ao Dashboard, 0 = não envia).
const ENTREGAS_PADRAO = {
  etiqueta: { marca: 'Mellpe Alimentos', larguraMm: 100, alturaMm: 30, dpi: 203, mostrarReferencia: true },
  unidades: ['CX', 'KG', 'SC'],
  diasCargasRecentes: 30,
  diasPedidosAnteriores: 7,
  diasDiferencasMax: 31,
  saldoNegativo: 'avisar',
  leituraAutomatica: { ligada: false, intervaloMin: 1, dashboardMin: 60 },
  liberacao: null,
};
const DPIS_ETIQUETA = [203, 300];
const RE_UNIDADE = /^[A-Z0-9]{1,6}$/;
const MODOS_SALDO_NEGATIVO = ['avisar', 'bloquear'];
// Senha de liberação (passar do vendido na conferência): o texto NUNCA é gravado nem devolvido.
// Guarda-se só o derivado PBKDF2-HMAC-SHA256 (sal aleatório de 16 bytes, 150.000 iterações, 32 bytes),
// que vai ao aparelho para conferir a senha sem internet. É uma trava operacional, não um segredo forte.
const LIBERACAO_ITER = 150000;
function liberacaoValida(l) {
  return !!(l && typeof l === 'object' && typeof l.sal === 'string' && /^[0-9a-f]{32}$/.test(l.sal) &&
    typeof l.hash === 'string' && /^[0-9a-f]{64}$/.test(l.hash) && Number.isInteger(l.iter) && l.iter >= 1000 && l.iter <= 10000000);
}
function derivarLiberacao(senha) {
  const sal = crypto.randomBytes(16);
  const hash = crypto.pbkdf2Sync(Buffer.from(senha, 'utf8'), sal, LIBERACAO_ITER, 32, 'sha256');
  return { sal: sal.toString('hex'), hash: hash.toString('hex'), iter: LIBERACAO_ITER };
}

function configPadrao() {
  return {
    v: 1,
    acesso: { validacaoEmail: true, usuarios: EMAILS_SERVIDOR.map((email) => ({ email, papel: 'admin' })) },
    parametros: { custoPorVolume: CUSTO_POR_VOLUME_PADRAO },
    grupos: JSON.parse(JSON.stringify(GRUPOS_PADRAO)),
    entregas: JSON.parse(JSON.stringify(ENTREGAS_PADRAO)),
    atualizadoEm: null,
    por: null,
  };
}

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

function lerCorpo(req, limite) {
  const max = limite || LIMITE_CORPO;
  return new Promise((resolve, reject) => {
    const partes = [];
    let total = 0;
    let estourou = false;
    req.on('data', (c) => {
      if (estourou) return;
      total += c.length;
      if (total > max) {
        estourou = true;
        reject(erro(413, 'Corpo maior que o permitido (' + Math.round(max / 1024 / 1024 * 10) / 10 + ' MB).'));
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
        reject(erro(400, 'JSON inválido.'));
      }
    });
    req.on('error', reject);
  });
}

// extra opcional: {codigo, publica, interno}. codigo = identificador curto para o front;
// publica = mensagem mostrada ao usuário (5xx nunca expõem detalhes internos);
// interno = detalhe só para o log (caminho/HTTP; nunca dados nem tokens).
function erro(status, mensagem, extra) {
  const e = new Error(mensagem);
  e.status = status;
  if (extra) Object.assign(e, extra);
  return e;
}

const MSG_ERRO_INTERNO = 'Não foi possível concluir a operação no repositório de dados agora. Tente de novo em instantes.';

// ---------------------------------------------------------------------------
// Fila de escrita: TODAS as gravações no repo de dados (dados e config) passam por aqui,
// uma por vez, em ordem de chegada. Quem chega durante outra gravação espera a vez; se a
// espera passar de FILA_ESPERA_MS (padrão 120 s), responde 503 sem gravar nada.
// ---------------------------------------------------------------------------
const FILA_ESPERA_MS = Number(process.env.FILA_ESPERA_MS) || 120 * 1000;
let caudaFila = Promise.resolve();

async function naFila(fn) {
  const anterior = caudaFila;
  let liberar;
  const minha = new Promise((ok) => (liberar = ok));
  caudaFila = anterior.then(() => minha);
  let timer;
  const vez = await Promise.race([
    anterior.then(() => 'vez'),
    new Promise((ok) => { timer = setTimeout(() => ok('tempo'), FILA_ESPERA_MS); }),
  ]);
  clearTimeout(timer);
  if (vez === 'tempo') {
    anterior.then(liberar); // não trava quem vem depois
    throw erro(503, 'Fila de escrita ocupada.', {
      codigo: 'fila_ocupada',
      publica: 'Outro envio está em andamento; tente de novo em instantes. Nada foi alterado.',
    });
  }
  try {
    return await fn();
  } finally {
    liberar();
  }
}

// IP do cliente. Atrás do proxy do Railway, o último item de X-Forwarded-For é o que o
// próprio proxy acrescentou (o cliente não consegue forjá-lo).
function ipDe(req) {
  const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
  return xff.length ? xff[xff.length - 1] : String(req.socket.remoteAddress || '');
}

// ---------------------------------------------------------------------------
// GitHub (Contents API) — repositório privado de dados
// ---------------------------------------------------------------------------
// ref opcional (branch ou SHA de commit). Sem ref: GITHUB_BRANCH_DADOS, se definido; senão o padrão do repo.
function caminhoApi(path, ref) {
  const r = ref || GITHUB_BRANCH_DADOS;
  return GITHUB_API + '/repos/' + GITHUB_REPO_DADOS + '/contents/' + path.split('/').map(encodeURIComponent).join('/') +
    (r ? '?ref=' + encodeURIComponent(r) : '');
}

function apiRepo(sufixo) {
  return GITHUB_API + '/repos/' + GITHUB_REPO_DADOS + sufixo;
}

const esperar = (ms) => new Promise((ok) => setTimeout(ok, ms));
// Esperas antes da 2ª e da 3ª tentativa em conflito (409/422): até 3 tentativas no total.
const ESPERAS_CONFLITO_MS = [500, 1000];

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
// ref opcional: lê o arquivo naquele commit/branch.
async function lerArquivo(path, ref) {
  const r = await gh(caminhoApi(path, ref));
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
  if (GITHUB_BRANCH_DADOS) body.branch = GITHUB_BRANCH_DADOS;
  const r = await gh(caminhoApi(path).split('?')[0], { method: 'PUT', body });
  return r.status;
}

// Lê (SHA fresco), aplica a transformação e grava (um arquivo, um commit — usado pelo PUT /config).
// Em conflito (409/422) relê e tenta de novo: até 3 tentativas, com espera de 0,5 s e 1 s.
async function atualizarArquivo(path, transformar, mensagem) {
  for (let tentativa = 0; tentativa <= ESPERAS_CONFLITO_MS.length; tentativa++) {
    if (tentativa > 0) await esperar(ESPERAS_CONFLITO_MS[tentativa - 1]);
    const atual = await lerArquivo(path);
    const novo = transformar(atual ? atual.dados : null);
    if (novo === null) return null; // nada a gravar
    const st = await gravarArquivo(path, novo, atual ? atual.sha : undefined, mensagem);
    if (st === 200 || st === 201) return novo;
    if (st === 409 || st === 422) continue;
    throw erro(502, 'Falha ao gravar ' + path + ' no repositório de dados (HTTP ' + st + ').');
  }
  throw erro(409, 'Conflito ao gravar ' + path + '. Tente novamente.');
}

// Branch onde os dados são gravados: GITHUB_BRANCH_DADOS ou o branch padrão do repo (em cache).
let branchPadraoCache = '';
async function branchDados() {
  if (GITHUB_BRANCH_DADOS) return GITHUB_BRANCH_DADOS;
  if (branchPadraoCache) return branchPadraoCache;
  const r = await gh(apiRepo(''));
  if (r.status !== 200 || !r.json || !r.json.default_branch) {
    throw erro(502, 'Falha ao descobrir o branch do repositório de dados (HTTP ' + r.status + ').');
  }
  branchPadraoCache = r.json.default_branch;
  return branchPadraoCache;
}

// Grava vários arquivos JSON num ÚNICO commit atômico (Git Data API): ou entra tudo, ou nada.
// montar(head) é assíncrona: relê o estado fresco no commit `head` e devolve [{path, dados}]
// (lista vazia = nada a gravar, não cria commit). Se o branch andou enquanto isso (409/422 ao
// atualizar o ref), recomeça do zero relendo tudo: até 3 tentativas, com espera de 0,5 s e 1 s.
// Retorna o SHA do commit criado (ou null se não havia nada a gravar).
async function gravarVariosAtomico(montar, mensagem) {
  const branch = await branchDados();
  const caminhoRef = '/git/refs/heads/' + branch.split('/').map(encodeURIComponent).join('/');
  const falha = (etapa, st) => erro(502, 'Falha ao ' + etapa + ' no repositório de dados (HTTP ' + st + ').');

  for (let tentativa = 0; tentativa <= ESPERAS_CONFLITO_MS.length; tentativa++) {
    if (tentativa > 0) await esperar(ESPERAS_CONFLITO_MS[tentativa - 1]);

    // 1) Head atual do branch e a árvore dele.
    const ref = await gh(apiRepo('/git/ref/heads/' + branch.split('/').map(encodeURIComponent).join('/')));
    if (ref.status !== 200 || !ref.json || !ref.json.object) throw falha('ler o branch ' + branch, ref.status);
    const head = ref.json.object.sha;
    const commitBase = await gh(apiRepo('/git/commits/' + head));
    if (commitBase.status !== 200 || !commitBase.json || !commitBase.json.tree) throw falha('ler o último commit', commitBase.status);
    const arvoreBase = commitBase.json.tree.sha;

    // 2) Estado fresco (lido no próprio head) → arquivos a gravar.
    const arquivos = await montar(head);
    if (!arquivos || !arquivos.length) return null;

    // 3) Um blob por arquivo, a árvore e o commit.
    const itens = [];
    for (const a of arquivos) {
      const b = await gh(apiRepo('/git/blobs'), {
        method: 'POST',
        body: { content: Buffer.from(JSON.stringify(a.dados)).toString('base64'), encoding: 'base64' },
      });
      if (b.status !== 201 || !b.json || !b.json.sha) throw falha('criar o blob de ' + a.path, b.status);
      itens.push({ path: a.path, mode: '100644', type: 'blob', sha: b.json.sha });
    }
    const arvore = await gh(apiRepo('/git/trees'), { method: 'POST', body: { base_tree: arvoreBase, tree: itens } });
    if (arvore.status !== 201 || !arvore.json || !arvore.json.sha) throw falha('criar a árvore', arvore.status);
    const commit = await gh(apiRepo('/git/commits'), {
      method: 'POST',
      body: { message: mensagem, tree: arvore.json.sha, parents: [head] },
    });
    if (commit.status !== 201 || !commit.json || !commit.json.sha) throw falha('criar o commit', commit.status);

    // 4) Avança o branch (sem force). Se o head andou, recomeça relendo tudo.
    const up = await gh(apiRepo(caminhoRef), { method: 'PATCH', body: { sha: commit.json.sha, force: false } });
    if (up.status === 200) return commit.json.sha;
    if (up.status === 409 || up.status === 422) continue;
    throw falha('atualizar o branch ' + branch, up.status);
  }
  throw erro(409, 'Conflito ao gravar os dados. Tente novamente.');
}

function repoConfigurado() {
  return !!(GITHUB_TOKEN && GITHUB_REPO_DADOS);
}

// ---------------------------------------------------------------------------
// Configuração (config.json) — cache de 60 s, invalidado no PUT
// ---------------------------------------------------------------------------
let cacheConfig = null; // {dados, em}

async function obterConfig() {
  if (cacheConfig && Date.now() - cacheConfig.em < CACHE_CONFIG_MS) return cacheConfig.dados;
  let dados = null;
  if (repoConfigurado()) {
    const arq = await lerArquivo('config.json');
    if (arq && arq.dados && typeof arq.dados === 'object') dados = completarConfig(arq.dados);
  }
  if (!dados) dados = configPadrao(); // bootstrap: sem config.json vale o padrão
  cacheConfig = { dados, em: Date.now() };
  return dados;
}

// Garante as chaves mínimas numa config lida do repo (arquivo editado à mão, versão antiga…).
function completarConfig(c) {
  const p = configPadrao();
  const acesso = c.acesso && typeof c.acesso === 'object' ? c.acesso : {};
  return {
    v: 1,
    acesso: {
      validacaoEmail: acesso.validacaoEmail !== false,
      usuarios: Array.isArray(acesso.usuarios) ? acesso.usuarios.filter((u) => u && typeof u.email === 'string' && PAPEIS.includes(u.papel)).map((u) => ({ email: u.email.trim().toLowerCase(), papel: u.papel })) : p.acesso.usuarios,
    },
    parametros: Object.assign({}, p.parametros, c.parametros && typeof c.parametros === 'object' ? c.parametros : {}),
    grupos: Array.isArray(c.grupos) ? c.grupos : p.grupos,
    entregas: completarEntregas(c.entregas),
    atualizadoEm: c.atualizadoEm || null,
    por: c.por || null,
  };
}

// Seção "entregas" lida do repo, tolerante: o que faltar ou vier inválido volta ao padrão.
function completarEntregas(e) {
  const p = JSON.parse(JSON.stringify(ENTREGAS_PADRAO));
  if (!e || typeof e !== 'object') return p;
  const et = e.etiqueta && typeof e.etiqueta === 'object' ? e.etiqueta : {};
  const la = e.leituraAutomatica && typeof e.leituraAutomatica === 'object' ? e.leituraAutomatica : {};
  const num = (v, min, max, pad) => (typeof v === 'number' && isFinite(v) && v >= min && v <= max ? v : pad);
  const inteiroEntre = (v, min, max, pad) => (Number.isInteger(v) && v >= min && v <= max ? v : pad);
  const unidades = Array.isArray(e.unidades) ? Array.from(new Set(e.unidades.filter((u) => typeof u === 'string' && RE_UNIDADE.test(u)))).sort() : [];
  return {
    etiqueta: {
      marca: typeof et.marca === 'string' && et.marca.trim() && et.marca.length <= 40 ? et.marca.trim() : p.etiqueta.marca,
      larguraMm: num(et.larguraMm, 30, 150, p.etiqueta.larguraMm),
      alturaMm: num(et.alturaMm, 15, 100, p.etiqueta.alturaMm),
      dpi: DPIS_ETIQUETA.includes(et.dpi) ? et.dpi : p.etiqueta.dpi,
      mostrarReferencia: typeof et.mostrarReferencia === 'boolean' ? et.mostrarReferencia : p.etiqueta.mostrarReferencia,
    },
    unidades: unidades.length ? unidades : p.unidades,
    diasCargasRecentes: Number.isInteger(e.diasCargasRecentes) && e.diasCargasRecentes >= 1 && e.diasCargasRecentes <= 365 ? e.diasCargasRecentes : p.diasCargasRecentes,
    diasPedidosAnteriores: Number.isInteger(e.diasPedidosAnteriores) && e.diasPedidosAnteriores >= 1 && e.diasPedidosAnteriores <= 60 ? e.diasPedidosAnteriores : p.diasPedidosAnteriores,
    diasDiferencasMax: Number.isInteger(e.diasDiferencasMax) && e.diasDiferencasMax >= 1 && e.diasDiferencasMax <= 92 ? e.diasDiferencasMax : p.diasDiferencasMax,
    saldoNegativo: MODOS_SALDO_NEGATIVO.includes(e.saldoNegativo) ? e.saldoNegativo : p.saldoNegativo,
    leituraAutomatica: {
      ligada: typeof la.ligada === 'boolean' ? la.ligada : p.leituraAutomatica.ligada,
      intervaloMin: inteiroEntre(la.intervaloMin, 1, 60, p.leituraAutomatica.intervaloMin),
      dashboardMin: inteiroEntre(la.dashboardMin, 0, 1440, p.leituraAutomatica.dashboardMin),
    },
    liberacao: liberacaoValida(e.liberacao) ? { sal: e.liberacao.sal, hash: e.liberacao.hash, iter: e.liberacao.iter } : null,
  };
}

// Validação estrita da seção "entregas" no PUT /config (mensagens para a tela).
// atual = seção já salva (completa). Campos novos ausentes no corpo (front antigo em cache) mantêm o
// valor salvo. "liberacao" do corpo é ignorada: o derivado só muda por "senhaLiberacao" (ausente = mantém;
// "" = remove; 4 a 32 caracteres = nova senha, derivada aqui).
function validarEntregas(e, atual) {
  atual = atual || completarEntregas(null);
  if (!e || typeof e !== 'object') throw erro(400, '"entregas" inválido.');
  const et = e.etiqueta;
  if (!et || typeof et !== 'object') throw erro(400, 'Falta o bloco "entregas.etiqueta".');
  const marca = typeof et.marca === 'string' ? et.marca.trim() : '';
  if (!marca || marca.length > 40) throw erro(400, 'Etiqueta: a marca é obrigatória (até 40 caracteres).');
  if (typeof et.larguraMm !== 'number' || !isFinite(et.larguraMm) || et.larguraMm < 30 || et.larguraMm > 150) throw erro(400, 'Etiqueta: largura deve ser de 30 a 150 mm.');
  if (typeof et.alturaMm !== 'number' || !isFinite(et.alturaMm) || et.alturaMm < 15 || et.alturaMm > 100) throw erro(400, 'Etiqueta: altura deve ser de 15 a 100 mm.');
  if (!DPIS_ETIQUETA.includes(et.dpi)) throw erro(400, 'Etiqueta: resolução deve ser 203 ou 300 dpi.');
  if (typeof et.mostrarReferencia !== 'boolean') throw erro(400, 'Etiqueta: "mostrarReferencia" deve ser verdadeiro ou falso.');
  if (!Array.isArray(e.unidades) || !e.unidades.length) throw erro(400, 'Informe pelo menos 1 unidade.');
  if (e.unidades.length > 30) throw erro(400, 'No máximo 30 unidades.');
  const vistas = new Set();
  for (const u of e.unidades) {
    if (typeof u !== 'string' || !RE_UNIDADE.test(u)) throw erro(400, 'Unidade inválida: use de 1 a 6 letras maiúsculas ou números (ex.: CX).');
    if (vistas.has(u)) throw erro(400, 'Unidade repetida: ' + u + '.');
    vistas.add(u);
  }
  const dias = e.diasCargasRecentes;
  if (!Number.isInteger(dias) || dias < 1 || dias > 365) throw erro(400, 'Cargas recentes: informe de 1 a 365 dias.');
  let diasPed = atual.diasPedidosAnteriores;
  if (e.diasPedidosAnteriores !== undefined) {
    diasPed = e.diasPedidosAnteriores;
    if (!Number.isInteger(diasPed) || diasPed < 1 || diasPed > 60) throw erro(400, 'Pedidos de dias anteriores: informe de 1 a 60 dias.');
  }
  let diasDif = atual.diasDiferencasMax;
  if (e.diasDiferencasMax !== undefined) {
    diasDif = e.diasDiferencasMax;
    if (!Number.isInteger(diasDif) || diasDif < 1 || diasDif > 92) throw erro(400, 'Diferenças: informe de 1 a 92 dias por consulta.');
  }
  let saldoNeg = atual.saldoNegativo;
  if (e.saldoNegativo !== undefined) {
    saldoNeg = e.saldoNegativo;
    if (!MODOS_SALDO_NEGATIVO.includes(saldoNeg)) throw erro(400, 'Saldo do lote excedido: escolha "avisar" ou "bloquear".');
  }
  // Leitura automática da pasta: ausente no corpo (front antigo em cache) = mantém o valor salvo.
  const laAtual = atual.leituraAutomatica || ENTREGAS_PADRAO.leituraAutomatica;
  let leituraAutomatica = { ligada: laAtual.ligada, intervaloMin: laAtual.intervaloMin, dashboardMin: laAtual.dashboardMin };
  if (e.leituraAutomatica !== undefined) {
    const la = e.leituraAutomatica;
    if (!la || typeof la !== 'object' || Array.isArray(la)) throw erro(400, 'Leitura automática: configuração inválida.');
    if (typeof la.ligada !== 'boolean') throw erro(400, 'Leitura automática: "ligada" deve ser verdadeiro ou falso.');
    if (!Number.isInteger(la.intervaloMin) || la.intervaloMin < 1 || la.intervaloMin > 60) throw erro(400, 'Leitura automática: olhar a pasta a cada 1 a 60 minutos.');
    if (!Number.isInteger(la.dashboardMin) || la.dashboardMin < 0 || la.dashboardMin > 1440) throw erro(400, 'Leitura automática: atualizar o Dashboard a cada 0 a 1440 minutos (0 = não atualizar).');
    leituraAutomatica = { ligada: la.ligada, intervaloMin: la.intervaloMin, dashboardMin: la.dashboardMin };
  }
  let liberacao = liberacaoValida(atual.liberacao) ? atual.liberacao : null;
  if (e.senhaLiberacao !== undefined) {
    if (typeof e.senhaLiberacao !== 'string') throw erro(400, 'Senha de liberação inválida.');
    if (e.senhaLiberacao === '') liberacao = null;
    else if (e.senhaLiberacao.length < 4 || e.senhaLiberacao.length > 32) throw erro(400, 'Senha de liberação: de 4 a 32 caracteres.');
    else liberacao = derivarLiberacao(e.senhaLiberacao);
  }
  return {
    etiqueta: { marca, larguraMm: et.larguraMm, alturaMm: et.alturaMm, dpi: et.dpi, mostrarReferencia: et.mostrarReferencia },
    unidades: Array.from(vistas).sort(),
    diasCargasRecentes: dias,
    diasPedidosAnteriores: diasPed,
    diasDiferencasMax: diasDif,
    saldoNegativo: saldoNeg,
    leituraAutomatica,
    liberacao,
  };
}

// Papel do e-mail (ou null se não autorizado). E-mails do servidor são sempre admin.
function papelDe(config, email) {
  if (!email) return null;
  if (EMAILS_SERVIDOR.includes(email)) return 'admin';
  const u = config.acesso.usuarios.find((x) => x.email === email);
  return u ? u.papel : null;
}

function validarConfig(corpo, entregasAtual) {
  if (!corpo || typeof corpo !== 'object') throw erro(400, 'Configuração inválida.');
  const acesso = corpo.acesso;
  if (!acesso || typeof acesso !== 'object') throw erro(400, 'Falta o bloco "acesso".');
  if (typeof acesso.validacaoEmail !== 'boolean') throw erro(400, '"validacaoEmail" deve ser verdadeiro ou falso.');
  if (!Array.isArray(acesso.usuarios)) throw erro(400, '"usuarios" deve ser uma lista.');
  if (acesso.usuarios.length > 200) throw erro(400, 'No máximo 200 usuários.');
  const vistos = new Set();
  const usuarios = acesso.usuarios.map((u, i) => {
    if (!u || typeof u.email !== 'string') throw erro(400, 'Usuário ' + (i + 1) + ': e-mail ausente.');
    const email = u.email.trim().toLowerCase();
    if (email.length > 254 || !RE_EMAIL.test(email)) throw erro(400, 'Usuário ' + (i + 1) + ': e-mail inválido.');
    if (vistos.has(email)) throw erro(400, 'E-mail repetido na lista: ' + email + '.');
    vistos.add(email);
    if (!PAPEIS.includes(u.papel)) throw erro(400, 'Usuário ' + email + ': papel inválido (use admin, conferente ou usuario).');
    return { email, papel: u.papel };
  });
  const admins = new Set(EMAILS_SERVIDOR);
  for (const u of usuarios) if (u.papel === 'admin') admins.add(u.email);
  if (!admins.size) throw erro(400, 'É preciso manter pelo menos 1 administrador.');

  const par = corpo.parametros;
  if (!par || typeof par !== 'object') throw erro(400, 'Falta o bloco "parametros".');
  const custo = par.custoPorVolume;
  if (typeof custo !== 'number' || !isFinite(custo) || custo < 0 || custo > 1e6) throw erro(400, '"custoPorVolume" deve ser um número maior ou igual a 0.');

  if (!Array.isArray(corpo.grupos)) throw erro(400, '"grupos" deve ser uma lista.');
  if (corpo.grupos.length > 100) throw erro(400, 'No máximo 100 grupos.');
  const nomes = new Set();
  const grupos = corpo.grupos.map((g, i) => {
    const rot = 'Grupo ' + (i + 1);
    if (!g || typeof g !== 'object') throw erro(400, rot + ': inválido.');
    const nome = typeof g.nome === 'string' ? g.nome.trim() : '';
    if (!nome || nome.length > 40) throw erro(400, rot + ': nome obrigatório (até 40 caracteres).');
    if (nomes.has(nome.toLowerCase())) throw erro(400, 'Nome de grupo repetido: ' + nome + '.');
    nomes.add(nome.toLowerCase());
    if (nome === 'Demais' || nome === 'Outros produtos') throw erro(400, rot + ': "' + nome + '" é um nome reservado.');
    if (!MACROS.includes(g.macro)) throw erro(400, rot + ' (' + nome + '): macrogrupo inválido.');
    if (typeof g.cor !== 'string' || !RE_COR.test(g.cor)) throw erro(400, rot + ' (' + nome + '): cor deve ser #RRGGBB.');
    if (!Array.isArray(g.regras) || !g.regras.length) throw erro(400, rot + ' (' + nome + '): precisa de pelo menos 1 regra.');
    if (g.regras.length > 30) throw erro(400, rot + ' (' + nome + '): no máximo 30 regras.');
    const regras = g.regras.map((r, j) => {
      if (!r || !TIPOS_REGRA.includes(r.tipo)) throw erro(400, rot + ' (' + nome + '), regra ' + (j + 1) + ': tipo inválido.');
      if (typeof r.texto !== 'string' || !r.texto.trim() || r.texto.length > 60) throw erro(400, rot + ' (' + nome + '), regra ' + (j + 1) + ': texto obrigatório (até 60 caracteres).');
      return { tipo: r.tipo, texto: r.texto };
    });
    return { nome, macro: g.macro, cor: g.cor.toUpperCase(), regras };
  });

  // "entregas" é opcional no corpo (front antigo não manda): ausente = mantém a seção já salva.
  const entregas = corpo.entregas === undefined ? undefined : validarEntregas(corpo.entregas, entregasAtual);

  return { v: 1, acesso: { validacaoEmail: acesso.validacaoEmail, usuarios }, parametros: { custoPorVolume: custo }, grupos, entregas };
}

// ---------------------------------------------------------------------------
// Autenticação: códigos por e-mail e token assinado
// ---------------------------------------------------------------------------
const codigos = new Map(); // email -> {codigo, expira, tentativas}
const ultimoEnvio = new Map(); // email -> timestamp
const tentativasEntrar = { ip: new Map(), email: new Map() }; // chave -> [timestamps]

function normalizarEmail(v) {
  return String(v || '').trim().toLowerCase();
}

// Limpeza periódica da memória.
setInterval(() => {
  const agora = Date.now();
  for (const [e, c] of codigos) if (c.expira < agora) codigos.delete(e);
  for (const [e, t] of ultimoEnvio) if (agora - t > INTERVALO_ENVIO_MS) ultimoEnvio.delete(e);
  for (const mapa of [tentativasEntrar.ip, tentativasEntrar.email]) {
    for (const [k, l] of mapa) {
      const vivas = l.filter((t) => agora - t < JANELA_ENTRAR_MS);
      if (vivas.length) mapa.set(k, vivas); else mapa.delete(k);
    }
  }
}, 60 * 1000).unref();

// Registra uma tentativa; retorna false se o limite da janela já foi atingido.
function registrarTentativa(mapa, chave, limite) {
  const agora = Date.now();
  const l = (mapa.get(chave) || []).filter((t) => agora - t < JANELA_ENTRAR_MS);
  if (l.length >= limite) {
    mapa.set(chave, l);
    return false;
  }
  l.push(agora);
  mapa.set(chave, l);
  return true;
}

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function assinar(texto) {
  return b64url(crypto.createHmac('sha256', SESSION_SECRET).update(texto).digest());
}

// v = true quando o login foi confirmado por código.
function criarToken(email, validado) {
  const exp = Date.now() + VALIDADE_TOKEN_MS;
  const payload = b64url(JSON.stringify({ e: email, exp, v: !!validado }));
  return { token: payload + '.' + assinar(payload), exp };
}

function iguais(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function lerToken(req) {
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
  return { email: dados.e, validado: dados.v === true };
}

// Sessão válida: token íntegro, e-mail ainda autorizado e, com a validação ligada, login por código.
async function sessaoDe(req) {
  const t = lerToken(req);
  if (!t) return null;
  const config = await obterConfig();
  const papel = papelDe(config, t.email);
  if (!papel) return null;
  if (config.acesso.validacaoEmail && !t.validado) return null;
  return { email: t.email, validado: t.validado, papel, config };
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

async function rotaModo(req, res) {
  const config = await obterConfig();
  responder(req, res, 200, { validacaoEmail: !!config.acesso.validacaoEmail });
}

async function rotaEnviarCodigo(req, res) {
  const corpo = await lerCorpo(req, 64 * 1024);
  const email = normalizarEmail(corpo.email);
  const config = await obterConfig();
  // Resposta sempre igual: não revela se o e-mail é permitido.
  if (email && papelDe(config, email)) {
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
  const corpo = await lerCorpo(req, 64 * 1024);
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
  const papel = papelDe(await obterConfig(), email);
  if (!papel) return responder(req, res, 401, { erro: 'E-mail não autorizado.' });
  const { token, exp } = criarToken(email, true);
  responder(req, res, 200, { token, email, papel, validado: true, expiraEm: new Date(exp).toISOString() });
}

// Login só com o e-mail (validação desligada).
async function rotaEntrar(req, res) {
  const corpo = await lerCorpo(req, 64 * 1024);
  const config = await obterConfig();
  if (config.acesso.validacaoEmail) return responder(req, res, 400, { erro: 'validacao_ligada' });
  const email = normalizarEmail(corpo.email);
  if (!registrarTentativa(tentativasEntrar.ip, ipDe(req), LIMITE_ENTRAR_IP)) {
    return responder(req, res, 429, { erro: 'Muitas tentativas. Aguarde alguns minutos.' });
  }
  if (!registrarTentativa(tentativasEntrar.email, email || '(vazio)', LIMITE_ENTRAR_EMAIL)) {
    return responder(req, res, 429, { erro: 'Muitas tentativas. Aguarde alguns minutos.' });
  }
  const papel = papelDe(config, email);
  if (!papel) return responder(req, res, 401, { erro: 'E-mail não autorizado.' });
  const { token, exp } = criarToken(email, false);
  responder(req, res, 200, { token, email, papel, validado: false, expiraEm: new Date(exp).toISOString() });
}

// ---------------------------------------------------------------------------
// Firebase: custom token para o módulo Entregas (Firestore)
// ---------------------------------------------------------------------------
// Conta de serviço lida e validada na subida (ou na 1ª chamada); fica só em memória.
let contaFirebase = null; // {email, chave (KeyObject)} | false (inválida/ausente)

// Monta a conta a partir de client_email + private_key; devolve {conta} ou {etapa} da falha.
function montarContaFirebase(emailBruto, chaveBruta) {
  const email = typeof emailBruto === 'string' ? emailBruto.trim() : '';
  // A chave pode vir com "\n" literais (colada numa linha só) ou com quebras reais (inclusive \r\n).
  const pem = typeof chaveBruta === 'string'
    ? chaveBruta.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n').replace(/\r\n/g, '\n').trim()
    : '';
  if (!email || !pem) return { etapa: 'campos' };
  try {
    const chave = crypto.createPrivateKey({ key: pem, format: 'pem' });
    if (chave.asymmetricKeyType !== 'rsa') return { etapa: 'chave' };
    return { conta: { email, chave } };
  } catch (_) {
    return { etapa: 'chave' };
  }
}

// E-mail de conta de serviço e bloco PEM da chave (usados no último recurso e no diagnóstico).
const RE_EMAIL_CONTA_SERVICO = /[A-Za-z0-9._-]+@[A-Za-z0-9.-]+\.iam\.gserviceaccount\.com/;
const RE_BLOCO_PEM = /-----BEGIN (RSA )?PRIVATE KEY-----([\s\S]*?)-----END \1PRIVATE KEY-----/;

// Último recurso, independente da estrutura do JSON: acha o bloco PEM e o e-mail da conta de
// serviço em qualquer lugar do texto. Dentro do bloco, "\n", "\\n" (uma ou mais barras + n) e
// "\r" viram quebras; barras e aspas que sobraram saem; o PEM é remontado em linhas de 64.
// Devolve {conta} ou {etapa}.
function contaPorPem(t) {
  const mb = RE_BLOCO_PEM.exec(t);
  const me = RE_EMAIL_CONTA_SERVICO.exec(t);
  if (!mb || !me) return { etapa: 'campos' };
  const rotulo = (mb[1] || '') + 'PRIVATE KEY';
  const corpo = mb[2]
    .replace(/\\+[nr]/g, '\n')
    .replace(/[\\"']/g, '')
    .split(/\r?\n|\r/).map((l) => l.trim()).join('')
    .replace(/\s+/g, '');
  if (!corpo || !/^[A-Za-z0-9+/]+={0,2}$/.test(corpo)) return { etapa: 'chave' };
  const linhas = corpo.match(/.{1,64}/g).join('\n');
  const pem = '-----BEGIN ' + rotulo + '-----\n' + linhas + '\n-----END ' + rotulo + '-----\n';
  return montarContaFirebase(me[0], pem);
}

// Lê FIREBASE_SERVICE_ACCOUNT de forma tolerante. Tenta, nesta ordem: JSON direto (já sem BOM,
// espaços e aspas em volta), base64 (padrão ou url-safe), extração por expressão regular
// (JSON com quebras de linha reais dentro das strings, que o JSON.parse recusa) e, por último,
// o bloco PEM + e-mail da conta de serviço achados em qualquer lugar do texto (caminho 'pem').
// Devolve {conta, caminho} ou {etapa} = até onde chegou ('json' | 'campos' | 'chave').
function lerContaFirebase(bruto) {
  const ORDEM = { json: 0, campos: 1, chave: 2 };
  let etapa = 'json';
  const anotar = (e) => { if (ORDEM[e] > ORDEM[etapa]) etapa = e; };
  const tirarBom = (t) => String(t).replace(/^﻿/, '').trim();

  let v = tirarBom(bruto);
  let caminho = 'json';
  // Valor inteiro entre aspas simples.
  if (v.length >= 2 && v[0] === "'" && v[v.length - 1] === "'") {
    v = tirarBom(v.slice(1, -1));
    caminho = 'aspas';
  } else if (v.length >= 2 && v.startsWith('"{') && v[v.length - 1] === '"') {
    // String JSON com o JSON escapado dentro ("{\"type\":...}").
    try {
      const interno = JSON.parse(v);
      if (typeof interno === 'string') v = tirarBom(interno);
    } catch (_) {
      v = tirarBom(v.slice(1, -1).replace(/\\"/g, '"'));
    }
    caminho = 'aspas';
  }

  const deObjeto = (j, cam) => {
    if (!j || typeof j !== 'object') return null;
    const r = montarContaFirebase(j.client_email, j.private_key);
    if (r.conta) return { conta: r.conta, caminho: cam };
    anotar(r.etapa);
    return null;
  };
  const porRegex = (t, cam) => {
    const me = /"client_email"\s*:\s*"([^"]+)"/.exec(t);
    const mk = /"private_key"\s*:\s*"([\s\S]*?)"\s*[,}]/.exec(t);
    if (!me && !mk) return null;
    const r = montarContaFirebase(me ? me[1] : '', mk ? mk[1] : '');
    if (r.conta) return { conta: r.conta, caminho: cam };
    anotar(r.etapa);
    return null;
  };

  // 1) JSON direto.
  try {
    const ok = deObjeto(JSON.parse(v), caminho);
    if (ok) return ok;
  } catch (_) { /* segue para as próximas tentativas */ }

  // 2) base64 (padrão ou url-safe), só se não parece JSON.
  if (!v.startsWith('{')) {
    const limpo = v.replace(/\s+/g, '');
    if (limpo && /^[A-Za-z0-9+/_-]+={0,2}$/.test(limpo)) {
      const texto = tirarBom(Buffer.from(limpo.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
      if (texto.startsWith('{')) {
        try {
          const ok = deObjeto(JSON.parse(texto), 'base64');
          if (ok) return ok;
        } catch (_) {
          const ok = porRegex(texto, 'base64');
          if (ok) return ok;
        }
      }
    }
  }

  // 3) Expressão regular sobre o texto (quebras de linha reais dentro das strings).
  const ok = porRegex(v, 'regex');
  if (ok) return ok;

  // 4) Último recurso: bloco PEM + e-mail da conta de serviço, sem depender do JSON
  //    (no valor original e no desembrulhado).
  for (const t of [v, tirarBom(bruto)]) {
    const r = contaPorPem(t);
    if (r.conta) return { conta: r.conta, caminho: 'pem' };
    anotar(r.etapa);
  }
  return { etapa };
}

function obterContaFirebase() {
  if (contaFirebase !== null) return contaFirebase || null;
  contaFirebase = false;
  if (!FIREBASE_SERVICE_ACCOUNT.trim()) {
    console.error('[mellpe] FIREBASE_SERVICE_ACCOUNT não definida: /auth/firebase-token indisponível.');
    return null;
  }
  const r = lerContaFirebase(FIREBASE_SERVICE_ACCOUNT);
  if (r.conta) {
    contaFirebase = r.conta;
    console.log('[mellpe] Conta de serviço do Firebase carregada (caminho: ' + r.caminho + ').');
    return contaFirebase;
  }
  // Diagnóstico só com metadados: nunca o conteúdo, trechos, e-mail ou chave.
  const v = FIREBASE_SERVICE_ACCOUNT;
  const sv = v.replace(/^﻿/, '').trim();
  const c0 = sv.charAt(0);
  const tipoPrimeiroCaractere = c0 === '{' ? 'chave' : c0 === '"' ? 'aspasDuplas' : c0 === "'" ? 'aspasSimples'
    : /[A-Za-z]/.test(c0) ? 'letra' : /[0-9]/.test(c0) ? 'digito' : 'outro';
  const bloco = RE_BLOCO_PEM.exec(v);
  console.error('[mellpe] FIREBASE_SERVICE_ACCOUNT inválida: /auth/firebase-token indisponível. Diagnóstico: ' +
    JSON.stringify({
      tamanho: v.length,
      comecaComChave: sv.startsWith('{'),
      temPrivateKey: v.includes('"private_key"'),
      temBeginPrivateKey: v.includes('BEGIN PRIVATE KEY'),
      temClientEmail: v.includes('"client_email"'),
      quebrasDeLinha: (v.match(/\n/g) || []).length,
      etapa: r.etapa,
      temEndPrivateKey: /-----END (RSA )?PRIVATE KEY-----/.test(v),
      temEmailContaServico: RE_EMAIL_CONTA_SERVICO.test(v),
      temAspasEscapadas: v.includes('\\"'),
      tipoPrimeiroCaractere,
      tamanhoBlocoPem: bloco ? bloco[2].length : 0,
    }));
  return null;
}

// uid estável por e-mail, sem expor o e-mail como identificador.
function uidFirebase(email) {
  return 'u_' + crypto.createHash('sha256').update(String(email).toLowerCase()).digest('hex').slice(0, 40);
}

// Custom token do Firebase (JWT RS256), no formato da documentação oficial
// ("Create custom tokens using a third-party JWT library").
function criarTokenFirebase(conta, uid, claims) {
  const iat = Math.floor(Date.now() / 1000);
  const exp = iat + VALIDADE_TOKEN_FIREBASE_S;
  const cab = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const corpo = b64url(JSON.stringify({ iss: conta.email, sub: conta.email, aud: FIREBASE_AUD, iat, exp, uid, claims }));
  const assinatura = b64url(crypto.sign('RSA-SHA256', Buffer.from(cab + '.' + corpo), conta.chave));
  return { token: cab + '.' + corpo + '.' + assinatura, exp };
}

async function rotaTokenFirebase(req, res, s) {
  const conta = obterContaFirebase();
  if (!conta) {
    // Uma linha por recusa (sem e-mail nem conteúdo): antes só a 1ª chamada do processo deixava
    // rastro no log, e as seguintes respondiam 503 em silêncio.
    console.error('[mellpe] POST /auth/firebase-token → 503 firebase_indisponivel (implantação ' + IMPLANTACAO + ').');
    return responder(req, res, 503, { erro: 'firebase_indisponivel', mensagem: 'A conexão com o banco de entregas não está configurada.', implantacao: IMPLANTACAO });
  }
  const uid = uidFirebase(s.email);
  const { token, exp } = criarTokenFirebase(conta, uid, { papel: s.papel, email: s.email });
  responder(req, res, 200, { token, uid, expiraEm: new Date(exp * 1000).toISOString(), implantacao: IMPLANTACAO });
}

// ---------------------------------------------------------------------------
// Rotas de configuração
// ---------------------------------------------------------------------------
function configParaSessao(s) {
  const c = s.config;
  const sessao = { email: s.email, papel: s.papel, validado: s.validado };
  if (s.papel === 'admin') return Object.assign({}, c, { emailsServidor: EMAILS_SERVIDOR, sessao });
  // Conferente não vê parâmetros, grupos nem usuários; recebe só a configuração de Entregas.
  if (s.papel === 'conferente') return { entregas: c.entregas, sessao };
  return { parametros: c.parametros, grupos: c.grupos, entregas: c.entregas, sessao };
}

async function rotaGravarConfig(req, res, s) {
  if (s.papel !== 'admin') return responder(req, res, 403, { erro: 'Apenas administradores alteram as configurações.' });
  if (!s.validado) return responder(req, res, 403, { erro: 'precisa_codigo' });
  if (!repoConfigurado()) throw erro(500, 'Repositório de dados não configurado.');
  const corpo = await lerCorpo(req, LIMITE_CORPO_CONFIG);
  const entregasAtual = completarEntregas((await obterConfig()).entregas);
  const valida = validarConfig(corpo, entregasAtual);
  if (valida.entregas === undefined) valida.entregas = entregasAtual;
  valida.atualizadoEm = new Date().toISOString();
  valida.por = s.email;
  let gravada;
  try {
    gravada = await naFila(() => atualizarArquivo('config.json', () => valida, 'config: atualizada'));
  } catch (e) {
    if (e.codigo) throw e;
    throw erro(e.status === 409 ? 409 : 502, 'Falha ao gravar config.json.', {
      codigo: 'gravacao_falhou',
      publica: 'Não foi possível salvar as configurações agora. Nada foi alterado. Tente de novo.',
      interno: e.message,
    });
  }
  cacheConfig = { dados: completarConfig(gravada || valida), em: Date.now() };
  const papel = papelDe(cacheConfig.dados, s.email);
  responder(req, res, 200, configParaSessao({ email: s.email, validado: s.validado, papel: papel || s.papel, config: cacheConfig.dados }));
}

// ---------------------------------------------------------------------------
// Dados (vendas/compras)
// ---------------------------------------------------------------------------
async function listarMeses(tipo, ref) {
  const r = await gh(caminhoApi(tipo, ref));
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
  const ordenar = (a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  const mesesIntervalo = mesesEntre(de, ate);

  // Resultado da última montagem (a que virou commit): usado para responder e aquecer o cache.
  let info = null;
  let todasLinhas = null;

  // Relê, no commit `head`, todos os meses do tipo e o meta.json; aplica a substituição por
  // intervalo e devolve os meses do intervalo + meta.json para gravar no mesmo commit.
  async function montar(head) {
    const nomes = await listarMeses(tipo, head);
    const conteudo = new Map(); // 'AAAA-MM' → rows
    for (const nome of nomes) {
      const arq = await lerArquivo(tipo + '/' + nome, head);
      conteudo.set(nome.slice(0, 7), arq && arq.dados && Array.isArray(arq.dados.rows) ? arq.dados.rows : []);
    }

    const arquivos = [];
    for (const mes of mesesIntervalo) {
      const novas = porMes.get(mes) || [];
      const existe = conteudo.has(mes);
      if (!existe && !novas.length) continue; // mês sem arquivo e sem linhas: nada a fazer
      const antigas = existe ? conteudo.get(mes) : [];
      const todas = antigas.filter((l) => !(l[0] >= de && l[0] <= ate)).concat(novas);
      todas.sort(ordenar);
      conteudo.set(mes, todas); // mês existente que fica vazio continua gravado (com rows vazia)
      arquivos.push({ path: tipo + '/' + mes + '.json', dados: { cols: COLUNAS[tipo], rows: todas } });
    }

    // União de TODOS os meses do tipo, já com a substituição aplicada.
    const uniao = [];
    for (const mes of Array.from(conteudo.keys()).sort()) for (const l of conteudo.get(mes)) uniao.push(l);
    uniao.sort(ordenar);
    const novoInfo = {
      de: uniao.length ? uniao[0][0] : null,
      ate: uniao.length ? uniao[uniao.length - 1][0] : null,
      linhas: uniao.length,
      atualizadoEm: new Date().toISOString(),
      por: email,
    };
    const meta = await lerArquivo('meta.json', head);
    const metaAtual = meta && meta.dados && typeof meta.dados === 'object' ? meta.dados : {};
    arquivos.push({ path: 'meta.json', dados: Object.assign({}, metaAtual, { [tipo]: novoInfo }) });

    info = novoInfo;
    todasLinhas = uniao;
    return arquivos;
  }

  try {
    await naFila(() => gravarVariosAtomico(montar, 'dados: ' + tipo + ' ' + de + ' a ' + ate + ' (' + rows.length.toLocaleString('pt-BR') + ' linhas)'));
  } catch (e) {
    if (e.codigo) throw e;
    throw erro(e.status === 409 ? 409 : 502, 'Falha ao gravar ' + tipo + '.', {
      codigo: 'gravacao_falhou',
      publica: 'O envio não foi concluído. Nada foi alterado no repositório de dados. Tente de novo.',
      interno: e.message,
    });
  } finally {
    cache.delete(tipo);
  }

  // Aquece o cache com o que acabou de ser gravado (mesmo formato de carregarTipo).
  if (todasLinhas) {
    const json = Buffer.from(JSON.stringify({ cols: COLUNAS[tipo], rows: todasLinhas }));
    cache.set(tipo, { cols: COLUNAS[tipo], rows: todasLinhas, json, gzip: zlib.gzipSync(json) });
  }

  responder(req, res, 200, { ok: true, tipo, recebidas: rows.length, meta: info });
}

// meta.json com uma entrada para cada tipo que tem arquivos. Se faltar a entrada de um tipo
// (estado antigo/quebrado), devolve-a recalculada a partir dos dados — sem gravar nada no GET.
async function metaCoerente() {
  const arq = await lerArquivo('meta.json');
  const meta = arq && arq.dados && typeof arq.dados === 'object' && !Array.isArray(arq.dados) ? Object.assign({}, arq.dados) : {};
  for (const tipo of Object.keys(COLUNAS)) {
    if (meta[tipo] && typeof meta[tipo] === 'object') continue;
    const nomes = await listarMeses(tipo);
    if (!nomes.length) continue;
    const item = await carregarTipo(tipo);
    meta[tipo] = {
      de: item.rows.length ? item.rows[0][0] : null,
      ate: item.rows.length ? item.rows[item.rows.length - 1][0] : null,
      linhas: item.rows.length,
      atualizadoEm: null,
      por: null,
      recalculado: true,
    };
  }
  return meta;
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

  if (req.method === 'GET' && caminho === '/saude') return responder(req, res, 200, { ok: true, implantacao: IMPLANTACAO });
  if (req.method === 'GET' && caminho === '/auth/modo') return rotaModo(req, res);
  if (req.method === 'POST' && caminho === '/auth/enviar-codigo') return rotaEnviarCodigo(req, res);
  if (req.method === 'POST' && caminho === '/auth/verificar-codigo') return rotaVerificarCodigo(req, res);
  if (req.method === 'POST' && caminho === '/auth/entrar') return rotaEntrar(req, res);

  if (caminho === '/config' || caminho.startsWith('/dados/') || caminho === '/auth/firebase-token') {
    const s = await sessaoDe(req);
    if (!s) return responder(req, res, 401, { erro: 'Sessão inválida ou expirada.' });

    if (caminho === '/auth/firebase-token') {
      if (req.method === 'POST') return rotaTokenFirebase(req, res, s);
      return responder(req, res, 405, { erro: 'Método não permitido.' });
    }

    if (caminho === '/config') {
      if (req.method === 'GET') return responder(req, res, 200, configParaSessao(s));
      if (req.method === 'PUT') return rotaGravarConfig(req, res, s);
      return responder(req, res, 405, { erro: 'Método não permitido.' });
    }

    // Conferente só usa o módulo Entregas: nada de /dados/* (nem leitura).
    if (s.papel === 'conferente') {
      return responder(req, res, 403, { erro: 'sem_permissao', mensagem: 'Seu perfil não tem acesso a esses dados.' });
    }
    if (!repoConfigurado()) throw erro(500, 'Repositório de dados não configurado.');
    if (req.method === 'GET' && caminho === '/dados/meta') return responder(req, res, 200, await metaCoerente());
    const m = /^\/dados\/([a-z]+)$/.exec(caminho);
    if (m) {
      const tipo = m[1];
      if (!COLUNAS[tipo]) return responder(req, res, 400, { erro: 'Tipo inválido. Use vendas ou compras.' });
      if (req.method === 'GET') {
        const item = await carregarTipo(tipo);
        return enviarBuffer(req, res, 200, item.json, item.gzip);
      }
      if (req.method === 'PUT') return rotaGravarDados(req, res, tipo, s.email);
    }
  }

  responder(req, res, 404, { erro: 'Rota não encontrada.' });
}

const servidor = http.createServer((req, res) => {
  tratar(req, res).catch((e) => {
    const status = e && e.status ? e.status : 500;
    // Log só com rota, status e detalhe técnico (caminho/HTTP) — nunca dados, tokens ou e-mails.
    if (status >= 500 || e.codigo) console.error('[mellpe] Erro ' + status + ' em ' + req.method + ' ' + req.url.split('?')[0] + ': ' + (e.interno || (e && e.message)));
    // Para o cliente: {erro, mensagem}. 5xx sem mensagem pública recebem um texto genérico.
    const mensagem = e.publica || (status < 500 && e.status ? e.message : MSG_ERRO_INTERNO);
    if (!res.headersSent) responder(req, res, status, { erro: e.codigo || mensagem, mensagem });
    else res.end();
  });
});

servidor.listen(PORT, () => {
  console.log('[mellpe] Proxy ouvindo na porta ' + PORT + ' (implantação ' + IMPLANTACAO + ').');
  // Lê e valida a conta de serviço do Firebase já na subida: cada implantação registra no log,
  // logo de início, se /auth/firebase-token vai funcionar (sem depender da 1ª chamada).
  obterContaFirebase();
});
