import { json, sameSecret, sha256 } from "./index";

/** Tentativas erradas a cada 10 minutos: por endereço e no total. */
const WINDOW_MS = 10 * 60_000;
const MAX_WRONG = 8;
const MAX_WRONG_ALL = 200;
const MIN_PASSWORD = 8;

export const hex = (raw: Uint8Array) => [...raw].map((b) => b.toString(16).padStart(2, "0")).join("");

/** Porta com senha: limita chutes e emite passes com validade, que caem se a senha mudar. */
export class Gate {
  private wrong = new Map<string, number>();
  private since = 0;
  private readonly password: string;

  constructor(private readonly purpose: string, password: string | undefined) {
    const p = password?.trim() ?? "";
    this.password = p.length >= MIN_PASSWORD ? p : "";
  }

  get ready() {
    return !!this.password;
  }

  /** Nulo quando a senha confere; senão, a resposta de recusa. */
  async refuse(req: Request): Promise<Response | null> {
    if (!this.password) return json({ error: "Senha ainda não cadastrada no Cloudflare." }, 503);
    if (Date.now() - this.since > WINDOW_MS) {
      this.since = Date.now();
      this.wrong.clear();
    }
    const who = req.headers.get("CF-Connecting-IP") ?? "";
    const all = [...this.wrong.values()].reduce((a, b) => a + b, 0);
    if ((this.wrong.get(who) ?? 0) >= MAX_WRONG || all >= MAX_WRONG_ALL) {
      return json({ error: "Muitas tentativas. Espere 10 minutos." }, 429);
    }
    // Conta antes de conferir: pedidos simultâneos não escapam do limite.
    this.wrong.set(who, (this.wrong.get(who) ?? 0) + 1);
    const body = (await req.json().catch(() => null)) as { password?: unknown } | null;
    const given = typeof body?.password === "string" ? body.password.trim() : "";
    if (!(await sameSecret(given, this.password))) return json({ error: "Senha incorreta" }, 401);
    this.wrong.delete(who);
    return null;
  }

  async pass(until: number): Promise<string> {
    const key = await crypto.subtle.importKey(
      "raw", await sha256(`${this.purpose}:${this.password}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
    );
    return `${until}.${hex(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(String(until)))))}`;
  }

  async valid(given: string): Promise<boolean> {
    const until = Number(given.split(".")[0]);
    return this.ready && until > Date.now() && (await sameSecret(given, await this.pass(until)));
  }
}
