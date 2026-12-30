const $ = (id) => document.getElementById(id);
let timer;

async function call(path, body) {
  const res = await fetch(`/api/admin/${path}`, body ? { method: "POST", body: JSON.stringify(body) } : {});
  const data = await res.json();
  if (res.ok) return data;
  throw Object.assign(new Error(data.error), { status: res.status, ready: data.ready });
}

const explain = (e) => (e.status ? e.message : "Sem conexão. Tente de novo.");

function showLogin(e) {
  clearInterval(timer);
  $("panel").hidden = true;
  $("more").close();
  $("invite").close();
  $("login").hidden = false;
  if (e?.ready === false) {
    $("login-error").textContent = "Falta cadastrar a senha ADMIN_PASSWORD no Cloudflare, com pelo menos 8 caracteres.";
    $("login-error").hidden = false;
  }
}

const people = (n) => (n === 1 ? "1 pessoa" : `${n} pessoas`);
const POLL_MS = 10000;
const LOW = 20;

const icon = {
  play: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5l11 7-11 7z" fill="currentColor" stroke="none"/></svg>',
  stop: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="7" width="10" height="10" rx="1.500" fill="currentColor" stroke="none"/></svg>',
  power: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v8M7 7a7 7 0 1 0 10 0"/></svg>',
  more: '<svg viewBox="0 0 24 24" aria-hidden="true"><g fill="currentColor" stroke="none"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></g></svg>',
  moon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20.500 14.200A8.500 8.500 0 0 1 9.800 3.500 8.500 8.500 0 1 0 20.500 14.200z" fill="currentColor" stroke="none"/></svg>',
  eye: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>',
  send: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 15V3M7.500 7.500 12 3l4.500 4.500M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7"/></svg>',
  mic: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.500 11.500a6.500 6.500 0 0 0 13 0M12 18v3"/></svg>',
  micOff: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.500 11.500a6.500 6.500 0 0 0 13 0M12 18v3M4 21 20 3"/></svg>',
  chat: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h16v11H10l-5 4v-4H4z"/></svg>',
  chatOff: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h16v11H10l-5 4v-4H4zM4 21 20 3"/></svg>',
  bolt: '<svg viewBox="0 0 10 14" aria-hidden="true"><path d="M6 0 0 8h4l-1 6 7-8H6z"/></svg>',
};

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

/** `html` é sempre um ícone fixo daqui; nomes de câmera entram só como texto. */
function button(cls, html, text, label, run) {
  const b = el("button", cls);
  b.type = "button";
  b.innerHTML = html;
  if (text) b.append(text);
  if (label) { b.setAttribute("aria-label", label); b.title = label; }
  b.onclick = run;
  return b;
}

const nameOf = (c) => c.name || (c.main ? "Celular original" : "Sem nome");

function state(c) {
  if (c.blocked) return "Suspensa";
  if (c.live) return "Ao vivo";
  if (c.sleeping && c.online) return "Pronta, liga quando alguém entrar";
  const waiting = c.viewers ? `, ${people(c.viewers)} esperando` : "";
  if (!c.online) return `Desligada${waiting}`;
  return `${c.remote?.start ? "Em espera" : "App aberto"}${waiting}`;
}

let latest = null;
/** 0.10 vem depois de 0.9: compara número por número. */
function outdated(c) {
  if (!c.app || !latest) return false;
  const a = c.app.split(".").map(Number), b = latest.split(".").map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) < (b[i] ?? 0);
  return false;
}

const tiles = new Map();
/** Câmeras com ordem de ligar ou parar em andamento, e até quando esperar. */
const pending = new Map();

function tileFor(c) {
  let t = tiles.get(c.id);
  if (t) return t;
  const li = el("li", "tile"), pic = el("img", "pic"), none = el("p", "none");
  const top = el("div", "line"), bottom = el("div", "line"), tag = el("div", "tag"), battery = el("div", "battery"), corner = el("div", "corner");
  const invite = button("invite", icon.send, "", "Convidar", () => openInvite(c.id));
  const ident = el("div", "ident"), name = el("strong", "name"), app = el("small", "app"), tools = el("div", "tools");
  pic.alt = "";
  pic.hidden = true;
  corner.append(battery, invite);
  top.append(tag, corner);
  ident.append(name, app);
  bottom.append(ident, tools);
  li.append(pic, none, top, bottom);
  t = { li, pic, none, tag, battery, invite, name, app, tools, drawn: "" };
  tiles.set(c.id, t);
  return t;
}

