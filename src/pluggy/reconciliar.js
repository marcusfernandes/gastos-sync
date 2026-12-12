// Casa o que veio agora do Open Finance com o que já está gravado, para atualizar em vez de duplicar:
// 1) mesmo lançamento da Pluggy (mesmo id ou mesma dedupe_key): atualiza o nome do cartão/conta, o
//    vencimento e, nas faturas, o valor. Assim renomear um cartão ou a fatura mudar de total não cria outra linha.
// 2) compra pendente que voltou confirmada com outro id: o id antigo sumiu da Pluggy e chegou um novo, da
//    mesma conta, mesmo tipo e valor, com até 3 dias de diferença. A linha antiga passa a apontar para o novo.
// Categoria, responsável e o que o usuário editou ficam como estão.

const ehPluggy = (t) => String(t.origem_email_id || '').startsWith('pluggy:');
const dias = (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) / 864e5;
const DIAS_PENDENTE = 3;

function campos(nova, gravada) {
  const patch = {};
  const mudou = (c) => nova[c] != null && nova[c] !== gravada[c];
  if (mudou('conta_ou_cartao')) patch.conta_ou_cartao = nova.conta_ou_cartao;
  if (mudou('vencimento')) patch.vencimento = nova.vencimento;
  if (nova.tipo === 'fatura') {
    for (const c of ['valor', 'data', 'estabelecimento']) if (mudou(c)) patch[c] = nova[c];
  } else if (nova.parcelas_total && !gravada.parcelas_total) {
    patch.parcela_atual = nova.parcela_atual;
    patch.parcelas_total = nova.parcelas_total;
  }
  if (mudou('origem_email_id')) patch.origem_email_id = nova.origem_email_id;
  return patch;
}

/**
 * @param linhas    lançamentos montados agora a partir da Pluggy
 * @param gravadas  lançamentos já salvos (todas as fontes)
 * @param idsVistos origem_email_id ("pluggy:<id>") de tudo que a Pluggy devolveu nesta leitura
 * @param inicio    data a partir da qual a leitura cobre tudo (antes disso, um id ausente não quer dizer nada)
 * @param contas    nomes das contas/cartões lidos nesta execução
 * @returns {{ novas, atualizacoes: {ids, patch}[], substituidas, repetidosNoBanco }}
 */
export function reconciliarPluggy(linhas, gravadas, { idsVistos = new Set(), inicio = null, contas = new Set() } = {}) {
  const doOpenFinance = gravadas.filter(ehPluggy);
  const porOrigem = new Map();
  const porChave = new Map();
  for (const g of doOpenFinance) {
    if (!porOrigem.has(g.origem_email_id)) porOrigem.set(g.origem_email_id, []);
    porOrigem.get(g.origem_email_id).push(g);
    porChave.set(g.dedupe_key, g);
  }

  const casadas = new Set();
  const updates = [];
  const restantes = [];
  let repetidosNoBanco = 0;
  for (const l of linhas) {
    let mesmas = porOrigem.get(l.origem_email_id);
    if (!mesmas && porChave.has(l.dedupe_key)) mesmas = [porChave.get(l.dedupe_key)];
    if (!mesmas) {
      restantes.push(l);
      continue;
    }
    if (mesmas.length > 1) repetidosNoBanco += mesmas.length - 1;
    for (const g of mesmas) {
      casadas.add(g);
      const patch = campos(l, g);
      if (Object.keys(patch).length) updates.push({ ids: [g.id], patch });
    }
  }

  // Pendentes que sumiram da Pluggy, só das contas lidas agora e dentro da janela lida.
  const candidatas = doOpenFinance.filter(
    (g) => g.tipo !== 'fatura' && !casadas.has(g) && !idsVistos.has(g.origem_email_id) && contas.has(g.conta_ou_cartao) && (!inicio || g.data >= inicio),
  );
  const usadas = new Set();
  const novas = [];
  let substituidas = 0;
  for (const l of restantes) {
    let melhor = null;
    if (l.tipo !== 'fatura')
      for (const g of candidatas)
        if (!usadas.has(g) && g.tipo === l.tipo && g.conta_ou_cartao === l.conta_ou_cartao && Math.abs(g.valor - l.valor) <= 0.01 && dias(g.data, l.data) <= DIAS_PENDENTE)
          if (!melhor || dias(g.data, l.data) < dias(melhor.data, l.data)) melhor = g;
    if (!melhor) {
      novas.push(l);
      continue;
    }
    usadas.add(melhor);
    substituidas++;
    updates.push({ ids: [melhor.id], patch: { ...campos(l, melhor), data: l.data, origem_email_id: l.origem_email_id, dedupe_key: l.dedupe_key } });
  }

  // Junta as atualizações iguais (ex.: todas as linhas de um cartão renomeado) numa chamada só.
  // Patches que trocam o id ou a chave são de uma linha só e não se juntam.
  const atualizacoes = [];
  const porPatch = new Map();
  for (const u of updates) {
    if (u.patch.dedupe_key || u.patch.origem_email_id) {
      atualizacoes.push(u);
      continue;
    }
    const k = JSON.stringify(u.patch);
    if (porPatch.has(k)) porPatch.get(k).ids.push(...u.ids);
    else {
      porPatch.set(k, u);
      atualizacoes.push(u);
    }
  }
  return { novas, atualizacoes, substituidas, repetidosNoBanco };
}
