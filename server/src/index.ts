import { Room } from "./room";
export { Room };

export interface Env {
  ASSETS: Fetcher;
  ROOM: DurableObjectNamespace<Room>;
  MAX_VIEWERS: string;
  SFU_BASE: string;
  SFU_APP_ID?: string;
  SFU_APP_TOKEN?: string;
  OWNER_KEY?: string;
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

async function sameSecret(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([a, b].map((s) => crypto.subtle.digest("SHA-256", enc.encode(s))));
  return crypto.subtle.timingSafeEqual(ha, hb);
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const room = () => env.ROOM.get(env.ROOM.idFromName("main"));

    // Permite instalar o próprio convite na tela de início, que é o que o iPhone exige para notificar.
    const app = url.pathname.match(/^\/v\/([\w-]{1,64})\/app\.webmanifest$/);
    if (app) {
      return Response.json(
        {
          name: "Transmissão ao vivo", short_name: "Ao vivo", lang: "pt-BR", display: "standalone",
          id: "/", scope: "/", start_url: `/v/${app[1]}`, background_color: "#241018", theme_color: "#241018",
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
      return room().fetch(req);
    }

    if (url.pathname.startsWith("/api/owner/")) {
      const missing = (["SFU_APP_ID", "SFU_APP_TOKEN", "OWNER_KEY"] as const).filter((k) => !env[k]?.trim());
      if (missing.length) return json({ error: `Falta configurar no Cloudflare: ${missing.join(", ")}` }, 503);
      if (env.OWNER_KEY!.trim().length < 16) {
        return json({ error: "OWNER_KEY precisa ter pelo menos 16 caracteres" }, 503);
      }
      const given = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
      if (!(await sameSecret(given, env.OWNER_KEY!.trim()))) {
        return json({ error: "Chave do transmissor incorreta" }, 401);
      }
      return room().fetch(req);
    }

    return json({ error: "Não encontrado" }, 404);
  },
} satisfies ExportedHandler<Env>;
