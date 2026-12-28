// Ponta a ponta: servidor real (wrangler dev) + SFU de teste + navegadores.
// Um navegador faz o papel do app Android, falando o mesmo protocolo.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as pathJoin } from "node:path";
import { chromium } from "playwright";
import WebSocket from "ws";
import { startFakeSfu } from "./fake-sfu.mjs";

const PORT = 8799, SFU_PORT = 8798;
const BASE = `http://localhost:${PORT}`;
const KEY = "chave-de-teste-0123456789";
const SHOTS = process.env.SHOTS;
const AUTH = { Authorization: `Bearer ${KEY}` };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, ms = 20000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`Tempo esgotado: ${what}`);
    await sleep(100);
  }
}
const step = (s) => console.log("ok -", s);

const sfu = await startFakeSfu(SFU_PORT, "app-teste", "token-teste");
const state = mkdtempSync(pathJoin(tmpdir(), "olc-"));
const vars = {
  SFU_BASE: `http://127.0.0.1:${SFU_PORT}/v1`, SFU_APP_ID: "app-teste", SFU_APP_TOKEN: "token-teste",
  OWNER_KEY: KEY, MAX_VIEWERS: "3",
};
const wrangler = spawn(
  "npx",
  ["wrangler", "dev", "--port", PORT, "--persist-to", state, ...Object.entries(vars).flatMap(([k, v]) => ["--var", `${k}:${v}`])],
  { detached: true, env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" } },
);
let log = "";
wrangler.stdout.on("data", (d) => (log += d));
wrangler.stderr.on("data", (d) => (log += d));

let browser, failed = false;
try {
  await until("servidor no ar", () => fetch(BASE).then((r) => r.ok, () => false), 60000);

  // --- Autenticação ---
  assert.equal((await fetch(`${BASE}/api/owner/pause`, { method: "POST" })).status, 401);
  assert.equal((await fetch(`${BASE}/api/owner/pause`, { method: "POST", headers: { Authorization: "Bearer errada" } })).status, 401);
  step("sem a chave correta, ninguém controla a transmissão");

  // --- Transmissor ---
  const inbox = [];
  const owner = new WebSocket(`${BASE.replace("http", "ws")}/api/owner/ws`, { headers: AUTH });
  owner.on("message", (d) => inbox.push(JSON.parse(d)));
  const last = (type) => inbox.findLast((m) => m.type === type);
  const hello = await until("hello do transmissor", () => last("hello"));
  assert.match(hello.link, /\/v\/[\w-]{22}$/);
  const link = hello.link;
  const people = () => last("presence")?.viewers.map((v) => v.name) ?? [];

  browser = await chromium.launch({
    args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--disable-features=WebRtcHideLocalIpsWithMdns"],
  });
  const phone = await (await browser.newContext({ permissions: ["camera", "microphone"] })).newPage();
  await phone.goto(BASE);
  const post = async (path, body) => {
    const r = await fetch(`${BASE}/api/owner/${path}`, { method: "POST", headers: AUTH, body: JSON.stringify(body ?? {}) });
    return { status: r.status, ...(await r.json()) };
  };
  async function publish() {
    const offer = await phone.evaluate(async () => {
      window.pc?.close();
      const s = await navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 360 }, audio: true });
      const pc = (window.pc = new RTCPeerConnection());
      for (const t of s.getTracks()) pc.addTransceiver(t, { direction: "sendonly" });
      await pc.setLocalDescription(await pc.createOffer());
      return { sdp: pc.localDescription.sdp, tracks: pc.getTransceivers().map((t) => ({ mid: t.mid, kind: t.sender.track.kind })) };
    });
    const res = await post("publish", offer);
    assert.equal(res.status, 200, JSON.stringify(res));
    await phone.evaluate((sdp) => window.pc.setRemoteDescription({ type: "answer", sdp }), res.sdp);
    await until("celular conectado", () => phone.evaluate(() => window.pc.connectionState === "connected"));
    assert.equal((await post("live", { sessionId: res.sessionId })).status, 200);
  }

  // --- Espectadores ---
  const errors = [];
  async function join(name, url = link, opts = {}) {
    const page = await (await browser.newContext(opts)).newPage();
    page.on("pageerror", (e) => errors.push(String(e)));
    page.on("console", (m) => /Content Security/.test(m.text()) && errors.push(m.text()));
    await page.goto(url);
    await page.fill("#name", name);
    await page.click("#join button");
    return page;
  }
  const shot = (page, n) => SHOTS && page.screenshot({ path: pathJoin(SHOTS, `${n}.png`) });
  const playing = (page) => until("vídeo tocando", async () => {
    const a = await page.evaluate(() => document.querySelector("video").getVideoPlaybackQuality().totalVideoFrames);
    await sleep(400);
    const b = await page.evaluate(() => document.querySelector("video").getVideoPlaybackQuality().totalVideoFrames);
    return b > a && (await page.isHidden("#cover"));
  });
  const title = (page, t) => until(`tela "${t}"`, async () => (await page.textContent("#cover-title")) === t && page.isVisible("#cover"));
  const gate = (page, t) => until(`aviso "${t}"`, async () => (await page.isVisible("#gate")) && (await page.textContent("#gate-title")) === t);

  const ana = await join("Ana", link, { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
  await title(ana, "Aguardando a transmissão");
  await until("presença", () => people().includes("Ana"));
  step("quem chega antes espera na página e aparece na lista");

  await publish();
  await playing(ana);
  assert.equal(await ana.evaluate(() => document.querySelector("video").srcObject.getTracks().length), 2);
  step("vídeo e áudio chegam sozinhos quando a transmissão começa");

  const bia = await join("Bia <b>x</b>", link, { viewport: { width: 1280, height: 720 } });
  await playing(bia);
  step("quem chega no meio já vê o vídeo");

  await ana.fill("#text", "Oi! <img src=x onerror=alert(1)>");
  await ana.press("#text", "Enter");
  await until("chat no app", () => last("chat")?.text.startsWith("Oi!"));
  owner.send(JSON.stringify({ type: "chat", text: "Bem-vindas!" }));
  await until("chat na página", async () => (await bia.textContent("#messages")).includes("TransmissorBem-vindas!"));
  assert.equal(await bia.locator("#messages img").count(), 0);
  step("chat funciona nos dois sentidos e não aceita HTML");
  await shot(ana, "celular"); await shot(bia, "computador");

  await post("pause");
  await title(ana, "Transmissão pausada");
  await publish();
  await playing(ana); await playing(bia);
  step("pausar e retomar mantém o mesmo link");

  // Queda e troca de rede: o app republica sem pausar.
  await publish();
  await playing(ana);
  step("republicar após queda de rede recupera o vídeo");

  const biaId = last("presence").viewers.find((v) => v.name.startsWith("Bia")).id;
  await post("kick", { id: biaId });
  await gate(bia, "Você saiu da transmissão");
  await until("lista sem Bia", () => !people().some((n) => n.startsWith("Bia")));
  step("remover uma pessoa");

  const caio = await join("Caio"), davi = await join("Davi");
  await playing(caio); await playing(davi);
  const extra = await join("Eva");
  await gate(extra, "Transmissão lotada");
  step("limite de espectadores");

  const forced = sfu.stats.forced;
  // Cliente adulterado: ignora o fechamento e tenta manter o vídeo.
  await davi.evaluate(() => { RTCPeerConnection.prototype.close = () => {}; });
  const davisSub = [...sfu.stats.sessions.values()].filter((s) => s.subs.size).length;
  assert.equal(davisSub, 3);
  const { link: link2 } = await post("revoke");
  assert.notEqual(link2, link);
  for (const p of [ana, caio, davi]) await gate(p, "Este link não vale mais");
  await until("fluxos cortados", () => [...sfu.stats.sessions.values()].every((s) => !s.subs.size));
  assert.ok(sfu.stats.forced >= forced + 3);
  assert.deepEqual(people(), []);
  step("revogar derruba todos na hora e corta o vídeo no servidor");

  await gate(await join("Ana"), "Este link não vale mais");
  const nova = await join("Nova", link2);
  await playing(nova);
  step("link antigo morto; link novo funciona sem reiniciar a transmissão");

  owner.terminate();
  await until("aviso de pausa", async () => (await nova.textContent("#cover-title")) === "Transmissão pausada", 45000);
  step("se o app sumir, a página avisa após a tolerância de 30 s");
  assert.deepEqual(errors, []);
} catch (e) {
  failed = true;
  console.error("FALHOU:", e, "\n--- wrangler ---\n" + log.slice(-3000));
} finally {
  await browser?.close();
  try { process.kill(-wrangler.pid, "SIGTERM"); } catch {}
  sfu.close();
  await sleep(500);
  rmSync(state, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
