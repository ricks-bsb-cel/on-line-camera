const $ = (id) => document.getElementById(id);
const token = location.pathname.match(/^\/v\/([\w-]+)$/)?.[1];
const video = $("video");

let ws, pc, iceServers = [];
let name = "", myId = "", pushKey = "", camera = "";
let live = false, ended = false, chatOn = true;
let round = 0;            // identifica a assinatura atual; respostas antigas são ignoradas
let wsDelay = 1000, subDelay = 2000, subTimer, wsTimer, pongAt = 0;

// ---------- Telas ----------

function closeGate(title, text) {
  ended = true;
  clearTimeout(wsTimer);
  clearTimeout(subTimer);
  dropPeer();
  $("room").hidden = true;
  $("ios").hidden = true;
  $("gate").hidden = false;
  $("join-fields").hidden = true;
  $("gate-title").textContent = title;
  $("gate-text").textContent = text;
}

function cover(title, text = "") {
  $("cover").hidden = !title;
  $("cover-title").textContent = title ?? "";
  $("cover-text").textContent = text;
  $("badge").hidden = !!title;
}

const waking = () => cover("Abrindo a câmera", "Ela estava descansando. Leva alguns segundos.");
const waiting = () => cover("Aguardando a transmissão", `O vídeo aparece aqui assim que ela começar.${chatOn ? " Enquanto isso, dá para conversar." : ""}`);

function showCamera(title) {
  camera = title || "";
  document.title = camera ? `${camera} ao vivo` : "Transmissão ao vivo";
  $("camera").textContent = camera;
  $("camera").hidden = !camera;
  if (camera && !ended && !$("join-fields").hidden) $("gate-title").textContent = camera;
}

function showPhone({ battery, sound }) {
  $("battery").hidden = !battery;
  if (battery) {
    const { level, charging } = battery;
    $("battery").classList.toggle("low", level < 20 && !charging);
    $("battery").setAttribute("aria-label", `Bateria da câmera em ${level}%${charging ? ", na tomada" : ""}`);
    $("battery-fill").style.width = `${level}%`;
    $("battery-n").textContent = `${level}%`;
    $("battery-bolt").style.display = charging ? "" : "none";
  }
  $("silent").hidden = sound !== false;
}

function showChat(on) {
  chatOn = on !== false;
  $("room").classList.toggle("no-chat", !chatOn);
  $("chat-off").hidden = chatOn;
  if (chatOn) $("messages").scrollTop = $("messages").scrollHeight;
}

/** A mesma pessoa mantém a mesma cor. */
const color = (who) => "c" + [...who].reduce((n, c) => (n * 31 + c.codePointAt(0)) % 9973, 7) % 6;

function addLine(cls, who, text) {
  const list = $("messages");
  const atEnd = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
  const li = document.createElement("li");
  li.className = cls;
  if (who) {
    const b = document.createElement("span");
    b.className = "who";
    b.textContent = who;
    li.append(b);
  }
  li.append(text);
  list.append(li);
  while (list.children.length > 300) list.firstChild.remove();
  if (atEnd) list.scrollTop = list.scrollHeight;
}

// ---------- Vídeo ----------

function dropPeer() {
  round++;
  clearTimeout(subTimer);
  pc?.close();
  pc = null;
}

function subscribe() {
  dropPeer();
  if (!live || ended || ws?.readyState !== WebSocket.OPEN) return;
  if (!video.videoWidth) cover("Conectando ao vídeo");
  send({ type: "subscribe", n: round });
  subTimer = setTimeout(retrySubscribe, 15000);
}

function retrySubscribe() {
  clearTimeout(subTimer);
  if (!live || ended) return;
  cover("Reconectando ao vídeo", "A conexão de quem transmite pode estar instável.");
  dropPeer();
  subTimer = setTimeout(subscribe, subDelay);
  subDelay = Math.min(subDelay * 1.6, 10000);
}

