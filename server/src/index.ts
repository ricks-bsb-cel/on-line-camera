import { Registry } from "./registry";
import { BLOCKED, clean, Room } from "./room";
import { Release } from "./release";
export { Registry, Release, Room };

export interface Env {
  ASSETS: Fetcher;
  VERSION: WorkerVersionMetadata;
  ROOM: DurableObjectNamespace<Room>;
  RELEASE: DurableObjectNamespace<Release>;
  REGISTRY: DurableObjectNamespace<Registry>;
  MAX_VIEWERS: string;
  SFU_BASE: string;
  SFU_APP_ID?: string;
  SFU_APP_TOKEN?: string;
  OWNER_KEY?: string;
  /** SHA-256 do código que vai dentro do app; só quem tem o app consegue cadastrar um celular. */
  INSTALL_HASH?: string;
  MAX_DEVICES?: string;
  /** Senha do download do app na página inicial. */
  DOWNLOAD_PASSWORD?: string;
  /** Senha da página /admin. */
  ADMIN_PASSWORD?: string;
  /** SHA-256 da chave de quem publica versões novas do app. */
  RELEASE_HASH?: string;
  /** Só nos testes: origem extra aceita para notificações. */
  PUSH_TEST_ORIGIN?: string;
  TURN_KEY_ID?: string;
  TURN_KEY_TOKEN?: string;
}

const PAGE_HEADERS: Record<string, string> = {
  "Content-Security-Policy":
    "default-src 'self'; connect-src 'self' ws: wss:; media-src 'self' blob: mediastream:; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex, nofollow",
  "Cache-Control": "no-cache",
};

export function json(data: unknown, status = 200): Response {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
}

export async function sameSecret(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([a, b].map((s) => crypto.subtle.digest("SHA-256", enc.encode(s))));
  return crypto.subtle.timingSafeEqual(ha, hb);
}

export async function sha256(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

/**
 * Cada celular tem uma sala própria, achada por um código público tirado da chave dele.
 * O link leva esse código (8 caracteres) e um sorteio de 22, que é o que muda ao revogar.
 * O celular da OWNER_KEY usa a sala original, cujo link tem só o sorteio.
 */
async function deviceId(key: string): Promise<string> {
  const raw = (await sha256(`sala:${key}`)).slice(0, 6);
  return btoa(String.fromCharCode(...raw)).replace(/\+/g, "-").replace(/\//g, "_");
}

export function roomFor(env: Env, id: string) {
  return env.ROOM.get(env.ROOM.idFromName(id ? `cel-${id}` : "main"));
}

function splitToken(given: string): { id: string; token: string } {
  return given.length === 30 ? { id: given.slice(0, 8), token: given.slice(8) } : { id: "", token: given };
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const room = (id: string) => roomFor(env, id);

    // Permite instalar o próprio convite na tela de início, que é o que o iPhone exige para notificar.
    const app = url.pathname.match(/^\/v\/([\w-]{1,64})\/app\.webmanifest$/);
    if (app) {
      const { id, token } = splitToken(app[1]!);
      const name = (await room(id).title(token)) || "Transmissão ao vivo";
      return Response.json(
        {
          name, short_name: name, lang: "pt-BR", display: "standalone",
          id: `/${id}`, scope: id ? `/v/${app[1]}` : "/", start_url: `/v/${app[1]}`, background_color: "#241018", theme_color: "#241018",
          icons: [180, 512].map((n) => ({ src: `/icon-${n}.png`, sizes: `${n}x${n}`, type: "image/png" })),
        },
        { headers: { "Content-Type": "application/manifest+json", "Cache-Control": "no-cache" } },
      );
    }

    if (url.pathname.startsWith("/v/")) {
      const token = url.pathname.match(/^\/v\/([\w-]{1,64})$/)?.[1];
      const page = await env.ASSETS.fetch(new URL("/", url));
      const html = token
        ? new HTMLRewriter()
            .on("head", { element: (e) => void e.append(`<link rel="manifest" href="/v/${token}/app.webmanifest">`, { html: true }) })
            .transform(page)
        : page;
      const res = new Response(html.body, html);
      for (const [k, v] of Object.entries(PAGE_HEADERS)) res.headers.set(k, v);
      return res;
    }

    if (url.pathname === "/api/watch") {
      if (req.headers.get("Upgrade") !== "websocket") return json({ error: "Use WebSocket" }, 426);
      const { id, token } = splitToken(url.searchParams.get("t") ?? "");
      url.searchParams.set("t", token);
      return room(id).fetch(new Request(url, req));
    }

    // Confere o que está no ar: mexer nas chaves pelo painel também cria uma versão.
    if (url.pathname === "/api/version") return json({ id: env.VERSION.id, at: env.VERSION.timestamp });

    if (url.pathname === "/admin") {
      const page = await env.ASSETS.fetch(req);
      const res = new Response(page.body, page);
      for (const [k, v] of Object.entries(PAGE_HEADERS)) res.headers.set(k, v);
      return res;
    }

    if (url.pathname.startsWith("/api/admin/")) {
      return env.REGISTRY.get(env.REGISTRY.idFromName("main")).fetch(req);
    }

    if (url.pathname === "/api/app" || url.pathname.startsWith("/api/app/")) {
      return env.RELEASE.get(env.RELEASE.idFromName("main")).fetch(req);
    }

    // Nome da câmera, para quem abriu o link saber onde está entrando.
    if (url.pathname === "/api/camera") {
      const { id, token } = splitToken(url.searchParams.get("t") ?? "");
      return json({ name: await room(id).title(token) });
    }

    if (url.pathname.startsWith("/api/owner/")) {
      const missing = (["SFU_APP_ID", "SFU_APP_TOKEN"] as const).filter((k) => !env[k]?.trim());
      if (missing.length) return json({ error: `Falta configurar no Cloudflare: ${missing.join(", ")}` }, 503);
      const key = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
      const main = env.OWNER_KEY?.trim() ?? "";
      const isMain = main.length >= 16 && (await sameSecret(key, main));
      if (key.length < 16 || key.length > 200) return json({ error: "Chave do transmissor incorreta" }, 401);
      const id = isMain ? "" : await deviceId(key);

      if (url.pathname === "/api/owner/register") {
        if (req.method !== "POST") return json({ error: "Não encontrado" }, 404);
        const body = (await req.json().catch(() => null)) as { name?: unknown; code?: unknown } | null;
        const name = clean(body?.name, 40);
        if (!name) return json({ error: "Dê um nome para a câmera" }, 400);
        if (!isMain) {
          const code = typeof body?.code === "string" ? body.code : "";
          const hash = [...(await sha256(code))].map((b) => b.toString(16).padStart(2, "0")).join("");
          if (!env.INSTALL_HASH || !(await sameSecret(hash, env.INSTALL_HASH))) {
            return json({ error: "Esta versão do app não pode mais cadastrar celulares. Instale a mais nova." }, 403);
          }
          if (await room(id).isBlocked()) return json({ error: BLOCKED }, 403);
          const refused = await env.REGISTRY.get(env.REGISTRY.idFromName("main")).add(id, name);
          if (refused) return json({ error: refused }, 403);
        }
        await room(id).enroll(name);
        return json({ ok: true });
      }

      const headers = new Headers(req.headers);
      headers.set("X-Room", id);
      return room(id).fetch(new Request(req, { headers }));
    }

    return json({ error: "Não encontrado" }, 404);
  },
} satisfies ExportedHandler<Env>;
