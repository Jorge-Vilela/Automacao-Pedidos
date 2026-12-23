# Contexto do Projeto — Automacao de Pedidos (@NexfarBot)

Bot privado no Telegram (`@NexfarBot`, travado para o seu ID do Telegram configurado no `.env`) que recebe pedidos de farmacias em **texto, foto ou audio**, extrai os dados com **Gemini API** (`gemini-3.5-flash-lite` / `gemini-3.8-flash` com retry automatico e timeout de 25s) e digita automaticamente via **Playwright** no **Nexfar (MixFarma)** (e preparado para **Mercado Farma** nos itens `EMSMARCAS` / `MULTILAB`).

## Regras de Negocio Ja Configuradas

### 1. Busca de Cliente (Nexfar)
- Sempre remove acentos ao pesquisar a razao social (ex.: `Farmacia Simões` -> `Farmacia Simoes`).
- Pesquisa em cascata: primeiro so o **primeiro nome** (ex.: `ERICO`), depois segundo nome (`LUCENA`), etc.
- Usa o **final do CNPJ** (ex.: `0003-51`, `0001-78`, `0001`, `0002`) para selecionar exatamente a filial certa no `.MuiCard-root`.
- Planilhas manuscritas:
  - Cabecalho da coluna de quantidades e o cliente (`JIE` -> `J I E`; `MEG 1`/`MEG I` -> `MEG` + CNPJ `0001`; `MEG 2`/`MEG II` -> `MEG` + CNPJ `0002`).
  - Linhas com quantidade em branco sao ignoradas.
- Ao clicar em `INICIAR PEDIDO`, trata automaticamente o modal `Notificacoes` clicando em **`OK, ESTOU CIENTE`** e avisa sobre titulos no Telegram.

### 2. Filtros e Regras de Produtos (Nexfar)
- Ativa automaticamente: **`ESTOQUE DISPONIVEL`**, ordenacao **`Melhor Condicao`** e **Exibicao = `36`**.
- Pesquisa simples sempre pelo **primeiro nome** (ex.: `NIMESULIDA`).
- Associacoes (`+`, ex.: `AMOXICILINA + CLAVULANATO 875MG`): pesquisa os dois principios e exige presenca de ambos + dosagem obrigatoria.
- **Principio ativo** -> filtra **apenas GENERICOS** (nao similares) e escolhe o **mais barato**, exibindo **`[LABORATORIO]`** e preco no resumo.
- Trava obrigatoria de forma farmaceutica: `CP`/`CPRS` vs `GTS` vs `XRP`/`XPE`/`LIQUIDO` vs `SACHE` vs `CREME`, alem de `ADULTO` vs `INFANTIL` e `DIA` vs `NOITE`.
- Regras especificas:
  - **`Neolefrin Noite`** -> sempre pesquisar pelo codigo EAN **`7896714265933`** (`NEOLEFRIN C/20 CPRS`).
  - **`Gen / Generica Diprospan` / `Dipropionato + Fosfato Dissodico de Betametasona`** -> pesquisa **`DIPROSPAN`** e pega o generico mais barato **`C/1 AMP`** por padrao; so usa **`C/6 AMP`** se o pedido pedir explicitamente `gen diprospan c/6 amp` / `6 amp`.
  - **`Loperamida cartela`** -> pesquisa `"LOPERAMIDA"` e aceita apenas `50X4` / `C/200` (ou `25X4`/`HOSP`); se nao tiver estoque, ignora.

### 3. Promocao Azul (Rebaixa) e Quantidade Minima
- Se o card tiver a badge azul `Promocoes`, abre o modal, compara preco com o normal; se for mais barato entra em `+ SELECIONAR PRODUTOS`, marca `ESTOQUE DISPONIVEL` + `Pesquisa Avancada`, le preco e `Qtd Minima`.
- Se a quantidade pedida for menor que a quantidade minima (tanto na Promocao Azul quanto na Melhor Condicao), pergunta no Telegram com botoes clicaveis (aumentar p/ minimo vs manter preco normal vs pular).

### 4. Comandos no Telegram
- `/editar <instrucao>` — ajusta o resumo antes de digitar.
- `/mudar <instrucao>` (ou `/trocar`) — vai no carrinho -> aba `PRODUTOS` -> remove item -> `VOLTAR` -> pesquisa e adiciona so o novo item.
- `/pagamento` (ou botao `Ir para Pagamento`) — vai no carrinho -> `IR PARA PAGAMENTO` -> lista os prazos como botoes -> ao escolher o prazo, clica em `ENVIAR PEDIDO` -> `CONFIRMAR`.
- `/navegador` — abre o Chrome persistente em tema escuro.

## Execucao Local vs Nuvem
- **Local (Windows):** `HEADLESS=false` no `.env`; `npm start`.
- **Nuvem (Ubuntu / Google Cloud Always Free `e2-micro`):** `HEADLESS=true` + `NEXFAR_EMAIL` + `NEXFAR_PASSWORD` no `.env`; rodar `./setup-vps.sh`.