async function onOffer(msg) {
  if (msg.n !== round) return;
  const mine = round;
  const peer = (pc = new RTCPeerConnection({ iceServers, bundlePolicy: "max-bundle" }));
  const stream = new MediaStream();
  peer.ontrack = (e) => {
    // Atraso mínimo: não acumula reserva de vídeo além do necessário.
    if ("jitterBufferTarget" in e.receiver) e.receiver.jitterBufferTarget = 0;
    stream.addTrack(e.track);
    if (video.srcObject !== stream) video.srcObject = stream;
    play();
  };
  peer.onconnectionstatechange = () => {
    if (peer === pc && peer.connectionState === "failed") retrySubscribe();
  };
  try {
    await peer.setRemoteDescription({ type: "offer", sdp: msg.sdp });
    await peer.setLocalDescription(await peer.createAnswer());
    if (mine === round) send({ type: "answer", n: mine, sdp: peer.localDescription.sdp });
  } catch (e) {
    console.error(e);
    if (mine === round) retrySubscribe();
  }
}

async function play() {
  try {
    await video.play();
  } catch {
    // O navegador bloqueou o som: começa mudo e deixa o botão à vista.
    video.muted = true;
    video.play().catch(() => {});
  }
  showMute();
}

function showMute() {
  $("mute").hidden = false;
  $("mute").classList.toggle("off", video.muted);
  $("mute").setAttribute("aria-label", video.muted ? "Ligar som" : "Desligar som");
}

// ---------- Enquadramento ----------

let fillChoice = null; // escolha manual, por toque duplo

/** Preenche a tela quando o corte é pequeno; senão, mostra tudo sobre um fundo desfocado. */
function frame() {
  const { videoWidth: w, videoHeight: h } = video, box = $("stage").getBoundingClientRect();
  if (!w || !h || !box.height) return;
  const ratio = w / h / (box.width / box.height);
  $("stage").classList.toggle("fill", fillChoice ?? Math.max(ratio, 1 / ratio) < 1.55);
}
video.addEventListener("resize", () => { fillChoice = null; frame(); });
let upright = innerHeight > innerWidth;
addEventListener("resize", () => {
  if (upright !== innerHeight > innerWidth) { upright = !upright; fillChoice = null; }
  frame();
});
$("stage").addEventListener("dblclick", () => {
  fillChoice = !$("stage").classList.contains("fill");
  frame();
});
const blur = $("blur").getContext("2d");
setInterval(() => {
  if (!document.hidden && video.videoWidth && !$("stage").classList.contains("fill")) blur.drawImage(video, 0, 0, 48, 48);
}, 700);

// O teclado do celular cobre a página: sobe a conversa sem encolher o vídeo.
const vv = window.visualViewport;
const keyboard = () => {
  const covered = Math.max(0, innerHeight - vv.height - vv.offsetTop);
  $("room").style.setProperty("--keyboard", `${vv.scale > 1.05 || covered < 60 ? 0 : covered}px`);
};
vv?.addEventListener("resize", keyboard);
vv?.addEventListener("scroll", keyboard);

// ---------- Avisos ----------

const isApple = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const installed = matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
const canPush = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
let wantAlert = false;

async function syncPush(key) {
  if (!canPush || Notification.permission !== "granted" || location.hash === "#admin") return;
  try {
    // Um registro por câmera, para o aviso de uma não tomar o lugar do de outra. Só a original usa a raiz.
    const own = token.length === 30;
    const reg = await navigator.serviceWorker.register("/sw.js", { scope: own ? location.pathname : "/" });
    const worker = reg.active ?? reg.waiting ?? reg.installing;
    if (worker && worker.state !== "activated") {
      await new Promise((ok) => worker.addEventListener("statechange", () => worker.state === "activated" && ok()));
    }
    let sub = await reg.pushManager.getSubscription();
    if (!wantAlert) {
      if (sub) send({ type: "push", endpoint: sub.endpoint, on: false });
      await sub?.unsubscribe();
      return;
    }
    const raw = Uint8Array.from(atob(key.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
    const current = sub?.options.applicationServerKey && new Uint8Array(sub.options.applicationServerKey);
    if (sub && String(current) !== String(raw)) { await sub.unsubscribe(); sub = null; }
    sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: raw });
    const cache = await caches.open("convite");
    if (!own) await cache.put("/link", new Response(location.pathname));
    await cache.put(`/nome${own ? location.pathname : "/"}`, new Response(camera));
    send({ type: "push", endpoint: sub.endpoint, on: true });
  } catch (e) {
    console.error(e);
    if (wantAlert) addLine("notice", "", "Não consegui ativar o aviso neste navegador.");
  }
}

