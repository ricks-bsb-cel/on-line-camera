import { DurableObject } from "cloudflare:workers";
import { json, type Env } from "./index";
import { newVapidKeys, pushAll, validEndpoint, type VapidKeys } from "./push";
import { Sfu, SfuError, type Sdp } from "./sfu";

interface Broadcast {
  sessionId: string;
  tracks: { trackName: string; kind: "audio" | "video"; mid?: string }[];
}

/** Estado de cada conexão; sobrevive à hibernação do Durable Object. */
interface Conn {
  role: "owner" | "viewer";
  id: string;
  name: string;
  token: string;
  lastChat: number;
  sfu?: { sessionId: string; mids: string[] };
  /** Só no transmissor: aceita ordens, e se o dono deixa ligar a transmissão ou o som de longe agora. */
  remote?: { start: boolean; thumb?: boolean; sound?: boolean; canSound?: boolean };
  battery?: Battery;
}

export const CLOSE = { INVALID: 4001, FULL: 4002, REVOKED: 4003, KICKED: 4004 } as const;
export const BLOCKED = "O administrador suspendeu esta câmera. Ela volta quando for reativada.";
/** Tolerância para o celular trocar de rede sem encerrar a transmissão. */
const OWNER_GRACE_MS = 30_000;
const MAX_CHAT = 500;
const CHAT_INTERVAL_MS = 400;
const THUMB_WAIT_MS = 6_000;
/** Suspenso, o celular só tenta entrar de tempos em tempos; grava a bateria no máximo uma vez por minuto. */
const KNOCK_SAVE_MS = 55_000;
const KNOCK_FRESH_MS = 5 * 60_000;
const HEART_INTERVAL_MS = 150;
/** O plano gratuito do Workers permite 50 chamadas externas por vez. */
const MAX_PUSH = 40;
/** Pausar e voltar logo em seguida não gera outro aviso. */
const PUSH_QUIET_MS = 3 * 60_000;

function randomToken(bytes = 16): string {
  const raw = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...raw)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
}

/** Remove caracteres de controle e de inversão de direção do texto. */
export function clean(text: unknown, max: number): string {
  if (typeof text !== "string") return "";
  const safe = text.replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, " ").trim();
  return Array.from(safe).slice(0, max).join("");
}

type Battery = { level: number; charging: boolean };

function readBattery(level: unknown, charging: unknown): Battery | null {
  const n = Math.round(Number(level));
  return n >= 0 && n <= 100 ? { level: n, charging: charging === true } : null;
}

/** Aceita só uma imagem JPEG de verdade. */
function decodeJpeg(data: unknown): Uint8Array | null {
  if (typeof data !== "string") return null;
  try {
    const raw = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    return raw[0] === 0xff && raw[1] === 0xd8 && raw[2] === 0xff ? raw : null;
  } catch {
    return null;
  }
}

