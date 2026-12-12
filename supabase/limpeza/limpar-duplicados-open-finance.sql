-- Limpeza única dos lançamentos do Open Finance que ficaram repetidos antes da correção
-- (faturas que voltaram com outro nome de cartão ou outro total).
--
-- Rode DEPOIS que a versão com a correção estiver no ar: o sync antigo recriaria as linhas.
-- Rode no SQL Editor do Supabase, um bloco por vez, e confira o resultado do bloco 1 antes do 2.

-- 1) Ver o que vai sair: linhas do Open Finance com o mesmo id da Pluggy.
--    Fica a mais antiga de cada id (ordem = 1), que é a que guarda a categoria e o responsável que você editou;
--    o próximo sync atualiza o nome do cartão e o valor dela.
select origem_email_id, id, tipo, conta_ou_cartao, data, vencimento, valor,
       row_number() over (partition by origem_email_id order by id) as ordem
from public.transacoes
where origem_email_id in (
  select origem_email_id
  from public.transacoes
  where origem_email_id like 'pluggy:%'
  group by origem_email_id
  having count(*) > 1
)
order by origem_email_id, id;

-- 2) Apagar as repetidas (ordem > 1). O "delete" mostra quantas linhas saíram; se o número não bater
--    com o bloco 1, troque o commit por rollback.
begin;
delete from public.transacoes t
using (
  select id, row_number() over (partition by origem_email_id order by id) as ordem
  from public.transacoes
  where origem_email_id like 'pluggy:%'
) r
where t.id = r.id and r.ordem > 1;
commit;

-- 3) Só para conferir, não apaga nada: possíveis compras que entraram pendentes e de novo confirmadas
--    com outro id (mesmo cartão, tipo e valor, até 3 dias de diferença). Duas compras iguais de verdade
--    também aparecem aqui, então confira e apague pelo painel só as que forem repetidas.
select a.id as id_antigo, b.id as id_novo, a.conta_ou_cartao, a.tipo, a.valor,
       a.data as data_antiga, b.data as data_nova, a.estabelecimento as descricao_antiga, b.estabelecimento as descricao_nova
from public.transacoes a
join public.transacoes b
  on b.id > a.id
 and b.origem_email_id like 'pluggy:%'
 and b.origem_email_id <> a.origem_email_id
 and b.tipo = a.tipo
 and b.conta_ou_cartao = a.conta_ou_cartao
 and b.valor = a.valor
 and abs(b.data - a.data) <= 3
where a.origem_email_id like 'pluggy:%'
  and a.tipo <> 'fatura'
order by a.data desc;
