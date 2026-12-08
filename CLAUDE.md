# CLAUDE.md — Painel de Gestão Mellpe Alimentos

Painel web da Mellpe Alimentos (atacadista de hortifruti na Ceasa-MG; carro-chefe batata-doce roxa e branca).
Módulos: **Dashboard** (substitui a planilha Excel do gerente) e **Entregas** (conferência de entrega por bipagem; etapa 1 = base de conexão).
Tudo em PT-BR (interface, comentários, commits).

## Regra nº 1: este repositório é PÚBLICO
GitHub Pages serve a raiz. **Nenhum dado da empresa entra aqui** (nomes de clientes/fornecedores, valores, planilhas, previews).
Os dados ficam no repo privado `davileles/mellpe-dados`, lido e gravado só pelo proxy.
**Onde fica cada dado**: dados de **Entregas** ficam no **Firestore** (projeto Firebase `mellpe`, banco `(default)`, southamerica-east1); dados do **Dashboard** (vendas, compras, meta) e o `config.json` continuam no repo privado. Nunca misturar.
O `.gitignore` bloqueia `preview*.html`, `amostra/`, `*.xlsx`, `*.xlsm`, `node_modules`.

## Como trabalhar neste repositório (vale para qualquer pessoa e qualquer sessão do Claude)
Mais de uma pessoa trabalha aqui, cada uma com o seu Claude. Estas regras valem para todas.
- **Idioma**: responder e escrever sempre em português (PT-BR): interface, comentários e mensagens de commit.
- **Antes de editar**: `git fetch origin main` e partir do estado atual da `main`. Nunca editar a partir de cópia antiga nem reescrever `index.html` ou `proxy/server.js` inteiros a partir de saída de ferramenta (pode vir cortada): usar patches pontuais.
- **Commit e push direto na `main`**, sem branch e sem pull request. Antes de enviar: validar (seção "Validação antes de commitar"), mostrar à pessoa o que muda (arquivo + resumo) e esperar o OK dela.
- **Push recusado** → `git pull --rebase origin main` e enviar de novo. **Nunca `push --force`**: outra pessoa pode ter publicado nesse meio-tempo.
- **Todo push publica em produção**: a página sai no GitHub Pages em 1 a 10 minutos; mudança em `proxy/**` faz o Railway publicar o proxy sozinho. Não pedir redeploy manual.
- **Nada fixo no código**: todo parâmetro, lista ou regra de negócio tem que ser ajustável por tela dentro de Configurações (gravado no `config.json`). Valor fixo só como padrão inicial.
- **Dados e segredos**: o repositório de dados (`mellpe-dados`) e o Railway são acessados só pelo Davi. Quem não tem esse acesso trabalha no código e testa pelo preview com dados fictícios (seção "Preview") ou pelo painel publicado. Precisou de variável de ambiente nova, mudança no Railway ou ajuste direto nos dados: pedir ao Davi. Nunca colocar token, senha, e-mail de pessoa ou dado da empresa neste repositório.
- **Quem entra no painel** é definido em Configurações › Acesso (ou pelo Davi), nunca no código.
- **Documentação junto**: mudou arquitetura, rota, regra de cálculo ou regra de negócio → atualizar este `CLAUDE.md` no mesmo commit.
- **Visual**: seguir a seção "Design system" (tokens, componentes, ícones Phosphor); não criar estilo paralelo.

## Arquivos
| Arquivo | O que é |
|---|---|
| `index.html` | Página única (HTML+CSS+JS): login (com ou sem código), menu lateral de **módulos** (Módulos: Dashboard, com as telas Semana · Produtos · Clientes · Boletos · Custos, e Entregas; Sistema: Importar dados e Configurações, esta só admin). Sem framework, sem build. Chart.js 4.4.1 (cdnjs), SheetJS 0.18.5 (jsdelivr) e Montserrat (Google Fonts) por CDN; SDK web do Firebase (gstatic) só sob demanda, ao abrir Entregas. |
| `logo.jpg` | Logo (preta, fundo branco). Sempre sobre bloco branco, sem recolorir. |
| `proxy/server.js` | Proxy Node 20 **sem dependências** (http, crypto, zlib, fetch nativos) → Railway. |
| `proxy/package.json` | `npm start` = `node server.js`. |
| `tools/gerar-preview.py` | Gera HTML de preview com dados embutidos (saída FORA do repo). |
| `firestore.rules` | Regras de segurança do Firestore (referência versionada). **Publicação manual** no console do Firebase (Firestore Database › Regras › Publicar): mudou o arquivo, publique lá. |

