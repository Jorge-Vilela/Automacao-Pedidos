import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GoogleGenAI, Type } from '@google/genai';
import { config } from '../config.js';
import { findByEan, findExactEanForMercadoFarmaTerm } from '../data/eanCatalog.js';
import {
  isBrandOrSimilarInNexfar,
  getActiveIngredientForSimilar,
  resolveExactEanForLab,
  correctProductNameFromCatalog,
  getAllRilexCondoms,
} from '../data/nexfarCatalogIndex.js';
import {
  STORE_TABLE_18,
  STORE_TABLE_ROGERIO,
  detectExplicitStoreGroup,
  isPureStoreGroupLine,
  lookupNamedStore,
  lookupStore18ByHeader,
} from '../data/storeTable18.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MF_CATALOG_PATH = path.resolve(__dirname, '../data/mercadoFarmaCatalog.json');

function loadMercadoFarmaCatalogBrands() {
  // Lista oficial completa de marcas EMS MARCAS (base names para casar "apevitin", "naridrin", "suplevit", etc.)
  const defaultEms = [
    'SAUDE DA MULHER', 'ALLEXOFEDRIN', 'APEVITIN', 'BENZIFLEX', 'BISURAN',
    'ALKAGEL', 'CELERGIN', 'CLOPE', 'CYSTEX', 'CICATENOL', 'CLORATADD',
    'DESTADIN', 'DIMETILIV', 'EMSEXPECTOR', 'ENDCOFF', 'EXPECTUSS',
    'FLUITEINA', 'FOLIFOLIN', 'GEROVITAL', 'DIOVASES', 'IBULIV',
    'INFRALAX', 'NARIDRIN', 'GLICERIN', 'NARATRIN', 'SECRELISE',
    'SOMINEX', 'NORMOLAX', 'POMAGLOS', 'SUPLEVIT', 'ULTRIMAX', 'VITAFER',
  ];

  // Lista oficial completa de marcas MULTILAB MARCAS
  const defaultMultilab = [
    'ALERADINA', 'AMPICILAB', 'ANTIVIRAX', 'AREMAZ', 'BENECTRIN',
    'BENEVRAN', 'BUPROVIL', 'CARDBET', 'CEDROXIL', 'CEFAGEL',
    'CICLATRY', 'CLINDELLA', 'CORTITOP', 'DIGESIGMA', 'DORSANOL',
    'DORSPAN', 'DROXY', 'EMSCORT', 'ESOP', 'FUCSIA FEM', 'FUCSIA',
    'FUNOK', 'INALIDE', 'KELTRINA', 'LIPISTATINA', 'MICOSTALAB',
    'MOTIRIDONA', 'MULTIPIRAL', 'MULTIGRIP', 'NARATANO', 'NIMESILAM',
    'NOCICLIN', 'OCYLIN', 'OTOMIXYN', 'PERLUMES', 'POLICLAVUMOXIL',
    'PREDINIS', 'PREDSIGMA', 'PREVIANE', 'REPOPIL', 'RESFEGRIPE',
    'RIFASAN', 'ROSUSTATIN', 'SOMAFLEX', 'SPECTOLAB', 'TAVAFLOX',
    'TODOC', 'TORVILIP', 'VOLIG', 'XAQUELIV',
  ];

  return {
    emsBrands: defaultEms,
    multilabBrands: defaultMultilab,
  };
}

const { emsBrands: EMS_MARCAS_BRANDS, multilabBrands: MULTILAB_BRANDS } = loadMercadoFarmaCatalogBrands();

function collapseDoubleLetters(str) {
  return (str || '').replace(/([A-Z])\1+/g, '$1');
}

function findMatchingBrand(upperText, brandList) {
  const collapsedText = collapseDoubleLetters(upperText);
  for (const brand of brandList) {
    if (upperText.includes(brand)) return brand;
    const collapsedBrand = collapseDoubleLetters(brand);
    if (collapsedBrand.length >= 4 && collapsedText.includes(collapsedBrand)) {
      return brand;
    }
  }
  return null;
}

function normalizeBrandSpelling(termo, matchedBrand) {
  if (!matchedBrand || termo.includes(matchedBrand)) return termo;
  const collapsedBrand = collapseDoubleLetters(matchedBrand);
  const words = termo.split(/\s+/);
  return words
    .map((w) => (collapseDoubleLetters(w) === collapsedBrand ? matchedBrand : w))
    .join(' ');
}

const ORDER_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    razao_social: {
      type: Type.STRING,
      description: 'Razao social ou nome da farmacia/drogaria cliente. String vazia se nao informada.',
    },
    cnpj: {
      type: Type.STRING,
      description: 'CNPJ do cliente, se mencionado. String vazia se nao informado.',
    },
    somente_laboratorio: {
      type: Type.STRING,
      description:
        'Laboratorio unico escrito a mao no topo da folha (ex: "Neo Quimica", "Neo", "EMS", "Geolab") ou filtro "SO <LAB>". Padronize para nome oficial (ex: "NEO QUIMICA"). String vazia se nao houver trava de laboratorio unico.',
    },
    observacoes: {
      type: Type.STRING,
      description: 'Observacoes extras do pedido (prazo, condicao de pagamento, urgencia). String vazia se nao houver.',
    },
    itens: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          nome_original: {
            type: Type.STRING,
            description: 'Como o cliente escreveu ou falou o medicamento.',
          },
          termo_busca: {
            type: Type.STRING,
            description: 'Nome limpo e padronizado para pesquisar no Nexfar ou Mercado Farma (ex: DIPIRONA 500MG, LOSARTANA 50MG).',
          },
          quantidade: {
            type: Type.INTEGER,
            description: 'Quantidade pedida (numero inteiro). Use 0 se nao estiver clara.',
          },
          laboratorio: {
            type: Type.STRING,
            description: 'Laboratorio citado (ex: EMSMARCAS, MULTILAB, MEDLEY, CIMED, NEO QUIMICA). String vazia se nao citado.',
          },
          destino: {
            type: Type.STRING,
            enum: ['NEXFAR', 'MERCADO_FARMA'],
            description: 'Use MERCADO_FARMA apenas quando o item for claramente das linhas EMSMARCAS (EMS Marcas) ou MULTILAB. Para todos os outros casos (ou quando nao houver laboratorio especifico), use NEXFAR.',
          },
          eh_principio_ativo: {
            type: Type.BOOLEAN,
            description: 'true quando o cliente pediu pelo principio ativo / nome generico (ex: Nimesulida, Dipirona, Naproxeno, Losartana, Tadalafila, Amoxicilina, Omeprazol, Sinvastatina, Espironolactona). false quando pediu uma marca/similar especifica (ex: Scaflogin, Nexflen, Dorflex, Neosaldina, Tylenol).',
          },
          ambiguo: {
            type: Type.BOOLEAN,
            description: 'true se faltou quantidade, se a letra/audio estiver ilegivel ou se houver duvida importante sobre o produto.',
          },
          motivo_duvida: {
            type: Type.STRING,
            description: 'Explicacao curta da duvida quando ambiguo=true. String vazia caso contrario.',
          },
        },
        required: [
          'nome_original',
          'termo_busca',
          'quantidade',
          'laboratorio',
          'destino',
          'eh_principio_ativo',
          'ambiguo',
          'motivo_duvida',
        ],
      },
    },
  },
  required: ['razao_social', 'cnpj', 'observacoes', 'itens'],
};

