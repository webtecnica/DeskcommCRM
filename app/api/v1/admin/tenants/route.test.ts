/**
 * GET /api/v1/admin/tenants — a busca por nome, slug ou CNPJ (issue #6521).
 *
 * `organizations.slug` é `citext` (supabase/baseline.sql:1760), então o filtro
 * não precisa de cast. O PostgREST recusa `slug::text.ilike` dentro do `.or()`
 * com `PGRST100: failed to parse logic tree`, e a rota transformava esse erro
 * em 500 — a lista sumia com "Erro ao carregar tenants.".
 *
 * O dublê reproduz essa recusa: expressão de `.or()` com cast (`::`) devolve o
 * MESMO erro do PostgREST em vez de aplicar o filtro. Assim o teste falha no
 * head bugado (500) e só fica verde quando a busca combina os três campos numa
 * expressão que o PostgREST aceita.
 */
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { audit } from "@/lib/audit";
import { requirePlatformAdmin } from "@/lib/auth/requirePlatformAdmin";
import { createAdminClient } from "@/lib/supabase/admin";

import { GET } from "./route";

vi.mock("@/lib/auth/requirePlatformAdmin", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/requirePlatformAdmin")>()),
  requirePlatformAdmin: vi.fn(),
}));
vi.mock("@/lib/audit", () => ({ audit: vi.fn(async () => undefined) }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: vi.fn() }));

const USER = "11111111-1111-4111-8111-111111111111";
const URL_BASE = "http://localhost/api/v1/admin/tenants";

type Linha = Record<string, unknown>;
type Predicado = (linha: Linha) => boolean;

/** Separa os termos de um `.or()` do PostgREST respeitando os parênteses. */
function termos(expressao: string): string[] {
  const partes: string[] = [];
  let atual = "";
  let profundidade = 0;
  for (const caractere of expressao) {
    if (caractere === "(") profundidade += 1;
    if (caractere === ")") profundidade -= 1;
    if (caractere === "," && profundidade === 0) {
      partes.push(atual);
      atual = "";
      continue;
    }
    atual += caractere;
  }
  if (atual !== "") partes.push(atual);
  return partes;
}

/** O PostgREST não resolve cast (`coluna::tipo`) dentro da árvore lógica do `or`. */
function temCastNaArvore(expressao: string): boolean {
  return termos(expressao).some((termo) => {
    const coluna = termo.slice(0, termo.indexOf("."));
    return coluna.includes("::");
  });
}

/** Um termo `coluna.operador.valor`: o valor pode conter pontos (ISO). */
function casoumTermo(termo: string, linha: Linha): boolean {
  const primeiroPonto = termo.indexOf(".");
  const coluna = termo.slice(0, primeiroPonto);
  const resto = termo.slice(primeiroPonto + 1);
  const segundoPonto = resto.indexOf(".");
  const operador = resto.slice(0, segundoPonto);
  const valor = resto.slice(segundoPonto + 1);
  const atual = linha[coluna];
  switch (operador) {
    case "eq":
      return atual === valor;
    case "lt":
      return String(atual ?? "") < valor;
    case "ilike": {
      const alvo = valor.replace(/^%|%$/g, "").toLowerCase();
      return String(atual ?? "").toLowerCase().includes(alvo);
    }
    default:
      return false;
  }
}

function casaNoOu(expressao: string, linha: Linha): boolean {
  return termos(expressao).some((termo) => {
    if (termo.startsWith("and(") && termo.endsWith(")")) {
      return termos(termo.slice(4, -1)).every((interno) => casoumTermo(interno, linha));
    }
    return casoumTermo(termo, linha);
  });
}

/**
 * Dublê do client de service role: aplica filtros, ordenação, contagem e faixa
 * como o PostgREST. `.or()` com cast devolve `PGRST100` — a falha real do head.
 */