function heartUp() {
  const box = $("hearts");
  if (box.children.length > 25) return;
  const one = $("heart").firstElementChild.cloneNode(true);
  one.addEventListener("animationend", () => one.remove());
  box.append(one);
}

// Detecta imagem congelada (celular sem rede): a conexão com o servidor continua de pé.
let lastFrames = 0, stalledFor = 0;
setInterval(async () => {
  const peer = pc;
  if (!peer || peer.connectionState !== "connected") return;
  let frames = 0;
  for (const s of (await peer.getStats()).values()) {
    if (s.type === "inbound-rtp" && s.kind === "video") frames = s.framesDecoded ?? 0;
  }
  if (peer !== pc) return;
  if (frames > 0 && frames !== lastFrames) {
    stalledFor = 0;
    subDelay = 2000;
    clearTimeout(subTimer);
    cover(null);
  } else if (++stalledFor === 4) {
    cover("Imagem interrompida", "Voltará sozinha quando a conexão se recuperar.");
  } else if (stalledFor >= 12) {
    stalledFor = 0;
    retrySubscribe();
  }
  lastFrames = frames;
}, 1000);

// ---------- Conexão ----------

function send(msg) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function connect() {
  clearTimeout(wsTimer);
  const url = new URL("/api/watch", location.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("t", token);
  url.searchParams.set("name", name);
  const sock = (ws = new WebSocket(url));
  pongAt = Date.now();

  sock.onmessage = (e) => {
    if (sock !== ws) return;
    pongAt = Date.now();
    if (e.data === "pong") return;
    const msg = JSON.parse(e.data);
    switch (msg.type) {
      case "hello":
        wsDelay = 1000;
        myId = msg.id;
        iceServers = msg.iceServers;
        live = msg.live;
        showChat(msg.chat);
        showPhone(msg);
        live ? subscribe() : (dropPeer(), msg.sleeping ? waking() : waiting());
        pushKey = msg.pushKey;
        showCamera(msg.camera);
        syncPush(pushKey);
        break;
      case "name": showCamera(msg.name); syncPush(pushKey); break;
      case "live":
        live = true;
        subDelay = 2000;
        subscribe();
        break;
      case "offline":
        live = false;
        dropPeer();
        video.srcObject = null;
        $("mute").hidden = true;
        if (msg.sleeping) waking();
        else cover("Transmissão pausada", "Pode deixar esta página aberta: o vídeo volta sozinho.");
        break;
      case "offer": onOffer(msg); break;
      case "sub_error": if (msg.n === round) retrySubscribe(); break;
      case "count": $("count").hidden = false; $("count-n").textContent = msg.count; break;
      case "chat": addLine(msg.owner ? "owner" : color(msg.name), msg.from === myId ? "Você" : msg.name, msg.text); break;
      case "chat_on": showChat(msg.on); break;
      case "phone": showPhone(msg); break;
      case "heart": if (msg.from !== myId) heartUp(); break;
      case "notice": addLine("notice", "", msg.text); break;
    }
  };

  sock.onclose = (e) => {
    if (sock !== ws || ended) return;
    if (e.code === 4001 || e.code === 4003) {
      return closeGate("Este link não vale mais", "Peça um link novo a quem está transmitindo.");
    }
    if (e.code === 4002) return closeGate("Transmissão lotada", "Espere alguém sair e recarregue a página.");
    if (e.code === 4004) return closeGate("Você saiu da transmissão", "Quem transmite removeu você da sala.");
    if (!pc) cover("Reconectando", "Verifique sua internet.");
    wsTimer = setTimeout(connect, wsDelay);
    wsDelay = Math.min(wsDelay * 1.7, 15000);
  };
}

setInterval(() => {
  if (ended || ws?.readyState !== WebSocket.OPEN) return;
  if (Date.now() - pongAt > 45000) {
    // Conexão morta sem aviso (troca de rede): abandona e abre outra.
    const old = ws;
    ws = null;
    old.close();
    connect();
  } else ws.send("ping");
}, 20000);

// ---------- Download do app (página inicial) ----------

async function downloadPage() {
  $("gate").hidden = true;
  $("get").hidden = false;
  document.title = "On-line Camera";
  const app = await fetch("/api/app").then((r) => r.json()).catch(() => null);
  if (isApple || !app?.ready) {
    $("get-fields").hidden = true;
    $("get-text").textContent = isApple
      ? "O app de transmissão é só para Android. No iPhone dá para assistir, pelo link que você receber."
      : "O download do app não está disponível agora.";
    return;
  }
  $("get-button").textContent = `Baixar para Android (${Math.round(app.size / 1e6)} MB)`;
  $("get-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    $("get-error").hidden = true;
    $("get-button").disabled = true;
    try {
      const res = await fetch("/api/app/unlock", { method: "POST", body: JSON.stringify({ password: $("password").value }) });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      $("get-steps").hidden = false;
      location.href = data.url;
    } catch (err) {
      $("get-error").textContent = err instanceof TypeError ? "Sem conexão. Tente de novo." : err.message;
      $("get-error").hidden = false;
    }
    $("get-button").disabled = false;
  });
}