const SYSTEM_INSTRUCTION = `Voce e um assistente especialista em pedidos de representantes comerciais de medicamentos genericos e similares no Brasil.
Sua tarefa e extrair com maxima precisao os dados de um pedido enviado por uma farmacia/drogaria (em texto, foto ou audio).

Regras obrigatorias:
1. Extraia a razao social (SEMPRE sem acentos, ex: "Farmacia Simoes Ltda") e o CNPJ ou final de CNPJ (ex: "16.527.291/0001-00", "0001-78") se existir.
   - RELATORIOS "SUGESTAO DE COMPRAS" (folha impressa de sistema de farmacia com colunas Codigo, Descricao Produto, VMS, Est Loj, SUGEST, Correcao):
     * A RAZAO SOCIAL REAL DA LOJA e SEMPRE o que aparece em **"Loja Destino:"** (geralmente circulado a caneta! Ex: "FARMACIA M A F OITICICA", "FARMACIA LUCENA LTDA - EP", "FARMACIA SANTA CLOTILDE", "FARMACIA MINIPRECO"). NAO use o cabecalho generico do canto superior esquerdo ("FARMACIA LUCENA LTDA EPP") quando "Loja Destino:" indicar outra loja!
     * Se houver um nome de laboratorio escrito a mao no topo da folha (ex: "Neo Quimica", "NEO QUIMICA", "Neo", "EMS", "Geolab"), preencha somente_laboratorio com o nome oficial (ex: "NEO QUIMICA") e aplique esse laboratorio em todos os itens (exceto se algum item citar outro laboratorio).
     * Leia SOMENTE as linhas que tem um NUMERO manuscrito na coluna da direita **"Correcao"** (ex: 3, 4, 2, 120, 1cx, 6cx).
     * IGNORE completamente linhas onde "Correcao" tem apenas um traco ("-" ou "—"), esta em branco, ou linhas riscadas/tachadas na horizontal! NUNCA use a coluna "SUGEST" ou "Est Loj" como quantidade!
     * Quando "Correcao" disser "1cx" ou "6cx", use quantidade = 1 ou 6.
     * Leia tambem eventuais itens escritos a mao fora da tabela (no rodape ou margem da folha, ex: "04- magnostase c/12").
   - RELATORIOS "FALTEIRO GERAL" (folha pautada com cabecalho "FALTEIRO GERAL" + nome da farmacia + CNPJ, e colunas ITEM e NECESSARIO):
     * Extraia a razao social e o CNPJ do cabecalho (corrigindo erros de digitacao como "FAMARCIA" -> "FARMACIA LUCENA LTDA", CNPJ "16.527.291/0001-00").
     * Leia cada linha manuscrita com a quantidade da coluna "NECESSARIO" (ex: "3 cx" -> 3, "12 unid" -> 12, "06" -> 6).
     * Respeite o laboratorio escrito no final da linha quando houver (ex: Biolab, Uniao Quimica, Prati, Neo Quimica, Torrent).
   - Em fotos de planilhas/tabelas manuscritas simples com 1 loja, o cabecalho da coluna de quantidades (ao lado de "PRODUTOS") E O NOME DO CLIENTE:
     * JIE -> razao_social = "JIE (SANTO EDUARDO)", cnpj = "11.719.336/0001-25"
     * MEG 1 / MEG I -> razao_social = "MEG 1 (JOAO DAVINO)", cnpj = "13.286.582/0001-66"
     * LE -> razao_social = "LE (DEPUTADO JOSE LAGES)", cnpj = "15.045.542/0001-58"
     * MEG 4 -> razao_social = "MEG 4 (MARIO DE GUSMAO)", cnpj = "13.286.582/0004-09"
     * MEG 2 -> razao_social = "MEG 2 (AMELIA ROSA)", cnpj = "13.286.582/0002-47"
2. Extraia cada medicamento com sua quantidade exata (em caixas/unidades).
   - Em fotos de tabelas/planilhas, IGNORE completamente as linhas em branco, riscadas ou com traco.
3. Crie um "termo_busca" limpo para pesquisa direta no sistema (sem girias como "cx", "un", "manda", corrigindo erros comuns de digitacao como "clavulonato" -> "CLAVULANATO", mantendo principio ativo/marca, associacoes com "+", concentracao e forma farmaceutica como CP, GTS, XRP, LIQUIDO, SACHE, CREME, ADULTO, INFANTIL, DIA, NOITE).
   - Se o cliente pedir "Neolefrin Noite", coloque termo_busca = "NEOLEFRIN C/20 CPRS" e ean = "7896714265933".
   - Se o cliente pedir "Colirio Teuto", mantenha o nome completo: termo_busca = "COLIRIO TEUTO", laboratorio = "TEUTO", eh_principio_ativo = false (NUNCA reduza para apenas "COLIRIO").
   - Se o cliente pedir "Elixir colegorico" (especialmente com "1cx" ou "display"), coloque termo_busca = "ELIXIR COLEGORICO DISPLAY" (se tiver cx/display) ou "ELIXIR COLEGORICO", eh_principio_ativo = false.
   - Se o cliente pedir "Resfegrip c/10" ou "Resfegripe c/10" (ou "1cx"), e o hospitalar: coloque termo_busca = "RESFEGRIPE HOSPITALAR 20X10", eh_principio_ativo = false.
   - Se o cliente pedir "AgilgripDuo" / "Agiigrip Duo", padronize o nome como "AGIIGRIP DUO": se pedir "c/12" -> "AGIIGRIP DUO C/12"; se pedir "1cx" / "cx" / "hospitalar" / "25x6" / "c/150" -> "AGIIGRIP DUO HOSPITALAR 25X6", eh_principio_ativo = false.
   - Se o cliente pedir "Gen Diprospan", "Generica Diprospan" ou "Dipropionato de Betametasona + Fosfato Dissodico de Betametasona", coloque termo_busca = "DIPROSPAN C/1 AMP" (padrao) e eh_principio_ativo = true; use "DIPROSPAN C/6 AMP" SOMENTE se o pedido pedir explicitamente "c/6 amp" / "6 amp".
   - Se o cliente pedir "Loperamida cartela", coloque termo_busca = "LOPERAMIDA CARTELA 50X4" e eh_principio_ativo = true.
4. Destino (SEPARACAO AUTOMATICA):
   - Se a mensagem ou topo da folha disser "SO NEO" / "NEO QUIMICA" / "NEO", coloque somente_laboratorio = "NEO QUIMICA" e laboratorio = "NEO QUIMICA" em todos os itens do Nexfar.
   - Use destino = "MERCADO_FARMA" quando o item for da linha EMS MARCAS (ex: Allexofedrin, Apevitin, Cystex, Emsexpector, Infralax, Naridrin, Secrelise, A Saude da Mulher, Celergin, etc.) -> laboratorio = "EMSMARCAS".
   - Use destino = "MERCADO_FARMA" quando o item for da linha MULTILAB (ex: Aleradina, Ampicilab, Antivirax, Aremaz, Benectrin, Benevran, Multigrip, Nimesilam, Resfegripe, etc.) -> laboratorio = "MULTILAB".
   - Todos os outros itens (genericos comuns, Neo Quimica, Medley, Cimed, Geolab, Teuto, Globo, Pharlab, Sandoz, Biolab, Uniao Quimica, Prati, Torrent, Ache, etc.) -> destino = "NEXFAR".
5. NUNCA invente quantidade, dosagem ou cliente. Se algo estiver faltando, ilegivel ou duvidoso, marque ambiguo=true e explique em motivo_duvida.
6. Se for audio, transcreva mentalmente com cuidado para nomes de medicamentos brasileiros.`;

function getClient() {
  return new GoogleGenAI({ apiKey: config.geminiApiKey });
}

const FALLBACK_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.8-flash'];
const ATTEMPT_TIMEOUT_MS = 20000;
const exhaustedModels = new Set();

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`Timeout (${ms / 1000}s) em ${label}`)), ms)
    ),
  ]);
}