## Proxy — variáveis de ambiente (Railway)
`RESEND_API_KEY`, `EMAIL_FROM`, `ALLOWED_EMAILS` (vírgula), `SESSION_SECRET` (obrigatória; trocar derruba todas as sessões),
`GITHUB_TOKEN` (acesso de escrita ao repo de dados), `GITHUB_REPO_DADOS` (ex.: `davileles/mellpe-dados`), `GITHUB_BRANCH_DADOS` (opcional; vazio = branch padrão do repo, descoberto pela API e guardado em memória), `ALLOWED_ORIGINS` (vírgula; ex.: a URL do GitHub Pages), `PORT`,
`FIREBASE_SERVICE_ACCOUNT` (conteúdo inteiro do JSON da conta de serviço do Firebase; usado só para emitir custom tokens de Entregas. Lida e validada na 1ª chamada de `/auth/firebase-token` e guardada em memória (`client_email` + `private_key`). Leitura tolerante, nesta ordem, parando na primeira que der `client_email` e `private_key` RSA válidos: (1) normaliza: tira BOM e espaços das pontas e desembrulha o valor inteiro entre aspas simples ou a string JSON entre aspas duplas (`"{\"type\":…}"`); (2) `JSON.parse` direto (uma linha ou formatado); (3) se não começa com `{`, base64 (padrão ou url-safe) e `JSON.parse`; (4) extração por expressão regular de `client_email` e `private_key` (JSON com quebras de linha reais dentro das strings, que o `JSON.parse` recusa); (5) último recurso, independente da estrutura do JSON (caminho `pem`): acha em qualquer lugar do texto o bloco entre `-----BEGIN PRIVATE KEY-----` e `-----END PRIVATE KEY-----` (ou `RSA PRIVATE KEY`) e o primeiro e-mail `…@….iam.gserviceaccount.com`; no bloco, uma ou mais barras invertidas seguidas de `n` ou `r` viram quebra, barras e aspas que sobraram saem, e o PEM é remontado (cabeçalho, base64 em linhas de 64, rodapé) e aberto com `crypto.createPrivateKey` (tem que ser RSA). Na chave, `\n` literais viram quebras reais e `\r\n` vira `\n`. Deu certo → log `[mellpe] Conta de serviço do Firebase carregada (caminho: json|aspas|base64|regex|pem).`. Ausente ou inválida → essa rota responde 503, o resto do proxy funciona normalmente; inválida → uma linha de diagnóstico só com metadados (`tamanho`, `comecaComChave`, `temPrivateKey`, `temBeginPrivateKey`, `temClientEmail`, `quebrasDeLinha`, `etapa`: `json` = não leu como JSON, `campos` = faltou `client_email`/`private_key` (ou bloco PEM/e-mail da conta de serviço), `chave` = chave não abre ou não é RSA; `temEndPrivateKey`, `temEmailContaServico`, `temAspasEscapadas` (contém `\"`), `tipoPrimeiroCaractere` (`chave`|`aspasDuplas`|`aspasSimples`|`letra`|`digito`|`outro`, nunca o caractere) e `tamanhoBlocoPem` (caracteres entre BEGIN e END, ou 0)). O resultado fica em cache até o próximo deploy. Conteúdo nunca logado (nem trechos, nem o e-mail da conta, nem a chave).)
**`ALLOWED_EMAILS` = administradores de emergência**: são SEMPRE admins autorizados, mesmo fora da lista de usuários da config (aparecem na tela como "definido no servidor", sem botão de remover). Quem pode entrar além deles fica em `config.json`.

