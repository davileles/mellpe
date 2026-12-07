#!/usr/bin/env python3
"""Gera um HTML de preview do painel Mellpe com dados embutidos.

Uso:
    python3 tools/gerar-preview.py <dados.json> <saida.html>

- Lê o index.html da raiz do repositório.
- Injeta <script>window.__MELLPE_PREVIEW__="..."</script> (JSON gzipado em base64)
  logo antes do script principal (<script id="app-main">).
- Embute a logo (logo.jpg) como data URI.

A saída contém dados da empresa: gere-a FORA do repositório (o .gitignore também
ignora preview*.html por segurança).
"""
import base64
import gzip
import json
import os
import sys

RAIZ = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MARCADOR = '<script id="app-main">'


def main():
    if len(sys.argv) != 3:
        print(__doc__)
        sys.exit(2)
    origem, saida = sys.argv[1], os.path.abspath(sys.argv[2])

    with open(origem, encoding='utf-8') as f:
        dados = json.load(f)
    for tipo in ('vendas', 'compras'):
        if tipo not in dados or 'cols' not in dados[tipo] or 'rows' not in dados[tipo]:
            sys.exit('dados.json sem a chave "%s" no formato {cols, rows}.' % tipo)

    compacto = json.dumps(dados, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    b64 = base64.b64encode(gzip.compress(compacto, compresslevel=9)).decode('ascii')

    with open(os.path.join(RAIZ, 'index.html'), encoding='utf-8') as f:
        html = f.read()
    if html.count(MARCADOR) != 1:
        sys.exit('Marcador %s não encontrado (ou repetido) no index.html.' % MARCADOR)
    html = html.replace(MARCADOR, '<script>window.__MELLPE_PREVIEW__="%s";</script>\n%s' % (b64, MARCADOR))

    with open(os.path.join(RAIZ, 'logo.jpg'), 'rb') as f:
        uri = 'data:image/jpeg;base64,' + base64.b64encode(f.read()).decode('ascii')
    html = html.replace('src="logo.jpg"', 'src="%s"' % uri).replace('href="logo.jpg"', 'href="%s"' % uri)

    if saida.startswith(RAIZ + os.sep):
        print('Atenção: a saída está dentro do repositório. Não faça commit desse arquivo.')
    with open(saida, 'w', encoding='utf-8') as f:
        f.write(html)
    print('Preview gerado: %s (%.1f MB; vendas %d linhas, compras %d linhas)' % (
        saida, os.path.getsize(saida) / 1e6, len(dados['vendas']['rows']), len(dados['compras']['rows'])))


if __name__ == '__main__':
    main()
