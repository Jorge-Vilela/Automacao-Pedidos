import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GoogleGenAI, Type } from '@google/genai';
import { config } from '../config.js';
import { findByEan, findExactEanForMercadoFarmaTerm } from '../data/eanCatalog.js';
import { isBrandOrSimilarInNexfar, getActiveIngredientForSimilar } from '../data/nexfarCatalogIndex.js';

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
1. Extraia a razao social (SEMPRE sem acentos, ex: "Farmacia Simoes Ltda") e o CNPJ ou final de CNPJ (ex: "0001-78", "0001", "0002") se existir.
   - Em fotos de planilhas/tabelas manuscritas, o cabecalho da coluna de quantidades (ao lado de "PRODUTOS") E O NOME DO CLIENTE:
     * Se o cabecalho for "JIE", salve razao_social = "J I E".
     * Se o cabecalho for "MEG 1" ou "MEG I", salve razao_social = "MEG" e cnpj = "0001".
     * Se o cabecalho for "MEG 2" ou "MEG II", salve razao_social = "MEG" e cnpj = "0002".
     * Para qualquer outro nome + numero de filial (ex: "Farmacia Simoes Ltda 0001-78"), separe razao_social sem acento e coloque o final do CNPJ no campo cnpj.
2. Extraia cada medicamento com sua quantidade exata (em caixas/unidades).
   - Em fotos de tabelas/planilhas, IGNORE completamente as linhas em que a celula de quantidade na coluna do cliente estiver EM BRANCO (so inclua itens que realmente tem quantidade escrita).
3. Crie um "termo_busca" limpo para pesquisa direta no sistema (sem girias como "cx", "un", "manda", corrigindo erros comuns de digitacao como "clavulonato" -> "CLAVULANATO", mantendo principio ativo/marca, associacoes com "+", concentracao e forma farmaceutica como CP, GTS, XRP, LIQUIDO, SACHE, CREME, ADULTO, INFANTIL, DIA, NOITE).
   - Se o cliente pedir "Generica Diprospan" ou "Dipropionato de Betametasona + Fosfato Dissodico de Betametasona", coloque termo_busca = "DIPROSPAN" e eh_principio_ativo = true (para buscar por DIPROSPAN e escolher o generico).
   - Se o cliente pedir "Loperamida cartela", coloque termo_busca = "LOPERAMIDA CARTELA 50X4" e eh_principio_ativo = true.
4. Destino (SEPARACAO AUTOMATICA):
   - Se a mensagem disser "SO NEO" / "SÓ NEO" / "SOMENTE NEO", coloque laboratorio = "NEO QUIMICA" em todos os itens (a menos que um item cite outro laboratorio) e remova "SO NEO" do nome do cliente.
   - Use destino = "MERCADO_FARMA" quando o item for da linha EMS MARCAS (ex: cliente citou "EMS MARCAS"/"EMSMARCAS" ou produtos de marca da linha EMS Marcas como Allexofedrin, Emsexpector, Secrelise, A Saude da Mulher, Celergin) -> coloque laboratorio = "EMSMARCAS".
   - Use destino = "MERCADO_FARMA" quando o item for da linha MULTILAB (ex: cliente citou "MULTILAB" ou produtos de marca da linha Multilab como Aleradina, Ampicilab, Antivirax, Aremaz, Benectrin, Benevran, Multigrip, Nimesilam) -> coloque laboratorio = "MULTILAB".
   - Todos os outros itens (genericos comuns, Neo Quimica, Medley, Cimed, Geolab, Teuto, Globo, Pharlab, Sandoz, etc., ou quando nao for EMS Marcas nem Multilab) -> destino = "NEXFAR".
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
const KNOWN_BRANDS = [
  ...EMS_MARCAS_BRANDS,
  ...MULTILAB_BRANDS,
  'NEOLEFRIN', 'FLOMICIN', 'HISTAMIN', 'DORMEC', 'TANDENE', 'FLAVONID', 'GRIPNEW',
  'NEOGERMINA', 'NEOTOSS', 'DORONA', 'NEO FOLICO', 'COLIRIO NEO', 'ACCU FRESH', 'NEO FRESH',
  'REPOFLOR', 'CONFIRA', 'FERRONIL', 'SCAFLOGIN', 'NEXFLEN', 'TORSILAX', 'CORTICORTEN', 'DIPROSPAN',
];

