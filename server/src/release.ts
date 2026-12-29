import { DurableObject } from "cloudflare:workers";
import { json, sameSecret, sha256, type Env } from "./index";

interface Meta {
  id: string;
  version: string;
  size: number;
  parts: number;
}

/** Um valor no Durable Object aceita até 2 MB; o app tem uns 30, então vai em partes. */
const MAX_PART = 1_900_000;
const MAX_PARTS = 60;
const TICKET_MS = 30 * 60_000;
const MIN_PASSWORD = 8;
/** Tentativas de senha erradas a cada 10 minutos: por endereço e no total. */
const WINDOW_MS = 10 * 60_000;
const MAX_WRONG = 8;
const MAX_WRONG_ALL = 200;

const hex = (raw: Uint8Array) => [...raw].map((b) => b.toString(16).padStart(2, "0")).join("");

/** Guarda o APK, que não pode ir para o repositório, e o entrega a quem tem a senha. */
export class Release extends DurableObject<Env> {
  private wrong = new Map<string, number>();
  private since = 0;

  private get password() {
    const p = this.env.DOWNLOAD_PASSWORD?.trim() ?? "";
    return p.length >= MIN_PASSWORD ? p : "";
  }

  /** Vale por meia hora e deixa de valer se a senha mudar. */
  private async ticket(until: number): Promise<string> {
    const key = await crypto.subtle.importKey(
      "raw", await sha256(`baixar:${this.password}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
    );
    return `${until}.${hex(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(String(until)))))}`;
  }

  private async publisher(req: Request): Promise<boolean> {
    const given = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
    return !!given && !!this.env.RELEASE_HASH && sameSecret(hex(await sha256(given)), this.env.RELEASE_HASH);
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const meta = await this.ctx.storage.get<Meta>("meta");
    switch (`${req.method} ${url.pathname}`) {
      case "GET /api/app":
        return json({ ready: !!meta && !!this.password, version: meta?.version, size: meta?.size });
      case "POST /api/app/unlock":
        return this.unlock(req, meta);
      case "GET /api/app/on-line-camera.apk": {
        const given = url.searchParams.get("k") ?? "";
        const until = Number(given.split(".")[0]);
        const valid = !!this.password && until > Date.now() && (await sameSecret(given, await this.ticket(until)));
        if (!valid && !(await this.publisher(req))) return new Response("Este download expirou. Volte à página e digite a senha de novo.", { status: 403 });
        return meta ? this.file(meta) : json({ error: "Não encontrado" }, 404);
      }
      case "PUT /api/app/part":
      case "POST /api/app/publish":
        if (!(await this.publisher(req))) return json({ error: "Não autorizado" }, 401);
        return req.method === "PUT" ? this.part(req, url) : this.publish(await req.json(), meta);
    }
    return json({ error: "Não encontrado" }, 404);
  }

  private async unlock(req: Request, meta?: Meta): Promise<Response> {
    if (!meta || !this.password) return json({ error: "O download ainda não foi liberado." }, 503);
    if (Date.now() - this.since > WINDOW_MS) {
      this.since = Date.now();
      this.wrong.clear();
    }
    const who = req.headers.get("CF-Connecting-IP") ?? "";
    const all = [...this.wrong.values()].reduce((a, b) => a + b, 0);
    if ((this.wrong.get(who) ?? 0) >= MAX_WRONG || all >= MAX_WRONG_ALL) {
      return json({ error: "Muitas tentativas. Espere 10 minutos." }, 429);
    }
    const body = (await req.json().catch(() => null)) as { password?: unknown } | null;
    const given = typeof body?.password === "string" ? body.password.trim() : "";
    // Conta antes de conferir: pedidos simultâneos não escapam do limite.
    this.wrong.set(who, (this.wrong.get(who) ?? 0) + 1);
    if (!(await sameSecret(given, this.password))) return json({ error: "Senha incorreta" }, 401);
    this.wrong.delete(who);
    return json({ url: `/api/app/on-line-camera.apk?k=${await this.ticket(Date.now() + TICKET_MS)}` });
  }

  private file(meta: Meta): Response {
    let n = 0;
    const body = new ReadableStream<Uint8Array>({
      pull: async (out) => {
        if (n >= meta.parts) return out.close();
        const part = await this.ctx.storage.get<Uint8Array>(`p:${meta.id}:${n++}`);
        if (part) out.enqueue(part);
        else out.error(new Error("Parte ausente"));
      },
    });
    return new Response(body.pipeThrough(new FixedLengthStream(meta.size)), {
      headers: {
        "Content-Type": "application/vnd.android.package-archive",
        "Content-Disposition": `attachment; filename="on-line-camera-${meta.version}.apk"`,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  private async part(req: Request, url: URL): Promise<Response> {
    const id = url.searchParams.get("id") ?? "";
    const n = Number(url.searchParams.get("n"));
    const data = new Uint8Array(await req.arrayBuffer());
    if (!/^[\w-]{8,40}$/.test(id) || !Number.isInteger(n) || n < 0 || n >= MAX_PARTS || !data.length || data.length > MAX_PART) {
      return json({ error: "Parte inválida" }, 400);
    }
    await this.ctx.storage.put(`p:${id}:${n}`, data);
    return json({ ok: true });
  }

  /** Só troca a versão oferecida depois que todas as partes novas chegaram. */
  private async publish(next: Meta, old?: Meta): Promise<Response> {
    let size = 0;
    for (let n = 0; n < next.parts; n++) size += (await this.ctx.storage.get<Uint8Array>(`p:${next.id}:${n}`))?.length ?? NaN;
    if (size !== next.size || !/^[\w.]{1,20}$/.test(next.version)) return json({ error: "Arquivo incompleto" }, 400);
    await this.ctx.storage.put("meta", { id: next.id, version: next.version, size, parts: next.parts } satisfies Meta);
    if (old && old.id !== next.id) for (let n = 0; n < old.parts; n++) await this.ctx.storage.delete(`p:${old.id}:${n}`);
    return json({ ok: true });
  }
}
