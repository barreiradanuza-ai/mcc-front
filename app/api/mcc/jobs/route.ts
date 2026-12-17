
import { NextResponse } from "next/server";
import * as XLSX from "xlsx";
import { prisma } from "@/lib/db";
import { normalizeCpf, normalizeCep } from "@/lib/mcc/admin";
import { buildCoverageString, resolveClaroPromoCeps } from "@/lib/mcc/coverage";
import { normalizePhone, checkWhatsAppBulk } from "@/lib/mcc/validators/whatsappChecker";
import { createJob, updateJob } from "@/lib/mcc/jobStore";
import { COLUNA_ENVIADO, consultarEnviados, fmtDataBR } from "@/lib/mcc/disparos";
import { envioAutomatico } from "@/lib/mcc/disparosAuto";
import { salvarBase } from "@/lib/mcc/disparosPlanilha";
import { ensureMccSession } from "@/lib/mcc/authz";
import { randomUUID } from "crypto";

export const runtime = "nodejs";
export const maxDuration = 30; // Only for receiving the file, not processing

// "CPF" ou, em planilhas adequadas sem CPF original, "CPF Criado".
function findCpfHeader(headers: string[]): string | undefined {
  return (
    headers.find((h) => h.toLowerCase().trim() === "cpf") ??
    headers.find((h) => h.toLowerCase().trim() === "cpf criado")
  );
}

// Data (dd/mm/aaaa, horário de Brasília) em que o CPF entrou na base.
function fmtDataBrasilia(d: Date): string {
  return d.toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" });
}

const COLUNA_CPF_DUPLICADO = "CPF DUPLICADO";

