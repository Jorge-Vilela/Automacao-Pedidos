import { GoogleGenAI, Type } from '@google/genai';
import { config } from '../config.js';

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
   - Use destino = "MERCADO_FARMA" quando o item for da linha EMS MARCAS (ex: cliente citou "EMS MARCAS"/"EMSMARCAS" ou produtos de marca da linha EMS Marcas como Allexofedrin, Emsexpector, Secrelise, A Saude da Mulher, Celergin) -> coloque laboratorio = "EMSMARCAS".
   - Use destino = "MERCADO_FARMA" quando o item for da linha MULTILAB (ex: cliente citou "MULTILAB" ou produtos de marca da linha Multilab como Aleradina, Ampicilab, Antivirax, Aremaz, Benectrin, Benevran, Multigrip, Nimesilam) -> coloque laboratorio = "MULTILAB".
   - Todos os outros itens (genericos comuns, Neo Quimica, Medley, Cimed, Geolab, Teuto, Globo, Pharlab, Sandoz, etc., ou quando nao for EMS Marcas nem Multilab) -> destino = "NEXFAR".
5. NUNCA invente quantidade, dosagem ou cliente. Se algo estiver faltando, ilegivel ou duvidoso, marque ambiguo=true e explique em motivo_duvida.
6. Se for audio, transcreva mentalmente com cuidado para nomes de medicamentos brasileiros.`;

function getClient() {
  return new GoogleGenAI({ apiKey: config.geminiApiKey });
}

const FALLBACK_MODELS = ['gemini-3.8-flash', 'gemini-3.5-flash-lite'];
const ATTEMPT_TIMEOUT_MS = 25000;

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
  const modelsToTry = [...new Set([config.geminiModel, ...FALLBACK_MODELS].filter(Boolean))];
  let lastError = null;

  for (let attempt = 0; attempt < 6; attempt++) {
    const model = modelsToTry[attempt % modelsToTry.length];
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
      const isTransient = /503|429|UNAVAILABLE|RESOURCE_EXHAUSTED|high demand|overloaded|fetch failed|Timeout/i.test(msg);
      const isNotFound = /404|NOT_FOUND|no longer available/i.test(msg);

      if ((isTransient || isNotFound) && attempt < 5) {
        const waitMs = isNotFound ? 300 : (attempt + 1) * 1500;
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      throw err;
    }
  }

  throw lastError;
}

/**
 * Extrai pedido estruturado a partir de texto, foto ou audio.
 * @param {{ text?: string, mediaBuffer?: Buffer, mimeType?: string }} input
 */
export async function parseOrder(input) {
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