function paint(c) {
  const t = tileFor(c);
  const wait = pending.get(c.id);
  if (wait && (wait.on === c.live || Date.now() > wait.until)) pending.delete(c.id);
  const busyWith = pending.get(c.id);
  // Só redesenha o que mudou, para não tirar o foco nem piscar a imagem.
  const now = JSON.stringify([c, busyWith?.on, latest]);
  if (now === t.drawn) return t;
  t.drawn = now;
  t.camera = c;
  t.li.className = `tile ${c.live ? "live" : c.blocked || !c.online ? "quiet" : ""}`;
  t.name.textContent = nameOf(c);
  t.app.hidden = !c.app;
  t.app.textContent = `App ${c.app}${outdated(c) ? ", desatualizado" : ""}`;
  t.app.classList.toggle("old", outdated(c));
  const resting = c.sleeping && c.online && !c.live && !c.blocked;
  t.tag.classList.toggle("moon", resting);
  t.tag.title = resting ? state(c) : "";
  if (resting) {
    t.tag.innerHTML = icon.moon;
    t.tag.setAttribute("role", "img");
    t.tag.setAttribute("aria-label", state(c));
  } else {
    t.tag.textContent = state(c).split(",")[0];
    t.tag.removeAttribute("role");
    t.tag.removeAttribute("aria-label");
  }
  if (c.live || (c.viewers && !c.blocked)) {
    const n = el("span");
    n.innerHTML = icon.eye;
    n.append(String(c.viewers));
    n.title = `${people(c.viewers)} ${c.live ? "assistindo" : "esperando"}`;
    t.tag.append(n);
  }
  if (!c.live) {
    t.pic.hidden = true;
    t.pic.removeAttribute("src");
  }
  t.none.hidden = !c.live || !t.pic.hidden;
  t.none.textContent = c.thumb ? "Carregando a imagem" : "Para ver a miniatura, atualize o app deste celular";
  t.invite.hidden = !c.link;
  t.invite.setAttribute("aria-label", `Convidar para ${nameOf(c)}`);
  t.battery.hidden = !c.battery;
  if (c.battery) {
    const { level, charging } = c.battery;
    t.battery.className = `battery ${level < LOW && !charging ? "low" : ""}`;
    const box = el("i"), fill = el("b");
    fill.style.width = `${level}%`;
    box.append(fill);
    t.battery.replaceChildren(box, `${level}%`);
    if (charging) t.battery.insertAdjacentHTML("beforeend", icon.bolt);
    t.battery.title = `Bateria em ${level}%${charging ? ", na tomada" : ""}`;
  }
  const tools = [], name = nameOf(c), asleep = c.sleeping && c.online && !c.live;
  if ((c.live || asleep) && c.link) {
    const see = el("a", "watch");
    see.innerHTML = icon.play;
    // Entrar para assistir acorda a câmera. No cartão pequeno só cabe o ícone.
    if (asleep) see.title = "Assistir (liga a câmera)";
    if (asleep) see.setAttribute("aria-label", `Ligar a câmera e assistir ${name}`);
    else see.append("Assistir");
    see.href = `${c.link}#admin`;
    see.target = "_blank";
    see.rel = "noopener";
    tools.push(see);
  }
  if (c.remote && (c.live || asleep)) tools.push(button("", icon.stop, "", `Parar a transmissão de ${name}`, () => power(c, false)));
  else if (c.remote?.start) tools.push(button("", icon.power, busyWith ? "Ligando" : "Ligar", "", () => power(c, true)));
  const ordered = tools.length;
  if (c.live) {
    if (hasSound(c)) {
      const on = c.remote.sound, b = button(on ? "" : "off", on ? icon.mic : icon.micOff, "", `${on ? "Desligar" : "Ligar"} o som de ${name}`, () => sound(c.id, !on));
      b.disabled = !on && !c.remote.canSound;
      tools.push(b);
    }
    tools.push(button(c.chat ? "" : "off", c.chat ? icon.chat : icon.chatOff, "", `${c.chat ? "Desligar" : "Ligar"} o chat de ${name}`, () => act("chat", { id: c.id, on: !c.chat })));
  }
  if (busyWith) tools[ordered - 1]?.setAttribute("disabled", "");
  if (c.blocked) tools.push(button("", "", "Reativar", "", () => act("block", { id: c.id, on: false })));
  tools.push(button("", icon.more, "", `Mais opções de ${name}`, () => openMore(c.id)));
  t.tools.replaceChildren(...tools);
  return t;
}

/** App antigo não informa o som. */
const hasSound = (c) => typeof c.remote?.sound === "boolean";

async function sound(id, on) {
  await act("sound", { id, on });
  // Quem confirma a troca é o celular.
  for (const ms of [500, 2000]) setTimeout(() => act("cameras"), ms);
}