## Configuração persistida: `config.json` no repo de dados
```
{ "v":1,
  "acesso": { "validacaoEmail": true, "usuarios": [ {"email":"x@y.com","papel":"admin"|"conferente"|"usuario"} ] },
  "parametros": { "custoPorVolume": 10 },
  "grupos": [ { "nome":"Batata-doce roxa", "macro":"Batata-doce"|"Outros produtos", "cor":"#7A3E7E",
                "regras":[ {"tipo":"comeca"|"contem"|"palavra", "texto":"ROXA"} ] }, ... ],
  "atualizadoEm": ISO, "por": email }
```
- Papéis: `admin` (vê tudo, envia dados, altera Configurações), `usuario` (vê os painéis e envia dados; não vê Configurações) e `conferente` (só o módulo Entregas).
- **Conferente**: o proxy recusa `/dados/*` (GET e PUT → 403 `{erro:'sem_permissao', mensagem:'Seu perfil não tem acesso a esses dados.'}`); `GET /config` devolve só `sessao`; `PUT /config` continua só admin. No front, o menu mostra só Entregas (sem Dashboard, Importar dados, Configurações nem a pílula "Dados até"), qualquer rota cai em `#entregas` e a carga inicial chama só `GET /config` (nunca `/dados/*`). Se o papel guardado no navegador estiver desatualizado e o proxy responder `sem_permissao`, o front recarrega só a sessão e segue como conferente.
- **Bootstrap**: sem `config.json` vale o padrão (validação ligada; usuários = e-mails de `ALLOWED_EMAILS` como admin; custo 10; grupos padrão). Nada é gravado até o 1º "Salvar".
- O proxy guarda a config em cache (recarrega a cada 60 s; o PUT atualiza o cache na hora).
- **Semente duplicada**: `GRUPOS_PADRAO` (e o custo padrão 10) existe IGUAL em `index.html` e em `proxy/server.js`. Mudou um, mude o outro. As regras padrão reproduzem exatamente o agrupamento da v1 (o texto `"BETE "` termina com espaço de propósito).
- Regras de grupo: produto e texto normalizados (maiúsculas, sem acento, espaços colapsados; o texto da regra não é aparado nas pontas). `comeca` = começa com; `contem` = contém; `palavra` = palavra inteira (não encostada em letra A–Z). Vale a 1ª regra que casar, na ordem dos grupos. Sem regra → 1ª palavra do produto como grupo, macro "Outros produtos", cor automática. Nomes reservados: "Demais", "Outros produtos".