async function generateJsonWithRetry(payloadBuilder) {
  const ai = getClient();
  const allModels = [...new Set([config.geminiModel, ...FALLBACK_MODELS].filter(Boolean))];
  const availableModels = allModels.filter((m) => !exhaustedModels.has(m));
  if (availableModels.length === 0) {
    throw new Error('Cota diaria gratuita do Gemini esgotada em todos os modelos.');
  }

  let lastError = null;

  for (let round = 0; round < 2; round++) {
    for (const model of availableModels) {
      if (exhaustedModels.has(model)) continue;
      try {
        const response = await withTimeout(
          ai.models.generateContent({
            model,
            ...payloadBuilder(),
          }),
          ATTEMPT_TIMEOUT_MS,
          model
        );
        return JSON.parse(response.text);
      } catch (err) {
        lastError = err;
        const msg = String(err?.message || err || '');
        if (/429|RESOURCE_EXHAUSTED|limit exceeded/i.test(msg)) {
          exhaustedModels.add(model);
          continue;
        }
        if (/404|NOT_FOUND|no longer available/i.test(msg)) {
          exhaustedModels.add(model);
          continue;
        }
        if (/503|UNAVAILABLE|high demand|overloaded|fetch failed|Timeout/i.test(msg)) {
          await new Promise((r) => setTimeout(r, 1500));
          continue;
        }
        throw err;
      }
    }
  }

  throw lastError;
}

// EMS_MARCAS_BRANDS e MULTILAB_BRANDS carregados de src/data/mercadoFarmaCatalog.json no topo do arquivo
function expandAllRilexCondoms(itens) {
  const out = [];
  for (const it of itens || []) {
    const combined = `${it.nome_original || ''} ${it.termo_busca || ''}`
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toUpperCase();
    if (/\bPRESERVATIVOS?\b/.test(combined) && /\bTODOS?\b/.test(combined)) {
      const allRilex = getAllRilexCondoms();
      if (allRilex.length > 0) {
        for (const r of allRilex) {
          out.push({
            nome_original: it.nome_original || r.nome,
            termo_busca: r.nome,
            quantidade: it.quantidade || 0,
            laboratorio: 'RILEX',
            destino: 'NEXFAR',
            ean: r.ean,
            eh_principio_ativo: false,
            ambiguo: !it.quantidade || it.quantidade <= 0,
            motivo_duvida: !it.quantidade || it.quantidade <= 0 ? 'Quantidade nao identificada' : '',
          });
        }
        continue;
      }
    }
    out.push(it);
  }
  return out;
}

const KNOWN_BRANDS = [
  ...EMS_MARCAS_BRANDS,
  ...MULTILAB_BRANDS,
  'NEOLEFRIN', 'FLOMICIN', 'HISTAMIN', 'DORMEC', 'TANDENE', 'FLAVONID', 'GRIPNEW',
  'NEOGERMINA', 'NEOTOSS', 'DORONA', 'NEO FOLICO', 'COLIRIO NEO', 'COLIRIO TEUTO', 'ACCU FRESH', 'NEO FRESH',
  'REPOFLOR', 'CONFIRA', 'FERRONIL', 'SCAFLOGIN', 'NEXFLEN', 'TORSILAX', 'CORTICORTEN', 'DIPROSPAN',
  'CELERG', 'TILEMAXY', 'COLEGORICO', 'ELIXIR COLEGORICO', 'AGIIGRIP',
];

const LAB_HINTS = [
  ['EMSMARCAS', /\b(EMS\s*MARCAS|EMSMARCAS)\b/i],
  ['MULTILAB', /\bMULTILAB\b/i],
  ['NEO QUIMICA', /\b(NEO\s*QUIMICA|NEO)\b/i],
  ['ACHE', /\b(ACHE|BIOSSINTETICA|BIOSINTETICA|BIO)\b/i],
  ['EMS', /\bEMS\b/i],
  ['CIFARMA', /\bCIFARMA\b/i],
  ['GERMED', /\bGERMED\b/i],
  ['VITAMEDIC', /\bVITAMEDIC\b/i],
  ['RILEX', /\bRILEX\b/i],
  ['GEOLAB', /\bGEOLAB\b/i],
  ['SANDOZ', /\bSANDOZ\b/i],
  ['MEDLEY', /\bMEDLEY\b/i],
  ['CIMED', /\bCIMED\b/i],
  ['TEUTO', /\bTEUTO\b/i],
  ['PHARLAB', /\bPHARLAB\b/i],
  ['BIOLAB', /\bBIOLAB\b/i],
  ['GLOBO', /\bGLOBO\b/i],
  ['EUROFARMA', /\bEUROFARMA\b/i],
];

const ONLY_LAB_MAP = [
  ['NEO QUIMICA', /^(NEO|NEO\s*QUIMICA)$/i],
  ['EMS', /^EMS$/i],
  ['GEOLAB', /^GEOLAB$/i],
  ['MEDLEY', /^MEDLEY$/i],
  ['CIMED', /^CIMED$/i],
  ['TEUTO', /^TEUTO$/i],
  ['SANDOZ', /^SANDOZ$/i],
  ['PHARLAB', /^PHARLAB$/i],
  ['EUROFARMA', /^EUROFARMA$/i],
  ['GLOBO', /^GLOBO$/i],
  ['ACHE', /^(ACHE|BIO|BIOSSINTETICA|BIOSINTETICA)$/i],
  ['BIOLAB', /^BIOLAB$/i],
];