function dubleAdmin(linhas: Linha[]) {
  function consulta() {
    const predicados: Predicado[] = [];
    const ordens: { coluna: string; ascendente: boolean }[] = [];
    let head = false;
    let faixa: [number, number] | null = null;
    let erro: { code: string; message: string } | null = null;

    const api: Record<string, unknown> = {
      select: (_colunas: string, opcoes?: { head?: boolean }) => {
        head = !!opcoes?.head;
        return api;
      },
      eq: (coluna: string, valor: unknown) => {
        predicados.push((l) => l[coluna] === valor);
        return api;
      },
      is: (coluna: string, valor: unknown) => {
        predicados.push((l) => (l[coluna] ?? null) === valor);
        return api;
      },
      or: (expressao: string) => {
        if (temCastNaArvore(expressao)) {
          erro = { code: "PGRST100", message: "failed to parse logic tree" };
          return api;
        }
        predicados.push((l) => casaNoOu(expressao, l));
        return api;
      },
      order: (coluna: string, opcoes?: { ascending?: boolean }) => {
        ordens.push({ coluna, ascendente: opcoes?.ascending !== false });
        return api;
      },
      range: (de: number, ate: number) => {
        faixa = [de, ate];
        return api;
      },
      limit: (n: number) => {
        faixa = [0, n - 1];
        return api;
      },
      then: (resolver: (r: unknown) => unknown) => {
        if (erro) {
          return Promise.resolve({ data: null, count: null, error: erro }).then(resolver);
        }
        const filtradas = linhas.filter((l) => predicados.every((p) => p(l)));
        const ordenadas = [...filtradas].sort((a, b) => {
          for (const { coluna, ascendente } of ordens) {
            const esquerda = String(a[coluna] ?? "");
            const direita = String(b[coluna] ?? "");
            if (esquerda === direita) continue;
            const cmp = esquerda < direita ? -1 : 1;
            return ascendente ? cmp : -cmp;
          }
          return 0;
        });
        const recorte = faixa ? ordenadas.slice(faixa[0], faixa[1] + 1) : ordenadas;
        return Promise.resolve({
          data: head ? null : recorte,
          count: filtradas.length,
          error: null,
        }).then(resolver);
      },
    };
    return api;
  }
  return { from: () => consulta() };
}

function tenant(indice: number, extra: Linha = {}): Linha {
  const n = String(indice).padStart(12, "0");
  return {
    id: `00000000-0000-4000-8000-${n}`,
    slug: `tenant-${indice}`,
    display_name: `Loja ${indice}`,
    legal_name: `Comercio ${indice} Ltda`,
    cnpj: `11.222.333/0001-${String(indice).padStart(2, "0")}`,
    status: "active",
    onboarded_at: "2026-01-05T00:00:00.000Z",
    suspended_at: null,
    created_at: new Date(Date.UTC(2026, 0, 1) + indice * 1000).toISOString(),
    user_count: [{ count: 3 }],
    conversations_count: [{ count: 7 }],
    ...extra,
  };
}

function montar(linhas: Linha[]): void {
  vi.mocked(createAdminClient).mockReturnValue(dubleAdmin(linhas) as never);
}

beforeEach(() => {
  vi.mocked(requirePlatformAdmin).mockReset();
  vi.mocked(requirePlatformAdmin).mockResolvedValue({ user: { id: USER } } as never);
  vi.mocked(audit).mockClear();
  vi.mocked(createAdminClient).mockReset();
});

describe("GET /api/v1/admin/tenants — busca por nome, slug ou CNPJ", () => {
  it("⭐ q=pc na página 1 devolve 200 com as três formas de casamento e total coerente", async () => {
    const porNome = tenant(1, { display_name: "PC Org 3", slug: "org-alpha" });
    const porSlug = tenant(2, { display_name: "Beta Ltda", slug: "pc-beta" });
    const porCnpj = tenant(3, {
      display_name: "Gamma Ltda",
      slug: "gamma",
      cnpj: "12.345.678/0001-PC",
    });
    const fora = tenant(4, { display_name: "Delta Ltda", slug: "delta" });
    montar([porNome, porSlug, porCnpj, fora]);

    const res = await GET(
      new NextRequest(
        `${URL_BASE}?q=pc&page=1&limit=20&order_by=display_name&order_dir=desc`,
      ),
    );

    expect(res.status).toBe(200);
    const corpo = (await res.json()) as {
      data: { id: string; display_name: string }[];
      meta: { total: number; page: number; page_size: number; total_pages: number; has_more: boolean };
    };
    // Ordenação pedida: display_name desc. "pc" casa por nome, por slug e por CNPJ.
    expect(corpo.data.map((t) => t.id)).toEqual([porNome.id, porCnpj.id, porSlug.id]);
    expect(corpo.meta).toMatchObject({
      total: 3,
      page: 1,
      page_size: 20,
      total_pages: 1,
      has_more: false,
    });
  });

  it("termo sem casamento devolve 200 com lista vazia e total 0 (não 500)", async () => {
    montar([tenant(1)]);
    const res = await GET(new NextRequest(`${URL_BASE}?q=nao-existe&page=1&limit=20`));

    expect(res.status).toBe(200);
    const corpo = (await res.json()) as { data: unknown[]; meta: { total: number } };
    expect(corpo.data).toEqual([]);
    expect(corpo.meta.total).toBe(0);
  });
});
