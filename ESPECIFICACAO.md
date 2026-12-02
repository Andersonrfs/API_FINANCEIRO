# API financas-familia — especificação

Serviço HTTP em Node.js + Express. Grava no mesmo banco Supabase do app Next.js.

## Configuração

Variáveis de ambiente, lidas do arquivo `.env` (modelo em `.env.example`):

| Variável | Obrigatória | O que é |
|---|---|---|
| `SUPABASE_URL` | sim | URL do projeto Supabase |
| `SUPABASE_KEY` | sim | Chave **secreta** `service_role`. Ela ignora o RLS, por isso fica só no servidor da API, nunca no app ou no celular. Com a chave pública, o servidor sobe com um aviso e todo POST devolve 500. |
| `PORT` | não | Porta do servidor. Sem ela, 3000. O Railway define sozinho. |
| `TALLY_EMAIL` | não | E-mail da pessoa que recebe todos os envios do Tally. Sem ela, `claudia@exemplo.com.br`. |

Sem `SUPABASE_URL` ou `SUPABASE_KEY`, o servidor não sobe e avisa no console.

## Sem autenticação

Nenhuma rota pede login nem chave. O dono do lançamento é o `usuario_id` enviado.

**Atenção:** a API está publicada no Railway. Quem tiver a URL e o UUID de uma pessoa lê todos os lançamentos dela (`GET /transacoes`) e grava em nome dela (`POST /lancamentos`).

## GET /health

- **200** `{ "servico": "financas-familia", "versao": "1.0.0" }`

## GET /status

- **200** `{ "nome": "financas-familia", "versao": "1.0.0", "hora": "<agora>" }`
- `hora` é a hora do servidor em ISO 8601, UTC. Exemplo: `"2026-11-24T23:40:12.345Z"`.

## POST /lancamentos

### Quem é o dono

A rota não pede login nem chave: o dono do lançamento é o `usuario_id` enviado no corpo.

### Entrada

Corpo JSON (`Content-Type: application/json`):

```json
{
  "usuario_id": "00000000-0000-4000-8000-000000000001",
  "conta_id": 1,
  "categoria_codigo": "01",
  "tipo": "saida",
  "valor": 1250.80,
  "data_lancamento": "2025-05-05",
  "descricao": "mercado do mes"
}
```

| Campo | Regra | Coluna no banco |
|---|---|---|
| `usuario_id` | UUID da pessoa (o `id` em `auth.users`, o mesmo `user_id` de `perfis`). Um número como `1` é recusado. | `user_id` |
| `conta_id` | Inteiro maior que zero. A conta precisa ser do `usuario_id`. | `conta_id` |
| `categoria_codigo` ou `categoria_id` | Um dos dois. `categoria_codigo` é texto, como `"01"`. `categoria_id` é o `id` antigo da categoria, um inteiro maior que zero, e a API busca o código correspondente. Se vierem os dois, vale o `categoria_codigo`. A categoria precisa ser do `usuario_id`. Se o `id` antigo já tiver sido apagado do banco (script `04`), o `categoria_id` é recusado com uma `dica`. | `categoria_codigo` |
| `tipo` | `"entrada"` ou `"saida"` | `tipo` |
| `valor` | Número maior que zero, ou texto como `"1250.80"`, `"1250,80"` ou `"1.250,80"`. Gravado com 2 casas. | `valor` |
| `data_lancamento` | Texto `AAAA-MM-DD` com data que existe no calendário | `data` |
| `descricao` | Texto com pelo menos um caractere que não seja espaço. Gravado sem os espaços das pontas. | `descricao` |

O lançamento entra com `situacao = 'confirmado'`, o padrão da tabela.

### Saída

| Situação | Resposta |
|---|---|
| Gravado | **201** `{ "criado": true, "lancamento_id": 4242 }`, com o `id` gerado pelo banco |
| Um ou mais campos errados | **400** `{ "erro": "campos_invalidos", "campos": [...] }`, listando todos, na ordem da tabela acima |
| Conta ou categoria inexistente ou de outra pessoa (ou `usuario_id` que não existe) | **400** `{ "erro": "campos_invalidos", "campos": ["conta_id", "categoria_codigo"] }`, só com os que falharam |
| `tipo` diferente do tipo da categoria | **400** `{ "erro": "tipo_diferente_da_categoria", "tipo_da_categoria": "entrada" }` |
| Corpo que não é JSON válido | **400** `{ "erro": "json_invalido" }` |
| O Supabase devolveu erro ou não respondeu | **500** `{ "erro": "erro_no_banco", "mensagem": "..." }`. Nada foi gravado. |

### Ordem das verificações

1. Formato dos campos (400 `campos_invalidos`).
2. Conta e categoria do `usuario_id` (400 `campos_invalidos`). São as mesmas regras do app Next.js.
3. Tipo do lançamento igual ao tipo da categoria (400 `tipo_diferente_da_categoria`).
4. Insert.

## GET /transacoes

Lançamentos de uma pessoa num mês, com os totais por tipo. Sem autenticação, como o `POST`.

### Entrada

`GET /transacoes?mes=2025-05&usuario_id=<uuid>`

| Parâmetro | Regra |
|---|---|
| `mes` | `AAAA-MM`, com mês de `01` a `12`. Recusa `2025-13`, `05/2025`, `2025-05-01` e o parâmetro repetido. |
| `usuario_id` | UUID da pessoa, como no `POST`. O "usuário 1" dos dados antigos é a Claudia. |

