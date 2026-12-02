const path = require("path");
require("dotenv").config({ path: path.join(__dirname, ".env"), quiet: true });

const express = require("express");
const { createClient } = require("@supabase/supabase-js");

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_KEY;
const PORT = process.env.PORT || 3000;

// Todo envio do Tally e gravado em nome desta pessoa, qualquer que seja o
// e-mail digitado no formulario. Troque pela variavel TALLY_EMAIL.
const TALLY_EMAIL = (process.env.TALLY_EMAIL || "claudia@exemplo.com.br").trim().toLowerCase();

if (!SUPABASE_URL || !SUPABASE_KEY) {
  console.error("Defina SUPABASE_URL e SUPABASE_KEY no .env (veja .env.example).");
  process.exit(1);
}

// ATENCAO: a API nao tem autenticacao. Quem alcancar a URL le e grava
// lancamentos em nome de qualquer usuario_id.

// Sem login, a API precisa da chave secreta (service_role), que ignora o RLS.
// Com a chave publica, o banco recusa todo insert.
if (SUPABASE_KEY.startsWith("sb_publishable_")) {
  console.warn(
    "Aviso: SUPABASE_KEY e a chave publica. Sem login, os inserts vao falhar. " +
      "Use a chave secreta (service_role) no .env."
  );
}

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Erro do banco: o detalhe (tabela, permissao, SQL) fica so no log do servidor.
// O cliente recebe uma mensagem propria, sem nada interno.
function responderErroBanco(res, onde, erro) {
  console.error(`[${onde}]`, erro);
  return res.status(500).json({
    erro: "erro_no_banco",
    mensagem: "Nao foi possivel acessar os dados agora. Tente novamente em instantes.",
  });
}

const app = express();
app.use(express.json());

app.get("/health", (req, res) => {
  res.status(200).json({ servico: "financas-familia", versao: "1.0.0" });
});

app.get("/status", (req, res) => {
  res.status(200).json({
    nome: "financas-familia",
    versao: "1.0.0",
    hora: new Date().toISOString(),
  });
});

function converterValor(bruto) {
  if (typeof bruto === "number") return bruto;
  if (typeof bruto !== "string") return NaN;
  const texto = bruto.trim();

  // Milhar com ponto: "1.234", "1.234,56", "1.234.567,89"
  // (o primeiro grupo nao comeca com zero, entao "0.500" continua sendo 0.5)
  if (/^[1-9]\d{0,2}(\.\d{3})+(,\d+)?$/.test(texto)) {
    return Number(texto.replace(/\./g, "").replace(",", "."));
  }

  // Decimal simples: "89.05", "89,05", "1234,56", "89", "0.5"
  // (sem zero a esquerda: "01.234" e "089" sao recusados)
  if (/^(0|[1-9]\d*)([.,]\d+)?$/.test(texto)) {
    return Number(texto.replace(",", "."));
  }

  return NaN;
}

// Data no formato AAAA-MM-DD e que exista no calendario ("2026-02-30" nao)
function dataValida(data) {
  if (typeof data !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(data)) {
    return false;
  }
  const convertida = new Date(data + "T00:00:00Z");
  return !isNaN(convertida) && convertida.toISOString().slice(0, 10) === data;
}

function textoPreenchido(texto) {
  return typeof texto === "string" && texto.trim() !== "";
}