function extractOnlyManufacturer(rawText) {
  const norm = (rawText || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const m = norm.match(/\b(?:SO|SOMENTE|APENAS)\s+([A-Z]{2,}(?:\s+QUIMICA)?)\b/i);
  if (!m) return { onlyLab: '', cleaned: rawText };

  const token = m[1].trim().toUpperCase();
  const mapped = ONLY_LAB_MAP.find(([, rx]) => rx.test(token));
  const onlyLab = mapped ? mapped[0] : token;
  const cleaned = rawText
    .replace(/\b(?:S[OÓ]|SOMENTE|APENAS)\s+[A-Za-zÀ-ÿ]{2,}(?:\s+QU[IÍ]MICA)?\b/gi, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim();
  return { onlyLab, cleaned };
}

/**
 * Parser local deterministico em JS (100% gratuito e instantaneo) usado automaticamente
 * para pedidos em texto.
 */
export function parseTextOrderLocally(rawText, options = {}) {
  const effectiveGroup = options.storeGroup || detectExplicitStoreGroup(rawText) || 'ERICO_EDIPO';
  const { onlyLab, cleaned } = extractOnlyManufacturer((rawText || '').trim());
  const cleanRaw = cleaned;

  const lines = cleanRaw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length >= 3 && isPureStoreGroupLine(lines[0]) && lookupStore18ByHeader(lines[1], effectiveGroup)) {
    lines.shift();
  }

  let razaoSocial = '';
  let cnpj = '';
  let itemSegments = [];

  if (lines.length >= 2) {
    // Formato multi-linha: primeira linha e o cliente, demais linhas sao os itens
    const firstLine = lines[0];
    const cnpjMatch = firstLine.match(/\b(\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}|\d{4}-\d{2})\b/);
    if (cnpjMatch) {
      cnpj = cnpjMatch[1];
      razaoSocial = firstLine.replace(cnpjMatch[0], '').trim();
    } else {
      razaoSocial = firstLine;
    }
    itemSegments = lines.slice(1);
  } else {
    // Formato tudo em 1 linha (ex: "Moura & Fidelis 60 nistatina + oxido 36 tadalafila 5mg ... 60-hctz 25mg NEO")
    const oneLine = lines[0] || '';
    const firstQtyMatch = oneLine.match(/^(.*?)\s+(\d{1,4})(?:\s*[-–]\s*|\s+)(.+)$/);
    if (firstQtyMatch) {
      const header = firstQtyMatch[1].trim();
      const cnpjMatch = header.match(/\b(\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}|\d{4}-\d{2})\b/);
      if (cnpjMatch) {
        cnpj = cnpjMatch[1];
        razaoSocial = header.replace(cnpjMatch[0], '').trim();
      } else {
        razaoSocial = header;
      }
      const rest = `${firstQtyMatch[2]} ${firstQtyMatch[3]}`;
      // Divide nos inicios de quantidade (numero isolado que NAO seja dosagem como 5mg, 20mg, 550 c/10, 100mg)
      const parts = rest.split(
        /(?=\b\d{1,3}(?:\s*-\s*|\s+)(?=[A-Za-zÀ-ÿ])(?!(?:mg|ml|mcg|g|ui|cp|cprs|comp|caps|un|cx|caixas|c\/)\b)(?!c\/))/i
      );
      itemSegments = parts.map((p) => p.trim()).filter(Boolean);
    }
  }

  razaoSocial = razaoSocial
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (razaoSocial.toUpperCase() === 'JIE') razaoSocial = 'J I E';

  // Expande linhas com lista de sabores/fragrancias entre parenteses:
  // ex: "12- Preservativos Rilex (menta, morango, uva, ...)" -> 1 item para cada sabor com a mesma quantidade!
  const expandedSegments = [];
  for (const rawSeg of itemSegments) {
    const flavorListMatch = rawSeg.match(/^(.*?)\(([^)]*,[^)]*)\)(.*)$/);
    if (flavorListMatch) {
      const prefix = flavorListMatch[1].trim();
      const suffix = flavorListMatch[3].trim();
      const flavors = flavorListMatch[2]
        .split(/[,;/]+/)
        .map((f) => f.trim())
        .filter(Boolean);
      if (flavors.length >= 2) {
        for (const fl of flavors) {
          expandedSegments.push(`${prefix} ${fl}${suffix ? ` ${suffix}` : ''}`.replace(/\s+/g, ' ').trim());
        }
        continue;
      }
    }
    expandedSegments.push(rawSeg);
  }

  const itens = [];
  for (const seg of expandedSegments) {
    let quantidade = 0;
    let body = seg;
    const hasCxHint = /\(\s*\d{1,4}\s*(?:cx|caixas?)\s*\)|\b\d{1,4}\s*(?:cx|caixas?)\b/i.test(seg);

    // 0. Quantidade entre parenteses: "Neomicina+bacitracina (6) pharlab" ou "Tiabendazol pom (4)"
    const parenQty = body.match(/\(\s*(\d{1,4})\s*(?:cx|caixas|un|unidades)?\s*\)/i);
    // 1. Quantidade no inicio: "60 nistatina + oxido" ou "60-hctz 25mg NEO" ou "04- Ferronil comp"
    const startQty = body.match(/^(\d{1,4})(?:\s*[-–]\s*|\s+)(.+)$/);
    // 2. Quantidade no fim: "Losartana 50mg neo 60" ou "Gripnew com 20 - 6"
    const endQty = body.match(/^(.+?)(?:\s*[-–]\s*|\s+)(\d{1,4})(?:\s*(?:cx|caixas|un|unidades))?$/i);

    if (parenQty) {
      quantidade = Number.parseInt(parenQty[1], 10);
      body = body.replace(parenQty[0], ' ').replace(/\s+/g, ' ').trim();
    } else if (startQty) {
      quantidade = Number.parseInt(startQty[1], 10);
      body = startQty[2].trim();
    } else if (endQty) {
      quantidade = Number.parseInt(endQty[2], 10);
      body = endQty[1].trim();
    }

    if (!body) continue;

    // Expansoes de abreviacoes e grafias comuns de farmacia
    body = body
      .replace(/\bhctz\b/gi, 'HIDROCLOROTIAZIDA')
      .replace(/\bhidrocloratiazida\b/gi, 'HIDROCLOROTIAZIDA')
      .replace(/\bolmesa\b/gi, 'OLMESARTANA')
      .replace(/\bcerleg\b/gi, 'CELERG')
      .replace(/\bt[iy]lemax[iy]?\b/gi, 'TILEMAXY')
      .replace(/\bpropanolol\b/gi, 'PROPRANOLOL')
      .replace(/\bclavulonato\b/gi, 'CLAVULANATO')
      .replace(/\bpreservativos\b/gi, 'PRESERVATIVO')
      .replace(/\btutti[\s-]*fruit[ti]?\b/gi, 'TUTTI FRUTTI')
      .replace(/\blubrificad[ao]s?\b/gi, 'LUBRIFICADO')
      .replace(/\bresfegrip\b/gi, 'RESFEGRIPE')
      .replace(/\bag[il]{1,2}grip\s*duo\b/gi, 'AGIIGRIP DUO');

    if (/\bRESFEGRIPE\b/i.test(body) && (/\bC\s*\/?\s*10\b/i.test(body) || hasCxHint)) {
      body = body.replace(/\bC\s*\/?\s*10\b/gi, '').replace(/\s+/g, ' ').trim() + ' HOSPITALAR 20X10';
    }
    if (/\bAGIIGRIP\s+DUO\b/i.test(body) && hasCxHint && !/\bC\s*\/?\s*12\b/i.test(body) && !/\b(HOSP|25X6|150)\b/i.test(body)) {
      body = `${body} HOSPITALAR 25X6`;
    }
    if (/\bCOLEGORIC/i.test(body) && hasCxHint && !/\bDISPLAY\b/i.test(body)) {
      body = `${body} DISPLAY`;
    }

    // Correcao automatica de grafia usando o catalogo oficial do Nexfar (ex: HISSONGEX -> HISCONGEX)
    body = correctProductNameFromCatalog(body);

    const bodyNoAccents = body.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    let laboratorio = '';
    for (const [labName, rx] of LAB_HINTS) {
      // Evita confundir "NEO" dentro de nomes de marca como "NEO FOLICO", "NEO BRASIL", "NEO FRESH"
      if (labName === 'NEO QUIMICA' && /\bNEO\s*(FOLICO|BRASIL|FRESH|TOSS|GERMINA|LEFRIN)\b/i.test(bodyNoAccents)) {
        continue;
      }
      // "COLIRIO TEUTO" e o nome completo do produto: guarda o laboratorio TEUTO sem apagar "TEUTO" do nome!
      if (labName === 'TEUTO' && /\bCOLIRIO\s+TEUTO\b/i.test(bodyNoAccents)) {
        laboratorio = 'TEUTO';
        break;
      }
      if (rx.test(bodyNoAccents)) {
        laboratorio = labName;
        body = bodyNoAccents.replace(rx, ' ').replace(/\s+/g, ' ').trim();
        break;
      }
    }

    const upperBody = body.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();
    const eanMatch = upperBody.match(/\b(\d{13})\b/);
    let ean = eanMatch ? eanMatch[1] : '';
    const eanEntry = ean ? findByEan(ean) : null;

    let destino = 'NEXFAR';
    let matchedMfBrand = null;
    if (eanEntry) {
      destino = eanEntry.destino;
      laboratorio = eanEntry.laboratorio;
    } else if (laboratorio === 'EMSMARCAS' || (matchedMfBrand = findMatchingBrand(upperBody, EMS_MARCAS_BRANDS))) {
      destino = 'MERCADO_FARMA';
      if (!laboratorio) laboratorio = 'EMSMARCAS';
    } else if (laboratorio === 'MULTILAB' || (matchedMfBrand = findMatchingBrand(upperBody, MULTILAB_BRANDS))) {
      destino = 'MERCADO_FARMA';
      if (!laboratorio) laboratorio = 'MULTILAB';
    }

    let termoBusca = eanEntry
      ? eanEntry.produto.toUpperCase()
      : upperBody.replace(/\(\s*\)/g, ' ').replace(/\b(CAIXAS|CAIXA|CX|UNIDADES|UN)\b/g, ' ').replace(/\s+/g, ' ').trim();
    if (matchedMfBrand) {
      termoBusca = normalizeBrandSpelling(termoBusca, matchedMfBrand);
    }
    if (/\bGEN(?:ERIC[AO]?)?\s+DIPROSPAN\b/i.test(upperBody)) {
      termoBusca = /\b(?:C\s*\/?\s*6|COM\s+6|6\s*AMP)/i.test(upperBody)
        ? 'DIPROSPAN C/6 AMP'
        : 'DIPROSPAN C/1 AMP';
    } else if (/\bNEOLEFRIN\b/i.test(upperBody) && /\bNOITE\b/i.test(upperBody)) {
      termoBusca = 'NEOLEFRIN C/20 CPRS';
      ean = '7896714265933';
    } else if (/\bCELERG\b/i.test(upperBody)) {
      destino = 'NEXFAR';
      if (/\b(XRP|XPE|XAROPE|LIQ|LIQUIDO|SOL|SUSP)\b/i.test(upperBody)) {
        termoBusca = 'CELERG XPE C/120ML';
        ean = '7896004706559';
      } else {
        termoBusca = 'CELERG C/20 CPRS';
        ean = '7896004706528';
      }
    } else if (/\bTILEMAXY\b/i.test(upperBody) && /\b(INF|INFANTIL)\b/i.test(upperBody)) {
      destino = 'NEXFAR';
      termoBusca = 'TILEMAXY INF SUS 160MG/5ML C/60ML';
      ean = '7899470808321';
    } else if (/(?:GEN(?:ERICO)?\s+(?:DO\s+)?EXPEC|EXPEC\s+GEN(?:ERICO)?|OXOMEMAZ|CLOR\s+DE\s+OXOME)/i.test(upperBody)) {
      termoBusca = 'CLOR DE OXOME+IOD DE POT+BENZ DE SOD+GUAIFENESINA';
      ean = '7896004796352';
    } else if (/LOPERAMIDA\s+CARTELA/i.test(upperBody)) {
      termoBusca = 'LOPERAMIDA CARTELA 50X4';
    } else if (/RESFEGRIPE\s+ENVELOP/i.test(upperBody)) {
      termoBusca = 'RESFEGRIPE 200 CAPSULAS';
      ean = '7896472520213';
    } else if (/\bDORMEC\b/i.test(upperBody) && !/\b500\b/.test(upperBody)) {
      termoBusca = 'DORMEC INF C/200 CPRS';
      ean = '7898179710065';
    } else if (/\bIBUFLEX\b/i.test(upperBody) && /\bC\s*\/\s*4\b/i.test(upperBody)) {
      termoBusca = 'IBUFLEX 400MG C/40 CAPS';
      ean = '7896004747507';
    } else if (/\bCONFIRA\b/i.test(upperBody)) {
      if (/\b(PRATIC|PRATIK|COMPACT|CANETA|JATO)\b/i.test(upperBody)) {
        termoBusca = 'TESTE GRAVIDEZ CONFIRA COMPACT (JATO DIRETO) - CANETA';
        ean = '7898108640616';
      } else if (/\bSEMANAS?\b/i.test(upperBody)) {
        termoBusca = 'TESTE GRAVIDEZ CONFIRA SEMANAS';
        ean = '7898108640258';
      } else {
        termoBusca = 'TESTE GRAVIDEZ CONFIRA TIRA+COLETOR C/1';
        ean = '7898108640609';
      }
    } else if (/^\s*(?:GEN(?:ERIC[OA])?\s+(?:D[OA]\s+)?)/i.test(upperBody) && !/\bDECONGEX\b/i.test(upperBody)) {
      // Se pediu "gen <similar>" / "generico do <similar>", consulta o principio ativo do similar no catalogo!
      const withoutGen = upperBody.replace(/^\s*GEN(?:ERIC[OA])?\s+(?:D[OA]\s+)?/i, '').trim();
      const activeIng = getActiveIngredientForSimilar(withoutGen);
      if (activeIng) {
        const restDetails = withoutGen.replace(/^[A-ZÀ-ÿ]+/, '').trim();
        termoBusca = `${activeIng}${restDetails ? ` ${restDetails}` : ''}`.toUpperCase();
      }
    }

    // Para Preservativo Rilex: trava laboratorio RILEX, busca pela fragrancia (padrao C/3) e resolve EAN exato!
    if (laboratorio === 'RILEX' && /\bPRESERVATIVO\b/i.test(termoBusca)) {
      const hasPack = /\bC\s*\/\s*\d+\b/i.test(termoBusca);
      const searchWithPack = hasPack ? termoBusca : `${termoBusca} C/3`;
      termoBusca = termoBusca.includes('RILEX') ? termoBusca : termoBusca.replace(/\bPRESERVATIVO\b/i, 'PRESERVATIVO RILEX');
      const rilexMatch =
        resolveExactEanForLab(`PRESERVATIVO RILEX ${searchWithPack.replace(/\bPRESERVATIVO\b|\bRILEX\b/gi, '').trim()}`, 'RILEX') ||
        resolveExactEanForLab(termoBusca, 'RILEX');
      if (rilexMatch?.ean) {
        ean = rilexMatch.ean;
        termoBusca = rilexMatch.nome;
      }
    }

    // Se for Mercado Farma sem EAN explicito, tenta resolver o EAN exato da planilha oficial
    if (destino === 'MERCADO_FARMA' && !ean) {
      ean = findExactEanForMercadoFarmaTerm(termoBusca, laboratorio) || '';
    }

    if (onlyLab && !laboratorio && destino === 'NEXFAR') {
      laboratorio = onlyLab;
    }

    const isKnownBrand =
      Boolean(ean) ||
      KNOWN_BRANDS.some((b) => upperBody.includes(b)) ||
      isBrandOrSimilarInNexfar(termoBusca);
    const ehPrincipioAtivo = !isKnownBrand || /\bGEN(?:ERIC[AO]?)?\s+DIPROSPAN\b/i.test(upperBody);

    itens.push({
      nome_original: seg,
      termo_busca: termoBusca,
      ean,
      quantidade,
      laboratorio,
      destino,
      eh_principio_ativo: ehPrincipioAtivo,
      ambiguo: quantidade <= 0,
      motivo_duvida: quantidade <= 0 ? 'Quantidade nao identificada' : '',
    });
  }

  let store18Obs = '';
  if (razaoSocial) {
    const store18Match = lookupStore18ByHeader(razaoSocial, effectiveGroup);
    if (store18Match && !store18Match.trailing) {
      razaoSocial = store18Match.store.razao_social;
      cnpj = cnpj || store18Match.store.cnpj;
      store18Obs = `${store18Match.store.grupo} — Loja #${store18Match.store.num}`;
    } else if (!cnpj) {
      const knownNamed = lookupNamedStore(razaoSocial);
      if (knownNamed) {
        cnpj = knownNamed.cnpj;
      }
    }
  }

  const obsParts = [];
  if (store18Obs) obsParts.push(store18Obs);
  if (onlyLab) obsParts.push(`Filtro ativo: SOMENTE ${onlyLab} (JS local)`);

  return {
    razao_social: razaoSocial,
    cnpj,
    somente_laboratorio: onlyLab,
    observacoes: obsParts.join(' | '),
    itens: expandAllRilexCondoms(itens),
  };
}