## Proxy — rotas (JSON; CORS só para ALLOWED_ORIGINS; OPTIONS → 204)
- `GET /saude` → `{ok:true}`
- `GET /auth/modo` (pública) → `{validacaoEmail}`.
- `POST /auth/enviar-codigo {email}` → sempre `{ok:true}`. Se o e-mail é autorizado (config + servidor): código de 6 dígitos (`crypto.randomInt`), 10 min, em memória, enviado pelo Resend. 1 envio por e-mail a cada 60 s. Funciona SEMPRE, mesmo com a validação desligada.
- `POST /auth/verificar-codigo {email,codigo}` → máx. 5 tentativas por código, `timingSafeEqual`; sucesso → `{token,email,papel,validado:true,expiraEm}`.
- `POST /auth/entrar {email}` → só com validação DESLIGADA (ligada → 400 `validacao_ligada`). Autorizado → `{token,email,papel,validado:false,expiraEm}`; senão 401 genérico. Limites: 10 tentativas por IP e 5 por e-mail a cada 10 min (depois 429). IP = último item de `X-Forwarded-For` (o que o proxy do Railway acrescenta).
- **Token** = `base64url({e,exp,v}).HMAC-SHA256(SESSION_SECRET)`, 30 dias. `v=true` quando o login foi por código.
- Em toda rota autenticada (`Authorization: Bearer <token>`): o e-mail tem que continuar autorizado (remover da lista derruba a sessão na hora) e, **com a validação ligada, tokens `v=false` são recusados (401)** — religar a validação derruba quem entrou sem código.
  - `GET /config` → admin: config inteira + `emailsServidor` + `sessao {email,papel,validado}`; usuário: só `parametros`, `grupos` e `sessao`; conferente: só `sessao`.
  - `POST /auth/firebase-token` → (qualquer papel) `{token, uid, expiraEm}`. `token` = **custom token do Firebase**: JWT RS256 assinado com `crypto` nativo pela chave da conta de serviço; header `{alg:'RS256',typ:'JWT'}`; payload `{iss: client_email, sub: client_email, aud: 'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit', iat, exp: iat+3600, uid, claims:{papel, email}}` (formato da documentação oficial "Create custom tokens using a third-party JWT library"; o mesmo que o `firebase-admin` gera). `uid` = `'u_' + sha256(e-mail em minúsculas)` em hex, 40 primeiros caracteres (estável por e-mail, sem expor o e-mail). Sem `FIREBASE_SERVICE_ACCOUNT` ou com ela inválida → 503 `{erro:'firebase_indisponivel', mensagem:'A conexão com o banco de entregas não está configurada.'}`. Outro método → 405.
  - `PUT /config` → só admin com token `v=true` (senão 403; admin sem código → `{erro:'precisa_codigo'}`). Valida e-mails (formato, minúsculos, sem repetir), papel, pelo menos 1 admin contando os do servidor, `custoPorVolume` ≥ 0, grupos (nome único não vazio até 40, macro válido, cor `#RRGGBB`, 1 a 30 regras com tipo válido e texto não vazio até 60), até 200 usuários e 100 grupos, corpo ≤ 512 KB. Grava pela Contents API com SHA fresco, com `atualizadoEm` e `por`; passa pela **fila de escrita**; conflito (409/422) → relê e tenta de novo, até 3 tentativas com espera de 0,5 s e 1 s.
  - `GET /dados/meta` → `meta.json` do repo de dados (ou `{}`). Se faltar a entrada de um tipo que tem arquivos (estado antigo/quebrado), ela é devolvida **recalculada dos dados** (`de, ate, linhas`, `atualizadoEm`/`por` nulos, `recalculado:true`) — o GET nunca grava nada.
  - `GET /dados/vendas|compras` → `{cols,rows}` juntando `tipo/AAAA-MM.json`. Cache em memória por tipo (invalidado no PUT). gzip quando aceito.
  - `PUT /dados/vendas|compras {de,ate,rows}` → **substituição por intervalo em UM ÚNICO commit atômico** (Git Data API, `gravarVariosAtomico`): lê o head do branch, relê nesse commit todos os `tipo/AAAA-MM.json` e o `meta.json`, e para cada mês de `de` a `ate` remove linhas com `de <= d <= ate`, acrescenta as novas do mês e ordena por data (mês sem arquivo e sem linhas não gera arquivo; mês existente que fica vazio é gravado com `rows` vazia). `meta.json` (`{vendas:{de,ate,linhas,atualizadoEm,por}, compras:{...}}`) é calculado da união de todos os meses do tipo e entra no **mesmo commit** (blobs → árvore com `base_tree` → commit → `PATCH` do ref com `force:false`). Ou grava tudo, ou nada: não existe mais estado parcial. Se o branch andou (409/422 no ref), recomeça relendo tudo a partir da nova ponta: até 3 tentativas com espera de 0,5 s e 1 s; esgotou → 409 `{erro:'gravacao_falhou', mensagem:'O envio não foi concluído. Nada foi alterado…'}`; outras falhas do GitHub → 502 com a mesma mensagem (o detalhe técnico vai só para o log). Mensagem do commit: `dados: <tipo> <de> a <ate> (16.335 linhas)` — sem nomes nem valores. Passa pela **fila de escrita**. Valida tipo, datas, nº de colunas, linhas dentro do intervalo, corpo ≤ 25 MB, até 36 meses. (Antes era um commit por mês pela Contents API, o que dava HTTP 409 em uploads de vários meses.)
  - `/dados/*` vale para admin e usuário; conferente → 403 `sem_permissao`.
- **Fila de escrita**: toda gravação no repo de dados (`PUT /dados/*` e `PUT /config`) passa por uma fila em memória, uma por vez, em ordem de chegada. Quem chega durante outra gravação espera a vez (não recebe erro). Se esperar mais que `FILA_ESPERA_MS` (opcional; padrão 120 s) → 503 `{erro:'fila_ocupada', mensagem:'Outro envio está em andamento; tente de novo em instantes. Nada foi alterado.'}`. A fila é por processo: o serviço tem que rodar com **1 réplica**.
- **Erros**: respostas de erro são `{erro, mensagem}`; `erro` é um código curto quando existe (`gravacao_falhou`, `fila_ocupada`, `precisa_codigo`, `validacao_ligada`, `sem_permissao`, `firebase_indisponivel`) e `mensagem` é o texto para a tela. 5xx nunca expõem caminho/HTTP do GitHub para o cliente (vão só para o log, sem dados).
- Arquivos > 1 MB: a Contents API vem sem conteúdo; o proxy busca pelo blob (`/git/blobs/{sha}`).
- Nunca logar token, código, e-mails tentados, dados ou o conteúdo de `FIREBASE_SERVICE_ACCOUNT`.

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
- `grupoDoProduto(prod)` é a única fonte de grupo e lê `config.grupos` (regras, macrogrupo e cor). Macrogrupo Batata-doce × Outros produtos. Em gráficos, grupos < 2% do período → "Demais". O gráfico de mix mostra os grupos do macro Batata-doce (na ordem da config) + "Outros produtos".
- Semana: Resultado = (Venda − Compra) − custo por volume × volumes comprados. O custo padrão vem de `config.parametros.custoPorVolume`; o campo de Dashboard › Semana é só simulação (não grava).
- Clientes: novos = primeira compra do histórico no mês; pararam = compraram no mês anterior (inteiro) e não no mês; queda decomposta em efeito frequência `(pN−pA)×tA` e efeito ticket `(tN−tA)×pN`.