app.post("/lancamentos", async (req, res) => {
  const corpo = req.body || {};
  const valor = converterValor(corpo.valor);
  const campos = [];

  // Sem login, o dono do lancamento vem no corpo: o UUID da pessoa (auth.users).
  // Tira espacos e caracteres invisiveis que costumam vir junto ao copiar e colar.
  const usuarioId =
    typeof corpo.usuario_id === "string"
      ? corpo.usuario_id.replace(/[\u200B-\u200D\uFEFF]/g, "").trim().toLowerCase()
      : "";
  if (!UUID.test(usuarioId)) campos.push("usuario_id");
  if (!Number.isInteger(corpo.conta_id) || corpo.conta_id <= 0) {
    campos.push("conta_id");
  }
  // A categoria pode vir pelo codigo (como o app usa) ou pelo id antigo.
  // Se vierem os dois, vale o codigo.
  const categoriaId =
    typeof corpo.categoria_id === "string" && /^\d+$/.test(corpo.categoria_id.trim())
      ? Number(corpo.categoria_id.trim())
      : corpo.categoria_id;
  const porCodigo = textoPreenchido(corpo.categoria_codigo);
  const porId = !porCodigo && Number.isInteger(categoriaId) && categoriaId > 0;
  if (!porCodigo && !porId) campos.push("categoria_codigo");
  if (corpo.tipo !== "entrada" && corpo.tipo !== "saida") campos.push("tipo");
  if (!Number.isFinite(valor) || valor <= 0) campos.push("valor");
  if (!dataValida(corpo.data_lancamento)) campos.push("data_lancamento");
  if (!textoPreenchido(corpo.descricao)) campos.push("descricao");

  if (campos.length > 0) {
    return res.status(400).json({ erro: "campos_invalidos", campos });
  }

  try {
    // Mesmas verificacoes do app: a conta e a categoria precisam ser da pessoa
    // do usuario_id, e o tipo do lancamento precisa ser o tipo da categoria.
    // A chave service_role ignora o RLS, entao o filtro por user_id e obrigatorio.
    const buscaCategoria = supabase
      .from("categorias")
      .select("codigo, tipo")
      .eq("user_id", usuarioId);
    const [conta, categoria] = await Promise.all([
      supabase
        .from("contas")
        .select("id")
        .eq("id", corpo.conta_id)
        .eq("user_id", usuarioId)
        .maybeSingle(),
      porCodigo
        ? buscaCategoria.eq("codigo", corpo.categoria_codigo.trim()).maybeSingle()
        : buscaCategoria.eq("id", categoriaId).maybeSingle(),
    ]);

    // 42703: a coluna categorias.id (obsoleta) foi apagada pelo script 04.
    if (porId && categoria.error && categoria.error.code === "42703") {
      return res.status(400).json({
        erro: "campos_invalidos",
        campos: ["categoria_codigo"],
        dica: 'categoria_id nao existe mais no banco. Envie categoria_codigo (ex.: "01").',
      });
    }

    if (conta.error || categoria.error) {
      return responderErroBanco(res, "POST /lancamentos: conta/categoria", conta.error || categoria.error);
    }

    const camposDoDono = [];
    if (!conta.data) camposDoDono.push("conta_id");
    if (!categoria.data) camposDoDono.push(porId ? "categoria_id" : "categoria_codigo");
    if (camposDoDono.length > 0) {
      return res
        .status(400)
        .json({ erro: "campos_invalidos", campos: camposDoDono });
    }

    if (categoria.data.tipo !== corpo.tipo) {
      return res.status(400).json({
        erro: "tipo_diferente_da_categoria",
        tipo_da_categoria: categoria.data.tipo,
      });
    }

    const { data: criado, error } = await supabase
      .from("lancamentos")
      .insert({
        user_id: usuarioId,
        conta_id: corpo.conta_id,
        categoria_codigo: categoria.data.codigo,
        tipo: corpo.tipo,
        valor: Math.round(valor * 100) / 100,
        data: corpo.data_lancamento,
        descricao: corpo.descricao.trim(),
      })
      .select("id")
      .single();

    if (error) {
      return responderErroBanco(res, "POST /lancamentos: insert", error);
    }

    res.status(201).json({ criado: true, lancamento_id: criado.id });
  } catch (falha) {
    return responderErroBanco(res, "POST /lancamentos: excecao", falha);
  }
});

// Mes no formato AAAA-MM, com mes de 01 a 12. Devolve o periodo [inicio, fim).
function periodoDoMes(mes) {
  if (typeof mes !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(mes)) return null;
  const [ano, numero] = mes.split("-").map(Number);
  const seguinte = numero === 12 ? `${ano + 1}-01` : `${ano}-${String(numero + 1).padStart(2, "0")}`;
  return { inicio: `${mes}-01`, fim: `${seguinte}-01` };
}

// Soma em centavos para nao acumular erro de ponto flutuante.
const emCentavos = (valor) => Math.round(Number(valor) * 100);

