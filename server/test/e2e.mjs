// Ponta a ponta: servidor real (wrangler dev) + SFU de teste + navegadores.
// Um navegador faz o papel do app Android, falando o mesmo protocolo.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createServer } from "node:http";
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join as pathJoin } from "node:path";
import { chromium } from "playwright";
import WebSocket from "ws";
import { startFakeSfu } from "./fake-sfu.mjs";

const PORT = 8799, SFU_PORT = 8798, PUSH_PORT = 8797;
const BASE = `http://localhost:${PORT}`;
const KEY = "chave-de-teste-0123456789";
const KEY2 = "segunda-chave-de-teste-0123";
const CODE = "codigo-de-instalacao";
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
// Serviço de notificação de mentira: guarda os avisos e responde 410 em /morto.
const pushed = [];
const pushServer = createServer((req, res) => {
  pushed.push({ path: req.url, headers: req.headers });
  res.writeHead(req.url === "/morto" ? 410 : 201).end();
}).listen(PUSH_PORT);
const state = mkdtempSync(pathJoin(tmpdir(), "olc-"));
const vars = {
  SFU_BASE: `http://127.0.0.1:${SFU_PORT}/v1`, SFU_APP_ID: "app-teste", SFU_APP_TOKEN: "token-teste",
  OWNER_KEY: KEY, DOWNLOAD_PASSWORD: "senha-do-app", ADMIN_PASSWORD: "senha-admin", RELEASE_HASH: createHash("sha256").update("publicador").digest("hex"), MAX_DEVICES: "1", INSTALL_HASH: createHash("sha256").update(CODE).digest("hex"), MAX_VIEWERS: "3", PUSH_TEST_ORIGIN: `http://127.0.0.1:${PUSH_PORT}`,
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

  // --- Download do app ---
  const apk = randomBytes(4_000_000);
  writeFileSync(pathJoin(state, "app.apk"), apk);
  const send = (token) => promisify(execFile)("node", ["publish-app.mjs", BASE, "9.9", pathJoin(state, "app.apk")], { env: { ...process.env, RELEASE_TOKEN: token } });
  await assert.rejects(send("intruso"));
  await send("publicador");
  assert.equal((await fetch(`${BASE}/api/app/on-line-camera.apk`)).status, 403);
  assert.equal((await fetch(`${BASE}/api/app/on-line-camera.apk?k=${Date.now() + 60000}.${"0".repeat(64)}`)).status, 403);
  browser = await chromium.launch({
    args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--disable-features=WebRtcHideLocalIpsWithMdns"],
  });
  const home = await (await browser.newContext({ viewport: { width: 375, height: 667 } })).newPage();
  await home.goto(BASE);
  await home.fill("#password", "errada"); await home.click("#get-button");
  await until("senha recusada", async () => (await home.textContent("#get-error")) === "Senha incorreta");
  await home.screenshot({ path: SHOTS ? pathJoin(SHOTS, "baixar.png") : undefined });
  await home.fill("#password", "senha-do-app");
  const [file] = await Promise.all([home.waitForEvent("download"), home.click("#get-button")]);
  assert.equal(file.suggestedFilename(), "on-line-camera-9.9.apk");
  assert.ok(readFileSync(await file.path()).equals(apk), "o arquivo chega idêntico");
  if (SHOTS) await home.screenshot({ path: pathJoin(SHOTS, "baixou.png") });
  const guess = (password) => fetch(`${BASE}/api/app/unlock`, { method: "POST", body: JSON.stringify({ password }) }).then((r) => r.status);
  for (let i = 0; i < 8; i++) assert.equal(await guess("chute"), 401);
  assert.equal(await guess("senha-do-app"), 429, "chutes demais bloqueiam");
  step("download do app só com a senha, arquivo idêntico e limite de tentativas");

  // --- Transmissor ---
  const inbox = [];
  const owner = new WebSocket(`${BASE.replace("http", "ws")}/api/owner/ws`, { headers: { ...AUTH, "X-App": "9.9" } });
  owner.on("message", (d) => inbox.push(JSON.parse(d)));
  const last = (type) => inbox.findLast((m) => m.type === type);
  const hello = await until("hello do transmissor", () => last("hello"));
  assert.match(hello.link, /\/v\/[\w-]{22}$/);
  const link = hello.link;
  const people = () => last("presence")?.viewers.map((v) => v.name) ?? [];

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
  const title = (page, t) => until(`tela "${t}"`, async () => (await page.textContent("#cover-title")) === t && page.isVisible("#cover"))
    .catch(async (e) => { throw new Error(`${e.message}; a página mostra: ${(await page.innerText("body")).replace(/\s+/g, " ").slice(0, 200)}`); });
  const gate = (page, t) => until(`aviso "${t}"`, async () => (await page.isVisible("#gate")) && (await page.textContent("#gate-title")) === t);

  const ana = await join("Ana", link, { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
  await title(ana, "Aguardando a transmissão");
  await until("presença", () => people().includes("Ana"));
  step("quem chega antes espera na página e aparece na lista");

  // --- Avisos ---
  const wsv = new WebSocket(`${BASE.replace("http", "ws")}/api/watch?t=${link.split("/v/")[1]}&name=Robo`);
  let pushKey;
  wsv.on("message", (d) => { const m = JSON.parse(d); if (m.type === "hello") pushKey = m.pushKey; });
  await until("chave de avisos", () => pushKey);
  const P = `http://127.0.0.1:${PUSH_PORT}`;
  for (const endpoint of [`${P}/vivo`, `${P}/vivo`, `${P}/morto`, `${P}/desistiu`, "https://exemplo.com/x", "http://fcm.googleapis.com/x"]) wsv.send(JSON.stringify({ type: "push", endpoint }));
  wsv.send(JSON.stringify({ type: "push", endpoint: `${P}/desistiu`, on: false }));
  await until("inscrições", () => last("presence")?.alerts === 2);
  wsv.close();
  await until("robô saiu", () => !people().includes("Robo"));

  await publish();
  await until("avisos enviados", () => pushed.length === 2);
  const [, jwt, k] = pushed[0].headers.authorization.match(/^vapid t=(\S+), k=(\S+)$/);
  assert.equal(k, pushKey);
  const raw = Buffer.from(k, "base64url");
  const pub = createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: raw.subarray(1, 33).toString("base64url"), y: raw.subarray(33).toString("base64url") } });
  const [h, p, sig] = jwt.split(".");
  assert.ok(verify("sha256", Buffer.from(`${h}.${p}`), { key: pub, dsaEncoding: "ieee-p1363" }, Buffer.from(sig, "base64url")));
  const claims = JSON.parse(Buffer.from(p, "base64url"));
  assert.equal(claims.aud, P);
  assert.equal(claims.sub, BASE);
  await until("inscrição morta removida", () => last("presence")?.alerts === 1);
  step("ao começar, avisa os inscritos, com assinatura válida, e esquece quem não existe mais");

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
  assert.equal(await ana.evaluate(() => document.querySelector("#stage").classList.contains("fill")), false);
  assert.equal(await bia.evaluate(() => document.querySelector("#stage").classList.contains("fill")), true);
  for (const width of [390, 340]) {
    await ana.setViewportSize({ width, height: 844 });
    for (const off of [false, true]) {
      const right = await ana.evaluate((off) => {
        document.querySelector("#mute").classList.toggle("off", off);
        return Math.max(...[...document.querySelectorAll(".top > *, .bar > *")].map((e) => e.getBoundingClientRect().right));
      }, off);
      assert.ok(right <= width, `botões cabem em ${width} px (som ${off ? "desligado" : "ligado"}): ${right}`);
    }
  }
  await ana.evaluate(() => document.querySelector("#mute").classList.remove("off"));
  await ana.setViewportSize({ width: 390, height: 844 });
  await bia.click("#heart");
  await until("coração no app", () => last("heart"));
  await until("coração na outra página", () => ana.locator("#hearts svg").count());
  step("reações chegam a todos; o vídeo preenche a tela ou aparece inteiro, conforme o formato");
  for (const [w, t] of [["Beto", "O som está ótimo daqui"], ["Tia Lu", "Mostra o cachorro de perto"]]) { const x = await join(w); await until("entrou", () => people().includes(w)); await x.fill("#text", t); await x.press("#text", "Enter"); await until("falou", () => last("chat").text === t); await x.close(); await until("saiu", () => !people().includes(w)); }
  await shot(ana, "celular"); await shot(bia, "computador");

  await post("pause");
  await title(ana, "Transmissão pausada");
  await publish();
  await playing(ana); await playing(bia);
  assert.equal(pushed.length, 2, "voltar de uma pausa curta não avisa de novo");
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
  // --- Segundo aparelho, com chave própria ---
  const inbox2 = [];
  const auth2 = { Authorization: `Bearer ${KEY2}` };
  const register = (key, body) => fetch(`${BASE}/api/owner/register`, {
    method: "POST", headers: { Authorization: `Bearer ${key}` }, body: JSON.stringify(body),
  }).then((r) => r.status);
  assert.equal((await fetch(`${BASE}/api/owner/pause`, { method: "POST", headers: auth2 })).status, 401, "sem cadastro não entra");
  assert.equal(await register(KEY2, { name: "Quintal", code: "errado" }), 403);
  assert.equal(await register(KEY2, { name: " ", code: CODE }), 400);
  assert.equal(await register(KEY2, { name: "Quintal", code: CODE }), 200);
  assert.equal(await register(KEY2, { name: "Quintal da Lu", code: CODE }), 200, "repetir troca o nome");
  assert.equal(await register("terceira-chave-de-teste-01", { name: "Outra", code: CODE }), 403, "limite de celulares");
  assert.equal(await register(KEY, { name: "Sala" }), 200, "o celular original não precisa do código");
  const owner2 = new WebSocket(`${BASE.replace("http", "ws")}/api/owner/ws`, { headers: { ...auth2, "X-App": "0.10" } });
  owner2.on("message", (d) => inbox2.push(JSON.parse(d)));
  const hello2 = await until("hello do segundo aparelho", () => inbox2.find((m) => m.type === "hello"));
  assert.match(hello2.link, /\/v\/[\w-]{30}$/);
  assert.equal(hello2.live, false, "a transmissão do primeiro não aparece no segundo");
  await fetch(`${BASE}/api/owner/pause`, { method: "POST", headers: auth2 });
  assert.notEqual(last("live").live, false, "pausar o segundo não pausa o primeiro");
  let outro = await join("Outro", hello2.link);
  const people2 = () => inbox2.findLast((m) => m.type === "presence")?.viewers.map((v) => v.name) ?? [];
  await until("espectador do segundo", () => people2().includes("Outro"));
  assert.ok(!people().includes("Outro"));
  // Só a resposta do servidor muda a capa; o nome da câmera pode chegar antes da conexão.
  await title(outro, "Aguardando a transmissão");
  assert.equal(await outro.textContent("#camera"), "Quintal da Lu");
  await outro.fill("#text", "só no segundo"); await outro.press("#text", "Enter");
  await until("chat do segundo", () => inbox2.some((m) => m.type === "chat" && m.text === "só no segundo"));
  assert.ok(!inbox.some((m) => m.text === "só no segundo"));
  assert.equal((await fetch(`${hello2.link}/app.webmanifest`).then((r) => r.json())).name, "Quintal da Lu");
  assert.equal((await fetch(`${BASE}/api/camera?t=${"x".repeat(30)}`).then((r) => r.json())).name, "");
  await gate(await join("Curioso", `${BASE}/v/${hello2.link.slice(-22)}`), "Este link não vale mais");
  step("cada celular se cadastra e ganha link, pessoas, conversa e pausa separados do primeiro");

  const { link: link2 } = await post("revoke");
  assert.notEqual(link2, link);
  for (const p of [ana, caio, davi]) await gate(p, "Este link não vale mais");
  await until("fluxos cortados", () => [...sfu.stats.sessions.values()].every((s) => !s.subs.size));
  assert.ok(sfu.stats.forced >= forced + 3);
  assert.deepEqual(people(), []);
  assert.equal(last("presence").alerts, 0, "o link antigo leva junto os avisos");
  assert.deepEqual(people2(), ["Outro"], "revogar um link não mexe no outro");

  // --- Administração ---
  assert.equal((await fetch(`${BASE}/api/admin/cameras`)).status, 401);
  assert.equal((await fetch(`${BASE}/api/admin/login`, { method: "POST", headers: { Origin: "https://outro.site" }, body: '{"password":"senha-admin"}' })).status, 403);
  const admin = await (await browser.newContext({ viewport: { width: 1180, height: 760 }, deviceScaleFactor: 2 })).newPage();
  admin.on("pageerror", (e) => errors.push(String(e)));
  await admin.goto(`${BASE}/admin`);
  await admin.fill("#password", "errada"); await admin.click("#login button");
  await until("senha errada no admin", async () => (await admin.textContent("#login-error")) === "Senha incorreta");
  await admin.fill("#password", "senha-admin"); await admin.click("#login button");
  const row = (name) => admin.locator("#cameras li", { hasText: name });
  const says = (name, text) => until(`${name}: ${text}`, async () => {
    if ((await row(name).count()) && (await row(name).textContent()).includes(text)) return true;
    await admin.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    return false;
  });
  // Completada até passar do limite das mensagens comuns: uma cena detalhada pode chegar lá.
  const picture = Buffer.concat([await outro.screenshot({ type: "jpeg", quality: 50 }), Buffer.alloc(60_000)]).toString("base64");
  owner.on("message", (d) => { if (JSON.parse(d).type === "snap") owner.send(JSON.stringify({ type: "thumb", jpeg: picture })); });
  owner.send(JSON.stringify({ type: "remote", start: false, thumb: true }));
  owner.send(JSON.stringify({ type: "battery", level: 82, charging: true }));
  owner2.send(JSON.stringify({ type: "battery", level: 14, charging: false }));
  owner2.send(JSON.stringify({ type: "battery", level: 900 }));
  await says("Sala", "Ao vivo"); await until("1 esperando", () => row("Quintal da Lu").getByTitle("1 pessoa esperando").count());
  await says("Sala", "82%"); await says("Quintal da Lu", "14%");
  await until("miniatura", () => admin.evaluate(() => document.querySelector(".live .pic").naturalWidth > 0));
  assert.equal((await fetch(`${BASE}/api/admin/thumb?id=`)).status, 401);
  const [tv] = await Promise.all([admin.waitForEvent("popup"), row("Sala").getByText("Assistir").click()]);
  tv.on("pageerror", (e) => errors.push(String(e)));
  await playing(tv);
  await until("administrador visível para quem transmite", () => people().includes("Administrador"));
  await tv.close();
  // --- Som, chat e bateria ---
  const rita = await join("Rita", link2, { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
  await playing(rita);
  await until("bateria na página", async () => (await rita.locator("#battery").getAttribute("aria-label")) === "Bateria da câmera em 82%, na tomada");
  owner.send(JSON.stringify({ type: "battery", level: 9, charging: false }));
  await until("bateria acompanha", async () => (await rita.textContent("#battery-n")) === "9%");
  assert.equal(await row("Sala").getByLabel("Desligar o som de Sala").count(), 0, "app antigo: sem botão de som");
  const phoneSound = (sound, canSound) => owner.send(JSON.stringify({ type: "remote", start: false, thumb: true, sound, canSound }));
  owner.on("message", (d) => { const m = JSON.parse(d); if (m.type === "sound") phoneSound(m.on, true); });
  phoneSound(true, true);
  const press = async (label) => {
    await until(label, async () => {
      await admin.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      return row("Sala").getByLabel(label).count();
    });
    await row("Sala").getByLabel(label).click();
  };
  await press("Desligar o som de Sala");
  await until("quem assiste sabe que está sem som", () => rita.isVisible("#silent"));
  await press("Desligar o chat de Sala");
  await until("chat some", async () => (await rita.isVisible("#chat-off")) && !(await rita.isVisible("#say")));
  await until("app sabe do chat", () => last("chat_on")?.on === false);
  await until("botões marcados", async () => (await row("Sala").locator(".tools .off").count()) === 2);
  await shot(rita, "sem-chat");
  if (SHOTS) {
    await admin.screenshot({ path: pathJoin(SHOTS, "admin-som.png") });
    await admin.setViewportSize({ width: 390, height: 780 }); await admin.screenshot({ path: pathJoin(SHOTS, "admin-som-cel.png") });
    await admin.setViewportSize({ width: 1180, height: 760 });
  }
  const said = inbox.filter((m) => m.type === "chat").length;
  owner.send(JSON.stringify({ type: "chat", text: "furando" }));
  await rita.evaluate(() => { document.querySelector("#text").value = "furando"; document.querySelector("#say").requestSubmit(); });
  await until("recusa avisada", () => last("notice")?.text.includes("desligou o chat"));
  await sleep(500);
  assert.equal(inbox.filter((m) => m.type === "chat").length, said, "com o chat desligado, nada passa");
  const lia = await join("Lia", link2);
  await until("quem chega já encontra desligado", () => lia.isVisible("#chat-off"));
  await lia.close();
  await row("Sala").getByLabel("Mais opções de Sala").click();
  assert.equal(await admin.isChecked("#more-chat"), false);
  if (SHOTS) await admin.screenshot({ path: pathJoin(SHOTS, "admin-som-mais.png") });
  await admin.click("#more-chat"); await admin.click("#more-sound");
  await until("som e chat de volta", async () => (await rita.isVisible("#say")) && !(await rita.isVisible("#silent")));
  await admin.click("#more-close");
  await rita.fill("#text", "Voltou"); await rita.press("#text", "Enter");
  await until("chat funciona de novo", () => last("chat").text === "Voltou");
  await shot(rita, "bateria");
  phoneSound(false, false);
  await sleep(300);
  const askSound = await admin.evaluate(() => fetch("/api/admin/sound", { method: "POST", body: JSON.stringify({ id: "", on: true }) }).then((r) => r.status));
  assert.equal(askSound, 409, "sem autorização do dono, ninguém abre o som de longe");
  phoneSound(true, true);
  await rita.close(); await until("Rita saiu", () => !people().includes("Rita"));
  owner.send(JSON.stringify({ type: "battery", level: 82, charging: true }));
  step("som e chat pelo painel; bateria da câmera para quem assiste");
  // --- Hibernação ---
  await until("ninguém assistindo", () => people().length === 0);
  const warned = pushed.length;
  const sleep9 = () => fetch(`${BASE}/api/owner/sleep`, { method: "POST", headers: AUTH }).then((r) => r.status);
  const places = () => admin.locator("#cameras .name").allTextContents();
  const onAir = await places();
  assert.equal(await sleep9(), 200);
  await until("lua no cartão", async () => {
    await admin.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    return row("Sala").getByRole("img", { name: "Pronta, liga quando alguém entrar" }).count();
  });
  assert.equal(await row("Sala").getByLabel("Ligar a câmera e assistir Sala").count(), 1);
  assert.deepEqual(onAir, ["Quintal da Lu", "Sala"], "ordem alfabética");
  assert.deepEqual(await places(), onAir, "sair do ar não muda a câmera de lugar");
  assert.equal(await row("Sala").getByLabel("Parar a transmissão de Sala").count(), 1);
  if (SHOTS) {
    await admin.setViewportSize({ width: 390, height: 780 }); await admin.screenshot({ path: pathJoin(SHOTS, "admin-hiberna.png") });
    await admin.setViewportSize({ width: 1180, height: 760 });
  }
  const zeca = await join("Zeca", link2);
  await title(zeca, "Abrindo a câmera");
  await until("o celular fica sabendo que alguém entrou", () => people().includes("Zeca"));
  assert.equal(await sleep9(), 409, "não hiberna com alguém na sala");
  await publish();
  await playing(zeca);
  assert.equal(pushed.length, warned, "acordar não manda aviso de início");
  await zeca.close(); await until("Zeca saiu", () => !people().includes("Zeca"));
  assert.equal(await sleep9(), 200);
  await post("pause");
  const tarde = await join("Tarde", link2);
  await title(tarde, "Aguardando a transmissão");
  await publish(); await playing(tarde); await tarde.close();
  step("hibernar sem ninguém, acordar quando alguém entra e pausar enquanto hiberna");
  assert.equal(await row("Quintal da Lu").getByText("Ligar").count(), 0, "sem autorização do dono, não há botão");
  owner2.send(JSON.stringify({ type: "remote", start: true }));
  await says("Quintal da Lu", "Em espera");
  if (SHOTS) {
    await admin.screenshot({ path: pathJoin(SHOTS, "admin.png") });
    await admin.setViewportSize({ width: 390, height: 780 }); await admin.screenshot({ path: pathJoin(SHOTS, "admin-cel.png") });
    await admin.setViewportSize({ width: 1180, height: 760 });
  }
  await row("Quintal da Lu").getByText("Ligar").click();
  await until("ordem de ligar", () => inbox2.some((m) => m.type === "command" && m.live === true));
  assert.ok(!inbox.some((m) => m.type === "command"), "a ordem vai só para aquela câmera");
  await admin.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: BASE });
  for (const name of ["Sala", "Quintal da Lu"]) {
    await row(name).getByLabel(`Convidar para ${name}`).click();
    await admin.click("#invite-copy");
    await until("link copiado", async () => (await admin.textContent("#invite-done")) === "Link copiado.");
    const copied = await admin.evaluate(() => navigator.clipboard.readText());
    assert.ok(copied.startsWith(`${BASE}/v/`) && !copied.includes("#"), copied);
    const info = await (await browser.newContext()).newPage();
    await info.goto(copied);
    await until(`o link de ${name} abre a câmera certa`, async () => (await info.textContent("body")).includes(name));
    await info.context().close();
    if (SHOTS) {
      await admin.setViewportSize({ width: 390, height: 780 });
      await admin.screenshot({ path: pathJoin(SHOTS, "admin-convidar.png") });
      await admin.setViewportSize({ width: 1180, height: 760 });
    }
    await admin.click("#invite-close");
  }
  // Trocar o link pelo painel: o antigo morre, o app recebe o novo e a outra câmera não é afetada.
  const card = row("Quintal da Lu"), oldLink = hello2.link;
  await card.getByLabel("Convidar para Quintal da Lu").click();
  await admin.click("#invite-renew");
  if (SHOTS) await admin.screenshot({ path: pathJoin(SHOTS, "admin-trocar.png") });
  await admin.click("#invite-renew-no");
  assert.equal(await admin.inputValue("#invite-link"), oldLink, "desistir mantém o link");
  await admin.click("#invite-renew"); await admin.click("#invite-renew-yes");
  await until("link novo à vista", async () => (await admin.textContent("#invite-done")) === "Pronto. Este é o link novo.");
  const renewed = await admin.inputValue("#invite-link");
  assert.match(renewed, /\/v\/[\w-]{30}$/); assert.notEqual(renewed, oldLink);
  await until("app recebe o link novo", () => inbox2.some((m) => m.type === "link" && m.link === renewed && m.byAdmin));
  await gate(outro, "Este link não vale mais");
  await gate(await join("Antigo", oldLink), "Este link não vale mais");
  outro = await join("Outro", renewed);
  await title(outro, "Aguardando a transmissão");
  hello2.link = renewed;
  assert.ok(!inbox.some((m) => m.type === "link" && m.byAdmin), "a outra câmera mantém o link");
  await admin.click("#invite-close");
  step("trocar o link pelo painel mata o antigo e mantém a câmera");
  const more = async (name, option) => {
    await row(name).getByLabel(`Mais opções de ${name}`).click();
    if (SHOTS) await admin.screenshot({ path: pathJoin(SHOTS, "admin-mais.png") });
    await admin.click(option);
    if (option !== "#more-block") return;
    // A janela fica aberta e mostra o resultado na própria câmera.
    await until("bloqueio à vista", async () => (await admin.textContent("#more-block")) === "Desbloquear câmera" && (await admin.textContent("#more-facts")).includes("Bloqueada"));
    if (SHOTS) await admin.screenshot({ path: pathJoin(SHOTS, "admin-bloqueada.png") });
    await admin.click("#more-close");
  };
  // Bloquear e desbloquear pela janela, sem trocar de lugar.
  const before = await places();
  await more("Quintal da Lu", "#more-block"); assert.deepEqual(await places(), before, "a ordem não muda");
  await row("Quintal da Lu").getByLabel("Mais opções de Quintal da Lu").click(); await admin.click("#more-block");
  await until("desbloqueada pela janela", async () => (await admin.textContent("#more-block")) === "Bloquear câmera");
  await admin.click("#more-close"); assert.deepEqual(await places(), before);
  await more("Quintal da Lu", "#more-block");
  await says("Quintal da Lu", "Bloqueada");
  await gate(outro, "Este link não vale mais");
  await until("app derrubado", () => owner2.readyState === WebSocket.CLOSED);
  assert.equal((await fetch(`${BASE}/api/owner/pause`, { method: "POST", headers: auth2 })).status, 403);
  assert.equal(await register(KEY2, { name: "Quintal da Lu", code: CODE }), 403, "recadastrar não contorna");
  assert.equal(last("live").live, true, "a outra câmera segue no ar");
  if (SHOTS) await admin.screenshot({ path: pathJoin(SHOTS, "admin2.png") });
  assert.equal(await row("Quintal da Lu").locator(".battery").isVisible(), false);
  // Bloqueado, o celular continua tentando entrar e informa a bateria no próprio pedido.
  const refusedWs = await new Promise((r) => {
    const w = new WebSocket(`${BASE.replace("http", "ws")}/api/owner/ws`, { headers: { ...auth2, "X-Battery": "57+", "X-App": "0.9" } });
    w.once("unexpected-response", (_, res) => { r(res.statusCode); w.terminate(); }); w.on("error", () => {});
  });
  assert.equal(refusedWs, 403);
  await says("Quintal da Lu", "57%"); await says("Quintal da Lu", "App 0.9, desatualizado"); await says("Quintal da Lu", "Bloqueada");
  await row("Quintal da Lu").getByText("Desbloquear").click();
  await says("Quintal da Lu", "Desligada");
  const owner3 = new WebSocket(`${BASE.replace("http", "ws")}/api/owner/ws`, { headers: auth2 });
  const back = await new Promise((r) => owner3.once("message", (d) => r(JSON.parse(d))));
  assert.equal(back.link, hello2.link, "desbloquear mantém o link");
  step("admin: senha, lista, bateria, miniatura, assistir, bloquear corta tudo e desbloquear mantém o link");
  const novo2 = await fetch(`${BASE}/api/owner/revoke`, { method: "POST", headers: auth2 }).then((r) => r.json());
  assert.match(novo2.link, /\/v\/[\w-]{30}$/);
  assert.notEqual(novo2.link, hello2.link);
  owner3.close();
  await says("Quintal da Lu", "Desligada");
  await admin.click("#open"); await until("pausado", async () => (await fetch(`${BASE}/api/owner/register`, {
    method: "POST", headers: { Authorization: "Bearer quarta-chave-de-teste-02" }, body: JSON.stringify({ name: "X", code: CODE }),
  }).then((r) => r.json())).error.includes("pausados"));
  await more("Quintal da Lu", "#more-block"); await says("Quintal da Lu", "Bloqueada");
  await more("Quintal da Lu", "#more-remove"); // Bloqueada também pode ser excluída.
  await until("câmera excluída", async () => (await row("Quintal da Lu").count()) === 0);
  assert.equal(await register(KEY2, { name: "Volta", code: CODE }), 403, "cadastros pausados");
  assert.equal(await register(KEY, { name: "Sala" }), 200, "pausa não afeta quem já existe");
  await admin.click("#open");
  await until("liberado", async () => (await register(KEY2, { name: "Volta", code: CODE })) === 200);
  await admin.click("#logout");
  await until("saiu", () => admin.isVisible("#login"));
  step("admin: excluir abre vaga e pausar barra só cadastros novos");
  step("revogar derruba todos na hora e corta o vídeo no servidor");

  await gate(await join("Ana"), "Este link não vale mais");
  const nova = await join("Nova", link2, { viewport: { width: 844, height: 390 }, deviceScaleFactor: 2 });
  await playing(nova);
  assert.equal((await fetch(`${link2}/app.webmanifest`).then((r) => r.json())).start_url, new URL(link2).pathname);
  await nova.fill("#text", "Cheguei agora, o que perdi?"); await nova.press("#text", "Enter");
  await sleep(1500); await shot(nova, "deitado");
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
  pushServer.close();
  await sleep(500);
  rmSync(state, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
