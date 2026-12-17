# 💊 Automação de Pedidos

Bot privado no **Telegram** que recebe pedidos de farmácias em qualquer formato (texto, foto, áudio, planilha, Word, PDF ou link do Google), entende cliente, itens e quantidades, e **digita o pedido sozinho** nos portais **Nexfar** e **Mercado Farma**. O pedido fica em rascunho até você confirmar.

> Feito para representante comercial de medicamentos genéricos e similares (MixFarma / AL).

---

## ✨ O que ele faz

| Área | Recursos |
|---|---|
| **Entrada** | Texto, foto (escrita à mão ou impressa), áudio, Excel/CSV, Word (`.docx`), PDF, TXT e links do Google Docs/Sheets |
| **Interpretação** | Parser local em JavaScript para texto (instantâneo e sem gastar cota de IA). Gemini só para foto, áudio e PDF |
| **Separação automática** | **EMS Marcas** e **Multilab** vão para o Mercado Farma; todo o resto vai para o Nexfar |
| **Busca inteligente** | Catálogo local com **6.235 itens do Nexfar** (com princípios ativos) e **141 EANs** de EMS Marcas/Multilab. Converte abreviações e `gen <similar>` automaticamente |
| **Precisão** | Confere dosagem, quantidade na caixa (`C/4` ≠ `C/16`), forma (CP, GTS, XRP, creme, injetável), variantes (`D`, `H`, Kids, Noite) e trava o nome principal para nunca trocar o medicamento |
| **Menor preço & Estoque** | Para princípio ativo, escolhe o **genérico mais barato com estoque** e avisa quando o estoque está baixo (`≤ 5 un`, possível estoque furado) |
| **Promoções & Ofertas** | Lê promoções azuis (Rebaixa, Combo, Flexível com valor mínimo em R$) e ofertas amarelas (escalonamento) — aplica automático quando a qtd já bate o mínimo e **pergunta no Telegram** quando precisa aumentar |
| **Consulta `/preco`** | Consulta preços, estoque, ofertas e promoções em tempo real no Nexfar sem mexer no carrinho |
| **Performance** | Pesquisa direto na barra sem recarregar a página, esperas inteligentes por resposta da API, digitação **em paralelo** (Nexfar + Mercado Farma) e bloqueio de mídia/trackers no modo nuvem |
| **Importação CSV** | Com `SÓ NEO` / `SÓ EMS` / `SÓ <LAB>`, gera o CSV com EANs e importa em lote no Nexfar |
| **Segurança** | Só responde ao seu ID do Telegram e **nunca envia pedido sem sua confirmação** |

---

## 🔄 Como funciona

```mermaid
flowchart LR
    A["Telegram<br/>texto / foto / áudio / planilha"] --> B["Parser<br/>JS local ou Gemini"]
    B --> C{"Laboratório"}
    C -->|"Genéricos, Neo, Medley..."| D["Nexfar"]
    C -->|"EMS Marcas / Multilab"| E["Mercado Farma"]
    D --> F["Rascunho + perguntas<br/>de promoção"]
    E --> F
    F --> G["Você confirma<br/>no Telegram"]
    G --> H["Pedido enviado"]
```

1. Você encaminha o pedido do cliente para o bot.
2. O bot mostra um **resumo** separado por portal, com botões.
3. Você escolhe onde digitar (Nexfar, Mercado Farma ou os dois).
4. O bot busca o cliente pelo nome e final do CNPJ, aplica os filtros (`Estoque disponível`, `Melhor condição`, `36` por página) e lança os itens.
5. Se houver promoção, oferta ou quantidade mínima, ele **pergunta antes de lançar**.
6. Ao final, você escolhe o prazo de pagamento e confirma o envio.

---

## 📝 Exemplos de pedido

```text
Moura & Fidelis 0001-23
60 nistatina + oxido
36 tadalafila 5mg
12 alendronato c/4
4 dorona blister c/4
5 gen decongex c/12
2 allexofedrin d c/10
```

```text
Farmacia X 0002-48 SÓ NEO
10 losartana 50mg
6 7896714295077
```

Regras especiais já embutidas:

- `SÓ NEO` / `SÓ EMS` / `SÓ <LAB>` filtra o fabricante e libera a importação por CSV.
- `gen decongex` / `bronf+feni` pesquisa **DECONGEX** (C/12 = comprimido, 20ML = gotas, 120ML = xarope).
- `Flavonid` / `Venaflon` 500mg = **450+50mg** e 1000mg = **900+100mg**.
- `Genérica Diprospan` pesquisa **DIPROSPAN**.
- `Neo Fólico` pesquisa **FOLICO**; `Colírio Neo Brasil` pesquisa **NEO BRASIL**.
- `Loperamida cartela` procura **50X4 / C/200 / 25X4 (hospitalar)**.
- Associações (`ceto+beta+neom`, `dexclor+beta`) exigem exatamente os mesmos componentes.