// O Supabase devolve no maximo 1000 linhas por pedido: busca em paginas.
const TAMANHO_PAGINA = 1000;

app.get("/transacoes", async (req, res) => {
  const usuarioId =
    typeof req.query.usuario_id === "string"
      ? req.query.usuario_id.replace(/[\u200B-\u200D\uFEFF]/g, "").trim().toLowerCase()
      : "";
  const periodo = periodoDoMes(req.query.mes);

  const campos = [];
  if (!UUID.test(usuarioId)) campos.push("usuario_id");
  if (!periodo) campos.push("mes");
  if (campos.length > 0) {
    return res.status(400).json({
      erro: "parametros_invalidos",
      campos,
      exemplo: "/transacoes?mes=2025-05&usuario_id=<uuid>",
    });
  }

  try {
    const lancamentos = [];
    for (let inicio = 0; ; inicio += TAMANHO_PAGINA) {
      const { data, error } = await supabase
        .from("lancamentos")
        .select("id, data, tipo, valor, descricao, conta_id, categoria_codigo, situacao")
        .eq("user_id", usuarioId)
        .gte("data", periodo.inicio)
        .lt("data", periodo.fim)
        .order("data", { ascending: true })
        .order("id", { ascending: true })
        .range(inicio, inicio + TAMANHO_PAGINA - 1);

      if (error) return responderErroBanco(res, "GET /transacoes", error);
      lancamentos.push(...data);
      if (data.length < TAMANHO_PAGINA) break;
    }

    // Como no app: so o confirmado conta no total; o previsto ainda nao aconteceu.
    const centavos = { entrada: 0, saida: 0 };
    const previstos = { entrada: 0, saida: 0 };
    for (const l of lancamentos) {
      const alvo = l.situacao === "previsto" ? previstos : centavos;
      alvo[l.tipo] += emCentavos(l.valor);
    }

    res.status(200).json({
      mes: req.query.mes,
      usuario_id: usuarioId,
      quantidade: lancamentos.length,
      totais: {
        entrada: centavos.entrada / 100,
        saida: centavos.saida / 100,
        saldo: (centavos.entrada - centavos.saida) / 100,
      },
      previstos: { entrada: previstos.entrada / 100, saida: previstos.saida / 100 },
      lancamentos: lancamentos.map((l) => ({ ...l, valor: Number(l.valor) })),
    });
  } catch (falha) {
    return responderErroBanco(res, "GET /transacoes: excecao", falha);
  }
});

// ---------------------------------------------------------------------------
// Webhook do Tally
// ---------------------------------------------------------------------------

// "Descrição" -> "descricao", "E-mail" -> "email", "Conta ID" -> "conta_id"
function normalizarNome(nome) {
  return String(nome)
    .normalize("NFD")
    .replace(/[\u0300-\u036F]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9_\s]/g, "")
    .trim()
    .replace(/\s+/g, "_");
}

// Campos de escolha do Tally (DROPDOWN, MULTIPLE_CHOICE...) mandam o id da
// opcao em value (["88997da0-..."]) e o texto em options ([{ id, text }]).
// Devolve o texto da opcao escolhida ("Saída"); outros campos, o value como veio.
function valorDoCampoTally(campo) {
  if (!Array.isArray(campo.options)) return campo.value;
  const ids = Array.isArray(campo.value) ? campo.value : [campo.value];
  const textos = ids
    .map((id) => campo.options.find((opcao) => opcao.id === id))
    .filter(Boolean)
    .map((opcao) => opcao.text);
  return textos.length === 1 ? textos[0] : textos.length > 1 ? textos : null;
}

// Aceita fields como objeto { email: "...", ... } ou como a lista que o Tally
// manda de verdade: [{ key, label, type, value, options? }, ...], usando o label.
function lerCamposTally(fields) {
  const campos = {};
  if (Array.isArray(fields)) {
    for (const campo of fields) {
      if (campo && (campo.label || campo.key)) {
        campos[normalizarNome(campo.label || campo.key)] = valorDoCampoTally(campo);
      }
    }
  } else if (fields && typeof fields === "object") {
    for (const [nome, valor] of Object.entries(fields)) {
      campos[normalizarNome(nome)] = valor;
    }
  }
  return campos;
}

