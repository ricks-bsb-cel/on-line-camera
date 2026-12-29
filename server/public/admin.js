const $ = (id) => document.getElementById(id);
let timer, busy = false;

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
  $("login").hidden = false;
  if (e?.ready === false) {
    $("login-error").textContent = "Falta cadastrar a senha ADMIN_PASSWORD no Cloudflare, com pelo menos 8 caracteres.";
    $("login-error").hidden = false;
  }
}

const people = (n) => (n === 1 ? "1 pessoa" : `${n} pessoas`);

function describe(c) {
  if (c.blocked) return ["off", "Desativada"];
  if (c.live) return ["live", `Ao vivo, ${c.viewers ? `${people(c.viewers)} assistindo` : "ninguém assistindo"}`];
  const waiting = c.viewers ? `, ${people(c.viewers)} esperando` : "";
  return c.online ? ["on", `App aberto, sem transmitir${waiting}`] : ["", `Desligada${waiting}`];
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

function draw({ cameras, paused, used, max }) {
  const rank = (c) => (c.blocked ? 3 : c.live ? 0 : c.online ? 1 : 2);
  cameras.sort((a, b) => rank(a) - rank(b) || b.at - a.at);
  const live = cameras.filter((c) => c.live).length;
  $("summary").textContent = `${live ? `${live} ao vivo agora` : "Nenhuma ao vivo agora"}. ${used} de ${max} vagas de cadastro usadas.`;
  $("pause").checked = paused;
  $("cameras").replaceChildren(...cameras.map((c) => {
    const name = c.name || (c.main ? "Celular original" : "Sem nome");
    const [cls, state] = describe(c);
    const li = el("li", cls), info = el("div", "info"), buttons = el("div", "buttons");
    info.append(el("p", "name", name), el("p", "state", state),
      el("p", "since", c.main ? "Seu celular original" : `Cadastrada em ${new Date(c.at).toLocaleDateString("pt-BR")}`));
    if (c.online && !c.live && !c.remote?.start) info.append(el("p", "since", "Não autorizou ligar de longe"));
    if (!c.main && !c.online && !c.live && !c.blocked) {
      const del = el("button", "quiet", "Excluir");
      del.onclick = () => confirm(`Excluir “${name}”? O link dela deixa de existir e a vaga fica livre. Se o app for aberto de novo, ele se cadastra com um link novo.`) && act("remove", { id: c.id });
      buttons.append(del);
    }
    if (c.link && (c.live || c.online)) {
      const see = el("a", "", "Assistir");
      see.href = `${c.link}#admin`;
      see.target = "_blank";
      see.rel = "noopener";
      buttons.append(see);
    }
    if (c.remote && (c.live || c.remote.start)) {
      const power = el("button", "", c.live ? "Parar" : "Ligar transmissão");
      power.onclick = async () => {
        power.disabled = true;
        await act("live", { id: c.id, on: !c.live });
        // O celular leva alguns segundos para abrir a câmera.
        for (const ms of [2000, 5000, 9000, 14000]) setTimeout(() => act("cameras"), ms);
      };
      buttons.append(power);
    }
    const block = el("button", c.blocked ? "" : "stop", c.blocked ? "Reativar" : "Desativar");
    block.onclick = () => (c.blocked || confirm(`Desativar “${name}”? A transmissão para na hora, quem assiste é desconectado e o link fica sem funcionar até você reativar.`)) && act("block", { id: c.id, on: !c.blocked });
    buttons.append(block);
    li.append(info, buttons);
    return li;
  }));
}

async function act(path, body) {
  if (busy) return;
  busy = true;
  try {
    draw(await call(path, body));
    $("problem").hidden = true;
    $("login").hidden = true;
    $("panel").hidden = false;
  } catch (e) {
    if (e.status === 401) showLogin(e);
    else {
      $("problem").textContent = explain(e);
      $("problem").hidden = false;
      $("panel").hidden = false;
    }
  } finally {
    busy = false;
  }
}

function watch() {
  clearInterval(timer);
  timer = setInterval(() => document.visibilityState === "visible" && act("cameras"), 15000);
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
$("refresh").addEventListener("click", () => act("cameras"));
$("pause").addEventListener("change", (e) => act("pause", { on: e.target.checked }));
$("logout").addEventListener("click", () => call("logout", {}).catch(() => {}).then(() => showLogin()));
document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && !$("panel").hidden && act("cameras"));

watch();