## Importar dados (módulo `importar`, antiga seção Dados)
- SheetJS lê `.xlsx/.xls/.csv` no navegador. Cabeçalho achado por nome (tolerante a maiúsculas, acentos, pontos, espaços, `º`), na primeira aba que o tiver.
  Vendas: ENT. OK, DATA, PEDIDO, PRODUTO, UN, QTDE, P.UNIT, SUBTOTAL, DESCONTO, (P. UNIT DESC ignorada), TOTAL, CLIENTE, FORNECEDOR, CIDADE.
  Compras: EMISSÃO, Nº ORÇAMENTO, Nº NF-e, NOME, origem, TOTAL, REPROCESSADO (= volumes).
- Datas: lidas com `cellDates:false` (serial do Excel convertido por aritmética de dias a partir de 30/12/1899, sem fuso); também aceita `dd/mm/aaaa`, `AAAA-MM-DD` e objetos Date.
- Linhas sem data válida são ignoradas (elimina a linha de totais do fim do relatório do robô). PEDIDO numérico vira string inteira ("230633").
- O arquivo real do robô (RoboEXCEL) é `.xls` antigo, aba "Excel", ordenado por cliente; o intervalo é min/max das datas.
- Resumo para confirmar (linhas, período, total, quantidade) → `PUT /dados/:tipo` → recarrega.
- **Um envio por vez**: enquanto um envio está em andamento, as duas áreas de upload, os botões da pasta, os Confirmar e os Cancelar ficam bloqueados, com a faixa "Enviando vendas… não feche a página" (e aviso do navegador se tentar fechar a aba).
- **Falha no envio**: aviso de erro persistente no cartão do tipo ("O envio não foi concluído. Nada foi alterado. Tente de novo.") e botão **Tentar de novo**, que reenvia as linhas já lidas sem escolher o arquivo outra vez.
- **"Dados até" e situação da mesma fonte**: `situacaoDe(tipo)` calcula período e linhas dos dados carregados (e pega quando/quem do meta); o topo usa `situacaoDe('vendas').ate`. Os dois nunca se contradizem.
- "Escolher pasta"/"Atualizar da pasta" (File System Access API, handle no IndexedDB `mellpe`/`kv`) só aparece onde `showDirectoryPicker` existe (Chrome/Edge desktop).

## Entregas (módulo `entregas`, dados no Firestore)
- **Etapa 1 (base)**: só a conexão. Cargas, etiquetas, pedidos e bipagem vêm nas próximas etapas (cada uma acrescenta coleções em `firestore.rules`).
- Visível para admin, usuário e conferente. Um painel: `entregas-situacao` ("Situação da conexão"), rota `#entregas`.
- **SDK carregado sob demanda**: só ao abrir Entregas, por `import()` dinâmico dos módulos ESM oficiais `https://www.gstatic.com/firebasejs/<versão>/firebase-app.js`, `firebase-auth.js`, `firebase-firestore.js`. A versão fica fixada na constante única **`FIREBASE_SDK_VERSAO`** (hoje `13.4.0`) no bloco "Módulo Entregas" do `index.html`, junto com `FIREBASE_CONFIG` (configuração pública do app web; não é segredo — o acesso é controlado pelas regras). O Dashboard não depende do Firebase.
- Firestore com cache persistente e várias abas: `initializeFirestore(app, { localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) })`.
- **Login no Firebase**: `POST /auth/firebase-token` no proxy → `signInWithCustomToken`. Online, renova o login uma vez a cada abertura do sistema (atualiza o papel nas claims). Sem internet (ou com o proxy fora do ar), usa a sessão do Firebase já guardada no aparelho se for do mesmo usuário (`localStorage` `mellpe.entregas.uid` = `{email, uid}`); se não houver, avisa que é preciso entrar uma vez com internet. Ao voltar a internet, renova sozinho. O botão **Sair** do sistema também faz `signOut` do Firebase (se ele foi carregado) e apaga `mellpe.entregas.uid`.
- **Painel Situação da conexão**: KPIs Banco de entregas (conectado/conectando/não conectado/não configurado), Usuário (papel + e-mail), Internet (online/offline, eventos `online`/`offline`) e Gravações pendentes (`waitForPendingWrites`). Botão **Testar conexão**: grava e relê `diagnostico/{uid}` com `{atualizadoEm: serverTimestamp(), por: email, papel}` (leitura pelo servidor, `getDocFromServer`); sem internet a gravação fica pendente e o painel avisa; `permission-denied` → "As regras de segurança do banco ainda não foram publicadas.". Botão **Reconectar** pede um token novo. Proxy com 503 `firebase_indisponivel` → aviso "A conexão com o banco de entregas não está configurada no servidor." (não fica repetindo sozinho; só pelo Reconectar).
- **Preview**: não carrega o Firebase; o painel mostra "Entregas não está disponível no preview."
- **Regras** (`firestore.rules`): `rules_version = '2'`; nega tudo por padrão; `/diagnostico/{uid}` lê e grava só quando `request.auth != null && request.auth.uid == uid`. O papel chega em `request.auth.token.papel`. Publicação manual no console.