// "05/05/2025" -> "2025-05-05". Tambem aceita "2025-05-05", que e o formato
// dos campos de data do Tally. Devolve null se a data nao existir.
function converterData(texto) {
  if (typeof texto !== "string") return null;
  const limpo = texto.trim();
  const br = limpo.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  const iso = br ? `${br[3]}-${br[2]}-${br[1]}` : limpo;
  return dataValida(iso) ? iso : null;
}

// Conta: numero inteiro (1 ou "1"). Categoria: codigo ("05"); um numero
// como 5 vira "05".
function converterConta(bruto) {
  const numero = typeof bruto === "string" && /^\d+$/.test(bruto.trim()) ? Number(bruto) : bruto;
  return Number.isInteger(numero) && numero > 0 ? numero : null;
}
function converterCategoria(bruto) {
  if (Number.isInteger(bruto) && bruto >= 0) return String(bruto).padStart(2, "0");
  return textoPreenchido(bruto) ? bruto.trim().padStart(2, "0") : null;
}

// "Saída", "saida", "SAIDA" -> "saida". Outro texto, ou opcao que nao esta
// em options, -> null. (A rota usa "saida" so quando o formulario nao tem
// o campo Tipo: o formulario original so tinha gastos.)
function converterTipo(bruto) {
  const tipo = typeof bruto === "string" ? normalizarNome(bruto) : null;
  return tipo === "entrada" || tipo === "saida" ? tipo : null;
}

// Data do envio no fuso de Brasilia: "2026-12-02T00:52:55Z" -> "2026-12-01"
// (em Brasilia ainda eram 21:52 do dia 1o).
function dataEmBrasilia(instante) {
  const momento = new Date(instante);
  if (typeof instante !== "string" || isNaN(momento)) return null;
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(momento);
}

// O Tally manda o e-mail; o lancamento precisa do UUID (auth.users).
// Com a chave service_role, a API consulta o cadastro do Supabase Auth.
async function buscarUsuarioPorEmail(email) {
  const procurado = email.trim().toLowerCase();
  for (let pagina = 1; ; pagina++) {
    const { data, error } = await supabase.auth.admin.listUsers({ page: pagina, perPage: 1000 });
    if (error) throw error;
    const achado = data.users.find((u) => (u.email || "").toLowerCase() === procurado);
    if (achado) return achado.id;
    if (data.users.length < 1000) return null;
  }
}