async function runProcessingJob(jobId: string, rows: Record<string, unknown>[], headers: string[], filename: string) {
  const t0 = performance.now();
  const cepCol = headers.find((h) => h.toLowerCase().trim() === "cep")!;
  const cpfCol = findCpfHeader(headers)!;
  const contatoCol = headers.find((h) => h.toLowerCase().trim() === "contato"); // Optional

  try {
    updateJob(jobId, { status: "processing", progressMsg: "Verificando CPFs duplicados..." });

    const normalizedCpfs = rows.map((r) => normalizeCpf(r[cpfCol]));
    const validCpfs = [...new Set(normalizedCpfs.filter((c): c is string => c !== null))];

    // CPFs duplicados NÃO são removidos: a linha segue normalmente e ganha a
    // coluna "CPF DUPLICADO" com a data em que o CPF apareceu antes (na base
    // de processamentos anteriores ou, se repetido na própria planilha, "Nesta planilha").
    const existingCpfDate = new Map<string, Date>();
    const chunkSizeLookup = 5000;
    for (let i = 0; i < validCpfs.length; i += chunkSizeLookup) {
      const existing = await prisma.cpfCobertura.findMany({
        where: { cpf: { in: validCpfs.slice(i, i + chunkSizeLookup) } },
        select: { cpf: true, createdAt: true },
      });
      for (const r of existing) existingCpfDate.set(r.cpf, r.createdAt);
    }

    const cpfDuplicado: string[] = new Array(rows.length).fill("");
    const seenInSheet = new Set<string>();
    let skippedCpfs = 0; // agora: quantidade de linhas com CPF duplicado (mantidas)
    for (let i = 0; i < rows.length; i++) {
      const cpf = normalizedCpfs[i];
      if (!cpf) continue;
      const prev = existingCpfDate.get(cpf);
      if (prev) {
        cpfDuplicado[i] = fmtDataBrasilia(prev);
        skippedCpfs++;
      } else if (seenInSheet.has(cpf)) {
        cpfDuplicado[i] = "Nesta planilha";
        skippedCpfs++;
      }
      seenInSheet.add(cpf);
    }

    const filteredIndices: number[] = rows.map((_, i) => i);

    updateJob(jobId, { progressMsg: `${skippedCpfs} CPFs duplicados marcados. ${filteredIndices.length} linhas para processar.` });

    // --- Phone / WhatsApp validation ---------------------------------------
    // Only runs when the sheet actually has a CONTATO column; sheets without
    // it skip straight to coverage (same as before this step existed).
    const normalizedPhones = filteredIndices.map((i) => (contatoCol ? normalizePhone(rows[i][contatoCol]) : null));

    let incorrectNumber = 0;
    let withoutWhatsApp = 0;
    let whatsappValidIndices: number[];
    let whatsappSkippedReason: string | null = null;

    if (contatoCol) {
      const phoneValidLocalIdx: number[] = [];
      for (let li = 0; li < filteredIndices.length; li++) {
        if (normalizedPhones[li] === null) {
          incorrectNumber++;
        } else {
          phoneValidLocalIdx.push(li);
        }
      }

      const uniquePhones = [...new Set(phoneValidLocalIdx.map((li) => normalizedPhones[li] as string))];

      updateJob(jobId, {
        progressMsg: `Verificando ${uniquePhones.length} números no WhatsApp...`,
        progressChecked: 0,
        progressTotal: uniquePhones.length,
      });

      // A validação de WhatsApp NÃO condiciona a análise de viabilidade: se o
      // validador falhar (sem crédito na CheckNumber.ai, chave ausente, lote
      // abaixo do mínimo, timeout...), a etapa é pulada e todos os números
      // com formato válido seguem para a verificação de cobertura.
      let whatsappSet: Set<string> | null = null;
      try {
        const result = await checkWhatsAppBulk(uniquePhones, (checked, total) => {
          updateJob(jobId, {
            progressMsg: `WhatsApp: ${checked}/${total} números verificados`,
            progressChecked: checked,
            progressTotal: total,
          });
        });
        whatsappSet = result.existsSet;
      } catch (e) {
        whatsappSkippedReason = e instanceof Error ? e.message : String(e);
        console.warn(`[job:${jobId}] validação de WhatsApp pulada — ${whatsappSkippedReason}`);
        updateJob(jobId, { progressMsg: "Validação de WhatsApp indisponível — seguindo para a análise de viabilidade..." });
      }

      if (whatsappSet) {
        const whatsappValidLocalIdx = phoneValidLocalIdx.filter((li) => whatsappSet!.has(normalizedPhones[li] as string));
        withoutWhatsApp = phoneValidLocalIdx.length - whatsappValidLocalIdx.length;
        whatsappValidIndices = whatsappValidLocalIdx.map((li) => filteredIndices[li]);
      } else {
        whatsappValidIndices = phoneValidLocalIdx.map((li) => filteredIndices[li]);
      }
    } else {
      whatsappValidIndices = filteredIndices;
    }

    updateJob(jobId, { progressMsg: "Verificando cobertura por CEP...", progressChecked: 0, progressTotal: 0 });

    const allFilteredCeps = filteredIndices.map((i) => normalizeCep(rows[i][cepCol]));
    const validCeps = [...new Set(allFilteredCeps.filter((c): c is string => c !== null))];

    const [claroResults, timResults, nioResults] = await Promise.all([
      validCeps.length > 0 ? prisma.cepClaro.findMany({ where: { cep: { in: validCeps } }, select: { cep: true } }) : [],
      validCeps.length > 0 ? prisma.cepTim.findMany({ where: { cep: { in: validCeps } }, select: { cep: true } }) : [],
      validCeps.length > 0 ? prisma.cepNio.findMany({ where: { cep: { in: validCeps } }, select: { cep: true } }) : [],
    ]);

    const claroSet = new Set(claroResults.map((r: { cep: string }) => r.cep.trim()));
    const timSet = new Set(timResults.map((r: { cep: string }) => r.cep.trim()));
    const nioSet = new Set(nioResults.map((r: { cep: string }) => r.cep.trim()));

    // Claro Promo = CEP na base Nio + cidade na lista Cidades Promo Claro.
    // A base Claro não entra nessa regra.
    const nioCeps = validCeps.filter((c) => nioSet.has(c));
    const claroPromoCeps = await resolveClaroPromoCeps(nioCeps, async (cities) => {
      const promoResults = await prisma.cidadePromoClaro.findMany({
        where: { cidade: { in: cities } },
        select: { cidade: true },
      });
      return new Set(promoResults.map((r: { cidade: string }) => r.cidade));
    });

    function getCoverage(localIdx: number): string {
      const cep = allFilteredCeps[localIdx];
      if (!cep) return "CEP inválido";
      const hasClaro = claroSet.has(cep);
      const hasTim = timSet.has(cep);
      const hasNio = nioSet.has(cep);
      const claroPromo = claroPromoCeps.has(cep);
      return buildCoverageString(hasClaro, claroPromo, hasTim, hasNio);
    }

    updateJob(jobId, { progressMsg: "Montando planilha de saída..." });

    // Saída já no formato de trabalho: CONTATO +55DDDNUMERO e CEP com 8 dígitos.
    function formatOutputRow(row: Record<string, unknown>, localIdx: number): Record<string, unknown> {
      const out = { ...row };
      const cep = allFilteredCeps[localIdx];
      if (cep) out[cepCol] = cep;
      if (contatoCol) {
        const phone = normalizedPhones[localIdx];
        if (phone) out[contatoCol] = `+${phone}`;
      }
      return out;
    }

    // Colunas individuais por operadora: "Sim" quando a operadora aparece
    // na string de cobertura (ex.: "Claro Promo e Tim e Nio"). "Claro Promo"
    // marca apenas a própria coluna, não a coluna "Claro".
    const OPERATOR_COLUMNS = ["Claro", "Nio", "Tim", "Claro Promo"] as const;
    function coverageFlags(coverage: string): Record<string, string> {
      const parts = new Set(
        coverage
          .split(/\s+e\s+/i)
          .map((p) => p.trim())
          .filter(Boolean),
      );
      const flags: Record<string, string> = {};
      for (const op of OPERATOR_COLUMNS) flags[op] = parts.has(op) ? "Sim" : "";
      return flags;
    }

    const approvedRowIndicesSet = new Set(whatsappValidIndices);
    const cpfsToSave: { cpf: string; cep: string | null; contato: string | null; cobertura: string; motivoRecusa: string | null }[] = [];

    let withCoverage = 0;
    let withoutCoverage = 0;
    let invalid = 0;
    const outputRows: Record<string, unknown>[] = [];

    for (let li = 0; li < filteredIndices.length; li++) {
      const origIdx = filteredIndices[li];
      const cpf = normalizedCpfs[origIdx];
      const rawContato = contatoCol ? String(rows[origIdx][contatoCol] ?? "").replace(/\D/g, "") || null : null;
      // cpfs_cobertura.contato is VARCHAR(13). Invalid spreadsheet values can
      // contain extensions, duplicated country codes, or other extra digits;
      // do not send an oversized value to Prisma/Postgres.
      const contatoForDb = rawContato && rawContato.length <= 13 ? rawContato : null;
      const cep = allFilteredCeps[li];
      const coverage = getCoverage(li);

      if (contatoCol && normalizedPhones[li] === null) {
        if (cpf) cpfsToSave.push({ cpf, cep, contato: contatoForDb, cobertura: coverage, motivoRecusa: "Número incorreto" });
        continue;
      }

      if (!approvedRowIndicesSet.has(origIdx)) {
        if (cpf) cpfsToSave.push({ cpf, cep, contato: contatoForDb, cobertura: coverage, motivoRecusa: "Sem WhatsApp" });
        continue;
      }

      // Extrai tudo: só saem da planilha os números de WhatsApp inválidos (acima).
      const outRow = { ...formatOutputRow(rows[origIdx], li), Cobertura: coverage, ...coverageFlags(coverage), [COLUNA_CPF_DUPLICADO]: cpfDuplicado[origIdx] };

      if (coverage === "CEP inválido") {
        invalid++;
        outputRows.push(outRow);
        continue;
      }

      if (coverage === "Sem cobertura") {
        withoutCoverage++;
        outputRows.push(outRow);
        if (cpf) cpfsToSave.push({ cpf, cep, contato: contatoForDb, cobertura: coverage, motivoRecusa: "Sem cobertura" });
        continue;
      }

      withCoverage++;
      outputRows.push(outRow);
      if (cpf) cpfsToSave.push({ cpf, cep, contato: contatoForDb, cobertura: coverage, motivoRecusa: null });
    }

    updateJob(jobId, { progressMsg: "Salvando registros no banco..." });

    let newCpfsSaved = 0;
    if (cpfsToSave.length > 0) {
      const uniqueMap = new Map<string, { cep: string | null; contato: string | null; cobertura: string; motivoRecusa: string | null }>();
      for (const entry of cpfsToSave) {
        if (!uniqueMap.has(entry.cpf)) {
          uniqueMap.set(entry.cpf, { cep: entry.cep, contato: entry.contato, cobertura: entry.cobertura, motivoRecusa: entry.motivoRecusa });
        }
      }
      const data = [...uniqueMap.entries()].map(([cpf, v]) => ({ cpf, cep: v.cep, contato: v.contato, cobertura: v.cobertura, motivoRecusa: v.motivoRecusa }));
      const chunkSize = 1000;
      for (let i = 0; i < data.length; i += chunkSize) {
        const chunk = data.slice(i, i + chunkSize);
        const result = await prisma.cpfCobertura.createMany({ data: chunk, skipDuplicates: true });
        newCpfsSaved += result.count;
      }
    }

    // Marca quem já foi enviado ao DataCrazy (controle de duplicidade entre importações).
    try {
      const enviados = await consultarEnviados(outputRows, contatoCol, cpfCol);
      outputRows.forEach((r, i) => { r[COLUNA_ENVIADO] = enviados[i] ? `Sim (${fmtDataBR(enviados[i]!)})` : ""; });
    } catch (e) {
      console.warn(`[job:${jobId}] consulta de enviados ao DataCrazy falhou:`, e instanceof Error ? e.message : e);
    }

    const newSheet = XLSX.utils.json_to_sheet(outputRows);
    const newWorkbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(newWorkbook, newSheet, "Sheet1");
    const outBuffer: Buffer = XLSX.write(newWorkbook, { type: "buffer", bookType: "xlsx" });

    const safeName = filename.replace(/\.[^.]+$/, "");
    const resultFilename = `${safeName}_cobertura.xlsx`;
    const elapsedMs = Math.round(performance.now() - t0);


    // Guarda a planilha processada como base em Disparos (para segmentar em várias tags).
    let baseId: number | null = null;
    try {
      if (outputRows.length > 0) baseId = await salvarBase({ arquivo: resultFilename, headers: Object.keys(outputRows[0]), rows: outputRows }, "processamento");
    } catch (e) {
      console.warn(`[job:${jobId}] não guardou a base em Disparos:`, e instanceof Error ? e.message : e);
    }

    // Envio automático ao DataCrazy (se configurado em Disparos).
    let envioAuto: { envioId: number | null; motivo: string | null; tagNome: string | null; selecionadas: number } | undefined;
    try {
      // A planilha agora traz também "Sem cobertura"; o envio automático continua
      // só com as linhas que já iam antes (com cobertura ou CEP inválido).
      const rowsParaEnvio = outputRows.filter((r) => r.Cobertura !== "Sem cobertura");
      const auto = await envioAutomatico(Object.keys(outputRows[0] ?? {}), rowsParaEnvio, resultFilename);
      envioAuto = { envioId: auto.envioId, motivo: auto.motivo ?? null, tagNome: auto.tagNome ?? null, selecionadas: auto.selecionadas ?? 0 };
      if (auto.envioId) console.log(`[job:${jobId}] envio automático #${auto.envioId} iniciado (${auto.selecionadas} leads, tag ${auto.tagNome}).`);
    } catch (e) {
      console.warn(`[job:${jobId}] envio automático falhou:`, e instanceof Error ? e.message : e);
      envioAuto = { envioId: null, motivo: e instanceof Error ? e.message : "Falha no envio automático", tagNome: null, selecionadas: 0 };
    }

    updateJob(jobId, {
      status: "done",
      progressMsg: "Processamento concluído!",
      envioAuto,
      baseId,
      resultBase64: outBuffer.toString("base64"),
      resultFilename,
      resultStats: {
        total: rows.length,
        withCoverage,
        withoutCoverage,
        incorrectNumber,
        withoutWhatsApp,
        invalid,
        skippedCpfs,
        newCpfsSaved,
        elapsedMs,
        // Saldo é consultado ao vivo em /api/mcc/admin/checknumber/balance, não por job
        // (a API de tasks não retorna saldo restante por chamada).
        creditsRemaining: null,
        whatsappSkippedReason,
      },
    });

    console.log(`[job:${jobId}] Concluído em ${elapsedMs}ms. ${withCoverage} com cobertura, ${withoutCoverage} sem cobertura.`);

  } catch (err) {
    console.error(`[job:${jobId}] Erro:`, err);
    const message = err instanceof Error ? err.message : "Erro interno ao processar planilha";
    updateJob(jobId, { status: "error", errorMessage: message, progressMsg: "Erro no processamento" });
  }
}