## Front — login e Configurações
- Ao abrir, consulta `/auth/modo`. Ligada → e-mail e código. Desligada → só o e-mail e "Entrar" (`/auth/entrar`), com o link "Entrar com código".
- localStorage: `mellpe.token`, `mellpe.email`, `mellpe.papel`, `mellpe.validado`.
- Módulo **Configurações** (`#config`; só admin, último item do menu, grupo Sistema): cartões Acesso (interruptor com aviso inline ao desligar, lista de usuários com papel Administrador · Conferente · Usuário, em ordem alfabética do rótulo — constantes `PAPEIS`/`ROTULO_PAPEL`), Parâmetros (custo por volume) e Grupos de produtos (editar, reordenar, regras, restaurar padrão, testar produto, lista "sem grupo definido"). Cada cartão tem seu Salvar, mas o PUT envia a config inteira (as outras seções vão como estão salvas).
- Sessão `validado:false` → Configurações em modo leitura, com cartão para confirmar o e-mail por código ali mesmo (troca o token).

## Design system
Mesma linguagem visual do Tica Promos (`tudo-sobre-promos`, referência principal) e do Gestão CDV (`gestor-cdv`); só as cores são da Mellpe.
- **Fonte** Montserrat (400–900), base 14px. Rótulos pequenos em maiúsculas (10–11px, peso 700–800, letter-spacing .5–1.2px); valores grandes com peso 800.
- **Tokens** (CSS custom properties no `<html>`): `--bg, --surface, --card, --card-deep, --border, --border-ctrl, --text, --muted, --muted2, --accent, --accent2, --on-accent, --accent-dim, --accent-borda, --green, --red, --amber, --amber-txt, --blue, --*-dim, --grade, --hover`. Nunca usar cor fixa em componente: sempre token.
- **Temas** por `data-theme` no `<html>`: `light` (padrão; creme/verde-folha da Mellpe) e `dark` (verdes escuros, acento `#6FBF73`). Botão de tema (`[data-tema-btn]`, ícone sol/lua) no topo e no login; a escolha fica em `localStorage` `mellpe.tema` e é aplicada por script no `<head>` antes do primeiro paint. Contraste de texto AA nos dois temas (`--muted2` só para placeholder/decorativo; texto em atenção usa `--amber-txt`).
- **Topo fixo** (66px, borda inferior de 2px no acento): logo SEMPRE em bloco branco de cantos arredondados (nos dois temas), "Painel de Gestão / Mellpe Alimentos", selo de preview, pílula "Dados até", botão de tema.
- **Menu lateral** (226px, sticky, rolagem própria) lista **módulos**, desenhado a partir de `MODULOS`: grupos `.side-group` (Módulos, Sistema) e itens `.main-tab[data-modulo]` (ícone + nome). Ativo: fundo do acento ~12%, texto no acento, borda esquerda de 3px, `aria-current="page"` (o módulo fica ativo em qualquer tela dele). Pé do menu: usuário e Sair.
- **Subnavegação** de módulo com telas: faixa `.subnav-faixa` logo abaixo do cabeçalho do módulo (`.cab-modulo`: título + linha de apoio), com botões segmentados `.subnav-btn` (ícone + nome, 11px maiúsculas, raio 8px; ativo com fundo do acento — o padrão `.mode-tab` do Gestão CDV). Fica **sticky abaixo do topo** (no celular, abaixo do botão Menu) com fundo `--bg`; no celular rola na horizontal numa linha. `role="tablist"`/`role="tab"`, `aria-selected`, setas ←/→ e Home/End trocam de tela. Os títulos de cada tela ("Semana de 07/12/2026"…) ficam abaixo da faixa.
- **Celular (≤900px)**: o menu vira gaveta (264px, `translateX(-100%)`), aberta pelo botão `.side-toggle` abaixo do topo ("Menu · módulo atual"); fecha com Esc, clique no fundo escurecido ou ao escolher um item.
- **Componentes**: cartões `.cartao` (surface, borda 1px, raio 14px, título 13px/700), KPIs `.kpi` (raio 12px, rótulo 10px/800, valor 24px/800; destaque com borda esquerda de 4px), campos (raio 10px, fundo `--card`, borda `--border-ctrl`, foco no acento), botões `.btn` (peso 800, raio 10px; `.sec`, `.perigo`, `.btn-sm` em pílula), tabelas (cabeçalho 10px maiúsculas em `--card-deep`), tags/etiquetas, avisos `.aviso` (atenção/erro/ok), estados vazios `.vazio`.
- **Ícones Phosphor** em sprite SVG no topo do `<body>` (`<symbol id="i-…">`, uso `<svg class="ic"><use href="#i-…"/></svg>`), a maior parte copiada do sprite do `gestor-cdv`; nada de emoji na interface.
- **Gráficos** (Chart.js): fonte Montserrat; cores de texto, grade, bordas e séries fixas (compra/venda, receita, média) lidas dos tokens por `tok()`; trocar o tema chama `configurarGraficos()` e redesenha a tela. Cores dos grupos de produto continuam vindo da config.
- **Visuais dos painéis** (só HTML/CSS/SVG próprios + Chart.js; nenhuma regra de cálculo mudou):
  - KPIs: `kpi(rot, valor, det, {tend, spark})`. `tendencia(novo, ant, {bom, pp, ref})` = seta + sinal + texto (`bom` 1/−1/0 decide pos/neg/neutro). `sparkline(pts, {rot, fmt, parcial})` = SVG inline; com < 2 pontos devolve `''`; ponto parcial em tracejado. Semana: até 8 semanas, vs. semana anterior com dados. Produtos/Clientes: até 12 meses (`mesesAte`), vs. mês anterior na mesma janela.
  - Tabelas: `comBarra(html, fração, cor)` põe uma barra discreta depois do número (proporcional ao maior da tabela; grupos usam a cor da config; total sem barra).
  - Semana: cartão "Resultado da semana" em cascata (barras flutuantes Venda → −Compra → −Custo × vol. → Resultado, com o custo simulado) e "Por origem" com barras de compra e venda na mesma escala.
  - Produtos: "Mix do faturamento" em treemap (`squarify` + `desenharTreemap`, HTML absoluto em %; texto pela luminância do fundo com `--tinta-clara`/`--tinta-escura`; < 2% em "Demais"; legenda com %).
  - Clientes: "Receita por dia" (`mapaDeCalorHtml`: calendário seg→dom, 5 tons do acento misturado à superfície, título com data e valor, dias futuros do mês parcial tracejados); "Concentração da receita" com curva ABC (barras = % de cada cliente, linha = % acumulado, **um único eixo 0–100%**, linhas de 80% e 95%, classes A/B/C, até 60 barras) + os Top 10/20/50; "Top 10 maior queda e maior crescimento" em um cartão com barras divergentes e as duas tabelas de decomposição abaixo (`tab-cli-queda`, `tab-cli-cresc`).
  - Plugins locais do Chart.js: `pluginRotulos` (valor na ponta da barra; `textosCurtos` abaixo de 420 px) e `pluginReferencias` (linhas horizontais de referência).

