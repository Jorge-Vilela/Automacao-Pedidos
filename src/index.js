import { Bot, InlineKeyboard } from 'grammy';
import { config, validateConfig } from './config.js';
import {
  parseOrder,
  parseTextOrderLocally,
  parseMultiStoreGridPhoto,
  parseMultiStoreText,
  detectAmbiguousNumberedStores,
  reviseOrder,
  parseCartChange,
} from './ai/parser.js';
import { parseSpreadsheetBuffer, parseDocxBuffer, tryParseGoogleUrl } from './ai/documentReader.js';
import {
  savePendingOrder,
  getOrderById,
  getLatestOrderForChat,
  updateOrder,
  removeOrder,
  savePaymentTerms,
  getPaymentTerms,
  clearPaymentTerms,
  savePriceDecision,
  getPriceDecision,
  removePriceDecision,
} from './state/store.js';
import { getOrOpenPage } from './drivers/browser.js';
import {
  submitDraftToNexfar,
  importCsvDraftToNexfar,
  checkItemPriceInNexfar,
  lookupClientCnpjInNexfar,
  modifyCurrentNexfarCart,
  goToNexfarPaymentAndListTerms,
  selectTermAndSubmitNexfarOrder,
  executePriceDecision,
} from './drivers/nexfar.js';
import {
  submitDraftToMercadoFarma,
  confirmAndSendMercadoFarmaOrder,
  executeMercadoFarmaComboDecision,
  openMercadoFarmaSession,
  checkItemPriceInMercadoFarma,
  removeItemFromMercadoFarmaCart,
  clearMercadoFarmaCart,
} from './drivers/mercadoFarma.js';

validateConfig();

const bot = new Bot(config.telegramBotToken);

// Trava de seguranca: so aceita mensagens do seu usuario no Telegram
bot.use(async (ctx, next) => {
  const userId = ctx.from?.id ? String(ctx.from.id) : '';
  if (!userId) return;

  if (!config.allowedTelegramUserId) {
    await ctx.reply(
      `Seu ID do Telegram e: ${userId}\n\n` +
      `Por seguranca, cole esse numero em ALLOWED_TELEGRAM_USER_ID no arquivo .env e reinicie o bot.`
    );
    return;
  }

  if (userId !== config.allowedTelegramUserId) {
    return;
  }

  await next();
});

function formatOrderSummary(order) {
  const nexfarItems = order.itens.filter((i) => i.destino === 'NEXFAR');
  const mfItems = order.itens.filter((i) => i.destino === 'MERCADO_FARMA');

  const lines = [];
  lines.push('📋 RESUMO DO PEDIDO');
  lines.push('');

  if (order.razao_social) {
    lines.push(`🏥 Cliente: ${order.razao_social}`);
  } else {
    lines.push('🏥 Cliente: ⚠️ NAO INFORMADO (use /editar para informar)');
  }

  if (order.cnpj) {
    lines.push(`🪪 CNPJ: ${order.cnpj}`);
  }

  if (order.observacoes) {
    lines.push(`📝 Obs: ${order.observacoes}`);
  }

  if (nexfarItems.length > 0) {
    lines.push('');
    lines.push(`💊 NEXFAR (${nexfarItems.length} item(ns)):`);
    nexfarItems.forEach((item, idx) => {
      const lab = item.laboratorio ? ` [${item.laboratorio}]` : '';
      const alert = item.ambiguo ? ` ⚠️ ${item.motivo_duvida}` : '';
      lines.push(`${idx + 1}. ${item.termo_busca}${lab} — Qtd: ${item.quantidade}${alert}`);
    });
  }

  if (mfItems.length > 0) {
    lines.push('');
    lines.push(`🌐 MERCADO FARMA — EMSMARCAS / MULTILAB (${mfItems.length} item(ns)):`);
    mfItems.forEach((item, idx) => {
      const lab = item.laboratorio ? ` [${item.laboratorio}]` : '';
      const alert = item.ambiguo ? ` ⚠️ ${item.motivo_duvida}` : '';
      lines.push(`${idx + 1}. ${item.termo_busca}${lab} — Qtd: ${item.quantidade}${alert}`);
    });
  }

  if (nexfarItems.length === 0 && mfItems.length === 0) {
    lines.push('');
    lines.push('⚠️ Nenhum medicamento identificado na mensagem.');
  }

  lines.push('');
  lines.push('💡 Para corrigir algo antes de lancar, envie: /editar <sua correcao>');

  return lines.join('\n');
}

function buildOrderKeyboard(orderId, order) {
  const kb = new InlineKeyboard();
  const nexfarCount = order.itens.filter((i) => i.destino === 'NEXFAR').length;
  const mfCount = order.itens.filter((i) => i.destino === 'MERCADO_FARMA').length;

  if (nexfarCount > 0 && mfCount > 0) {
    kb.text(`🚀 Digitar nos DOIS (Nexfar ${nexfarCount} + MF ${mfCount})`, `both:${orderId}`).row();
  }
  if (nexfarCount > 0) {
    kb.text(`💊 Digitar no Nexfar (${nexfarCount})`, `nexfar:${orderId}`).row();
    if (order.somente_laboratorio) {
      kb.text(`⚡ Importar CSV rápido — ${order.somente_laboratorio} (${nexfarCount})`, `nexfar_csv:${orderId}`).row();
    }
  }
  if (mfCount > 0) {
    kb.text(`🌐 Digitar no Mercado Farma (${mfCount})`, `mf:${orderId}`).row();
  }
  kb.text('❌ Cancelar', `cancel:${orderId}`);
  return kb;
}