async function power(c, on) {
  // O celular leva alguns segundos para abrir a câmera.
  pending.set(c.id, { on, until: Date.now() + 30000 });
  if (!(await act("live", { id: c.id, on }))) pending.delete(c.id);
  for (const ms of [2000, 5000, 15000, 31000]) setTimeout(() => act("cameras"), ms);
}

function place(list, cameras) {
  const items = cameras.map((c) => paint(c).li);
  if (items.length !== list.children.length || items.some((li, i) => list.children[i] !== li)) list.replaceChildren(...items);
}

function draw({ cameras, paused, used, max, latest: newest }) {
  latest = newest;
  for (const c of cameras) c.thumb = !!(c.live && c.remote?.thumb);
  // Ordem fixa: se o cartão mudasse de lugar com o estado, outra câmera pareceria ser a que foi tocada.
  cameras.sort((a, b) => nameOf(a).localeCompare(nameOf(b), "pt-BR", { sensitivity: "base", numeric: true }) || a.at - b.at);
  const live = cameras.filter((c) => c.live);
  const ids = new Set(cameras.map((c) => c.id));
  for (const id of tiles.keys()) if (!ids.has(id)) tiles.delete(id);
  place($("grid"), cameras);
  $("title").textContent = !live.length ? "Nenhuma câmera ao vivo" : live.length === 1 ? "1 câmera ao vivo" : `${live.length} câmeras ao vivo`;
  document.title = live.length ? `${live.length} ao vivo, câmeras` : "Câmeras, administração";
  $("open").checked = !paused;
  $("slots").textContent = `${used} de ${max} cadastros usados.`;
  if ($("more").open) fillMore();
  live.filter((c) => c.thumb).forEach(thumb);
}

const loading = new Set();

/** O servidor pede a foto ao celular na hora; a anterior fica na tela até a nova chegar. */
function thumb(c) {
  if (loading.has(c.id)) return;
  loading.add(c.id);
  const img = new Image();
  img.onload = () => {
    loading.delete(c.id);
    const t = tiles.get(c.id);
    if (!t?.camera.live) return;
    // Já decodificada: troca sem piscar.
    t.pic.replaceWith(img);
    img.className = "pic";
    img.alt = "";
    t.pic = img;
    t.none.hidden = true;
  };
  img.onerror = () => loading.delete(c.id);
  img.src = `/api/admin/thumb?id=${encodeURIComponent(c.id)}&t=${Date.now()}`;
}

// ---------- Convidar ----------

let inviting = null;

function openInvite(id) {
  const c = tiles.get(id)?.camera;
  if (!c?.link) return;
  inviting = { id, name: nameOf(c), url: new URL(c.link, location.origin).href };
  $("invite-name").textContent = `Convidar para ${inviting.name}`;
  $("invite-link").value = inviting.url;
  $("invite-send").hidden = !navigator.share;
  $("invite-copy").classList.toggle("main", !navigator.share);
  $("invite-done").textContent = "";
  askRenew(false);
  if (!$("invite").open) $("invite").showModal();
}

$("invite-send").addEventListener("click", async () => {
  try {
    await navigator.share({ text: `${inviting.name}: transmissão ao vivo. Para assistir, abra: ${inviting.url}` });
    $("invite").close();
  } catch (e) {
    if (e.name !== "AbortError") $("invite-done").textContent = "Não deu para abrir o envio. Copie o link.";
  }
});
$("invite-copy").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(inviting.url);
    $("invite-done").textContent = "Link copiado.";
  } catch {
    $("invite-link").select();
    $("invite-done").textContent = "Não deu para copiar sozinho. O link está selecionado, copie por ele.";
  }
});
function askRenew(yes) {
  $("invite-sure").hidden = !yes;
  $("invite-renew").hidden = yes;
}
$("invite-renew").addEventListener("click", () => { $("invite-done").textContent = ""; askRenew(true); });
$("invite-renew-no").addEventListener("click", () => askRenew(false));
$("invite-renew-yes").addEventListener("click", async () => {
  const { id } = inviting;
  $("invite-renew-yes").disabled = true;
  const ok = await act("link", { id });
  $("invite-renew-yes").disabled = false;
  if (!$("invite").open || inviting.id !== id) return;
  if (ok) openInvite(id);
  $("invite-done").textContent = ok ? "Pronto. Este é o link novo." : "Não consegui trocar. O link atual continua valendo.";
});
$("invite-close").addEventListener("click", () => $("invite").close());
$("invite").addEventListener("click", (e) => e.target === $("invite") && $("invite").close());

// ---------- Mais opções ----------

let chosen = null;

