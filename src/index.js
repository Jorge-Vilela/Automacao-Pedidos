import { Bot, InlineKeyboard } from 'grammy';
import { config, validateConfig } from './config.js';
import { parseOrder, reviseOrder, parseCartChange } from './ai/parser.js';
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
  modifyCurrentNexfarCart,
  goToNexfarPaymentAndListTerms,
  selectTermAndSubmitNexfarOrder,
  executePriceDecision,
} from './drivers/nexfar.js';
import {
  submitDraftToMercadoFarma,
  confirmAndSendMercadoFarmaOrder,
  executeMercadoFarmaComboDecision,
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

bot.command(['pagamento', 'finalizar'], async (ctx) => {
  await handleGoToPayment(ctx);
});

bot.command('navegador', async (ctx) => {
  await ctx.reply('🌐 Abrindo navegador no seu PC (Nexfar + Mercado Farma)...');
  try {
    await getOrOpenPage(config.nexfarUrl, 'nexfar');
    await getOrOpenPage(config.mercadoFarmaUrl, 'mercadofarma');
    await ctx.reply('✅ Navegador aberto! Faca login (e resolva o CAPTCHA no Mercado Farma se pedir).');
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
    const order = await parseOrder({
      text: ctx.message.caption || '',
      mediaBuffer: buffer,
      mimeType: 'image/jpeg',
    });
    await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
    await handleParsedOrder(ctx, order);
  } catch (err) {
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

bot.on('message:text', async (ctx) => {
  const text = ctx.message.text.trim();
  if (!text || text.startsWith('/')) return;

  const statusMsg = await ctx.reply('🔎 Analisando pedido...');
  try {
    const order = await parseOrder({ text });
    await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
    await handleParsedOrder(ctx, order);
  } catch (err) {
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

  await ctx.answerCallbackQuery({ text: 'Iniciando Nexfar + Mercado Farma...' }).catch(() => {});
  const nexfarItems = record.order.itens.filter((i) => i.destino === 'NEXFAR');
  const mfItems = record.order.itens.filter((i) => i.destino === 'MERCADO_FARMA');

  // 1. Nexfar primeiro
  if (nexfarItems.length > 0) {
    const stNex = await ctx.reply(`⏳ [1/2] Digitando ${nexfarItems.length} item(ns) no Nexfar...`);
    try {
      const result = await submitDraftToNexfar(record.order, nexfarItems);
      await ctx.api.deleteMessage(ctx.chat.id, stNex.message_id).catch(() => {});
      const kb = new InlineKeyboard().text('💳 Ir para Pagamento no Nexfar', 'nexfar_pay');
      await ctx.reply(`💊 NEXFAR:\n${result.message}`, { reply_markup: kb });

      for (const dec of result.decisions || []) {
        const decId = savePriceDecision(dec);
        const decKb = new InlineKeyboard();
        const fmt = (v) => (v != null ? `R$ ${v.toFixed(2).replace('.', ',')}` : 'N/D');
        const labLabel = dec.lab ? ` [${dec.lab}]` : '';
        const dLines = [
          `💰 QUANTIDADE MINIMA — ${dec.matchedTitle}${labLabel}`,
          `• Pedido original: ${dec.item.quantidade} un a ${fmt(dec.normalPrice)}`,
        ];
        if (dec.promoOption) {
          if (dec.promoOption.isComboDetail) {
            dLines.push(`• 🎁 COMBO (${dec.promoOption.name}): ${fmt(dec.promoOption.price)}/un`);
            if (dec.promoOption.comboSummary) {
              dLines.push(`  • ${dec.promoOption.comboSummary}`);
            }
            decKb.text(`🎁 Colocar 1x Combo (${dec.promoOption.name})`, `pricedec:${decId}:promo`).row();
          } else {
            dLines.push(`• 🔵 Promocao (${dec.promoOption.name}): ${fmt(dec.promoOption.price)} (minimo: ${dec.promoOption.minQty} un)`);
            decKb.text(`🔵 Aumentar p/ ${dec.promoOption.minQty} un na Promocao (${fmt(dec.promoOption.price)})`, `pricedec:${decId}:promo`).row();
          }
        }
        if (dec.bestCondOption) {
          dLines.push(`• 🟣 Melhor Condicao: ${fmt(dec.bestCondOption.price)} (minimo: ${dec.bestCondOption.minQty} un)`);
          decKb.text(`🟣 Aumentar p/ ${dec.bestCondOption.minQty} un (${fmt(dec.bestCondOption.price)})`, `pricedec:${decId}:bestcond`).row();
        }
        decKb.text(`💵 Manter ${dec.item.quantidade} un no preco normal (${fmt(dec.normalPrice)})`, `pricedec:${decId}:normal`).row();
        decKb.text('⏭️ Pular este item', `pricedec:${decId}:skip`);
        dLines.push('', 'O que voce prefere fazer?');
        await ctx.reply(dLines.join('\n'), { reply_markup: decKb });
      }
    } catch (err) {
      await ctx.api.deleteMessage(ctx.chat.id, stNex.message_id).catch(() => {});
      await ctx.reply(`Erro no Nexfar: ${err.message}`);
    }
  }

  // 2. Mercado Farma em seguida
  if (mfItems.length > 0) {
    const stMf = await ctx.reply(`⏳ [2/2] Digitando ${mfItems.length} item(ns) no Mercado Farma (EMSMARCAS/MULTILAB)...`);
    try {
      const result = await submitDraftToMercadoFarma(record.order, mfItems);
      await ctx.api.deleteMessage(ctx.chat.id, stMf.message_id).catch(() => {});
      const kb = new InlineKeyboard()
        .text('✅ Enviar pedido no Mercado Farma', 'mf_send')
        .row()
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
      await ctx.api.deleteMessage(ctx.chat.id, stMf.message_id).catch(() => {});
      await ctx.reply(`Erro no Mercado Farma: ${err.message}`);
    }
  }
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

    // Envia perguntas interativas para itens com quantidade minima (Promocao Azul ou Melhor Condicao)
    for (const dec of result.decisions || []) {
      const decId = savePriceDecision(dec);
      const decKb = new InlineKeyboard();
      const fmt = (v) => (v != null ? `R$ ${v.toFixed(2).replace('.', ',')}` : 'N/D');
      const labLabel = dec.lab ? ` [${dec.lab}]` : '';

      const dLines = [
        `💰 QUANTIDADE MINIMA — ${dec.matchedTitle}${labLabel}`,
        `• Pedido original: ${dec.item.quantidade} un a ${fmt(dec.normalPrice)}`,
      ];

      if (dec.promoOption) {
        if (dec.promoOption.isComboDetail) {
          dLines.push(`• 🎁 COMBO (${dec.promoOption.name}): ${fmt(dec.promoOption.price)}/un`);
          if (dec.promoOption.comboSummary) {
            dLines.push(`  • ${dec.promoOption.comboSummary}`);
          }
          decKb.text(`🎁 Colocar 1x Combo (${dec.promoOption.name})`, `pricedec:${decId}:promo`).row();
        } else {
          dLines.push(`• 🔵 Promocao (${dec.promoOption.name}): ${fmt(dec.promoOption.price)} (minimo: ${dec.promoOption.minQty} un)`);
          decKb.text(`🔵 Aumentar p/ ${dec.promoOption.minQty} un na Promocao (${fmt(dec.promoOption.price)})`, `pricedec:${decId}:promo`).row();
        }
      }
      if (dec.bestCondOption) {
        dLines.push(`• 🟣 Melhor Condicao: ${fmt(dec.bestCondOption.price)} (minimo: ${dec.bestCondOption.minQty} un)`);
        decKb.text(`🟣 Aumentar p/ ${dec.bestCondOption.minQty} un (${fmt(dec.bestCondOption.price)})`, `pricedec:${decId}:bestcond`).row();
      }

      decKb.text(`💵 Manter ${dec.item.quantidade} un no preco normal (${fmt(dec.normalPrice)})`, `pricedec:${decId}:normal`).row();
      decKb.text('⏭️ Pular este item', `pricedec:${decId}:skip`);

      dLines.push('', 'O que voce prefere fazer?');
      await ctx.reply(dLines.join('\n'), { reply_markup: decKb });
    }
  } catch (err) {
    await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
    await ctx.reply(`Erro no Nexfar: ${err.message}`);
  }
});

bot.callbackQuery(/^pricedec:([^:]+):(promo|bestcond|normal|skip)$/, async (ctx) => {
  const decId = ctx.match[1];
  const choice = ctx.match[2];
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
    const res = await executePriceDecision(dec, choice);
    await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
    await ctx.reply(res.message);
  } catch (err) {
    await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
    await ctx.reply(`Erro ao aplicar decisao: ${err.message}`);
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
    await ctx.reply(res.message);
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
    await ctx.reply(res.message);
  } catch (err) {
    await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
    await ctx.reply(`Erro ao enviar pedido no Mercado Farma: ${err.message}`);
  }
});

bot.callbackQuery('mf_cancel', async (ctx) => {
  await ctx.answerCallbackQuery({ text: 'Envio cancelado.' }).catch(() => {});
  await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
  await ctx.reply('🛑 Envio cancelado. O pedido continua salvo no carrinho do Mercado Farma.');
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