### Saída

**200**:

```json
{
  "mes": "2025-05",
  "usuario_id": "00000000-0000-4000-8000-000000000001",
  "quantidade": 2,
  "totais": { "entrada": 5000, "saida": 1250.8, "saldo": 3749.2 },
  "previstos": { "entrada": 0, "saida": 300 },
  "lancamentos": [
    { "id": 1, "data": "2025-05-20", "tipo": "saida", "valor": 1250.8, "descricao": "mercado",
      "conta_id": 1, "categoria_codigo": "01", "situacao": "confirmado" }
  ]
}
```

- `lancamentos` vem em ordem de data e depois de `id`, com todos os do mês (inclusive mais de 1000).
- `totais` soma só os lançamentos `confirmado`, como o saldo do app. Os `previsto` aparecem na lista e somados à parte em `previstos`.
- Um mês sem lançamentos devolve 200 com a lista vazia e os totais zerados.

| Situação | Resposta |
|---|---|
| `mes` ou `usuario_id` ausente ou fora do formato | **400** `{ "erro": "parametros_invalidos", "campos": [...], "exemplo": "..." }` |
| O Supabase devolveu erro ou não respondeu | **500** `{ "erro": "erro_no_banco", "mensagem": "..." }` |

## POST /webhooks/tally

Recebe as respostas do formulário do Tally e grava cada uma como lançamento. Sem autenticação, como as outras rotas.

### Entrada

O Tally manda `data.submissionId`, `data.createdAt` e `data.fields`, uma lista de `{ label, type, value }`. A rota também aceita `fields` como objeto. Os rótulos são comparados sem acento, sem maiúsculas e sem sinais: `Email`, `E-mail` e `email` valem o mesmo.

Nos campos de escolha (`DROPDOWN`, `MULTIPLE_CHOICE`), o Tally manda o **id** da opção em `value` (`["88997da0-…"]`) e o texto em `options`. A rota troca o id pelo texto (`"Saída"`).

Formulário atual ("Lançamentos Financeiros"):

| Rótulo no Tally | Tipo no Tally | Exemplo | Vira |
|---|---|---|---|
| `Email` | `INPUT_EMAIL` | qualquer um | **ignorado**: todo envio é gravado em nome da pessoa de `TALLY_EMAIL` (padrão: `claudia@exemplo.com.br`) |
| `Tipo` | `DROPDOWN` | `["88997da0-…"]` → `"Saída"` | `tipo` = `saida` (ou `entrada`) |
| `Valor` | `INPUT_NUMBER` | `555.55` | `valor`. Também aceita texto como `"1.250,80"`. |
| `Descrição` | `INPUT_TEXT` | `"Barril de chopp"` | `descricao` |

Campos que o formulário ainda não tem, com o que a API faz sem eles:

| Rótulo opcional | Se vier | Se não vier |
|---|---|---|
| `Data` | `DD/MM/AAAA` ou `AAAA-MM-DD`, com data que existe | O dia do envio (`data.createdAt`) no fuso de Brasília: `2026-12-02T00:52Z` vira `2026-12-01` |
| `Conta` | Inteiro de uma conta da pessoa | A primeira conta da pessoa (menor id): Claudia 1, Paulo 5, Rafaela 9 |
| `Categoria` | Código de uma categoria da pessoa, do mesmo tipo | A primeira categoria da pessoa daquele tipo (menor código): saída `01`; entrada `0D` (Claudia), `0C` (Paulo), `04` (Rafaela) |
| `Tipo` | (campo do formulário atual) | Se o formulário não tiver o campo, vale `saida` |

### Sem duplicar

A gravação é um único `insert ... on conflict (submissao_tally) do nothing` (o `upsert` do supabase-js com `onConflict` e `ignoreDuplicates`). Não há consulta antes do insert: quem garante que o mesmo `submissionId` não vira dois lançamentos é a restrição única do banco, mesmo com dois envios ao mesmo tempo.

### Saída

| Situação | Resposta |
|---|---|
| Gravado | **201** `{ "duplicado": false, "lancamento_id": 1108 }` |
| `submissionId` já gravado antes (reenvio) | **201** `{ "duplicado": true }`, e nada é gravado |
| Campo ausente ou fora do formato, ou `Tipo` com opção desconhecida | **400** `{ "erro": "campos_invalidos", "campos": [...] }` |
| `TALLY_EMAIL` não é de ninguém cadastrado (erro de configuração) | **500** `{ "erro": "configuracao_invalida", "mensagem": "..." }` |
| Conta ou categoria de outra pessoa | **400** `{ "erro": "campos_invalidos", "campos": ["conta", "categoria"] }` |
| `Categoria` informada de outro tipo | **400** `{ "erro": "tipo_diferente_da_categoria", "tipo_da_categoria": "..." }` |
| Pessoa sem conta, ou sem categoria do tipo (padrão) | **400** `{ "erro": "pessoa_sem_conta" }` ou `{ "erro": "pessoa_sem_categoria_do_tipo" }` |
| Erro do banco | **500** `{ "erro": "erro_no_banco", "mensagem": "..." }` |

A coluna e a restrição foram criadas por `supabase/06_submissao_tally.sql`, no projeto do app.

## Erros do banco

Nenhuma resposta 500 repete a mensagem do Supabase. O detalhe (tabela, permissão, SQL) vai só para o log do servidor, com a rota onde aconteceu.