export class Room extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  private get sfu(): Sfu {
    return new Sfu({
      base: this.env.SFU_BASE,
      appId: this.env.SFU_APP_ID!.trim(),
      appToken: this.env.SFU_APP_TOKEN!.trim(),
    });
  }

  private async token(): Promise<string> {
    let token = await this.ctx.storage.get<string>("token");
    if (!token) {
      token = randomToken();
      await this.ctx.storage.put("token", token);
    }
    return token;
  }

  private async vapid(): Promise<VapidKeys> {
    const saved = await this.ctx.storage.get<VapidKeys>("vapid");
    if (saved) return saved;
    const made = await newVapidKeys();
    return this.ctx.storage.transaction(async (tx) => {
      const other = await tx.get<VapidKeys>("vapid");
      if (!other) await tx.put("vapid", made);
      return other ?? made;
    });
  }

  private async pushList(): Promise<string[]> {
    return (await this.ctx.storage.get<string[]>("push")) ?? [];
  }

  /** O Worker informa no cabeçalho o código deste celular, que vai no começo do link. */
  private linkBase(req: Request, url: URL) {
    const id = req.headers.get("X-Room") ?? "";
    return (token: string) => `${url.origin}/v/${id}${token}`;
  }

  /** Cadastro feito pelo app; repetir só troca o nome. */
  async enroll(name: string) {
    const old = await this.ctx.storage.get<string>("name");
    await this.ctx.storage.put("name", name);
    if (old !== name) this.broadcast("viewer", { type: "name", name });
  }

  /** Nome da câmera, só para quem tem o link válido. */
  async title(given: string): Promise<string> {
    const token = await this.ctx.storage.get<string>("token");
    return token && token === given ? ((await this.ctx.storage.get<string>("name")) ?? "") : "";
  }

  // ---------- Administração ----------

  async isBlocked(): Promise<boolean> {
    return !!(await this.ctx.storage.get("blocked"));
  }

  async status() {
    return {
      name: (await this.ctx.storage.get<string>("name")) ?? "",
      online: this.sockets("owner").length > 0,
      live: !!(await this.live()),
      sleeping: await this.sleeping(),
      viewers: this.sockets("viewer").length,
      blocked: await this.isBlocked(),
      token: await this.ctx.storage.get<string>("token"),
      // A conexão mais nova é a que vale, se uma antiga ainda não caiu.
      remote: this.sockets("owner").findLast((o) => o.conn.remote)?.conn.remote ?? null,
      battery: this.phone().battery ?? (await this.knockBattery()),
      chat: await this.chatOn(),
      app: (await this.ctx.storage.get<string>("app")) ?? null,
    };
  }

  /** O que quem assiste pode saber do celular. App antigo não informa o som. */
  private phone() {
    const owners = this.sockets("owner");
    return {
      battery: owners.findLast((o) => o.conn.battery)?.conn.battery ?? null,
      sound: owners.findLast((o) => o.conn.remote)?.conn.remote?.sound ?? null,
    };
  }

  /** Última bateria informada por um celular suspenso, se for recente. */
  private async knockBattery(): Promise<Battery | null> {
    const last = await this.ctx.storage.get<Battery & { at: number }>("knock");
    return last && Date.now() - last.at < KNOCK_FRESH_MS ? { level: last.level, charging: last.charging } : null;
  }

  /** Fica guardada: com o celular desligado, o painel mostra a última versão vista. */
  private async noteApp(version: string | null) {
    if (!version || !/^\d+(\.\d+){1,3}$/.test(version) || version.length > 20) return;
    if ((await this.ctx.storage.get("app")) !== version) await this.ctx.storage.put("app", version);
  }

  private async knock(header: string | null) {
    const now = header ? readBattery(header.replace("+", ""), header.endsWith("+")) : null;
    if (!now) return;
    const last = await this.ctx.storage.get<Battery & { at: number }>("knock");
    if (last && Date.now() - last.at < KNOCK_SAVE_MS) return;
    await this.ctx.storage.put("knock", { ...now, at: Date.now() });
  }

  private async chatOn(): Promise<boolean> {
    return !(await this.ctx.storage.get("chatOff"));
  }

  async setChat(on: boolean) {
    if (on) await this.ctx.storage.delete("chatOff");
    else await this.ctx.storage.put("chatOff", true);
    this.broadcast("viewer", { type: "chat_on", on });
    this.broadcast("owner", { type: "chat_on", on });
  }

  /** Pede ao celular para abrir ou cortar o som; falso se ele não aceita. A decisão final é do app. */
  sound(on: boolean): boolean {
    const hit = this.sockets("owner").filter(({ conn: { remote } }) => remote?.sound !== undefined && (!on || remote.canSound));
    for (const { ws } of hit) this.send(ws, { type: "sound", on });
    return hit.length > 0;
  }

  private thumb?: { promise: Promise<Uint8Array | null>; done: (jpeg: Uint8Array | null) => void };

  /** Pede uma miniatura ao celular e a entrega a quem pediu. Nada é guardado. */
  async snapshot(): Promise<Uint8Array | null> {
    if (!(await this.live())) return null;
    const phones = this.sockets("owner").filter((o) => o.conn.remote?.thumb);
    if (!phones.length) return null;
    // Dois painéis abertos dividem o mesmo pedido.
    if (this.thumb) return this.thumb.promise;
    let done!: (jpeg: Uint8Array | null) => void;
    const promise = new Promise<Uint8Array | null>((resolve) => (done = resolve));
    const mine = (this.thumb = { promise, done });
    const timer = setTimeout(() => done(null), THUMB_WAIT_MS);
    for (const { ws } of phones) this.send(ws, { type: "snap" });
    try {
      return await promise;
    } finally {
      clearTimeout(timer);
      if (this.thumb === mine) this.thumb = undefined;
    }
  }

  /** Pede ao celular para ligar ou parar; falso se ele não aceita. Quem decide ligar é o app, pela opção do dono. */
  command(on: boolean): boolean {
    const hit = this.sockets("owner").filter((o) => (on ? o.conn.remote?.start : o.conn.remote));
    for (const { ws } of hit) this.send(ws, { type: "command", live: on });
    return hit.length > 0;
  }

  /** Suspensa: encerra a transmissão, derruba todos e recusa novas entradas. O link é guardado. */
  async setBlocked(on: boolean) {
    if (!on) return void (await this.ctx.storage.delete(["blocked", "knock"]));
    await this.ctx.storage.put("blocked", true);
    await this.shut("Câmera suspensa");
  }

  /** Apaga uma câmera desligada; falso se ela estiver em uso. */
  async wipe(): Promise<boolean> {
    if (this.sockets("owner").length || (await this.live())) return false;
    await this.shut("Câmera excluída");
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    return true;
  }

  private async shut(reason: string) {
    const live = await this.live();
    await this.endBroadcast();
    for (const { ws } of this.sockets("owner")) {
      try {
        ws.close(1000, reason);
      } catch {}
    }
    await Promise.all(this.sockets("viewer").map((v) => this.drop(v.ws, v.conn, CLOSE.REVOKED, reason)));
    // Corta também a entrada do vídeo do celular, que pode continuar enviando.
    const mids = live?.tracks.flatMap((t) => (t.mid != null ? [t.mid] : [])) ?? [];
    if (live && mids.length) await this.stopMedia({ sfu: { sessionId: live.sessionId, mids } });
  }

  /** Iniciada, mas com a câmera do celular fechada até alguém entrar. */
  private async sleeping(): Promise<boolean> {
    return !!(await this.ctx.storage.get("sleeping"));
  }

  private live() {
    return this.ctx.storage.get<Broadcast>("live");
  }

  private sockets(role: Conn["role"]): { ws: WebSocket; conn: Conn }[] {
    return this.ctx
      .getWebSockets(role)
      .filter((ws) => ws.readyState === WebSocket.OPEN)
      .map((ws) => ({ ws, conn: ws.deserializeAttachment() as Conn }));
  }

  private send(ws: WebSocket, msg: unknown) {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // Conexão já encerrada; webSocketClose cuida da limpeza.
    }
  }

  private broadcast(role: Conn["role"], msg: unknown) {
    for (const { ws } of this.sockets(role)) this.send(ws, msg);
  }

  private async presence() {
    const alerts = (await this.pushList()).length;
    const viewers = this.sockets("viewer").map(({ conn }) => ({ id: conn.id, name: conn.name }));
    this.broadcast("owner", { type: "presence", viewers, alerts });
    this.broadcast("viewer", { type: "count", count: viewers.length });
  }

  private async iceServers(): Promise<unknown[]> {
    const fallback = [{ urls: ["stun:stun.cloudflare.com:3478"] }];
    const id = this.env.TURN_KEY_ID?.trim();
    const token = this.env.TURN_KEY_TOKEN?.trim();
    if (!id || !token) return fallback;
    try {
      const res = await fetch(`${this.env.SFU_BASE}/turn/keys/${id}/credentials/generate-ice-servers`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ ttl: 86_400 }),
        signal: AbortSignal.timeout(5_000),
      });
      const data = (await res.json()) as { iceServers?: unknown };
      if (!res.ok || !data.iceServers) return fallback;
      return Array.isArray(data.iceServers) ? data.iceServers : [data.iceServers];
    } catch {
      return fallback;
    }
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    try {
      if (url.pathname.startsWith("/api/owner/")) {
        // A sala de um celular só existe depois do cadastro.
        if (req.headers.get("X-Room") && !(await this.ctx.storage.get("name"))) {
          return json({ error: "Celular não cadastrado" }, 401);
        }
        if (await this.isBlocked()) {
          await this.knock(req.headers.get("X-Battery"));
          await this.noteApp(req.headers.get("X-App"));
          return json({ error: BLOCKED }, 403);
        }
      }
      switch (`${req.method} ${url.pathname}`) {
        case "GET /api/watch":
          return await this.acceptViewer(url);
        case "GET /api/owner/ws":
          return await this.acceptOwner(req, url);
        case "POST /api/owner/publish":
          return await this.publish(await req.json());
        case "POST /api/owner/live":
          return await this.goLive(await req.json());
        case "POST /api/owner/sleep":
          return await this.sleep();
        case "POST /api/owner/pause":
          await this.endBroadcast();
          return json({ ok: true });
        case "POST /api/owner/revoke":
          return await this.revoke(this.linkBase(req, url));
        case "POST /api/owner/kick":
          return await this.kick(await req.json());
      }
      return json({ error: "Não encontrado" }, 404);
    } catch (e) {
      console.error(e);
      if (e instanceof SyntaxError) return json({ error: "Pedido inválido" }, 400);
      return json({ error: e instanceof Error ? e.message : "Erro interno" }, e instanceof SfuError ? 502 : 500);
    }
  }

  // ---------- Entrada ----------

  private accept(conn: Conn): { res: Response; ws: WebSocket } {
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], [conn.role]);
    pair[1].serializeAttachment(conn);
    return { res: new Response(null, { status: 101, webSocket: pair[0] }), ws: pair[1] };
  }

  /** Aceita e fecha em seguida, porque o navegador só enxerga o motivo pelo código de fechamento. */
  private reject(code: number, reason: string): Response {
    const pair = new WebSocketPair();
    pair[1].accept();
    pair[1].close(code, reason);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  private async acceptViewer(url: URL): Promise<Response> {
    const name = clean(url.searchParams.get("name"), 40);
    const given = url.searchParams.get("t") ?? "";
    // Sala que nunca foi aberta por um celular: recusa sem gravar nada.
    if (!(await this.ctx.storage.get("token"))) return this.reject(CLOSE.INVALID, "Link inválido");
    if (await this.isBlocked()) return this.reject(CLOSE.INVALID, "Câmera suspensa");
    const camera = (await this.ctx.storage.get<string>("name")) ?? "";
    const iceServers = await this.iceServers();
    const live = await this.live();
    const sleeping = await this.sleeping();
    const chat = await this.chatOn();
    const pushKey = (await this.vapid()).publicKey;
    const token = await this.token();
    // Daqui até accept() não há await: uma revogação simultânea não escapa.
    if (!name || given !== token) return this.reject(CLOSE.INVALID, "Link inválido");
    if (this.sockets("viewer").length >= (Number(this.env.MAX_VIEWERS) || 20)) {
      return this.reject(CLOSE.FULL, "Transmissão lotada");
    }
    const id = crypto.randomUUID();
    const { res, ws } = this.accept({ role: "viewer", id, name, token, lastChat: 0 });
    this.send(ws, { type: "hello", id, live: !!live, sleeping, iceServers, pushKey, camera, chat, ...this.phone() });
    await this.presence();
    return res;
  }

  private async acceptOwner(req: Request, url: URL): Promise<Response> {
    if (req.headers.get("Upgrade") !== "websocket") return json({ error: "Use WebSocket" }, 426);
    const iceServers = await this.iceServers();
    const token = await this.token();
    const live = await this.live();
    const sleeping = await this.sleeping();
    const chat = await this.chatOn();
    await this.ctx.storage.put("origin", url.origin);
    await this.noteApp(req.headers.get("X-App"));
    await this.ctx.storage.deleteAlarm();
    // Conferido de novo: a suspensão pode ter chegado durante as consultas acima.
    if (await this.isBlocked()) return json({ error: BLOCKED }, 403);
    const { res, ws } = this.accept({ role: "owner", id: "owner", name: "Transmissor", token: "", lastChat: 0 });
    this.send(ws, { type: "hello", link: this.linkBase(req, url)(token), live: !!live, sleeping, iceServers, chat });
    await this.presence();
    return res;
  }

  // ---------- Transmissor ----------

  private async publish(body: { sdp?: string; tracks?: { mid: string; kind: "audio" | "video" }[] }): Promise<Response> {
    if (!body.sdp || !body.tracks?.length) return json({ error: "Pedido inválido" }, 400);
    const sessionId = await this.sfu.newSession();
    const tracks = body.tracks.map((t) => ({ mid: t.mid, kind: t.kind, trackName: `${t.kind}-${randomToken(8)}` }));
    const { sdp } = await this.sfu.addTracks(
      sessionId,
      tracks.map(({ mid, trackName }) => ({ location: "local" as const, mid, trackName })),
      { type: "offer", sdp: body.sdp },
    );
    const pending: Broadcast = { sessionId, tracks: tracks };
    await this.ctx.storage.put("pending", pending);
    return json({ sessionId, sdp: sdp.sdp });
  }

  /** Só é chamado depois que o vídeo do celular chegou ao SFU; antes disso, assinar falharia. */
  private async goLive(body: { sessionId?: string }): Promise<Response> {
    const pending = await this.ctx.storage.get<Broadcast>("pending");
    if (!pending || pending.sessionId !== body.sessionId) return json({ error: "Transmissão substituída" }, 409);
    // Acordar não é começar: quem pediu aviso já foi avisado no início.
    const fresh = !(await this.live()) && !(await this.sleeping()) && Date.now() - ((await this.ctx.storage.get<number>("endedAt")) ?? 0) > PUSH_QUIET_MS;
    await this.ctx.storage.put("live", pending);
    await this.ctx.storage.delete(["pending", "sleeping"]);
    this.broadcast("viewer", { type: "live" });
    this.broadcast("owner", { type: "live", live: true });
    if (fresh) this.ctx.waitUntil(this.notifyAll());
    return json({ ok: true });
  }

  private async sleep(): Promise<Response> {
    if (this.sockets("viewer").length) return json({ error: "Há alguém assistindo" }, 409);
    await this.ctx.storage.delete(["live", "pending"]);
    await this.ctx.storage.put("sleeping", true);
    // Quem entrou durante a gravação recebeu o estado antigo.
    this.broadcast("viewer", { type: "offline", sleeping: true });
    this.broadcast("owner", { type: "live", live: false });
    return json({ ok: true });
  }

  private async notifyAll() {
    const list = await this.pushList();
    const contact = await this.ctx.storage.get<string>("origin");
    if (!list.length || !contact) return;
    const gone = await pushAll(list, await this.vapid(), contact);
    if (!gone.length) return;
    // Relê: alguém pode ter ativado o aviso enquanto os envios aconteciam.
    await this.ctx.storage.put("push", (await this.pushList()).filter((e) => !gone.includes(e)));
    await this.presence();
  }

  private async setPush(ws: WebSocket, conn: Conn, endpoint: unknown, on: boolean) {
    if (!validEndpoint(endpoint, this.env.PUSH_TEST_ORIGIN)) return;
    const token = await this.token();
    const list = (await this.pushList()).filter((e) => e !== endpoint);
    if (ws.readyState !== WebSocket.OPEN || conn.token !== token) return;
    await this.ctx.storage.put("push", on ? [...list, endpoint].slice(-MAX_PUSH) : list);
    await this.presence();
  }

  private async endBroadcast() {
    if ((await this.live()) || (await this.sleeping())) await this.ctx.storage.put("endedAt", Date.now());
    await this.ctx.storage.delete(["live", "pending", "sleeping"]);
    this.broadcast("viewer", { type: "offline" });
    this.broadcast("owner", { type: "live", live: false });
  }

  /** Pedido do painel: o link antigo morre e o celular recebe o novo. */
  async renewLink(base: string) {
    await this.revoke((token) => base + token, true);
  }

  private async revoke(linkFor: (token: string) => string, byAdmin = false): Promise<Response> {
    const token = randomToken();
    await this.ctx.storage.put("token", token);
    // Quem tinha o link antigo também deixa de ser avisado.
    await this.ctx.storage.delete("push");
    await Promise.all(this.sockets("viewer").map((v) => this.drop(v.ws, v.conn, CLOSE.REVOKED, "Link revogado")));
    const link = linkFor(token);
    this.broadcast("owner", { type: "link", link, byAdmin });
    await this.presence();
    return json({ link });
  }

  private async kick(body: { id?: string }): Promise<Response> {
    const hit = this.sockets("viewer").find((v) => v.conn.id === body.id);
    if (hit) await this.drop(hit.ws, hit.conn, CLOSE.KICKED, "Removido pelo transmissor");
    await this.presence();
    return json({ ok: !!hit });
  }

  private async drop(ws: WebSocket, conn: Conn, code: number, reason: string) {
    try {
      ws.close(code, reason);
    } catch {}
    await this.stopMedia(conn);
  }

  private async stopMedia(conn: Pick<Conn, "sfu">) {
    if (!conn.sfu) return;
    try {
      await this.sfu.forceClose(conn.sfu.sessionId, conn.sfu.mids);
    } catch (e) {
      // Normal quando o navegador já encerrou a própria sessão.
      console.log("forceClose:", e instanceof Error ? e.message : e);
    }
  }

  // ---------- Mensagens ----------

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    if (typeof raw !== "string") return;
    // Só a miniatura, que vem do dono, pode passar do tamanho de uma mensagem comum.
    const thumb = raw.length <= 400_000 && raw.startsWith('{"type":"thumb"') && this.ctx.getTags(ws).includes("owner");
    if (raw.length > 64_000 && !thumb) return;
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    const conn = ws.deserializeAttachment() as Conn;
    if (msg?.type === "chat") return this.chat(ws, conn, msg.text);
    if (msg?.type === "heart") return this.heart(ws, conn);
    if (conn.role === "owner" && msg?.type === "remote") {
      const sound = typeof msg.sound === "boolean" ? { sound: msg.sound, canSound: msg.canSound === true } : {};
      ws.serializeAttachment({ ...conn, remote: { start: msg.start === true, thumb: msg.thumb === true, ...sound } } satisfies Conn);
      return this.broadcast("viewer", { type: "phone", ...this.phone() });
    }
    if (conn.role === "owner" && msg?.type === "battery") {
      const battery = readBattery(msg.level, msg.charging);
      if (!battery) return;
      ws.serializeAttachment({ ...conn, battery } satisfies Conn);
      return this.broadcast("viewer", { type: "phone", ...this.phone() });
    }
    if (conn.role === "owner" && msg?.type === "thumb") return this.thumb?.done(decodeJpeg(msg.jpeg));
    if (conn.role !== "viewer") return;
    if (msg?.type === "push") return this.setPush(ws, conn, msg.endpoint, msg.on !== false);
    if (msg?.type === "subscribe") return this.subscribe(ws, conn, Number(msg.n) || 0);
    if (msg?.type === "answer") return this.answer(ws, conn, msg);
  }

  private async chat(ws: WebSocket, conn: Conn, rawText: unknown) {
    const text = clean(rawText, MAX_CHAT);
    const now = Date.now();
    if (!text) return;
    if (!(await this.chatOn())) return this.send(ws, { type: "notice", text: "O administrador desligou o chat." });
    if (now - conn.lastChat < CHAT_INTERVAL_MS) {
      this.send(ws, { type: "notice", text: "Devagar: espere um instante para enviar outra mensagem." });
      return;
    }
    conn.lastChat = now;
    ws.serializeAttachment(conn);
    const out = { type: "chat", id: crypto.randomUUID(), from: conn.id, name: conn.name, owner: conn.role === "owner", text, at: now };
    this.broadcast("viewer", out);
    this.broadcast("owner", out);
  }

  private hearts = new WeakMap<WebSocket, number>();

  private heart(ws: WebSocket, conn: Conn) {
    const now = Date.now();
    if (now - (this.hearts.get(ws) ?? 0) < HEART_INTERVAL_MS) return;
    this.hearts.set(ws, now);
    const out = { type: "heart", from: conn.id };
    this.broadcast("viewer", out);
    this.broadcast("owner", out);
  }

  private async subscribe(ws: WebSocket, conn: Conn, n: number) {
    const live = await this.live();
    if (!live) return this.send(ws, { type: "offline" });
    const previous = conn.sfu;
    try {
      const sessionId = await this.sfu.newSession();
      const { sdp, tracks } = await this.sfu.addTracks(
        sessionId,
        live.tracks.map((t) => ({ location: "remote" as const, sessionId: live.sessionId, trackName: t.trackName, kind: t.kind })),
      );
      const sfu = { sessionId, mids: tracks.flatMap((t) => (t.mid != null ? [String(t.mid)] : [])) };
      // O link pode ter sido revogado, ou a pessoa removida, enquanto o SFU respondia.
      if (ws.readyState !== WebSocket.OPEN || conn.token !== (await this.token())) {
        await this.stopMedia({ ...conn, sfu });
        return;
      }
      ws.serializeAttachment({ ...(ws.deserializeAttachment() as Conn), sfu });
      this.send(ws, { type: "offer", n, sdp: sdp.sdp });
      if (previous) await this.stopMedia({ ...conn, sfu: previous });
    } catch (e) {
      console.error("subscribe:", e);
      this.send(ws, { type: "sub_error", n });
    }
  }

  private async answer(ws: WebSocket, conn: Conn, msg: { n?: number; sdp?: string }) {
    if (!conn.sfu || typeof msg.sdp !== "string") return;
    try {
      const answer: Sdp = { type: "answer", sdp: msg.sdp };
      await this.sfu.renegotiate(conn.sfu.sessionId, answer);
    } catch (e) {
      console.error("answer:", e);
      this.send(ws, { type: "sub_error", n: msg.n });
    }
  }

  // ---------- Saída ----------

  async webSocketClose(ws: WebSocket, code: number) {
    const conn = ws.deserializeAttachment() as Conn;
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code);
    } catch {}
    if (conn.role === "viewer") {
      await this.presence();
      await this.stopMedia(conn);
      return;
    }
    // Sem o celular, a bateria mostrada ficaria velha.
    this.broadcast("viewer", { type: "phone", ...this.phone() });
    if (!this.sockets("owner").length && ((await this.live()) || (await this.sleeping()))) {
      await this.ctx.storage.setAlarm(Date.now() + OWNER_GRACE_MS);
    }
  }

  async webSocketError(ws: WebSocket) {
    await this.webSocketClose(ws, 1011);
  }

  async alarm() {
    if (!this.sockets("owner").length) await this.endBroadcast();
  }
}