export async function POST(req: Request) {
  const { error } = await ensureMccSession();
  if (error) return error;

  let formData: FormData;
  try {
    formData = await req.formData();
  } catch {
    return NextResponse.json({ error: "Requisição inválida" }, { status: 400 });
  }

  const file = formData.get("file") as File | null;
  if (!file) return NextResponse.json({ error: "Nenhum arquivo enviado" }, { status: 400 });

  const buffer = Buffer.from(await file.arrayBuffer());
  const workbook = XLSX.read(buffer, { type: "buffer" });
  const sheetName = workbook.SheetNames[0];
  if (!sheetName) return NextResponse.json({ error: "Planilha vazia" }, { status: 400 });

  const sheet = workbook.Sheets[sheetName];
  const rows: Record<string, unknown>[] = XLSX.utils.sheet_to_json(sheet, { defval: "" });
  if (rows.length === 0) return NextResponse.json({ error: "Planilha sem dados" }, { status: 400 });

  const headers = Object.keys(rows[0]);
  if (!headers.find((h) => h.toLowerCase().trim() === "cep")) {
    return NextResponse.json({ error: 'Coluna "CEP" não encontrada na planilha' }, { status: 400 });
  }
  if (!findCpfHeader(headers)) {
    return NextResponse.json({ error: 'Coluna "CPF" não encontrada na planilha' }, { status: 400 });
  }
  // CONTATO é opcional: se ausente, a etapa de validação de WhatsApp é pulada.

  const jobId = randomUUID();
  createJob(jobId);

  // Start processing in background (non-blocking)
  setImmediate(() => {
    runProcessingJob(jobId, rows, headers, file.name).catch((err) => {
      console.error(`[job:${jobId}] Unhandled error:`, err);
      updateJob(jobId, { status: "error", errorMessage: "Erro interno inesperado" });
    });
  });

  return NextResponse.json({ jobId }, { status: 202 });
}