// ---------- Ações ----------

$("join").addEventListener("submit", (e) => {
  e.preventDefault();
  name = $("name").value.trim();
  if (!name || !token) return;
  try { localStorage.setItem("name", name); } catch {}
  wantAlert = !$("alert-row").hidden && $("alert").checked;
  try { localStorage.setItem("alert", wantAlert ? "1" : "0"); } catch {}
  $("gate").hidden = true;
  $("room").hidden = false;
  cover("Entrando");
  // O pedido precisa nascer do toque; a inscrição acontece quando o servidor responde.
  const asked = wantAlert && Notification.permission === "default" ? Notification.requestPermission().catch(() => {}) : null;
  connect();
  asked?.then(() => pushKey && syncPush(pushKey));
});

$("say").addEventListener("submit", (e) => {
  e.preventDefault();
  const text = $("text").value.trim();
  if (!text) return;
  if (ws?.readyState !== WebSocket.OPEN) return addLine("notice", "", "Sem conexão. A mensagem não foi enviada.");
  send({ type: "chat", text });
  $("text").value = "";
});

$("mute").addEventListener("click", () => {
  video.muted = !video.muted;
  video.play().catch(() => {});
  showMute();
});

$("full").hidden = !document.documentElement.requestFullscreen || installed;
$("full").addEventListener("click", () => {
  if (document.fullscreenElement) document.exitFullscreen();
  else document.documentElement.requestFullscreen().catch(() => {});
});

$("toggle-chat").addEventListener("click", () => {
  const quiet = $("room").classList.toggle("quiet");
  $("toggle-chat").setAttribute("aria-pressed", String(!quiet));
  if (!quiet) $("messages").scrollTop = $("messages").scrollHeight;
});

$("heart").addEventListener("click", () => {
  heartUp();
  send({ type: "heart" });
});

$("ios-open").addEventListener("click", () => { $("gate").hidden = true; $("ios").hidden = false; });
$("ios-close").addEventListener("click", () => { $("ios").hidden = true; $("gate").hidden = false; });

if (token) {
  try {
    $("name").value = localStorage.getItem("name") ?? "";
    $("alert").checked = localStorage.getItem("alert") !== "0";
  } catch {}
  $("alert-row").hidden = !canPush || (isApple && !installed) || Notification.permission === "denied";
  $("ios-open").hidden = !isApple || installed;
  if (location.hash === "#admin") {
    // Vindo da página de administração: entra direto e aparece com esse nome para quem transmite.
    name = "Administrador";
    $("gate").hidden = true;
    $("room").hidden = false;
    cover("Entrando");
    connect();
  }
  fetch(`/api/camera?t=${encodeURIComponent(token)}`).then((r) => r.json()).then((r) => camera || showCamera(r.name)).catch(() => {});
} else {
  downloadPage();
}