const LAB_HINTS = [
  ['EMSMARCAS', /\b(EMS\s*MARCAS|EMSMARCAS)\b/i],
  ['MULTILAB', /\bMULTILAB\b/i],
  ['NEO QUIMICA', /\b(NEO\s*QUIMICA|NEO)\b/i],
  ['ACHE', /\bACHE\b/i],
  ['EMS', /\bEMS\b/i],
  ['CIFARMA', /\bCIFARMA\b/i],
  ['GERMED', /\bGERMED\b/i],
  ['VITAMEDIC', /\bVITAMEDIC\b/i],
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
export function parseTextOrderLocally(rawText) {
  const { onlyLab, cleaned } = extractOnlyManufacturer((rawText || '').trim());
  const cleanRaw = cleaned;

  const lines = cleanRaw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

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

  const itens = [];
  for (const seg of itemSegments) {
    let quantidade = 0;
    let body = seg;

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
      .replace(/\bpropanolol\b/gi, 'PROPRANOLOL')
      .replace(/\bclavulonato\b/gi, 'CLAVULANATO');

    const bodyNoAccents = body.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    let laboratorio = '';
    for (const [labName, rx] of LAB_HINTS) {
      // Evita confundir "NEO" dentro de nomes de marca como "NEO FOLICO", "NEO BRASIL", "NEO FRESH"
      if (labName === 'NEO QUIMICA' && /\bNEO\s*(FOLICO|BRASIL|FRESH|TOSS|GERMINA|LEFRIN)\b/i.test(bodyNoAccents)) {
        continue;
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
    if (eanEntry) {
      destino = eanEntry.destino;
      laboratorio = eanEntry.laboratorio;
    } else if (laboratorio === 'EMSMARCAS' || EMS_MARCAS_BRANDS.some((b) => upperBody.includes(b))) {
      destino = 'MERCADO_FARMA';
      if (!laboratorio) laboratorio = 'EMSMARCAS';
    } else if (laboratorio === 'MULTILAB' || MULTILAB_BRANDS.some((b) => upperBody.includes(b))) {
      destino = 'MERCADO_FARMA';
      if (!laboratorio) laboratorio = 'MULTILAB';
    }

    let termoBusca = eanEntry
      ? eanEntry.produto.toUpperCase()
      : upperBody.replace(/\b(CAIXAS|CAIXA|CX|UNIDADES|UN)\b/g, ' ').replace(/\s+/g, ' ').trim();
    if (/GENERICA?\s+DIPROSPAN/i.test(upperBody)) {
      termoBusca = 'DIPROSPAN';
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
    } else if (/^\s*(?:GEN(?:ERIC[OA])?\s+(?:D[OA]\s+)?)/i.test(upperBody) && !/\bDECONGEX\b/i.test(upperBody)) {
      // Se pediu "gen <similar>" / "generico do <similar>", consulta o principio ativo do similar no catalogo!
      const withoutGen = upperBody.replace(/^\s*GEN(?:ERIC[OA])?\s+(?:D[OA]\s+)?/i, '').trim();
      const activeIng = getActiveIngredientForSimilar(withoutGen);
      if (activeIng) {
        const restDetails = withoutGen.replace(/^[A-ZÀ-ÿ]+/, '').trim();
        termoBusca = `${activeIng}${restDetails ? ` ${restDetails}` : ''}`.toUpperCase();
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
    const ehPrincipioAtivo = !isKnownBrand || /GENERICA?\s+DIPROSPAN/i.test(upperBody);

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

  return {
    razao_social: razaoSocial,
    cnpj,
    somente_laboratorio: onlyLab,
    observacoes: onlyLab ? `Filtro ativo: SOMENTE ${onlyLab} (JS local)` : '',
    itens,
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
    const localParsed = parseTextOrderLocally(input.text);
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

  return generateJsonWithRetry(() => ({
    contents: [{ role: 'user', parts }],
    config: {
      systemInstruction: SYSTEM_INSTRUCTION,
      responseMimeType: 'application/json',
      responseSchema: ORDER_SCHEMA,
      temperature: 0.1,
    },
  }));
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

  return generateJsonWithRetry(() => ({
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    config: {
      systemInstruction: SYSTEM_INSTRUCTION,
      responseMimeType: 'application/json',
      responseSchema: ORDER_SCHEMA,
      temperature: 0.1,
    },
  }));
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
