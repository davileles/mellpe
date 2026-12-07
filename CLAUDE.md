# CLAUDE.md — Dashboard Mellpe Alimentos

Dashboard web da Mellpe Alimentos (atacadista de hortifruti na Ceasa-MG; carro-chefe batata-doce roxa e branca).
Substitui a planilha Excel do gerente. Tudo em PT-BR (interface, comentários, commits).

## Regra nº 1: este repositório é PÚBLICO
GitHub Pages serve a raiz. **Nenhum dado da empresa entra aqui** (nomes de clientes/fornecedores, valores, planilhas, previews).
Os dados ficam no repo privado `davileles/mellpe-dados`, lido e gravado só pelo proxy.
O `.gitignore` bloqueia `preview*.html`, `amostra/`, `*.xlsx`, `*.xlsm`, `node_modules`.

## Arquivos
| Arquivo | O que é |
|---|---|
| `index.html` | Página única (HTML+CSS+JS): login por código, abas Semana · Produtos · Clientes · Boletos · Custos · Dados. Sem framework, sem build. Chart.js 4.4.1 (cdnjs) e SheetJS 0.18.5 (jsdelivr) por CDN. |
| `logo.jpg` | Logo (preta, fundo branco). Sempre sobre bloco branco, sem recolorir. |
| `proxy/server.js` | Proxy Node 20 **sem dependências** (http, crypto, zlib, fetch nativos) → Railway. |
| `proxy/package.json` | `npm start` = `node server.js`. |
| `tools/gerar-preview.py` | Gera HTML de preview com dados embutidos (saída FORA do repo). |

## Proxy — variáveis de ambiente (Railway)
`RESEND_API_KEY`, `EMAIL_FROM`, `ALLOWED_EMAILS` (vírgula), `SESSION_SECRET` (obrigatória; trocar derruba todas as sessões),
`GITHUB_TOKEN` (acesso de escrita ao repo de dados), `GITHUB_REPO_DADOS` (ex.: `davileles/mellpe-dados`), `ALLOWED_ORIGINS` (vírgula; ex.: a URL do GitHub Pages), `PORT`.

## Proxy — rotas (JSON; CORS só para ALLOWED_ORIGINS; OPTIONS → 204)
- `GET /saude` → `{ok:true}`
- `POST /auth/enviar-codigo {email}` → sempre `{ok:true}`. Se o e-mail está em ALLOWED_EMAILS: código de 6 dígitos (`crypto.randomInt`), 10 min, em memória, enviado pelo Resend. 1 envio por e-mail a cada 60 s.
- `POST /auth/verificar-codigo {email,codigo}` → máx. 5 tentativas por código, `timingSafeEqual`; sucesso → `{token,email,expiraEm}`. Token = `base64url({e,exp}).HMAC-SHA256(SESSION_SECRET)`, 30 dias. E-mail retirado de ALLOWED_EMAILS perde o acesso na hora.
- Com `Authorization: Bearer <token>`:
  - `GET /dados/meta` → `meta.json` do repo de dados (ou `{}`).
  - `GET /dados/vendas|compras` → `{cols,rows}` juntando `tipo/AAAA-MM.json`. Cache em memória por tipo (invalidado no PUT). gzip quando aceito.
  - `PUT /dados/vendas|compras {de,ate,rows}` → **substituição por intervalo**: para cada mês de `de` a `ate`, relê o arquivo (SHA fresco), remove linhas com `de <= d <= ate`, acrescenta as novas do mês, ordena por data e grava. Depois atualiza `meta.json` (`{vendas:{de,ate,linhas,atualizadoEm,por}, compras:{...}}`). Valida tipo, datas, nº de colunas, linhas dentro do intervalo, corpo ≤ 25 MB, até 36 meses. Conflito de SHA (409/422) → relê e tenta mais 1 vez.
- Arquivos > 1 MB: a Contents API vem sem conteúdo; o proxy busca pelo blob (`/git/blobs/{sha}`).
- Nunca logar token, código ou dados.

## Formato de dados (repo privado e preview)
```
vendas:  ["d","ped","prod","un","qt","pu","sub","desc","tot","cli","forn","cid","ent"]
compras: ["d","orc","nf","forn","origem","tot","vol"]
```
`d` = 'AAAA-MM-DD'; `ped` string; `cid` (venda) e `origem` (compra) usam os mesmos valores e são a chave do cruzamento compra × venda.
**Nunca cruzar por nome de fornecedor** (os nomes não batem entre as duas bases). Todas as linhas contam (ent S e N).
Repo de dados: `vendas/AAAA-MM.json`, `compras/AAAA-MM.json` (cada um `{cols,rows}`) e `meta.json`.