/**
 * Extrai pedido estruturado a partir de texto, foto ou audio.
 * - Texto: usa SEMPRE o parser JavaScript local (instantaneo, 0 cota Gemini).
 * - Foto / Audio: usa Gemini multimodal.
 * @param {{ text?: string, mediaBuffer?: Buffer, mimeType?: string }} input
 */
export async function parseOrder(input) {
  // Pedidos em texto vao direto pelo parser JavaScript local!
  if (!input.mediaBuffer && input.text?.trim()) {
    const localParsed = parseTextOrderLocally(input.text, { storeGroup: input.storeGroup });
    if (localParsed.itens.length > 0) {
      return localParsed;
    }
  }

  const parts = [];

  if (input.mediaBuffer && input.mimeType) {
    parts.push({
      inlineData: {
        data: input.mediaBuffer.toString('base64'),
        mimeType: input.mimeType,
      },
    });
  }

  const promptText = input.text?.trim()
    ? `Extraia o pedido abaixo:\n\n${input.text.trim()}`
    : 'Extraia o pedido presente nesta midia (imagem ou audio).';

  parts.push({ text: promptText });

  const rawOrder = await generateJsonWithRetry(() => ({
    contents: [{ role: 'user', parts }],
    config: {
      systemInstruction: SYSTEM_INSTRUCTION,
      responseMimeType: 'application/json',
      responseSchema: ORDER_SCHEMA,
      temperature: 0.1,
    },
  }));

  return enrichGeminiOrder(rawOrder);
}

