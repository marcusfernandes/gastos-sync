import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nomeConta } from '../src/pluggy/map.js';
import { reconciliarPluggy } from '../src/pluggy/reconciliar.js';
import { bancoDe, cartaoDe } from '../src/parser/normalize.js';
import { contasDoMes } from '../src/summary/contas.js';
import { syncPluggy } from '../src/pluggy/sync.js';
import { createMemoryStorage } from '../src/storage/memory.js';
import { createSupabaseStorage } from '../src/storage/supabase.js';

// Datas relativas a hoje: o sync só olha os últimos `dias`.
const diasAtras = (n) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);
const daqui = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
const sync = (storage, pluggy) =>
  syncPluggy({ storage, conjuntos: [{ pluggy, itemIds: ['i'] }], dias: 30, categorizar: async () => new Map(), log: () => {} });

function pluggyFake({ conta, faturas = [], txs = [] }) {
  return {
    item: async () => ({ status: 'UPDATED', connector: { name: 'Bradesco' } }),
    contas: async () => [conta],
    faturas: async () => faturas,
    transacoes: async () => txs,
  };
}

test('fatura do Open Finance renomeada ou com outro total é atualizada, não duplicada', async () => {
  const storage = createMemoryStorage();
  const venc = daqui(10);
  const conta = { id: 'c', type: 'CREDIT', name: 'VISA', marketingName: 'Bradesco Visa' };
  await sync(storage, pluggyFake({ conta, faturas: [{ id: 'bill-1', dueDate: venc, totalAmount: 1000 }] }));
  // Mesmo cartão agora reconhecido como Visa Infinite e com o total ajustado.
  const renomeada = { ...conta, name: 'VISA INFINITE', marketingName: 'Bradesco Visa Infinite' };
  const r = await sync(storage, pluggyFake({ conta: renomeada, faturas: [{ id: 'bill-1', dueDate: venc, totalAmount: 1012.5 }] }));
  const faturas = (await storage.listTransacoes()).filter((t) => t.tipo === 'fatura');
  assert.equal(faturas.length, 1);
  assert.equal(faturas[0].conta_ou_cartao, 'Bradesco Visa Infinite');
  assert.equal(faturas[0].valor, 1012.5);
  assert.equal(r.novas, 0);
});

test('compra renomeada no Open Finance atualiza o cartão das linhas já gravadas', async () => {
  const storage = createMemoryStorage();
  const tx = { id: 't1', date: diasAtras(3), amount: 80, description: 'PADARIA', creditCardMetadata: { purchaseDate: diasAtras(3) } };
  await sync(storage, pluggyFake({ conta: { id: 'c', type: 'CREDIT', name: 'VISA' }, txs: [tx] }));
  await sync(storage, pluggyFake({ conta: { id: 'c', type: 'CREDIT', name: 'VISA INFINITE' }, txs: [tx] }));
  const compras = (await storage.listTransacoes()).filter((t) => t.tipo === 'compra');
  assert.deepEqual(compras.map((t) => t.conta_ou_cartao), ['Bradesco Visa Infinite']);
});

test('compra pendente que volta confirmada com outro id não entra duas vezes', async () => {
  const storage = createMemoryStorage();
  const conta = { id: 'c', type: 'CREDIT', name: 'ELO NANQUIM' };
  const pendente = { id: 'pend-1', date: diasAtras(4), amount: 59.9, description: 'MERCADO X', status: 'PENDING', creditCardMetadata: { purchaseDate: diasAtras(4) } };
  await sync(storage, pluggyFake({ conta, txs: [pendente] }));
  const postada = { ...pendente, id: 'post-1', providerId: 'abc', status: 'POSTED', date: diasAtras(3), creditCardMetadata: { purchaseDate: diasAtras(4) } };
  const r = await sync(storage, pluggyFake({ conta, txs: [postada] }));
  const compras = (await storage.listTransacoes()).filter((t) => t.tipo === 'compra');
  assert.equal(compras.length, 1);
  assert.equal(compras[0].origem_email_id, 'pluggy:post-1');
  assert.equal(r.novas, 0);
});

