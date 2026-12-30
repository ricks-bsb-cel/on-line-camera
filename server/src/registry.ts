import { DurableObject } from "cloudflare:workers";
import { Gate } from "./gate";
import { json, roomFor, type Env } from "./index";

interface Device {
  id: string;
  name: string;
  at: number;
}

/** Teto de celulares cadastrados: todos dividem a franquia da mesma conta do Cloudflare. */
const MAX_DEVICES = 50;
const SESSION_MS = 12 * 3600_000;

/** Lista dos celulares que instalaram o app e a administração deles. */
export class Registry extends DurableObject<Env> {
  private gate = new Gate("admin", this.env.ADMIN_PASSWORD);

  private get max() {
    return Number(this.env.MAX_DEVICES) || MAX_DEVICES;
  }

  private async devices(): Promise<Device[]> {
    return [...(await this.ctx.storage.list<Device>({ prefix: "d:" })).values()];
  }

  /** Cadastra ou renomeia; devolve o motivo quando não aceita. */
  async add(id: string, name: string): Promise<string | null> {
    const old = await this.ctx.storage.get<Device>(`d:${id}`);
    if (!old) {
      if (await this.ctx.storage.get("paused")) return "Novos cadastros estão pausados. Fale com quem enviou o app.";
      if ((await this.devices()).length >= this.max) return "O limite de celulares cadastrados foi atingido.";
    }
    await this.ctx.storage.put(`d:${id}`, { id, name, at: old?.at ?? Date.now() } satisfies Device);
    return null;
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const route = `${req.method} ${url.pathname.replace("/api/admin", "")}`;
    if (req.method !== "GET") {
      // Só a própria página pode mandar ordens, mesmo com a sessão aberta neste navegador.
      const origin = req.headers.get("Origin");
      if (origin && origin !== url.origin) return json({ error: "Não autorizado" }, 403);
    }
    if (route === "POST /login") {
      const no = await this.gate.refuse(req);
      return no ?? this.session(await this.gate.pass(Date.now() + SESSION_MS), SESSION_MS / 1000);
    }
    const cookie = req.headers.get("Cookie")?.match(/(?:^|;\s*)admin=([\w.]+)/)?.[1] ?? "";
    if (!(await this.gate.valid(cookie))) return json({ error: "Entre com a senha", ready: this.gate.ready }, 401);

    if (route === "POST /logout") return this.session("", 0);
    if (route === "GET /cameras") return this.list();
    if (route === "GET /thumb") {
      const id = url.searchParams.get("id") ?? "";
      const jpeg = !id || (await this.ctx.storage.get(`d:${id}`)) ? await roomFor(this.env, id).snapshot() : null;
      if (!jpeg) return new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
      return new Response(jpeg, {
        headers: { "Content-Type": "image/jpeg", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
      });
    }
    const body = (await req.json().catch(() => null)) as { id?: unknown; on?: unknown } | null;
    if (route === "POST /pause") {
      await this.ctx.storage.put("paused", body?.on === true);
      return this.list();
    }
    const id = typeof body?.id === "string" ? body.id : null;
    if (id === null || (id && !(await this.ctx.storage.get(`d:${id}`)))) return json({ error: "Câmera não encontrada" }, 404);
    if (route === "POST /block") {
      await roomFor(this.env, id).setBlocked(body?.on === true);
      return this.list();
    }
    if (route === "POST /link") {
      const room = roomFor(this.env, id), { blocked, token } = await room.status();
      if (blocked || !token) return json({ error: "Esta câmera não tem um link ativo agora." }, 409);
      await room.renewLink(`${url.origin}/v/${id}`);
      return this.list();
    }
    if (route === "POST /chat") {
      await roomFor(this.env, id).setChat(body?.on === true);
      return this.list();
    }
    if (route === "POST /sound") {
      if (!(await roomFor(this.env, id).sound(body?.on === true))) {
        return json({ error: "Este celular não aceita esse comando agora." }, 409);
      }
      return this.list();
    }
    if (route === "POST /live") {
      if (!(await roomFor(this.env, id).command(body?.on === true))) {
        return json({ error: "Este celular não aceita esse comando agora." }, 409);
      }
      return this.list();
    }
    if (route === "POST /remove" && id) {
      if (!(await roomFor(this.env, id).wipe())) {
        return json({ error: "Só dá para excluir uma câmera desligada." }, 409);
      }
      await this.ctx.storage.delete(`d:${id}`);
      return this.list();
    }
    return json({ error: "Não encontrado" }, 404);
  }

  private session(value: string, seconds: number): Response {
    return Response.json({ ok: true }, {
      headers: {
        "Set-Cookie": `admin=${value}; Path=/api/admin; Max-Age=${seconds}; HttpOnly; Secure; SameSite=Strict`,
        "Cache-Control": "no-store",
      },
    });
  }

  private async list(): Promise<Response> {
    const all = [{ id: "", name: "", at: 0 }, ...(await this.devices())];
    const cameras = await Promise.all(
      all.map(async (d) => {
        const { token, ...status } = await roomFor(this.env, d.id).status();
        return { ...d, main: !d.id, ...status, link: token && !status.blocked ? `/v/${d.id}${token}` : null };
      }),
    );
    const latest = await this.env.RELEASE.get(this.env.RELEASE.idFromName("main")).latest();
    return json({ cameras, latest, paused: !!(await this.ctx.storage.get("paused")), used: all.length - 1, max: this.max });
  }
}