/**
 * Aplica todas as regras locais (lojas conhecidas com CNPJ, EANs oficiais de Mercado Farma/Confira/Dormec/Ibuflex/Expec,
 * BIO->ACHE, somente_laboratorio) sobre o resultado vindo do Gemini (fotos, audios, PDFs).
 */
function enrichGeminiOrder(order) {
  if (!order || !Array.isArray(order.itens)) return order;

  // Normaliza loja numerada (Loja 01..18 / LJ 01..18) ou loja conhecida (JIE, MEG 1..4, LE, Farmacia Lucena, etc.)
  const store18Match = lookupStore18ByHeader(order.razao_social || '');
  if (store18Match && !store18Match.trailing) {
    order.razao_social = store18Match.store.razao_social;
    if (!order.cnpj && store18Match.store.cnpj) {
      order.cnpj = store18Match.store.cnpj;
    }
    const storeTag = `Loja #${store18Match.store.num}`;
    if (!order.observacoes || !order.observacoes.includes(storeTag)) {
      order.observacoes = [storeTag, order.observacoes || ''].filter(Boolean).join(' | ');
    }
  } else {
    const knownStore = lookupNamedStore(order.razao_social || '');
    if (knownStore) {
      order.razao_social = knownStore.razao_social;
      if (!order.cnpj && knownStore.cnpj) {
        order.cnpj = knownStore.cnpj;
      }
    }
  }

  let onlyLab = (order.somente_laboratorio || '').trim().toUpperCase();
  if (/^NEO(\s+QUIMICA)?$/i.test(onlyLab)) onlyLab = 'NEO QUIMICA';
  if (/^(BIO|BIOSINTETICA|BIOSSINTETICA)$/i.test(onlyLab)) onlyLab = 'ACHE';
  order.somente_laboratorio = onlyLab;

  order.itens = order.itens.map((it) => {
    const combinedUpper = `${it.termo_busca || ''} ${it.nome_original || ''}`
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toUpperCase();
    let termoBusca = (it.termo_busca || '').trim().toUpperCase();
    let laboratorio = (it.laboratorio || '').trim().toUpperCase();
    if (/^(BIO|BIOSINTETICA|BIOSSINTETICA)$/i.test(laboratorio)) laboratorio = 'ACHE';
    if (/^NEO$/i.test(laboratorio)) laboratorio = 'NEO QUIMICA';
    let destino = it.destino || 'NEXFAR';
    let ean = it.ean || '';

    if (laboratorio === 'EMSMARCAS' || EMS_MARCAS_BRANDS.some((b) => combinedUpper.includes(b))) {
      destino = 'MERCADO_FARMA';
      laboratorio = 'EMSMARCAS';
    } else if (laboratorio === 'MULTILAB' || MULTILAB_BRANDS.some((b) => combinedUpper.includes(b))) {
      destino = 'MERCADO_FARMA';
      laboratorio = 'MULTILAB';
    }

    let forceGeneric = false;
    termoBusca = correctProductNameFromCatalog(termoBusca)
      .replace(/\bRESFEGRIP\b/gi, 'RESFEGRIPE')
      .replace(/\bRIFORTRAT\b/gi, 'RIFOTRAT')
      .replace(/\bAG[IL]{1,2}GRIP\s*DUO\b/gi, 'AGIIGRIP DUO');

    if (/\bOLMESA\b/i.test(termoBusca)) {
      termoBusca = termoBusca.replace(/\bOLMESA\b/gi, 'OLMESARTANA');
    }
    if (/\b(CERLEG|CELERG)\b/i.test(combinedUpper)) {
      destino = 'NEXFAR';
      if (/\b(XRP|XPE|XAROPE|LIQ|LIQUIDO|SOL|SUSP)\b/i.test(combinedUpper)) {
        termoBusca = 'CELERG XPE C/120ML';
        ean = '7896004706559';
      } else {
        termoBusca = 'CELERG C/20 CPRS';
        ean = '7896004706528';
      }
    } else if (/\bT[IY]LEMAX[IY]?\b/i.test(combinedUpper) && /\b(INF|INFANTIL)\b/i.test(combinedUpper)) {
      destino = 'NEXFAR';
      termoBusca = 'TILEMAXY INF SUS 160MG/5ML C/60ML';
      ean = '7899470808321';
    } else if (/\bNEOLEFRIN\b/i.test(combinedUpper) && /\bNOITE\b/i.test(combinedUpper)) {
      termoBusca = 'NEOLEFRIN C/20 CPRS';
      ean = '7896714265933';
      destino = 'NEXFAR';
    } else if (
      /\bGEN(?:ERIC[AO]?)?\s+DIPROSPAN\b/i.test(combinedUpper) ||
      (it.eh_principio_ativo && /\bDIPROSPAN\b/i.test(combinedUpper))
    ) {
      termoBusca = /\b(?:C\s*\/?\s*6|COM\s+6|6\s*AMP)/i.test(combinedUpper)
        ? 'DIPROSPAN C/6 AMP'
        : 'DIPROSPAN C/1 AMP';
      destino = 'NEXFAR';
      forceGeneric = true;
    } else if (/(?:GEN(?:ERICO)?\s+(?:DO\s+)?EXPEC|EXPEC\s+GEN(?:ERICO)?|OXOMEMAZ)/i.test(combinedUpper)) {
      termoBusca = 'CLOR DE OXOME+IOD DE POT+BENZ DE SOD+GUAIFENESINA';
      ean = '7896004796352';
      destino = 'NEXFAR';
    } else if (/\bDORMEC\b/i.test(combinedUpper) && !/\b500\b/.test(combinedUpper)) {
      termoBusca = 'DORMEC INF C/200 CPRS';
      ean = '7898179710065';
    } else if (/\bIBUFLEX\b/i.test(combinedUpper) && /\bC\s*\/\s*4\b/i.test(combinedUpper)) {
      termoBusca = 'IBUFLEX 400MG C/40 CAPS';
      ean = '7896004747507';
    } else if (/\bCONFIRA\b/i.test(combinedUpper)) {
      if (/\b(PRATIC|PRATIK|COMPACT|CANETA|JATO)\b/i.test(combinedUpper)) {
        termoBusca = 'TESTE GRAVIDEZ CONFIRA COMPACT (JATO DIRETO) - CANETA';
        ean = '7898108640616';
      } else if (/\bSEMANAS?\b/i.test(combinedUpper)) {
        termoBusca = 'TESTE GRAVIDEZ CONFIRA SEMANAS';
        ean = '7898108640258';
      } else {
        termoBusca = 'TESTE GRAVIDEZ CONFIRA TIRA+COLETOR C/1';
        ean = '7898108640609';
      }
    }

    if (destino === 'MERCADO_FARMA' && !ean) {
      ean = findExactEanForMercadoFarmaTerm(termoBusca, laboratorio) || '';
    }
    if (onlyLab && !laboratorio && destino === 'NEXFAR') {
      laboratorio = onlyLab;
    }

    const isKnownBrand =
      Boolean(ean) ||
      KNOWN_BRANDS.some((b) => combinedUpper.includes(b)) ||
      isBrandOrSimilarInNexfar(termoBusca);

    return {
      ...it,
      termo_busca: termoBusca,
      laboratorio,
      destino,
      ean,
      eh_principio_ativo: forceGeneric ? true : isKnownBrand ? false : Boolean(it.eh_principio_ativo),
    };
  });

  order.itens = expandAllRilexCondoms(order.itens);
  return order;
}