test('duas compras iguais de verdade continuam sendo duas', async () => {
  const storage = createMemoryStorage();
  const conta = { id: 'c', type: 'CREDIT', name: 'ELO NANQUIM' };
  const a = { id: 'a', date: diasAtras(2), amount: 12, description: 'UBER', creditCardMetadata: { purchaseDate: diasAtras(2) } };
  await sync(storage, pluggyFake({ conta, txs: [a] }));
  // A primeira continua na Pluggy: a segunda não é substituta dela.
  await sync(storage, pluggyFake({ conta, txs: [a, { ...a, id: 'b', providerId: 'b' }] }));
  assert.equal((await storage.listTransacoes()).filter((t) => t.tipo === 'compra').length, 2);
});

test('cartões do casal no mesmo banco ficam separados nas Contas do mês', () => {
  const meu = nomeConta({ type: 'CREDIT', owner: 'MARCUS V' }, 'Nubank');
  const dela = nomeConta({ type: 'CREDIT', owner: 'REBECCA B' }, 'Nubank', { outroTitular: true });
  assert.equal(meu, 'Nubank');
  assert.equal(dela, 'Nubank de Rebecca');
  // Produto conhecido continua com o nome do produto (não renomeia os Bradesco de novo).
  assert.equal(nomeConta({ type: 'CREDIT', name: 'VISA INFINITE', owner: 'REBECCA B' }, 'Bradesco', { outroTitular: true }), 'Bradesco Visa Infinite');
  const pluggy = (conta_ou_cartao, valor) => ({ tipo: 'fatura', conta_ou_cartao, valor, data: '2026-12-10', vencimento: '2026-12-10', origem_email_id: `pluggy:${valor}` });
  const r = contasDoMes([pluggy(meu, 900), pluggy(dela, 400)], [], '2026-12', { hoje: '2026-12-01' });
  assert.deepEqual(r.contas.map((c) => [c.descricao, c.valor]).sort(), [['Nubank de Rebecca', 400], ['Nubank', 900]]);
  // Para comparar com e-mails, continua sendo Nubank.
  assert.equal(bancoDe(pluggy(dela, 400)), 'nubank');
  assert.notEqual(cartaoDe(pluggy(dela, 400)), cartaoDe(pluggy(meu, 900)));
  assert.equal(cartaoDe({ conta_ou_cartao: 'Nubank', origem_email_id: 'gmail:1' }), cartaoDe(pluggy(meu, 900)));
});

test('linhas repetidas no banco com o mesmo id da Pluggy são contadas para limpeza', () => {
  const g = (id, conta_ou_cartao) => ({ id, tipo: 'fatura', valor: 1000, data: '2026-12-10', vencimento: '2026-12-10', conta_ou_cartao, origem_email_id: 'pluggy:bill-1', dedupe_key: `k${id}` });
  const nova = { tipo: 'fatura', valor: 1000, data: '2026-12-10', vencimento: '2026-12-10', conta_ou_cartao: 'Bradesco Visa Infinite', estabelecimento: 'Fatura Bradesco Visa Infinite', origem_email_id: 'pluggy:bill-1', dedupe_key: 'nova' };
  const r = reconciliarPluggy([nova], [g(1, 'Bradesco'), g(2, 'Bradesco Visa Infinite')]);
  assert.equal(r.novas.length, 0);
  assert.equal(r.repetidosNoBanco, 1);
});

test('Supabase: lista todas as transações, não só as primeiras 1000', async () => {
  const linhas = Array.from({ length: 2500 }, (_, i) => ({ id: i + 1, data: '2026-12-01', valor: '1.00', dedupe_key: `k${i}` }));
  const consulta = () => {
    let de = 0;
    let ate = 0;
    const q = {
      select: () => q,
      order: () => q,
      or: () => q,
      range: (a, b) => ((de = a), (ate = b), q),
      then: (ok) => ok({ data: linhas.slice(de, Math.min(ate + 1, de + 1000)), error: null }),
    };
    return q;
  };
  const storage = createSupabaseStorage({ from: () => consulta() });
  const todas = await storage.listTransacoes({ desde: '2026-01-01' });
  assert.equal(todas.length, 2500);
  assert.equal(new Set(todas.map((t) => t.id)).size, 2500);
});