---

## 🤖 Comandos do bot

| Comando | Função |
|---|---|
| *(qualquer mensagem ou arquivo)* | Analisa como novo pedido |
| `/preco <item>` | Consulta preço normal, oferta amarela, promoção azul e estoque no Nexfar em tempo real (sem adicionar no carrinho) |
| `/editar <correção>` | Corrige o último pedido antes de lançar |
| `/mudar` ou `/trocar <alteração>` | Troca, remove ou adiciona item no carrinho aberto do Nexfar |
| `/pagamento` ou `/finalizar` | Vai para o pagamento no Nexfar e lista os prazos |
| `/navegador` | Abre o navegador com Nexfar e Mercado Farma |

---

## 🗂️ Estrutura

```text
src/
├── index.js                   # Bot do Telegram (comandos, botões e fluxos)
├── config.js                  # Leitura do .env
├── ai/
│   ├── parser.js              # Parser local + Gemini (foto, áudio, PDF)
│   └── documentReader.js      # Excel, CSV, Word e Google Docs/Sheets
├── drivers/
│   ├── browser.js             # Chrome/Chromium (visível no PC, headless na nuvem)
│   ├── nexfar.js              # Cliente, busca, promoções, CSV e pagamento
│   └── mercadoFarma.js        # Loja, Multilab, EMS Marcas, combos e envio
├── data/
│   ├── nexfarCatalog.json     # Catálogo local do Nexfar
│   ├── nexfarCatalogIndex.js  # Busca por nome cadastrado e EAN
│   ├── eanCatalog.js          # EANs oficiais EMS Marcas + Multilab
│   └── mercadoFarmaCatalog.json
├── state/store.js             # Pedidos pendentes e decisões
└── scripts/
    ├── abrirNavegador.js
    ├── coletarCatalogoNexfar.js   # Atualiza catálogo + gera Excel
    └── coletarCatalogoMF.js
```

---

## 🚀 Instalação

**Requisitos:** Node.js 20+ e Google Chrome (ou Edge).

```powershell
git clone https://github.com/Jorge-Vilela/Automacao-Pedidos.git
cd Automacao-Pedidos
npm install
npx playwright install chromium
copy .env.example .env
```

Preencha o `.env`:

| Variável | Descrição |
|---|---|
| `TELEGRAM_BOT_TOKEN` | Token do `@BotFather` |
| `ALLOWED_TELEGRAM_USER_ID` | Seu ID numérico (o bot informa no primeiro `/start`) |
| `GEMINI_API_KEY` | Chave gratuita em https://aistudio.google.com/apikey |
| `GEMINI_MODEL` | Modelo usado para foto e áudio |
| `NEXFAR_URL` / `MERCADO_FARMA_URL` | Endereços dos portais |
| `NEXFAR_EMAIL` / `NEXFAR_PASSWORD` | Login automático no Nexfar |
| `MERCADO_FARMA_USER` / `MERCADO_FARMA_PASSWORD` | Login de representante no Mercado Farma |
| `HEADLESS` | `false` no PC (navegador visível) / `true` na nuvem |

> [!CAUTION]
> O `.env` contém senhas e tokens. Ele já está no `.gitignore` — **nunca** faça commit dele.

Inicie:

```powershell
npm start
```

### Scripts úteis

| Script | Função |
|---|---|
| `npm start` | Liga o bot |
| `npm run dev` | Liga com reinício automático ao salvar |
| `npm run check` | Verifica a sintaxe de todos os arquivos |
| `npm run abrir-navegador` | Abre o navegador com a sessão salva |
| `node src/scripts/coletarCatalogoNexfar.js` | Atualiza o catálogo do Nexfar e gera `Downloads/catalogo-nexfar.xlsx` |

---

## ☁️ Rodando 24/7 na nuvem (grátis)

O bot roda numa VM **Oracle Cloud Always Free** (Ubuntu) com **PM2** e reinício automático. O passo a passo está em [`DEPLOY_ORACLE_CLOUD.md`](DEPLOY_ORACLE_CLOUD.md) e o script de preparação em [`setup-vps.sh`](setup-vps.sh).

> [!IMPORTANT]
> O Telegram só aceita **uma instância** do bot por vez. Antes de ligar na nuvem, desligue o bot do PC (e vice-versa), senão aparece erro `409 Conflict`.

---

## 🛠️ Stack

- [grammY](https://grammy.dev) — bot do Telegram
- [Playwright](https://playwright.dev) — automação do navegador
- [Google Gemini](https://ai.google.dev) — leitura de foto, áudio e PDF
- [SheetJS (xlsx)](https://sheetjs.com) e [mammoth](https://github.com/mwilliamson/mammoth.js) — planilhas e Word

---

## 📄 Licença

Projeto aberto sob licença MIT — sinta-se à vontade para estudar, adaptar e usar como referência. *(Lembre-se de sempre manter suas credenciais apenas no `.env` local.)*
