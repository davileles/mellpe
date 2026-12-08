# mellpe

Painel de gestão da Mellpe Alimentos: compra × venda da semana, mix de produtos e clientes.

- `index.html` — página única servida pelo GitHub Pages (login por e-mail, com ou sem código; Cadastros — origens, produtores e produtos —, Dashboard, Entregas — cargas, lotes, etiquetas, pedidos do dia e conferência por bipagem, também sem internet, e lista de diferenças vendido × entregue para corrigir no sistema antigo; Cadastros e Entregas usam o Firestore — e Configurações para administradores).
- `sw.js`, `manifest.webmanifest` e ícones — aplicativo instalável pelo navegador e abertura sem internet.
- `firestore.rules` — regras de segurança do Firestore de Entregas (publicação manual no console do Firebase).
- `proxy/` — servidor Node 20 sem dependências (Railway): login e leitura/gravação dos dados num repositório privado.
- `tools/gerar-preview.py` — gera um preview local com dados de exemplo (fora do repositório).

Este repositório é público e contém só código. Os dados da empresa ficam num repositório privado.
Detalhes técnicos em [`CLAUDE.md`](CLAUDE.md).