function openMore(id) {
  chosen = id;
  fillMore();
  $("more").showModal();
}

function fillMore() {
  const c = tiles.get(chosen)?.camera;
  if (!c) return $("more").close();
  $("more-name").textContent = nameOf(c);
  const facts = [
    ["Estado", c.live ? `Ao vivo, ${c.viewers ? `${people(c.viewers)} assistindo` : "ninguém assistindo"}` : state(c)],
    ["Bateria", c.battery ? `${c.battery.level}%${c.battery.charging ? ", na tomada" : ""}` : "Sem informação"],
    ["Versão do app", !c.app ? "Anterior à 0.11, sem informação" : outdated(c) ? `${c.app}, já existe a ${latest}` : c.app === latest ? `${c.app}, a mais nova` : c.app],
    ["Ligar de longe", !c.online ? "Sem informação" : c.remote?.start ? "Autorizado" : "Não autorizado pelo dono"],
    ["Cadastro", c.main ? "Seu celular original" : new Date(c.at).toLocaleDateString("pt-BR")],
  ];
  $("more-facts").replaceChildren(...facts.flatMap(([k, v]) => [el("dt", "", k), el("dd", "", v)]));
  const canSound = hasSound(c) && (c.remote.sound || c.remote.canSound);
  $("more-sound").checked = hasSound(c) && c.remote.sound;
  $("more-sound").disabled = !canSound;
  $("more-chat").checked = c.chat;
  $("more-switch-text").textContent = canSound ? "Com o chat desligado, ninguém envia nem vê mensagens."
    : !c.online ? "O som só pode ser trocado com o app aberto."
    : !hasSound(c) ? "Para controlar o som, atualize o app deste celular."
    : "O dono desligou o som e não autorizou o controle de longe.";
  const removable = !c.main && !c.online && !c.live;
  $("more-block").textContent = c.blocked ? "Reativar câmera" : "Suspender câmera";
  $("more-block").classList.toggle("danger", !c.blocked);
  $("more-block-text").textContent = c.blocked
    ? "O mesmo link volta a funcionar. Se o app estiver aberto naquele celular, ele se reconecta sozinho em até 20 segundos."
    : "Esta câmera deixa de transmitir e o link para de funcionar até você reativar. O celular em si não é bloqueado: tudo nele continua normal. Para só interromper o vídeo, use Parar.";
  $("more-remove-text").textContent = c.blocked
    ? "O cartão e o link deixam de existir. A suspensão também: se o app for aberto de novo naquele celular, ele pode se cadastrar com um link novo."
    : "O link deixa de existir e a vaga fica livre. Se o app for aberto de novo, a câmera volta com um link novo.";
  $("more-remove").hidden = $("more-remove-text").hidden = !removable;
}

async function choose(path, body) {
  $("more").close();
  await act(path, body);
}
$("more-block").addEventListener("click", () => act("block", { id: chosen, on: !tiles.get(chosen)?.camera.blocked }));
$("more-remove").addEventListener("click", () => choose("remove", { id: chosen }));
$("more-sound").addEventListener("change", (e) => sound(chosen, e.target.checked));
$("more-chat").addEventListener("change", (e) => act("chat", { id: chosen, on: e.target.checked }));
$("more-close").addEventListener("click", () => $("more").close());
$("more").addEventListener("click", (e) => e.target === $("more") && $("more").close());

// Uma chamada por vez: respostas fora de ordem mostrariam um estado antigo.
let queue = Promise.resolve();
const act = (path, body) => (queue = queue.then(() => run(path, body)));

async function run(path, body) {
  if ($("panel").hidden && path !== "cameras") return false;
  try {
    draw(await call(path, body));
    $("problem").hidden = true;
    $("login").hidden = true;
    $("panel").hidden = false;
    return true;
  } catch (e) {
    if (e.status === 401) showLogin(e);
    else {
      $("problem").textContent = explain(e);
      $("problem").hidden = false;
      $("panel").hidden = false;
    }
    return false;
  }
}

function watch() {
  clearInterval(timer);
  timer = setInterval(() => document.visibilityState === "visible" && act("cameras"), POLL_MS);
  return act("cameras");
}

$("login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("login-error").hidden = true;
  try {
    await call("login", { password: $("password").value });
    $("password").value = "";
    await watch();
  } catch (err) {
    $("login-error").textContent = explain(err);
    $("login-error").hidden = false;
  }
});
$("open").addEventListener("change", (e) => act("pause", { on: !e.target.checked }));
$("logout").addEventListener("click", () => call("logout", {}).catch(() => {}).then(() => showLogin()));
document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && !$("panel").hidden && act("cameras"));

watch();
