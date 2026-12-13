import { config } from '../config.js';
import { chaveEstabelecimento } from '../parser/normalize.js';
import { categorizarEstabelecimentos } from '../parser/gemini.js';
import { contextoParser } from '../storage/index.js';
import { createPluggy } from './client.js';
import { bancoDoItem, mapFatura, mapTransacao, deslocamentoPrevisao, faturasIncompletas, nomeConta, nomesDosTitulares, semDevolucoes, semEstornos, titularDe, titularPrincipal } from './map.js';
import { semMovimentosDuplicados } from './movimentos.js';
import { reconciliarPluggy } from './reconciliar.js';
import { semDuplicatasCruzadas } from '../dedupe.js';

const LOTE_IA = 150;
const addDias = (d, n) => new Date(Date.parse(d) + n * 864e5).toISOString().slice(0, 10);

export async function syncPluggy({
  storage,
  conjuntos = config.pluggy.conjuntos.map((c) => ({
    pluggy: createPluggy(c),
    itemIds: c.itemIds,
  })),
  dias = config.pluggy.diasSync,
  categorizar = categorizarEstabelecimentos,
  dryRun = false,
  log = console.log,
}) {
  const hoje = new Date().toISOString().slice(0, 10);
  const from = new Date(Date.now() - dias * 864e5).toISOString().slice(0, 10);
  const linhas = [];
  const itens = [];
  let saldo = null;

  const inicioLeitura = addDias(from, -45);
  const idsVistos = new Set();
  const contasLidas = new Set();
  const lidos = [];
  for (const { pluggy, itemIds } of conjuntos)
    for (const itemId of [...new Set(itemIds.map((i) => i.trim()).filter(Boolean))]) lidos.push({ pluggy, itemId, item: await pluggy.item(itemId), contas: await pluggy.contas(itemId) });
  const principal = titularPrincipal(lidos.flatMap((l) => l.contas));
  const titulares = nomesDosTitulares(lidos.flatMap((l) => l.contas));

  for (const { pluggy, itemId, item, contas } of lidos) {
    const banco = bancoDoItem(item, contas);
    const variosCartoes = contas.filter((c) => c.type === 'CREDIT').length > 1;
    const info = {
      id: itemId,
      banco,
      status: item.status,
      erro: item.error?.code || null,
      atualizado_em: item.lastUpdatedAt || item.updatedAt || null,
      consentimento_expira: item.consentExpiresAt || null,
      contas: [],
    };
    for (const conta of contas) {
      const nome = nomeConta(conta, banco, { variosCartoes, outroTitular: Boolean(principal && conta.owner && titularDe(conta) !== principal) });
      const faturas = conta.type === 'CREDIT' ? await pluggy.faturas(conta.id).catch(() => []) : [];
      const faturasPorId = new Map(faturas.map((f) => [f.id, f]));
      // Compras de cartão contam pela fatura: busca antes de `from` para ter as faturas completas.
      const txs = await pluggy.transacoes(conta.id, { from: inicioLeitura });
      for (const tx of txs) idsVistos.add(`pluggy:${tx.id}`);
      contasLidas.add(nome);
      const antes = linhas.length;
      const deslocamento = deslocamentoPrevisao(txs, faturasPorId);
      const daConta = [];
      for (const tx of conta.type === 'CREDIT' ? semEstornos(txs) : semDevolucoes(txs)) {
        const t = mapTransacao(tx, conta, { nome, faturasPorId, deslocamento, titulares, hoje });
        if (t) daConta.push(t);
      }
      const incompletas = faturasIncompletas(daConta, faturas);
      if (incompletas.size) log(`- ${nome}: ${incompletas.size} fatura(s) sem todas as compras na API, fica valendo o total`);
      for (const t of daConta) if (!incompletas.has(t.fatura_id) && (t.vencimento || t.data) >= from) linhas.push(t);
      for (const f of faturas) if (String(f.dueDate).slice(0, 10) >= from) linhas.push(mapFatura(f, nome));
      if (conta.type === 'BANK') saldo = Math.round(((saldo ?? 0) + Number(conta.balance || 0)) * 100) / 100;
      info.contas.push({
        nome,
        tipo: conta.type,
        saldo: conta.balance,
        lidas: txs.length,
        novas: linhas.length - antes,
      });
      log(`- ${nome}: ${txs.length} movimentação(ões), ${linhas.length - antes} aproveitada(s)`);
    }
    itens.push(info);
  }

  const gravadas = await storage.listTransacoes({ desde: addDias(from, -90) });
  const filtro = semMovimentosDuplicados(linhas.filter(Boolean), {
    planejamento: (await storage.listPlanejamento?.()) || [],
    faturas: gravadas.filter((t) => t.tipo === 'fatura'),
  });
  for (const r of filtro.removidos) log(`- fora: ${r.data} ${r.conta_ou_cartao} R$ ${r.valor} ${r.estabelecimento} (${r.motivo})`);
  const validas = filtro.linhas;
  // O que já está gravado vindo da Pluggy é atualizado (nome do cartão, valor da fatura, pendente que
  // voltou confirmado), não inserido de novo.
  const rec = reconciliarPluggy(validas, gravadas, { idsVistos, inicio: inicioLeitura, contas: contasLidas });
  if (rec.substituidas) log(`${rec.substituidas} compra(s) pendente(s) voltaram confirmadas com outro id: atualizadas, não duplicadas`);
  if (rec.repetidosNoBanco) log(`! ${rec.repetidosNoBanco} lançamento(s) do Open Finance estão repetidos no banco: rode o SQL de limpeza`);
  const existentes = new Set(gravadas.map((t) => t.dedupe_key));
  const cruzado = semDuplicatasCruzadas(
    rec.novas.filter((t) => !existentes.has(t.dedupe_key)),
    gravadas,
  );
  const novas = cruzado.novas;
  if (cruzado.repetidas.length) log(`${cruzado.repetidas.length} já registrada(s) por e-mail/fatura, ignorada(s)`);

  const { categorias, regras } = await contextoParser(storage);
  const semRegra = [];
  for (const t of novas) {
    if (t.tipo === 'fatura') continue;
    const regra = regras.get(chaveEstabelecimento(t.estabelecimento));
    if (regra) t.categoria = regra;
    else semRegra.push(t);
  }
  const base = (t) => t.estabelecimento.replace(/\s*\(parcela.*\)$/i, '');
  const nomes = [...new Set(semRegra.map(base))];
  for (let i = 0; i < nomes.length; i += LOTE_IA) {
    const mapa = await categorizar(nomes.slice(i, i + LOTE_IA), categorias).catch((e) => {
      log(`! categorização falhou: ${e.message}`);
      return new Map();
    });
    for (const t of semRegra) t.categoria = mapa.get(base(t)) || t.categoria;
  }

  const resultado = {
    itens,
    saldo,
    novas: novas.length,
    ignoradas: validas.length - novas.length,
    atualizadas: rec.atualizacoes.reduce((n, u) => n + u.ids.length, 0),
    repetidas: cruzado.repetidas,
    fora: filtro.removidos,
    transacoes: novas,
  };
  if (dryRun) return resultado;
  if (storage.updateTransacoes) for (const u of rec.atualizacoes) await storage.updateTransacoes(u.ids, u.patch);
  const { inserted } = await storage.saveTransacoes(novas);
  // A fatura do e-mail às vezes vem sem o "X/Y": completa com as parcelas do Open Finance para a projeção.
  for (const { nova, existente } of cruzado.repetidas)
    if (nova.parcelas_total > 1 && !existente.parcelas_total && existente.id && storage.updateTransacoes)
      await storage.updateTransacoes([existente.id], { parcela_atual: nova.parcela_atual, parcelas_total: nova.parcelas_total });
  resultado.novas = inserted.length;
  const agora = new Date().toISOString();
  const anterior = JSON.parse((await storage.getConfig?.('saldo_atual')) || 'null');
  // Saldo digitado no painel vale mais: as contas conectadas podem não ser todas.
  if (saldo != null && storage.setConfig && (!anterior || anterior.fonte === 'Open Finance')) {
    await storage.setConfig(
      'saldo_atual',
      JSON.stringify({
        valor: saldo,
        atualizado_em: agora,
        fonte: 'Open Finance',
        contas: itens.map((i) => i.banco).join(', '),
      }),
    );
  }
  await storage.setConfig?.('pluggy_status', JSON.stringify({ em: agora, novas: inserted.length, itens }));
  return resultado;
}