## Regras de cálculo (front)
- Datas como string; nunca `new Date('AAAA-MM-DD')`. Contas por componentes/UTC.
- Semana = segunda a sábado; domingo soma na segunda ("Dom/Seg"). Pedido = `ped` distinto; ticket = receita ÷ pedidos.
- Mês parcial: se o mês é o último com dados e não acabou, compara com o anterior na mesma janela (dia 1 a N) e mostra "Mês parcial: 01 a N".
- `grupoDoProduto(prod)` é a única fonte de grupo (regras na SPEC; cores fixas em `CORES_GRUPO`). Macrogrupo Batata-doce × Outros produtos. Em gráficos, grupos < 2% do período → "Demais".
- Semana: Resultado = (Venda − Compra) − custo por volume × volumes comprados (custo padrão 10, salvo em localStorage `mellpe.custoVolume`).
- Clientes: novos = primeira compra do histórico no mês; pararam = compraram no mês anterior (inteiro) e não no mês; queda decomposta em efeito frequência `(pN−pA)×tA` e efeito ticket `(tN−tA)×pN`.

## Upload (aba Dados)
- SheetJS lê `.xlsx/.xls/.csv` no navegador. Cabeçalho achado por nome (tolerante a maiúsculas, acentos, pontos, espaços, `º`), na primeira aba que o tiver.
  Vendas: ENT. OK, DATA, PEDIDO, PRODUTO, UN, QTDE, P.UNIT, SUBTOTAL, DESCONTO, (P. UNIT DESC ignorada), TOTAL, CLIENTE, FORNECEDOR, CIDADE.
  Compras: EMISSÃO, Nº ORÇAMENTO, Nº NF-e, NOME, origem, TOTAL, REPROCESSADO (= volumes).
- Datas: lidas com `cellDates:false` (serial do Excel convertido por aritmética de dias a partir de 30/12/1899, sem fuso); também aceita `dd/mm/aaaa`, `AAAA-MM-DD` e objetos Date.
- Linhas sem data válida são ignoradas (elimina a linha de totais do fim do relatório do robô). PEDIDO numérico vira string inteira ("230633").
- O arquivo real do robô (RoboEXCEL) é `.xls` antigo, aba "Excel", ordenado por cliente; o intervalo é min/max das datas.
- Resumo para confirmar (linhas, período, total, quantidade) → `PUT /dados/:tipo` → recarrega.
- "Escolher pasta"/"Atualizar da pasta" (File System Access API, handle no IndexedDB `mellpe`/`kv`) só aparece onde `showDirectoryPicker` existe (Chrome/Edge desktop).

## Preview
`python3 tools/gerar-preview.py <dados.json> <saida.html>` injeta `window.__MELLPE_PREVIEW__` (JSON gzip em base64) antes de `<script id="app-main">` e embute a logo.
No preview não há login; uploads só alteram a memória (selo "Preview — dados de exemplo"). **Nunca commitar o preview.**

## Validação antes de commitar
1. `node --check proxy/server.js`
2. Extrair os `<script>` inline do `index.html`, concatenar e `node --check`; conferir à mão ordem de declarações (TDZ) e nomes.
3. Testar o proxy com `fetch` substituído (sem rede) e o front com Chromium headless sobre o preview.
4. `git status` + grep para garantir que nenhum dado real entrou.

## Onde roda
- Página: GitHub Pages do repo `mellpe` → `https://davileles.github.io/mellpe/`.
- Proxy: Railway, projeto `mellpe`, serviço `mellpe-proxy` (raiz `/proxy`, healthcheck `/saude`, redeploy só quando muda `proxy/**`) → `https://mellpe-proxy-production.up.railway.app` (é o `API_BASE` do `index.html`).
- Dados: repo privado `davileles/mellpe-dados`.

## Pendências
- Variáveis secretas do proxy que o Davi preenche no Railway: `RESEND_API_KEY`, `EMAIL_FROM`, `GITHUB_TOKEN` (escrita em `mellpe-dados`).
- Abas Boletos e Custos aguardam definição de como os dados saem do sistema.
- Compras: definir de onde sai o relatório (o robô só exporta vendas por item).
