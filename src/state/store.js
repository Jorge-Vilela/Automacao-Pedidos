import crypto from 'node:crypto';

// Armazena pedidos pendentes de confirmacao por chat
const ordersById = new Map();
const latestOrderByChat = new Map();
const paymentTermsByChat = new Map();
const priceDecisionsById = new Map();

export function savePriceDecision(decision) {
  const id = crypto.randomBytes(4).toString('hex');
  priceDecisionsById.set(id, decision);
  return id;
}

export function getPriceDecision(id) {
  return priceDecisionsById.get(id) || null;
}

export function removePriceDecision(id) {
  priceDecisionsById.delete(id);
}

export function savePaymentTerms(chatId, terms) {
  paymentTermsByChat.set(String(chatId), terms);
}

export function getPaymentTerms(chatId) {
  return paymentTermsByChat.get(String(chatId)) || [];
}

export function clearPaymentTerms(chatId) {
  paymentTermsByChat.delete(String(chatId));
}

export function savePendingOrder(chatId, order) {
  const id = crypto.randomBytes(4).toString('hex');
  const record = {
    id,
    chatId,
    order,
    createdAt: Date.now(),
  };
  ordersById.set(id, record);
  latestOrderByChat.set(String(chatId), id);
  return record;
}

export function getOrderById(id) {
  return ordersById.get(id) || null;
}

export function getLatestOrderForChat(chatId) {
  const id = latestOrderByChat.get(String(chatId));
  return id ? ordersById.get(id) || null : null;
}

export function updateOrder(id, newOrder) {
  const record = ordersById.get(id);
  if (!record) return null;
  record.order = newOrder;
  return record;
}

export function removeOrder(id) {
  const record = ordersById.get(id);
  if (!record) return;
  ordersById.delete(id);
  if (latestOrderByChat.get(String(record.chatId)) === id) {
    latestOrderByChat.delete(String(record.chatId));
  }
}
