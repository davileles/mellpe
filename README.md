# mellpe

Painel de gestão da Mellpe Alimentos: compra × venda da semana, mix de produtos e clientes.

- `index.html` — página única servida pelo GitHub Pages (login por e-mail, com ou sem código; aba Configurações para administradores).
- `proxy/` — servidor Node 20 sem dependências (Railway): login e leitura/gravação dos dados num repositório privado.
- `tools/gerar-preview.py` — gera um preview local com dados de exemplo (fora do repositório).

Este repositório é público e contém só código. Os dados da empresa ficam num repositório privado.
Detalhes técnicos em [`CLAUDE.md`](CLAUDE.md).