async function downloadTelegramFile(ctx, fileId) {
  const file = await ctx.api.getFile(fileId);
  const url = `https://api.telegram.org/file/bot${config.telegramBotToken}/${file.file_path}`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Falha ao baixar arquivo do Telegram: HTTP ${res.status}`);
  }
  const arrayBuffer = await res.arrayBuffer();
  return Buffer.from(arrayBuffer);
}

async function sendNexfarDecisions(ctx, decisions) {
  const fmt = (v) => (v != null && Number.isFinite(v) ? `R$ ${v.toFixed(2).replace('.', ',')}` : 'N/D');

  for (const dec of decisions || []) {
    const decId = savePriceDecision(dec);
    const decKb = new InlineKeyboard();
    const labLabel = dec.lab ? ` [${dec.lab}]` : '';

    if (dec.type === 'similar_fallback') {
      const dLines = [
        `🔄 SEM GENÉRICO EM ESTOQUE — ${dec.item.termo_busca} (Qtd: ${dec.item.quantidade})`,
        `• Similar disponível: ${dec.matchedTitle}${labLabel} — ${fmt(dec.normalPrice)}/un`,
        '',
        'Quer colocar esse similar no carrinho?',
      ];
      decKb
        .text(`✅ Sim, colocar similar (${dec.item.quantidade} un)`, `pricedec:${decId}:similar`)
        .row()
        .text('⏭️ Pular este item', `pricedec:${decId}:skip`);
      await ctx.reply(dLines.join('\n'), { reply_markup: decKb });
      continue;
    }

    const dLines = [
      `💰 PROMOCOES / OFERTAS — ${dec.matchedTitle}${labLabel}`,
      `• Pedido original: ${dec.item.quantidade} un a ${fmt(dec.normalPrice)}`,
    ];

    const promos = dec.promoOptions?.length ? dec.promoOptions : dec.promoOption ? [dec.promoOption] : [];
    promos.forEach((p, idx) => {
      const shortName = (p.name || 'Promocao').slice(0, 30);
      if (p.isComboDetail) {
        dLines.push(`• 🔵 PROMOÇÃO (COMBO) ${idx + 1}: ${p.name} — ${fmt(p.price)}/un`);
        if (p.comboSummary) dLines.push(`  • ${p.comboSummary}`);
        decKb.text(`🔵 PROMOÇÃO ${idx + 1}: ${fmt(p.price)} (${shortName})`, `pricedec:${decId}:promo:${idx}`).row();
      } else {
        const minValTxt = p.minValue ? ` p/ bater ${fmt(p.minValue)}` : '';
        const minLabel = p.minQty > 1 ? ` (min: ${p.minQty} un${minValTxt})` : '';
        dLines.push(`• 🔵 PROMOÇÃO ${idx + 1}: ${p.name} — ${fmt(p.price)}/un${minLabel}`);
        const btnLabel =
          p.minQty > dec.item.quantidade
            ? `🔵 PROMOÇÃO ${idx + 1}: aumentar p/ ${p.minQty} un (${fmt(p.price)})`
            : `🔵 PROMOÇÃO ${idx + 1}: ${fmt(p.price)} (${shortName})`;
        decKb.text(btnLabel, `pricedec:${decId}:promo:${idx}`).row();
      }
    });

    const yellows = dec.yellowOptions?.length ? dec.yellowOptions : dec.bestCondOption ? [dec.bestCondOption] : [];
    yellows.forEach((y, idx) => {
      const discLabel = y.discount ? ` (${y.discount})` : '';
      dLines.push(`• 🟡 OFERTA: a partir de ${y.minQty} un — ${fmt(y.price)}/un${discLabel}`);
      decKb.text(`🟡 OFERTA: ${y.minQty} un a ${fmt(y.price)}`, `pricedec:${decId}:yellow:${idx}`).row();
    });

    decKb.text(`💵 PREÇO NORMAL: ${dec.item.quantidade} un a ${fmt(dec.normalPrice)}`, `pricedec:${decId}:normal`).row();
    decKb.text('⏭️ Pular este item', `pricedec:${decId}:skip`);

    dLines.push('', 'Qual opcao voce quer usar?');
    await ctx.reply(dLines.join('\n'), { reply_markup: decKb });
  }
}

// Fila ativa de grade multi-lojas (1 a 18) por chat
const gridQueues = new Map();

// Escolhas pendentes de rede quando o pedido cita Loja 01..05 sem informar ERICO/EDIPO ou ROGERIO
const pendingGroupChoices = new Map();

function formatStoreOption(store) {
  return store.cnpj ? `${store.razao_social} (${store.cnpj})` : `${store.razao_social} (sem CNPJ)`;
}

async function askStoreGroupChoice(ctx, text, ambiguity) {
  const choiceId = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  pendingGroupChoices.set(choiceId, { chatId: ctx.chat.id, text });

  let lines;
  if (ambiguity.nums.length === 1) {
    const numStr = String(ambiguity.nums[0]).padStart(2, '0');
    const erico = ambiguity.ericoStores[0];
    const rogerio = ambiguity.rogerioStores[0];
    lines = [
      `🤔 A *Loja ${numStr}* é de qual rede?`,
      '',
      `• *ERICO/EDIPO:* ${formatStoreOption(erico)}`,
      `• *ROGÉRIO:* ${formatStoreOption(rogerio)}`,
    ];
  } else {
    const numList = ambiguity.nums.map((n) => String(n).padStart(2, '0')).join(', ');
    lines = [
      `🤔 As *Lojas ${numList}* são de qual rede?`,
      '',
      `*ERICO/EDIPO:*`,
      ...ambiguity.ericoStores.map((s) => `  • Loja ${String(s.num).padStart(2, '0')}: ${formatStoreOption(s)}`),
      '',
      `*ROGÉRIO:*`,
      ...ambiguity.rogerioStores.map((s) => `  • Loja ${String(s.num).padStart(2, '0')}: ${formatStoreOption(s)}`),
    ];
  }

  const kb = new InlineKeyboard()
    .text('🏪 ERICO / EDIPO', `storegrp:erico:${choiceId}`)
    .text('🏪 ROGÉRIO', `storegrp:rogerio:${choiceId}`)
    .row()
    .text('❌ Cancelar', `storegrp:cancel:${choiceId}`);

  await ctx.reply(lines.join('\n'), { parse_mode: 'Markdown', reply_markup: kb });
}

async function processTextWithStoreGroup(ctx, text, storeGroup) {
  const multiText = parseMultiStoreText(text, { storeGroup });
  if (multiText?.eh_grade_18 && multiText.stores?.length > 0) {
    await startGridQueue(ctx, multiText.stores);
    return;
  }
  const order = await parseOrder({ text, storeGroup });
  await handleParsedOrder(ctx, order);
}

function buildGridContinueKeyboard(chatId) {
  const q = gridQueues.get(chatId);
  if (!q) return undefined;
  const nextIdx = q.index + 1;
  if (nextIdx >= q.stores.length) return undefined;
  const nextStore = q.stores[nextIdx];
  return new InlineKeyboard()
    .text(`➡️ Próxima loja (${nextIdx + 1}/${q.stores.length}): ${nextStore.label}`, 'grid_next')
    .row()
    .text('🛑 Encerrar grade', 'grid_cancel');
}

async function presentCurrentGridStore(ctx) {
  const q = gridQueues.get(ctx.chat.id);
  if (!q || q.index >= q.stores.length) {
    gridQueues.delete(ctx.chat.id);
    await ctx.reply('🎉 Todas as lojas da grade foram concluídas!');
    return;
  }

  const entry = q.stores[q.index];
  const record = savePendingOrder(ctx.chat.id, entry.order);
  const kb = buildOrderKeyboard(record.id, entry.order);

  if (q.index + 1 < q.stores.length) {
    kb.row().text(`⏭️ Pular p/ próxima loja (${q.index + 2}/${q.stores.length})`, 'grid_next');
  }
  kb.row().text('🛑 Encerrar grade', 'grid_cancel');

  const header = `📦 GRADE MULTI-LOJAS — Loja ${q.index + 1}/${q.stores.length} (${entry.label})\n\n`;
  await ctx.reply(header + formatOrderSummary(entry.order), { reply_markup: kb });
}

async function startGridQueue(ctx, stores) {
  gridQueues.set(ctx.chat.id, { stores, index: 0 });
  const overview = [
    `📋 GRADE MULTI-LOJAS DETECTADA (${stores.length} loja(s) com pedido):`,
    '',
    ...stores.map((s, idx) => `${idx + 1}. ${s.label} — ${s.order.itens.length} item(ns)`),
    '',
    '👇 Vou te mandando loja por loja para digitar e confirmar o pagamento!',
  ].join('\n');
  await ctx.reply(overview);
  await presentCurrentGridStore(ctx);
}

async function handleParsedOrder(ctx, order) {
  const record = savePendingOrder(ctx.chat.id, order);
  await ctx.reply(formatOrderSummary(order), {
    reply_markup: buildOrderKeyboard(record.id, order),
  });
}

bot.command('start', async (ctx) => {
  await ctx.reply(
    'Ola! Encaminhe aqui qualquer pedido de cliente (texto, foto ou audio).\n\n' +
    'Eu vou organizar a Razao Social, os itens e quantidades, separar Nexfar vs Mercado Farma (EMSMARCAS/MULTILAB) e te mostrar para confirmacao.\n\n' +
    'Comandos:\n' +
    '/editar <instrucao> — ajusta o resumo antes de digitar\n' +
    '/mudar <instrucao> — troca/remove/adiciona 1 item direto no carrinho aberto do Nexfar\n' +
    '/preco <item> — consulta preço no Nexfar ou Mercado Farma (com combos)\n' +
    '/tirarmf <item> — remove 1 item do carrinho do Mercado Farma\n' +
    '/limparmf — limpa todo o carrinho do Mercado Farma\n' +
    '/navegador — abre o navegador persistente no Nexfar e Mercado Farma'
  );
});

bot.command(['mudar', 'trocar'], async (ctx) => {
  const instruction = ctx.match?.trim();
  if (!instruction) {
    await ctx.reply(
      'Uso: /mudar <o que trocar no carrinho do Nexfar>\n' +
      'Exemplos:\n' +
      '• /mudar trocar sinvastatina 40mg por sinvastatina 10mg 3\n' +
      '• /mudar tirar tadalafila ems\n' +
      '• /mudar adicionar amoxicilina + clavulanato 875mg 4'
    );
    return;
  }

  const statusMsg = await ctx.reply('🔄 Ajustando item direto no carrinho do Nexfar...');
  try {
    const change = await parseCartChange(instruction);
    const result = await modifyCurrentNexfarCart(change);
    await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
    const kb = new InlineKeyboard().text('💳 Ir para Pagamento (escolher prazo)', 'nexfar_pay');
    await ctx.reply(`💊 NEXFAR (alteracao no carrinho):\n${result.message}`, {
      reply_markup: kb,
    });
  } catch (err) {
    await ctx.reply(`Erro ao mudar item no Nexfar: ${err.message}`);
  }
});

async function handleGoToPayment(ctx) {
  const statusMsg = await ctx.reply('💳 Abrindo carrinho e indo para Pagamento no Nexfar...');
  try {
    const { totalValue, paymentMethod, terms } = await goToNexfarPaymentAndListTerms();
    await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});

    if (!terms || terms.length === 0) {
      await ctx.reply('⚠️ Nao encontrei nenhuma condicao de pagamento disponivel na tela.');
      return;
    }

    savePaymentTerms(ctx.chat.id, terms);

    const kb = new InlineKeyboard();
    terms.forEach((term, idx) => {
      kb.text(`📅 ${term}`, `payterm:${idx}`).row();
    });
    kb.text('❌ Nao enviar agora', 'paycancel');

    const lines = ['💳 PAGAMENTO NO NEXFAR'];
    if (paymentMethod) lines.push(`🏦 Forma: ${paymentMethod}`);
    if (totalValue) lines.push(`💰 Valor Total: ${totalValue}`);
    lines.push('');
    lines.push('Qual prazo voce quer escolher para ENVIAR e CONFIRMAR o pedido?');

    await ctx.reply(lines.join('\n'), { reply_markup: kb });
  } catch (err) {
    await ctx.reply(`Erro ao ir para pagamento: ${err.message}`);
  }
}

bot.command(['preco', 'preço'], async (ctx) => {
  const query = ctx.match?.trim();
  if (!query) {
    await ctx.reply('Uso: /preco <nome ou EAN do medicamento>\nExemplo: /preco losartana 50mg\nExemplo: /preco flavonid 500mg c/30');
    return;
  }

  const parsed = parseTextOrderLocally(`Consulta\n1 ${query}`);
  const item = parsed.itens[0];
  if (!item) {
    await ctx.reply('Nao entendi o nome do medicamento. Tente: /preco losartana 50mg');
    return;
  }

  const isMercadoFarma = item.destino === 'MERCADO_FARMA';
  const statusMsg = await ctx.reply(
    isMercadoFarma
      ? `🔎 Consultando preço e combos de "${item.termo_busca}" no Mercado Farma (${item.laboratorio || 'EMS/MULTILAB'})...`
      : `🔎 Consultando preço de "${item.termo_busca}" no Nexfar...`
  );
  try {
    let res = isMercadoFarma
      ? await checkItemPriceInMercadoFarma(item)
      : await checkItemPriceInNexfar(item);

    if (res?.redirectToMercadoFarma) {
      await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
      const mfStatus = await ctx.reply(
        `🌐 "${item.termo_busca}" é ${res.redirectToMercadoFarma.laboratorio} — consultando preço e combos no Mercado Farma...`
      );
      try {
        res = await checkItemPriceInMercadoFarma(res.redirectToMercadoFarma);
        await ctx.api.deleteMessage(ctx.chat.id, mfStatus.message_id).catch(() => {});
        await ctx.reply(res.message);
        return;
      } catch (mfErr) {
        await ctx.api.deleteMessage(ctx.chat.id, mfStatus.message_id).catch(() => {});
        await ctx.reply(`Erro ao consultar preço no Mercado Farma: ${mfErr.message}`);
        return;
      }
    }

    await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
    await ctx.reply(res.message);
  } catch (err) {
    await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
    await ctx.reply(`Erro ao consultar preço: ${err.message}`);
  }
});

bot.command(['limparmf', 'limpar_mf'], async (ctx) => {
  const statusMsg = await ctx.reply('🧹 Limpando carrinho no Mercado Farma...');
  try {
    const res = await clearMercadoFarmaCart();
    await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
    await ctx.reply(res.message);
  } catch (err) {
    await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
    await ctx.reply(`Erro ao limpar carrinho no Mercado Farma: ${err.message}`);
  }
});

bot.command(['tirarmf', 'removermf'], async (ctx) => {
  const termo = ctx.match?.trim();
  if (!termo) {
    await ctx.reply('Uso: /tirarmf <nome ou EAN do produto>\nExemplo: /tirarmf gerovital 60\nExemplo: /tirarmf endcoff menta');
    return;
  }
  const statusMsg = await ctx.reply(`🗑️ Removendo "${termo}" do carrinho do Mercado Farma...`);
  try {
    const res = await removeItemFromMercadoFarmaCart(termo);
    await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
    await ctx.reply(res.message);
  } catch (err) {
    await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
    await ctx.reply(`Erro ao remover item no Mercado Farma: ${err.message}`);
  }
});

bot.command(['pagamento', 'finalizar'], async (ctx) => {
  await handleGoToPayment(ctx);
});

bot.command('navegador', async (ctx) => {
  await ctx.reply('🌐 Abrindo navegador no seu PC (Nexfar + Mercado Farma)...');
  try {
    await getOrOpenPage(config.nexfarUrl, 'nexfar');
    const { reauthenticated } = await openMercadoFarmaSession();
    await ctx.reply(reauthenticated
      ? '✅ Navegador aberto e login de representante refeito no Mercado Farma.'
      : '✅ Navegador aberto e sessão do Mercado Farma ativa.');
  } catch (err) {
    await ctx.reply(`Erro ao abrir navegador: ${err.message}`);
  }
});

bot.command('editar', async (ctx) => {
  const instruction = ctx.match?.trim();
  if (!instruction) {
    await ctx.reply('Uso: /editar <o que deseja alterar>\nExemplo: /editar mudar dipirona para 30 caixas');
    return;
  }

  const latest = getLatestOrderForChat(ctx.chat.id);
  if (!latest) {
    await ctx.reply('Nao ha nenhum pedido pendente para editar. Envie um pedido primeiro.');
    return;
  }

  const statusMsg = await ctx.reply('✏️ Atualizando pedido...');
  try {
    const updated = await reviseOrder(latest.order, instruction);
    updateOrder(latest.id, updated);
    await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
    await ctx.reply(formatOrderSummary(updated), {
      reply_markup: buildOrderKeyboard(latest.id, updated),
    });
  } catch (err) {
    await ctx.reply(`Erro ao editar pedido: ${err.message}`);
  }
});

bot.on('message:photo', async (ctx) => {
  const statusMsg = await ctx.reply('🔎 Lendo foto do pedido...');
  try {
    const photos = ctx.message.photo;
    const largest = photos[photos.length - 1];
    const buffer = await downloadTelegramFile(ctx, largest.file_id);
    const caption = ctx.message.caption || '';

    // Verifica primeiro se e uma foto da grade multi-lojas (1 a 18)
    const grid = await parseMultiStoreGridPhoto(buffer, 'image/jpeg', caption);
    if (grid?.eh_grade_18 && grid.stores?.length > 0) {
      await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
      await startGridQueue(ctx, grid.stores);
      return;
    }

    const order = await parseOrder({
      text: caption,
      mediaBuffer: buffer,
      mimeType: 'image/jpeg',
    });
    await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
    await handleParsedOrder(ctx, order);
  } catch (err) {
    await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
    await ctx.reply(`Erro ao ler foto: ${err.message}`);
  }
});

bot.on(['message:voice', 'message:audio'], async (ctx) => {
  const statusMsg = await ctx.reply('🎙️ Ouvindo e transcrevendo audio do pedido...');
  try {
    const media = ctx.message.voice || ctx.message.audio;
    const buffer = await downloadTelegramFile(ctx, media.file_id);
    const mimeType = media.mime_type || 'audio/ogg';
    const order = await parseOrder({
      text: ctx.message.caption || '',
      mediaBuffer: buffer,
      mimeType,
    });
    await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
    await handleParsedOrder(ctx, order);
  } catch (err) {
    await ctx.reply(`Erro ao ler audio: ${err.message}`);
  }
});

bot.on('message:document', async (ctx) => {
  const doc = ctx.message.document;
  const fileName = (doc.file_name || '').toLowerCase();
  const mime = (doc.mime_type || '').toLowerCase();
  const caption = ctx.message.caption || '';

  const statusMsg = await ctx.reply(`📄 Lendo arquivo "${doc.file_name || 'documento'}"...`);
  try {
    const buffer = await downloadTelegramFile(ctx, doc.file_id);
    let order = null;

    if (/\.(xlsx|xls|csv)$/i.test(fileName) || /spreadsheet|excel|csv/i.test(mime)) {
      order = parseSpreadsheetBuffer(buffer, caption);
    } else if (/\.docx$/i.test(fileName) || /wordprocessingml/i.test(mime)) {
      order = await parseDocxBuffer(buffer, caption);
    } else if (/\.txt$/i.test(fileName) || mime === 'text/plain') {
      const txt = buffer.toString('utf8').trim();
      const combinedTxt = caption ? `${caption}\n${txt}` : txt;
      const ambiguity = detectAmbiguousNumberedStores(combinedTxt);
      if (ambiguity) {
        await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
        await askStoreGroupChoice(ctx, combinedTxt, ambiguity);
        return;
      }
      const multiText = parseMultiStoreText(combinedTxt);
      if (multiText?.eh_grade_18 && multiText.stores?.length > 0) {
        await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
        await startGridQueue(ctx, multiText.stores);
        return;
      }
      order = await parseOrder({ text: combinedTxt });
    } else if (/\.pdf$/i.test(fileName) || mime === 'application/pdf') {
      order = await parseOrder({ text: caption, mediaBuffer: buffer, mimeType: 'application/pdf' });
    } else if (mime.startsWith('image/') || /\.(png|jpe?g|webp)$/i.test(fileName)) {
      const grid = await parseMultiStoreGridPhoto(buffer, mime || 'image/jpeg', caption);
      if (grid?.eh_grade_18 && grid.stores?.length > 0) {
        await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
        await startGridQueue(ctx, grid.stores);
        return;
      }
      order = await parseOrder({ text: caption, mediaBuffer: buffer, mimeType: mime || 'image/jpeg' });
    } else if (mime.startsWith('audio/') || /\.(ogg|mp3|m4a|wav|opus)$/i.test(fileName)) {
      order = await parseOrder({ text: caption, mediaBuffer: buffer, mimeType: mime || 'audio/ogg' });
    } else {
      throw new Error('Formato nao suportado. Envie Excel (.xlsx/.xls/.csv), Word (.docx), PDF, TXT, foto, audio ou link do Google Docs/Sheets.');
    }

    await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
    await handleParsedOrder(ctx, order);
  } catch (err) {
    await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
    await ctx.reply(`Erro ao ler arquivo: ${err.message}`);
  }
});

bot.on('message:text', async (ctx) => {
  const text = ctx.message.text.trim();
  if (!text || text.startsWith('/')) return;

  const statusMsg = await ctx.reply('🔎 Analisando pedido...');
  try {
    const googleOrder = await tryParseGoogleUrl(text);
    if (!googleOrder) {
      const ambiguity = detectAmbiguousNumberedStores(text);
      if (ambiguity) {
        await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
        await askStoreGroupChoice(ctx, text, ambiguity);
        return;
      }
      const multiText = parseMultiStoreText(text);
      if (multiText?.eh_grade_18 && multiText.stores?.length > 0) {
        await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
        await startGridQueue(ctx, multiText.stores);
        return;
      }
    }
    const order = googleOrder || (await parseOrder({ text }));
    await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
    await handleParsedOrder(ctx, order);
  } catch (err) {
    await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
    await ctx.reply(`Erro ao analisar pedido: ${err.message}`);
  }
});

bot.callbackQuery(/^both:(.+)$/, async (ctx) => {
  const orderId = ctx.match[1];
  const record = getOrderById(orderId);
  if (!record) {
    await ctx.answerCallbackQuery({ text: 'Pedido expirado ou cancelado.' }).catch(() => {});
    return;
  }

  await ctx.answerCallbackQuery({ text: 'Iniciando Nexfar + Mercado Farma em paralelo...' }).catch(() => {});
  const nexfarItems = record.order.itens.filter((i) => i.destino === 'NEXFAR');
  const mfItems = record.order.itens.filter((i) => i.destino === 'MERCADO_FARMA');

  // Pre-resolve o CNPJ no Nexfar 1 unica vez antes de disparar os 2 portais ao mesmo tempo (sem conflito de aba!)
  let preloadedCnpj = null;
  if (mfItems.length > 0) {
    try {
      preloadedCnpj = await lookupClientCnpjInNexfar(record.order);
    } catch {}
  }

  const stMsg = await ctx.reply(
    `⚡ Digitando em PARALELO: Nexfar (${nexfarItems.length}) + Mercado Farma (${mfItems.length})...`
  );

  const runNexfar = async () => {
    if (nexfarItems.length === 0) return;
    try {
      const result = await submitDraftToNexfar(record.order, nexfarItems);
      const kb = new InlineKeyboard().text('💳 Ir para Pagamento no Nexfar', 'nexfar_pay');
      await ctx.reply(`💊 NEXFAR:\n${result.message}`, { reply_markup: kb });
      await sendNexfarDecisions(ctx, result.decisions);
    } catch (err) {
      await ctx.reply(`Erro no Nexfar: ${err.message}`);
    }
  };

  const runMercadoFarma = async () => {
    if (mfItems.length === 0) return;
    try {
      const result = await submitDraftToMercadoFarma(record.order, mfItems, preloadedCnpj);
      const kb = new InlineKeyboard()
        .text('✅ Enviar pedido no Mercado Farma', 'mf_send')
        .row()
        .text('🧹 Limpar carrinho MF', 'mf_clear')
        .text('❌ Nao enviar agora', 'mf_cancel');
      await ctx.reply(`🌐 MERCADO FARMA:\n${result.message}`, { reply_markup: kb });

      for (const dec of result.comboDecisions || []) {
        const decId = savePriceDecision(dec);
        const fmt = (v) => (Number.isFinite(v) && v < 999999 ? `R$ ${v.toFixed(2).replace('.', ',')}` : 'N/D');
        const decKb = new InlineKeyboard()
          .text(`🎁 Aumentar p/ ${dec.comboEntry.minQty} un no Combo (${fmt(dec.comboEntry.price)})`, `mfdec:${decId}:combo`)
          .row()
          .text(`💵 Manter ${dec.item.quantidade} un no Catalogo A-Z (preco normal)`, `mfdec:${decId}:normal`)
          .row()
          .text('⏭️ Pular este item', `mfdec:${decId}:skip`);
        const dLines = [
          `🎁 PROMOCAO EM COMBO — ${dec.comboEntry.title}`,
          `• Combo: ${dec.comboEntry.comboName}`,
          `• Pedido original: ${dec.item.quantidade} un`,
          `• Preco no Combo: ${fmt(dec.comboEntry.price)} (minimo: ${dec.comboEntry.minQty} un)`,
          '',
          'Quer aumentar a quantidade para pegar o Combo ou colocar fora (Catalogo A-Z)?',
        ];
        await ctx.reply(dLines.join('\n'), { reply_markup: decKb });
      }
    } catch (err) {
      await ctx.reply(`Erro no Mercado Farma: ${err.message}`);
    }
  };

  await Promise.all([runNexfar(), runMercadoFarma()]);
  await ctx.api.deleteMessage(ctx.chat.id, stMsg.message_id).catch(() => {});
});

bot.callbackQuery(/^nexfar:(.+)$/, async (ctx) => {
  const orderId = ctx.match[1];
  const record = getOrderById(orderId);
  if (!record) {
    await ctx.answerCallbackQuery({ text: 'Pedido expirado ou cancelado.' }).catch(() => {});
    return;
  }

  await ctx.answerCallbackQuery({ text: 'Iniciando digitacao no Nexfar...' }).catch(() => {});
  const nexfarItems = record.order.itens.filter((i) => i.destino === 'NEXFAR');
  const statusMsg = await ctx.reply(
    `⏳ Digitando ${nexfarItems.length} item(ns) no Nexfar... (aguarde, pedidos maiores levam ~1 min)`
  );
  try {
    const result = await submitDraftToNexfar(record.order, nexfarItems);
    await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
    const kb = new InlineKeyboard().text('💳 Ir para Pagamento (escolher prazo)', 'nexfar_pay');
    await ctx.reply(`💊 NEXFAR:\n${result.message}`, { reply_markup: kb });

    // Se algum item foi detectado no Nexfar como EMS MARCAS ou MULTILAB, lanca automaticamente no Mercado Farma!
    if (result.redirectedToMercadoFarma && result.redirectedToMercadoFarma.length > 0) {
      const stMf = await ctx.reply(
        `🌐 Detectei ${result.redirectedToMercadoFarma.length} item(ns) EMS Marcas / Multilab — lancando no Mercado Farma...`
      );
      try {
        const mfRes = await submitDraftToMercadoFarma(record.order, result.redirectedToMercadoFarma);
        await ctx.api.deleteMessage(ctx.chat.id, stMf.message_id).catch(() => {});
        const mfKb = new InlineKeyboard()
          .text('✅ Enviar pedido no Mercado Farma', 'mf_send')
          .row()
          .text('❌ Nao enviar agora', 'mf_cancel');
        await ctx.reply(`🌐 MERCADO FARMA:\n${mfRes.message}`, { reply_markup: mfKb });
      } catch (mfErr) {
        await ctx.api.deleteMessage(ctx.chat.id, stMf.message_id).catch(() => {});
        await ctx.reply(`Erro no Mercado Farma: ${mfErr.message}`);
      }
    }

    // Envia perguntas interativas para itens com promocoes azuis (1 ou varias) ou ofertas amarelas
    await sendNexfarDecisions(ctx, result.decisions);
  } catch (err) {
    await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
    await ctx.reply(`Erro no Nexfar: ${err.message}`);
  }
});

bot.callbackQuery(/^pricedec:([^:]+):(promo|bestcond|yellow|normal|similar|skip)(?::(\d+))?$/, async (ctx) => {
  const decId = ctx.match[1];
  const choice = ctx.match[2];
  const optionIdx = ctx.match[3] !== undefined ? Number(ctx.match[3]) : 0;
  const dec = getPriceDecision(decId);

  if (!dec) {
    await ctx.answerCallbackQuery({ text: 'Opcao expirada ou ja respondida.' }).catch(() => {});
    return;
  }

  removePriceDecision(decId);
  await ctx.answerCallbackQuery({ text: 'Aplicando escolha...' }).catch(() => {});
  await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});

  if (choice === 'skip') {
    await ctx.reply(`⏭️ Item pulado: ${dec.matchedTitle}`);
    return;
  }

  const statusMsg = await ctx.reply(`⏳ Lancando ${dec.matchedTitle} no Nexfar...`);
  try {
    const res = await executePriceDecision(dec, choice, optionIdx);
    await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
    await ctx.reply(res.message);
  } catch (err) {
    await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
    await ctx.reply(`Erro ao aplicar decisao: ${err.message}`);
  }
});

bot.callbackQuery(/^nexfar_csv:(.+)$/, async (ctx) => {
  const orderId = ctx.match[1];
  const record = getOrderById(orderId);
  if (!record) {
    await ctx.answerCallbackQuery({ text: 'Pedido expirado ou cancelado.' }).catch(() => {});
    return;
  }

  const nexfarItems = record.order.itens.filter((i) => i.destino === 'NEXFAR');
  if (nexfarItems.length === 0) {
    await ctx.answerCallbackQuery({ text: 'Nao ha itens para o Nexfar neste pedido.' }).catch(() => {});
    return;
  }

  await ctx.answerCallbackQuery({ text: 'Gerando CSV e importando no Nexfar...' }).catch(() => {});
  const statusMsg = await ctx.reply(`⚡ Gerando CSV com EANs (${record.order.somente_laboratorio || 'Nexfar'}) e importando ${nexfarItems.length} item(ns)...`);
  try {
    const result = await importCsvDraftToNexfar(record.order, nexfarItems);
    await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
    const kb = new InlineKeyboard().text('💳 Ir para Pagamento no Nexfar', 'nexfar_pay');
    await ctx.reply(result.message, { reply_markup: kb });
  } catch (err) {
    await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
    await ctx.reply(`Erro na importacao CSV do Nexfar: ${err.message}`);
  }
});

bot.callbackQuery('nexfar_pay', async (ctx) => {
  await ctx.answerCallbackQuery({ text: 'Indo para pagamento...' }).catch(() => {});
  await handleGoToPayment(ctx);
});

bot.callbackQuery(/^payterm:(\d+)$/, async (ctx) => {
  const idx = Number(ctx.match[1]);
  const terms = getPaymentTerms(ctx.chat.id);
  const chosenTerm = terms[idx];

  if (!chosenTerm) {
    await ctx.answerCallbackQuery({ text: 'Lista de prazos expirada. Use /pagamento.' }).catch(() => {});
    return;
  }

  await ctx.answerCallbackQuery({ text: `Enviando com prazo ${chosenTerm}...` }).catch(() => {});
  await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});

  const statusMsg = await ctx.reply(`🚀 Selecionando prazo "${chosenTerm}", enviando e confirmando pedido...`);
  try {
    const res = await selectTermAndSubmitNexfarOrder(chosenTerm);
    clearPaymentTerms(ctx.chat.id);
    await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
    const gridKb = buildGridContinueKeyboard(ctx.chat.id);
    if (gridKb) {
      await ctx.reply(res.message, { reply_markup: gridKb });
    } else {
      await ctx.reply(res.message);
      if (gridQueues.has(ctx.chat.id)) {
        gridQueues.delete(ctx.chat.id);
        await ctx.reply('🎉 Última loja da grade finalizada! Todas as lojas foram concluídas.');
      }
    }
  } catch (err) {
    await ctx.reply(`Erro ao finalizar pedido: ${err.message}`);
  }
});

bot.callbackQuery('paycancel', async (ctx) => {
  clearPaymentTerms(ctx.chat.id);
  await ctx.answerCallbackQuery({ text: 'Envio cancelado.' }).catch(() => {});
  await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
  await ctx.reply('🛑 Envio cancelado. O pedido continua salvo em rascunho no Nexfar.');
});

bot.callbackQuery(/^mf:(.+)$/, async (ctx) => {
  const orderId = ctx.match[1];
  const record = getOrderById(orderId);
  if (!record) {
    await ctx.answerCallbackQuery({ text: 'Pedido expirado ou cancelado.' }).catch(() => {});
    return;
  }

  await ctx.answerCallbackQuery({ text: 'Iniciando Mercado Farma...' }).catch(() => {});
  const mfItems = record.order.itens.filter((i) => i.destino === 'MERCADO_FARMA');
  const statusMsg = await ctx.reply(
    `⏳ Buscando CNPJ no Nexfar e lancando ${mfItems.length} item(ns) no Mercado Farma (Mixfarma - AL)...`
  );
  try {
    const result = await submitDraftToMercadoFarma(record.order, mfItems);
    await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
    const kb = new InlineKeyboard()
      .text('✅ Enviar pedido no Mercado Farma', 'mf_send')
      .row()
      .text('❌ Nao enviar agora', 'mf_cancel');
    await ctx.reply(`🌐 MERCADO FARMA:\n${result.message}`, { reply_markup: kb });

    // Envia perguntas interativas para itens encontrados na Lista de Combos com quantidade minima
    for (const dec of result.comboDecisions || []) {
      const decId = savePriceDecision(dec);
      const fmt = (v) => (Number.isFinite(v) && v < 999999 ? `R$ ${v.toFixed(2).replace('.', ',')}` : 'N/D');
      const decKb = new InlineKeyboard()
        .text(`🎁 Aumentar p/ ${dec.comboEntry.minQty} un no Combo (${fmt(dec.comboEntry.price)})`, `mfdec:${decId}:combo`)
        .row()
        .text(`💵 Manter ${dec.item.quantidade} un no Catalogo A-Z (preco normal)`, `mfdec:${decId}:normal`)
        .row()
        .text('⏭️ Pular este item', `mfdec:${decId}:skip`);

      const dLines = [
        `🎁 PROMOCAO EM COMBO — ${dec.comboEntry.title}`,
        `• Combo: ${dec.comboEntry.comboName}`,
        `• Pedido original: ${dec.item.quantidade} un`,
        `• Preco no Combo: ${fmt(dec.comboEntry.price)} (minimo: ${dec.comboEntry.minQty} un)`,
        '',
        'Quer aumentar a quantidade para pegar o Combo ou colocar fora (Catalogo A-Z)?',
      ];
      await ctx.reply(dLines.join('\n'), { reply_markup: decKb });
    }
  } catch (err) {
    await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
    await ctx.reply(`Erro no Mercado Farma: ${err.message}`);
  }
});

bot.callbackQuery(/^mfdec:([^:]+):(combo|normal|skip)$/, async (ctx) => {
  const decId = ctx.match[1];
  const choice = ctx.match[2];
  const dec = getPriceDecision(decId);

  if (!dec) {
    await ctx.answerCallbackQuery({ text: 'Opcao expirada ou ja respondida.' }).catch(() => {});
    return;
  }

  removePriceDecision(decId);
  await ctx.answerCallbackQuery({ text: 'Aplicando escolha no Mercado Farma...' }).catch(() => {});
  await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});

  if (choice === 'skip') {
    await ctx.reply(`⏭️ Item pulado: ${dec.comboEntry.title}`);
    return;
  }

  const statusMsg = await ctx.reply(`⏳ Lancando ${dec.comboEntry.title} no Mercado Farma...`);
  try {
    const res = await executeMercadoFarmaComboDecision(dec, choice);
    await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
    await ctx.reply(res.message);
  } catch (err) {
    await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
    await ctx.reply(`Erro ao aplicar decisao do Combo: ${err.message}`);
  }
});

bot.callbackQuery('mf_send', async (ctx) => {
  await ctx.answerCallbackQuery({ text: 'Enviando pedido no Mercado Farma...' }).catch(() => {});
  await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
  const statusMsg = await ctx.reply('🚀 Marcando "sem ordem de compra" e enviando pedido no Mercado Farma...');
  try {
    const res = await confirmAndSendMercadoFarmaOrder();
    await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
    const gridKb = buildGridContinueKeyboard(ctx.chat.id);
    if (gridKb) {
      await ctx.reply(res.message, { reply_markup: gridKb });
    } else {
      await ctx.reply(res.message);
    }
  } catch (err) {
    await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
    await ctx.reply(`Erro ao enviar pedido no Mercado Farma: ${err.message}`);
  }
});

bot.callbackQuery('mf_clear', async (ctx) => {
  await ctx.answerCallbackQuery({ text: 'Limpando carrinho do Mercado Farma...' }).catch(() => {});
  const statusMsg = await ctx.reply('🧹 Limpando carrinho do Mercado Farma...');
  try {
    const res = await clearMercadoFarmaCart();
    await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
    await ctx.reply(res.message);
  } catch (err) {
    await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
    await ctx.reply(`Erro ao limpar carrinho no Mercado Farma: ${err.message}`);
  }
});

bot.callbackQuery('mf_cancel', async (ctx) => {
  await ctx.answerCallbackQuery({ text: 'Envio cancelado.' }).catch(() => {});
  await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
  await ctx.reply('🛑 Envio cancelado. O pedido continua salvo no carrinho do Mercado Farma.');
});

bot.callbackQuery('grid_next', async (ctx) => {
  const q = gridQueues.get(ctx.chat.id);
  if (!q) {
    await ctx.answerCallbackQuery({ text: 'Nenhuma grade ativa.' }).catch(() => {});
    return;
  }
  await ctx.answerCallbackQuery({ text: 'Indo para próxima loja...' }).catch(() => {});
  await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
  q.index += 1;
  await presentCurrentGridStore(ctx);
});

bot.callbackQuery('grid_cancel', async (ctx) => {
  gridQueues.delete(ctx.chat.id);
  await ctx.answerCallbackQuery({ text: 'Grade encerrada.' }).catch(() => {});
  await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
  await ctx.reply('🛑 Fila da grade multi-lojas encerrada.');
});

bot.callbackQuery(/^storegrp:(erico|rogerio|cancel):(.+)$/, async (ctx) => {
  const action = ctx.match[1];
  const choiceId = ctx.match[2];
  const pending = pendingGroupChoices.get(choiceId);

  if (!pending || pending.chatId !== ctx.chat.id) {
    await ctx.answerCallbackQuery({ text: 'Escolha expirada. Envie o pedido novamente.' }).catch(() => {});
    return;
  }

  pendingGroupChoices.delete(choiceId);
  await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});

  if (action === 'cancel') {
    await ctx.answerCallbackQuery({ text: 'Cancelado.' }).catch(() => {});
    await ctx.reply('🛑 Pedido cancelado.');
    return;
  }

  const storeGroup = action === 'rogerio' ? 'ROGERIO' : 'ERICO_EDIPO';
  await ctx.answerCallbackQuery({ text: 'Rede selecionada!' }).catch(() => {});
  try {
    await processTextWithStoreGroup(ctx, pending.text, storeGroup);
  } catch (err) {
    await ctx.reply(`Erro ao analisar pedido: ${err.message}`);
  }
});

bot.callbackQuery(/^cancel:(.+)$/, async (ctx) => {
  const orderId = ctx.match[1];
  removeOrder(orderId);
  await ctx.answerCallbackQuery({ text: 'Pedido cancelado.' }).catch(() => {});
  await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
  await ctx.reply('❌ Pedido cancelado.');
});

bot.catch((err) => {
  console.error('Erro no bot:', err);
});

console.log('🤖 Bot de pedidos iniciado! Aguardando mensagens no Telegram...');
bot.start({ drop_pending_updates: true });