app.post("/webhooks/tally", async (req, res) => {
  const dados = (req.body && req.body.data) || {};
  const campos = lerCamposTally(dados.fields);

  const submissionId = textoPreenchido(dados.submissionId) ? dados.submissionId.trim() : null;
  // O e-mail do formulario e ignorado: o dono e sempre a pessoa de TALLY_EMAIL.
  const email = TALLY_EMAIL;
  const tipo = "tipo" in campos ? converterTipo(campos.tipo) : "saida";
  const valor = converterValor(campos.valor);
  const descricao = textoPreenchido(campos.descricao) ? campos.descricao.trim() : null;

  // Data: a do formulario, se houver; senao, o dia do envio em Brasilia.
  const temData = campos.data !== undefined && campos.data !== null && campos.data !== "";
  const data = temData ? converterData(campos.data) : dataEmBrasilia(dados.createdAt || (req.body || {}).createdAt);

  // Conta e categoria: as do formulario, se houver; senao, o padrao da pessoa.
  const contaBruta = campos.conta ?? campos.conta_id;
  const categoriaBruta = campos.categoria ?? campos.categoria_codigo;
  const contaInformada = contaBruta !== undefined && contaBruta !== null && contaBruta !== "";
  const categoriaInformada = categoriaBruta !== undefined && categoriaBruta !== null && categoriaBruta !== "";
  const contaId = contaInformada ? converterConta(contaBruta) : null;
  const categoriaCodigo = categoriaInformada ? converterCategoria(categoriaBruta) : null;

  const invalidos = [];
  if (!submissionId) invalidos.push("submissionId");
  if (!tipo) invalidos.push("tipo");
  if (!Number.isFinite(valor) || valor <= 0) invalidos.push("valor");
  if (!data) invalidos.push("data");
  if (!descricao) invalidos.push("descricao");
  if (contaInformada && !contaId) invalidos.push("conta");
  if (categoriaInformada && !categoriaCodigo) invalidos.push("categoria");
  if (invalidos.length > 0) {
    return res.status(400).json({ erro: "campos_invalidos", campos: invalidos });
  }

  try {
    const usuarioId = await buscarUsuarioPorEmail(email);
    if (!usuarioId) {
      // Configuracao errada do servidor, nao do envio: 500 para o Tally tentar de novo.
      console.error(`[POST /webhooks/tally] TALLY_EMAIL nao e de nenhum usuario: ${TALLY_EMAIL}`);
      return res.status(500).json({
        erro: "configuracao_invalida",
        mensagem: "O usuario configurado para receber os envios do Tally nao existe.",
      });
    }

    // Informadas: precisam ser da pessoa (como no POST /lancamentos).
    // Nao informadas: a primeira conta da pessoa (menor id) e a primeira
    // categoria dela do mesmo tipo (menor codigo).
    const buscaConta = supabase.from("contas").select("id").eq("user_id", usuarioId);
    const buscaCategoria = supabase.from("categorias").select("codigo, tipo").eq("user_id", usuarioId);
    const [conta, categoria] = await Promise.all([
      contaInformada
        ? buscaConta.eq("id", contaId).maybeSingle()
        : buscaConta.order("id", { ascending: true }).limit(1).maybeSingle(),
      categoriaInformada
        ? buscaCategoria.eq("codigo", categoriaCodigo).maybeSingle()
        : buscaCategoria.eq("tipo", tipo).order("codigo", { ascending: true }).limit(1).maybeSingle(),
    ]);
    if (conta.error || categoria.error) {
      return responderErroBanco(res, "POST /webhooks/tally: conta/categoria", conta.error || categoria.error);
    }
    if (!contaInformada && !conta.data) {
      return res.status(400).json({ erro: "pessoa_sem_conta" });
    }
    if (!categoriaInformada && !categoria.data) {
      return res.status(400).json({ erro: "pessoa_sem_categoria_do_tipo", tipo });
    }
    const daPessoa = [];
    if (!conta.data) daPessoa.push("conta");
    if (!categoria.data) daPessoa.push("categoria");
    if (daPessoa.length > 0) {
      return res.status(400).json({ erro: "campos_invalidos", campos: daPessoa });
    }
    if (categoria.data.tipo !== tipo) {
      return res.status(400).json({ erro: "tipo_diferente_da_categoria", tipo_da_categoria: categoria.data.tipo });
    }

    // Um comando so: insert ... on conflict (submissao_tally) do nothing.
    // Se o submissionId ja existe, o banco nao insere e nao devolve linha.
    // Nada de select antes: dois reenvios ao mesmo tempo nao viram dois lancamentos.
    const { data: inseridos, error } = await supabase
      .from("lancamentos")
      .upsert(
        {
          user_id: usuarioId,
          conta_id: conta.data.id,
          categoria_codigo: categoria.data.codigo,
          tipo,
          valor: Math.round(valor * 100) / 100,
          data,
          descricao,
          submissao_tally: submissionId,
        },
        { onConflict: "submissao_tally", ignoreDuplicates: true }
      )
      .select("id");

    if (error) return responderErroBanco(res, "POST /webhooks/tally: upsert", error);

    if (inseridos.length === 0) {
      return res.status(201).json({ duplicado: true });
    }
    res.status(201).json({ duplicado: false, lancamento_id: inseridos[0].id });
  } catch (falha) {
    return responderErroBanco(res, "POST /webhooks/tally: excecao", falha);
  }
});

// JSON malformado no corpo: responde em JSON em vez da pagina HTML padrao
app.use((err, req, res, next) => {
  if (err.type === "entity.parse.failed") {
    return res.status(400).json({ erro: "json_invalido" });
  }
  res.status(500).json({ erro: "erro_interno" });
});

app.listen(PORT, () => {
  console.log(`financas-familia ouvindo na porta ${PORT}`);
});