## Módulos e rotas
- **`MODULOS`** (no `index.html`) é a fonte única do menu lateral, da subnavegação, das rotas e dos títulos: `{id, nome, grupo, icone, telas:[{id,nome,icone}]}` para módulo com telas, ou `{id, nome, grupo, icone, painel}` para módulo de um painel só; `soAdmin:true` esconde do usuário comum; `conferente:true` libera para o papel conferente (que só vê esses). A permissão sai de `moduloPermitido(m)`; cabeçalho de grupo sem nenhum módulo permitido fica escondido. Hoje: `dashboard` (telas `semana`, `produtos`, `clientes`, `boletos`, `custos`), `entregas` (painel `entregas-situacao`, ícone `i-truck`, `conferente:true`), `importar` (painel `dados`) e `config` (painel `config`, só admin).
- **Acrescentar um módulo** = uma entrada em `MODULOS` + um `<section class="modulo" data-modulo="…">` com o(s) `<section class="painel" data-painel="…">` no HTML + o render do painel em `renderAbaAtiva()`. Menu, subnavegação, rotas e o botão da gaveta saem sozinhos. Não criar itens "em breve".
- **Rotas por hash** em dois níveis: `#dashboard/semana`, `#dashboard/produtos`, `#dashboard/clientes`, `#dashboard/boletos`, `#dashboard/custos`, `#entregas`, `#importar`, `#config`. `#dashboard` sozinho abre a última tela usada na sessão (padrão Semana). Rota desconhecida ou sem permissão → 1º módulo permitido: `#dashboard/semana` (ex.: usuário comum em `#config`); para o conferente, `#entregas`. `irPara(rota)` resolve com `resolverRota()` e corrige o hash com `history.replaceState` (não empilha histórico).
- **Compatibilidade**: os hashes antigos `#semana`, `#produtos`, `#clientes`, `#boletos`, `#custos` e `#dados` (`ROTAS_ANTIGAS`) redirecionam para os novos; `#config` continua igual.
- Internamente, `E.modulo` é o módulo e `E.aba` o painel em exibição (`semana`…`custos`, `entregas-situacao`, `dados`, `config`). Botões da subnavegação têm `data-tela` e, por compatibilidade, `.aba[data-aba]`; os itens Importar dados e Configurações têm `.aba[data-aba="dados"|"config"]`.