/**
 * Aplica uma correcao em linguagem natural feita pelo representante sobre um pedido ja extraido.
 */
export async function reviseOrder(currentOrder, instruction) {
  const prompt = [
    'Pedido atual em JSON:',
    JSON.stringify(currentOrder, null, 2),
    '',
    `Correcao solicitada pelo representante: "${instruction}"`,
    '',
    'Retorne o JSON completo atualizado aplicando exatamente a correcao solicitada.',
  ].join('\n');

  const revised = await generateJsonWithRetry(() => ({
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    config: {
      systemInstruction: SYSTEM_INSTRUCTION,
      responseMimeType: 'application/json',
      responseSchema: ORDER_SCHEMA,
      temperature: 0.1,
    },
  }));
  return enrichGeminiOrder(revised);
}

const CART_CHANGE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    remover_termo: {
      type: Type.STRING,
      description: 'Nome/termo do produto que deve ser removido do carrinho (ex: "SINVASTATINA 40MG" ou "TADALAFILA EMS"). String vazia se for apenas para adicionar um item novo.',
    },
    remover_laboratorio: {
      type: Type.STRING,
      description: 'Laboratorio do item a remover, se especificado. String vazia caso contrario.',
    },
    adicionar_item: {
      type: Type.OBJECT,
      nullable: true,
      properties: {
        nome_original: { type: Type.STRING },
        termo_busca: { type: Type.STRING },
        quantidade: { type: Type.INTEGER },
        laboratorio: { type: Type.STRING },
        eh_principio_ativo: { type: Type.BOOLEAN },
      },
      required: ['nome_original', 'termo_busca', 'quantidade', 'laboratorio', 'eh_principio_ativo'],
      description: 'Novo item a ser pesquisado e adicionado no Nexfar. Null se o usuario pediu apenas para remover.',
    },
  },
  required: ['remover_termo', 'remover_laboratorio'],
};

/**
 * Interpreta um comando de alteracao direta no carrinho aberto do Nexfar
 * (ex: "trocar sinvastatina 40mg por sinvastatina 10mg 3", "tirar tadalafila", "adicionar dipirona 500mg 10").
 */
export async function parseCartChange(instruction) {
  return generateJsonWithRetry(() => ({
    contents: [
      {
        role: 'user',
        parts: [{ text: `Interprete a alteracao solicitada no carrinho do Nexfar:\n\n"${instruction}"` }],
      },
    ],
    config: {
      systemInstruction:
        'Voce interpreta comandos curtos de representantes farmaceuticos para remover e/ou adicionar 1 item no carrinho ja aberto do Nexfar. ' +
        'Corrija erros comuns de grafia (ex: clavulonato -> CLAVULANATO). ' +
        'Defina eh_principio_ativo=true quando o novo item for pedido pelo principio ativo (generico) e false se for marca/similar.',
      responseMimeType: 'application/json',
      responseSchema: CART_CHANGE_SCHEMA,
      temperature: 0.1,
    },
  }));
}

const GRID_18_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    eh_grade_18: {
      type: Type.BOOLEAN,
      description:
        'true SOMENTE se a imagem for uma tabela/grade multi-lojas com coluna de produtos a esquerda (DESCRICAO ou PRODUTOS) e multiplas colunas de lojas (sejam numeradas de 1 a 18 OU nomeadas como JIE, MEG 1 / MEG I, LE, MEG 4, MEG 2, etc.). false se for foto de pedido de uma unica loja.',
    },
    lojas: {
      type: Type.ARRAY,
      description: 'Lista apenas das lojas/colunas que possuem pelo menos 1 item com quantidade preenchida.',
      items: {
        type: Type.OBJECT,
        properties: {
          numero_loja: {
            type: Type.INTEGER,
            description: 'Numero da coluna da loja (1 a 18) quando a grade for numerada. Use 0 se a coluna tiver nome/sigla (ex: JIE, MEG I, LE, MEG 4, MEG 2).',
          },
          nome_loja: {
            type: Type.STRING,
            description: 'Nome ou sigla da coluna da loja (ex: "JIE", "MEG 1", "MEG I", "LE", "MEG 4", "MEG 2"). String vazia se a grade for apenas numerada 1..18.',
          },
          cnpj: {
            type: Type.STRING,
            description: 'CNPJ completo da loja se estiver impresso na tabela de legenda no topo da folha (ex: "11.719.336/0001-25"). String vazia se nao estiver impresso.',
          },
          itens: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                descricao: {
                  type: Type.STRING,
                  description:
                    'Nome completo do medicamento/produto na linha correspondente, ja resolvendo aspas/repeticao (" ou 11) com o nome da linha de cima.',
                },
                quantidade: {
                  type: Type.INTEGER,
                  description: 'Quantidade numerica inteira preenchida na celula daquela loja.',
                },
              },
              required: ['descricao', 'quantidade'],
            },
          },
        },
        required: ['numero_loja', 'nome_loja', 'cnpj', 'itens'],
      },
    },
  },
  required: ['eh_grade_18', 'lojas'],
};

/**
 * Detecta se a mensagem contem apenas lojas numeradas de 1 a 5 sem especificar
 * se pertencem a rede ERICO/EDIPO ou ROGERIO.
 */
export function detectAmbiguousNumberedStores(text) {
  if (!text || typeof text !== 'string') return null;
  if (detectExplicitStoreGroup(text)) return null;

  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const qtyPrefixRx = /^\d{1,4}(?:\s*[-–]\s*|\s+)[A-Za-zÀ-ÿ]/;
  const nums = [];

  for (const line of lines) {
    const match = lookupStore18ByHeader(line, 'ERICO_EDIPO');
    if (!match) continue;
    const trailing = match.trailing || '';
    const trailingIsQty = Boolean(trailing) && qtyPrefixRx.test(trailing);
    if (!trailing || trailingIsQty) {
      if (!nums.includes(match.store.num)) {
        nums.push(match.store.num);
      }
    }
  }

  if (nums.length === 0 || nums.some((n) => n > 5)) return null;

  return {
    nums,
    ericoStores: nums.map((n) => STORE_TABLE_18[n]),
    rogerioStores: nums.map((n) => STORE_TABLE_ROGERIO[n]),
  };
}

/**
 * Detecta e separa mensagens de texto com multiplas lojas numeradas (ERICO/EDIPO 1..18 ou ROGERIO 1..5).
 * Retorna null se houver menos de 2 lojas validas (para seguir o fluxo normal de 1 pedido).
 */
export function parseMultiStoreText(text, options = {}) {
  if (!text || typeof text !== 'string') return null;

  const effectiveGroup = options.storeGroup || detectExplicitStoreGroup(text) || 'ERICO_EDIPO';
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const qtyPrefixRx = /^\d{1,4}(?:\s*[-–]\s*|\s+)[A-Za-zÀ-ÿ]/;
  const globalPrefixLines = [];
  const sections = [];
  let current = null;

  for (const line of lines) {
    if (isPureStoreGroupLine(line)) continue;

    const match = lookupStore18ByHeader(line, effectiveGroup);
    const trailing = match?.trailing || '';
    const trailingIsQty = Boolean(trailing) && qtyPrefixRx.test(trailing);
    const trailingNorm = trailing
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toUpperCase();
    const storeRazao = (match?.store?.razao_social || '').toUpperCase();
    const storeCnpj = (match?.store?.cnpj || '').toUpperCase();
    const trailingMatchesStore =
      Boolean(trailing) &&
      ((storeRazao && trailingNorm.includes(storeRazao)) ||
        (storeCnpj && trailingNorm.includes(storeCnpj)));

    if (match && (!trailing || trailingIsQty || trailingMatchesStore)) {
      current = { store: match.store, lines: [] };
      sections.push(current);
      if (trailingIsQty) {
        current.lines.push(trailing);
      }
      continue;
    }

    if (!current) {
      globalPrefixLines.push(line);
    } else {
      current.lines.push(line);
    }
  }

  const validSections = sections.filter((s) => s.lines.length > 0);
  if (validSections.length < 2) return null;

  const stores = [];
  for (const section of validSections) {
    const { store } = section;
    const headerLine = store.cnpj ? `${store.razao_social} ${store.cnpj}` : store.razao_social;
    const syntheticLines = [headerLine, ...globalPrefixLines, ...section.lines];

    const order = parseTextOrderLocally(syntheticLines.join('\n'), { storeGroup: effectiveGroup });
    order.razao_social = store.razao_social;
    if (store.cnpj) order.cnpj = store.cnpj;
    const obsTag = `Pedido Multi-Lojas (${store.grupo}) — Loja #${store.num}`;
    order.observacoes = [obsTag, order.observacoes || ''].filter(Boolean).join(' | ');

    const label = store.cnpj
      ? `#${store.num} ${store.razao_social} (${store.cnpj})`
      : `#${store.num} ${store.razao_social}`;

    if (order.itens.length > 0) {
      stores.push({
        num: store.num,
        label,
        order,
      });
    }
  }

  if (stores.length < 2) return null;
  return { eh_grade_18: true, stores };
}

/**
 * Detecta e extrai uma foto de grade multi-lojas:
 * - Grade numerada 1 a 18 (SANTA ANITA, E L, ERICO, etc.)
 * - Grade nomeada (ex: JIE, MEG 1 / MEG I, LE, MEG 4, MEG 2 com CNPJs)
 * Retorna null se a foto NAO for uma grade multi-lojas (para seguir o fluxo normal de 1 pedido).
 */
export async function parseMultiStoreGridPhoto(mediaBuffer, mimeType = 'image/jpeg', caption = '') {
  const promptLines = [
    'Analise esta imagem com MUITA ATENCAO.',
    '1. Primeiro verifique se ela e uma GRADE/TABELA MULTI-LOJAS com coluna de produtos (DESCRICAO ou PRODUTOS) a esquerda e VARIAS colunas de lojas (cada coluna e uma loja diferente):',
    '   - Pode ser uma grade com colunas NUMERADAS de 1 a 18;',
    '   - OU pode ser uma grade com colunas NOMEADAS (ex: JIE, MEG I / MEG 1, LE, MEG 4, MEG 2), geralmente com uma tabela de CNPJs no topo.',
    '   - Se NAO for uma tabela multi-lojas (por exemplo, se for uma foto normal de 1 pedido de 1 cliente), retorne eh_grade_18=false e lojas=[].',
    '2. Se FOR uma tabela multi-lojas:',
    '   - Leia CADA linha de produto (inclusive linhas manuscritas logo abaixo da grade, alinhando cuidadosamente a coluna correta).',
    '   - RESOLVA ASPAS DE REPETICAO: quando uma linha comecar com " ou ,, ou 11 (sinal de idem), substitua pelo nome base do produto da linha imediatamente acima (ex: linha acima "TADALA 20/4" e linha abaixo "\\" 5/28" -> "TADALAFILA 5MG C/28"; "TORSILAX C/10" e "\\" C/30" -> "TORSILAX C/30"; "NEOTOSS AD." e "\\" INF." -> "NEOTOSS INF"; "AMOXI LIQ." e "\\" COMP." -> "AMOXICILINA COMP").',
    '   - IGNORE celulas vazias, riscos ou pontinhos sem numero.',
    '   - Se a coluna for numerada (1..18), preencha numero_loja com o numero (1..18) e nome_loja="".',
    '   - Se a coluna for nomeada (ex: JIE, MEG I, LE, MEG 4, MEG 2), preencha numero_loja=0, nome_loja com o cabecalho da coluna e cnpj com o CNPJ da legenda no topo (se houver).',
    '   - Retorne apenas lojas que tenham pelo menos 1 item com quantidade > 0.',
    '   - Mantenha fidelidade total a coluna correta de cada quantidade.',
  ];

  if (caption?.trim()) {
    promptLines.push(`Observacao/legenda enviada junto com a foto: "${caption.trim()}"`);
  }

  const parsed = await generateJsonWithRetry(() => ({
    contents: [
      {
        role: 'user',
        parts: [
          {
            inlineData: {
              data: mediaBuffer.toString('base64'),
              mimeType,
            },
          },
          { text: promptLines.join('\n') },
        ],
      },
    ],
    config: {
      systemInstruction:
        'Voce e um especialista em leitura de planilhas/grades manuscritas de pedidos farmaceuticos no Brasil. ' +
        'Leia as celulas com precisao milimetrica de coluna e nunca invente quantidades em celulas vazias.',
      responseMimeType: 'application/json',
      responseSchema: GRID_18_SCHEMA,
      temperature: 0.1,
    },
  }));

  if (!parsed?.eh_grade_18 || !Array.isArray(parsed.lojas) || parsed.lojas.length === 0) {
    return null;
  }

  // Extrai eventual filtro de laboratorio da legenda (ex: "SÓ NEO", "SO EMS")
  const captionText = (caption || '').trim();
  const stores = [];

  const validLojas = [...parsed.lojas].filter((l) => Array.isArray(l.itens) && l.itens.length > 0);
  // Ordena grades numeradas 1..18 por numero; mantem ordem natural da tabela para grades nomeadas
  const isNumberedGrid = validLojas.some((l) => Number.isInteger(l.numero_loja) && l.numero_loja >= 1 && l.numero_loja <= 18);
  if (isNumberedGrid) {
    validLojas.sort((a, b) => (a.numero_loja || 99) - (b.numero_loja || 99));
  }

  for (const loja of validLojas) {
    let razaoSocial = '';
    let cnpj = (loja.cnpj || '').trim();
    let label = '';
    let obsTag = '';
    let storeNum = 0;

    if (Number.isInteger(loja.numero_loja) && STORE_TABLE_18[loja.numero_loja]) {
      const info = STORE_TABLE_18[loja.numero_loja];
      storeNum = info.num;
      razaoSocial = info.razao_social;
      cnpj = info.cnpj || cnpj;
      label = cnpj ? `#${info.num} ${razaoSocial} (${cnpj})` : `#${info.num} ${razaoSocial}`;
      obsTag = `Grade 18 lojas — Coluna #${info.num}`;
    } else if (loja.nome_loja?.trim()) {
      const known = lookupNamedStore(loja.nome_loja);
      if (known) {
        razaoSocial = known.razao_social;
        cnpj = known.cnpj || cnpj;
        label = `${known.sigla} — ${known.bairro} (${cnpj})`;
        obsTag = `Grade Rede — ${known.sigla} (busca por CNPJ)`;
      } else {
        razaoSocial = loja.nome_loja.trim().toUpperCase();
        label = cnpj ? `${razaoSocial} (${cnpj})` : razaoSocial;
        obsTag = `Grade Multi-Lojas — ${razaoSocial}`;
      }
    } else {
      continue;
    }

    const headerLine = cnpj ? `${razaoSocial} ${cnpj}` : razaoSocial;
    const itemLines = loja.itens
      .filter((it) => it.descricao && Number(it.quantidade) > 0)
      .map((it) => `${Number(it.quantidade)} ${it.descricao.trim()}`);

    if (itemLines.length === 0) continue;

    // Passa pelo parser local para aplicar 100% das regras (EANs, catalogo Nexfar, Mercado Farma, Geolab, Rilex, etc.)
    const syntheticLines = [headerLine];
    if (captionText) syntheticLines.push(captionText);
    syntheticLines.push(...itemLines);

    const order = parseTextOrderLocally(syntheticLines.join('\n'));
    order.razao_social = razaoSocial;
    if (cnpj) order.cnpj = cnpj;
    order.observacoes = [obsTag, order.observacoes || ''].filter(Boolean).join(' | ');

    if (order.itens.length > 0) {
      stores.push({
        num: storeNum,
        label,
        order,
      });
    }
  }

  if (stores.length === 0) return null;
  return { eh_grade_18: true, stores };
}