## Preview
`python3 tools/gerar-preview.py <dados.json> <saida.html>` injeta `window.__MELLPE_PREVIEW__` (JSON gzip em base64) antes de `<script id="app-main">` e embute a logo.
No preview não há login; o usuário é tratado como admin validado (e-mail de servidor fictício `gerente@exemplo.com`); uploads e Configurações só alteram a memória (selo "Preview — dados de exemplo"). **Nunca commitar o preview.**

## Validação antes de commitar
1. `node --check proxy/server.js`
2. Extrair os `<script>` inline do `index.html`, concatenar e `node --check`; conferir à mão ordem de declarações (TDZ) e nomes.
3. Testar o proxy com `fetch` substituído (sem rede) e o front com Chromium headless sobre o preview. Para `/auth/firebase-token`, usar uma conta de serviço FALSA com par RSA gerado na hora (nunca a chave real) e conferir header, payload e assinatura com a chave pública.
4. Conferir que `GRUPOS_PADRAO` do front e do proxy são idênticos.
5. `git status` + grep para garantir que nenhum dado real entrou.

## Onde roda
- Página: GitHub Pages do repo `mellpe` → `https://davileles.github.io/mellpe/`.
- Proxy: Railway, projeto `mellpe`, serviço `mellpe-proxy` (raiz `/proxy`, healthcheck `/saude`, redeploy só quando muda `proxy/**`) → `https://mellpe-proxy-production.up.railway.app` (é o `API_BASE` do `index.html`).
- Dados: repo privado `davileles/mellpe-dados`.

## Pendências
- **Publicar `firestore.rules` no console do Firebase** (Firestore Database › Regras): até lá, o "Testar conexão" de Entregas responde "As regras de segurança do banco ainda não foram publicadas."
- Preencher `FIREBASE_SERVICE_ACCOUNT` no Railway (JSON da conta de serviço do projeto Firebase `mellpe`): até lá, Entregas mostra "A conexão com o banco de entregas não está configurada no servidor."
- Entregas, próximas etapas: cargas, etiquetas, pedidos e bipagem (com as coleções e regras correspondentes).
- Variáveis secretas do proxy que o Davi preenche no Railway: `RESEND_API_KEY`, `EMAIL_FROM`, `GITHUB_TOKEN` (escrita em `mellpe-dados`).
- Telas Boletos e Custos (Dashboard) aguardam definição de como os dados saem do sistema.
- Compras: definir de onde sai o relatório (o robô só exporta vendas por item).
- ~50 produtos da base de amostra caem em "sem grupo definido" (lista em Configurações): o gerente decide se cria grupos para eles.
