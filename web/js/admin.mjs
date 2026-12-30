// The page of the owner of the signaling server: who may use it, and what is going on now. Nothing shows before the
// login, and the server checks the session on every request (server/src/admin.mjs).
import { BRAND, SERVER_APP } from './brand.mjs';
import { call } from './session.mjs';
import { row, toggle } from './ui/controls.mjs';
import { copyText } from './ui/copylog.mjs';
import { confirm, dialog, field, h, toast } from './ui/dom.mjs';
import { icon } from './ui/icons.mjs';
import { languageButton } from './ui/language.mjs';
import { enter, leave } from './ui/motion.mjs';
import { errorText } from './ui/text.mjs';
import { language, locale, tr } from './i18n.mjs';

/** Inside the server app, there is also the part about the server itself, and no login. */
const host = globalThis.ghostseatHost ? await import('./host.mjs') : null;

const EVERY_MS = 3000;
const MIN_PASSWORD = 10;

const ERRORS = {
  name_missing: tr`Digite o nome do grupo.`,
  keyword_short: tr`A palavra-chave precisa ter pelo menos 4 caracteres.`,
  keyword_taken: tr`Outro grupo já usa esta palavra-chave.`,
  bad_room_limit: tr`O limite de salas precisa estar entre 1 e 1.000.`,
  bad_member_limit: tr`O limite por sala precisa estar entre 2 e 30 pessoas.`,
  bad_limit: tr`O limite precisa estar entre 1 e 500 pessoas.`,
  too_many_groups: tr`O servidor atingiu o limite de grupos.`,
  group_not_found: tr`Este grupo não existe mais.`,
  member_not_found: tr`Esta pessoa já foi removida.`,
  password_short: tr`A senha precisa ter pelo menos ${MIN_PASSWORD} caracteres.`,
  password_differs: tr`As senhas digitadas são diferentes.`,
  backup_invalid: tr`Este arquivo não é uma cópia dos grupos do Ghostseat.`,
  backup_password: tr`Senha da cópia incorreta, ou arquivo danificado.`,
  too_large: tr`Este arquivo é grande demais para ser uma cópia dos grupos.`,
  backup_older: tr`A cópia não abre com a senha atual. Digite a senha que o painel tinha quando ela foi feita.`,
  wrong_key: tr`Este link de configuração não é válido.`,
  sign_in: tr`Sua sessão expirou. Entre novamente.`,
};
const problem = (e) => ERRORS[e?.code] ?? errorText(e);
const post = (path, body = {}) => call('', `admin/${path}`, body, { timeout: 10_000 });

const title = host ? SERVER_APP.name : tr`Painel do ${BRAND.name}`;
const root = document.getElementById('app');
let screen = { mode: '', update() {} };
/** The setup key comes after the # of the address, which the browser never sends by itself. */
let key = decodeURIComponent(location.hash.slice(1));

const put = (el, text) => el.textContent !== text && (el.textContent = text);
const people = (n) => (n === 1 ? tr`1 pessoa` : tr`${n} pessoas`);

function ago(ms) {
  const min = Math.floor(ms / 60_000);
  if (min < 1) return tr`agora há pouco`;
  if (min < 60) return tr`há ${min} min`;
  if (min < 24 * 60) return tr`há ${Math.floor(min / 60)} h`;
  const days = Math.floor(min / 60 / 24);
  return days === 1 ? tr`há 1 dia` : tr`há ${days} dias`;
}

/** Easy to dictate and hard to guess: two words and a number. */
function suggestion() {
  // Common words in each language, without accents and hard to mishear.
  const words = (language === 'pt' ? 'amora anel arara areia aveia balsa bambu barco bolha brasa brisa cabide cacau cacto canela canoa caqui casulo cebola cesta chuva cobre colina concha coral cravo dado dunas ervilha escada esmalte faisca farol feijao figo floresta folha gaita garoa girassol goiaba granito grilo hortela ilha jangada janela jardim junco laranja lenha limoeiro linho lontra lousa manga mapa marmelo martelo melado moinho musgo neblina nuvem oliva orvalho panela papel pedra pepino pinho pipa pitanga ponte quiabo rampa remo riacho roda salgueiro sereno sino tambor telha tijolo trigo tucano vagalume varanda vento violeta xadrez zinco' : 'amber anchor apple arrow autumn badger bamboo banjo barley basket beacon berry bottle breeze bridge bronze butter candle canyon carpet castle cedar cherry cinnamon clover cobalt copper coral cotton cricket crystal daisy dolphin ember falcon feather fiddle forest garden ginger granite hammer harbor hazel honey island ivory jacket jasmine kettle ladder lantern lemon linen lobster magnet maple marble meadow mirror mountain nutmeg olive orchard otter paddle pebble pepper pigeon pillow planet pumpkin quartz rabbit raven ribbon river saddle salmon silver spider summer sunset thunder timber turtle velvet violet walnut willow window winter').split(' '); // english-ok
  const [a, b, n] = crypto.getRandomValues(new Uint32Array(3));
  return `${words[a % words.length]} ${words[b % words.length]} ${10 + (n % 90)}`;
}

// --- before the login ---

/** A form that shows it is working and says what went wrong. */
function form({ title, text, fields, button, run }) {
  const error = h('p.error', { role: 'alert' });
  const go = h('button.btn.primary.large', { type: 'submit' }, button);
  const el = h('form.card', {},
    h('div.brand', {}, h('img', { src: '/images/icon-192.png', alt: '', width: 72, height: 72 }), h('h1', {}, title)),
    text && h('p.sub', {}, text), fields.map((f) => f.el), go && button && [go, error]);
  el.onsubmit = async (e) => {
    e.preventDefault();
    if (go.disabled) return;
    go.disabled = true;
    error.textContent = '';
    try {
      await run();
      await refresh();
    } catch (err) {
      error.textContent = problem(err);
    }
    go.disabled = false;
  };
  queueMicrotask(() => fields[0]?.input.focus());
  return h('main.home', {}, el);
}

const passwordField = (label, props) => field(label, { type: 'password', maxLength: 200, ...props });

function newPasswords(label = tr`Nova senha`) {
  const first = passwordField(label, { autocomplete: 'new-password' });
  const second = passwordField(tr`Confirmar senha`, { autocomplete: 'new-password' });
  return { fields: [first, second], read() {
    if (first.input.value.length < MIN_PASSWORD) throw { code: 'password_short' };
    if (first.input.value !== second.input.value) throw { code: 'password_differs' };
    return first.input.value;
  } };
}

const screens = {
  login() {
    const password = passwordField(tr`Senha`, { autocomplete: 'current-password' });
    return { el: form({ title: tr`Painel`, text: tr`Acesso restrito ao administrador do servidor.`, fields: [password], button: tr`Entrar||panel`, run: () => post('login', { password: password.input.value }) }) };
  },

  setup() {
    const passwords = newPasswords();
    return { el: form({
      title: tr`Criar senha`, text: tr`Use pelo menos ${MIN_PASSWORD} caracteres. Só o administrador deve conhecer esta senha.`, fields: passwords.fields, button: tr`Criar senha`,
      async run() {
        await post('setup', { key, password: passwords.read() });
        key = '';
        // The link only works once. Out of the address bar, it does not stay in the history either.
        history.replaceState(null, '', location.pathname);
      },
    }) };
  },

  /** No password yet, and no key to choose one. */
  closed: () => ({ el: form({ title: tr`Painel`, text: tr`Este painel ainda não tem senha. Abra o link de configuração do servidor para criar uma.`, fields: [] }) }),

  panel,
};

// --- the panel ---

/** One element for each item, the same while the item exists: a click or a selection never loses its target. */
function keyed(el, make) {
  const shown = new Map();
  return (items) => {
    for (const [id, one] of shown) {
      if (items.some((x) => x.id === id)) continue;
      shown.delete(id);
      leave(one.el);
    }
    let at = null;
    for (const item of items) {
      let one = shown.get(item.id);
      if (!one) {
        shown.set(item.id, (one = make()));
        one.update(item);
        (at ? at.after.bind(at) : el.prepend.bind(el))(one.el);
        enter(one.el);
      } else {
        one.update(item);
        // What is leaving stays in place until it is gone.
        if (at && at.compareDocumentPosition(one.el) & Node.DOCUMENT_POSITION_PRECEDING) at.after(one.el);
      }
      at = one.el;
    }
  };
}

/** Runs a change and shows it at once, without waiting for the next poll. */
async function act(run, done) {
  try {
    await run();
    if (done) toast(done);
  } catch (e) {
    toast(problem(e));
  }
  await refresh();
}

function memberRow() {
  let m;
  const ball = h('span.dot');
  const name = h('strong');
  const before = h('span.sub');
  const where = h('span.sub');
  const seen = h('span.sub.when');
  const remove = h('button.control.small', { type: 'button', onclick: () => removeMember(m) }, icon('user-x', 18));
  const el = h('li.member', {}, ball, h('span.who', {}, name, before), where, seen, remove);
  return { el, update(next) {
    m = next;
    ball.classList.toggle('on', m.online);
    put(name, m.name || tr`Sem nome`);
    put(before, m.before.length ? tr`Antes: ${m.before.join(', ')}` : '');
    put(where, m.client === 'app' ? tr`Aplicativo` : tr`Navegador`);
    put(seen, m.online ? tr`Em uma sala` : ago(Date.now() - m.seen));
    if (remove.getAttribute('aria-label') !== tr`Remover ${m.name}`) remove.setAttribute('aria-label', tr`Remover ${m.name}`);
  } };
}

function groupCard() {
  let g;
  const name = h('h2');
  const count = h('span.count');
  const keyword = h('span');
  const copy = h('button.keyword', { type: 'button', title: tr`Copiar palavra-chave`, onclick: () => copyText(g.keyword, tr`Palavra-chave copiada`) }, keyword, icon('clipboard-list', 16));
  const members = h('ul.members');
  const none = h('p.sub', {}, tr`Ninguém entrou neste grupo ainda.`);
  const away = h('ul.members');
  const awayTitle = h('span');
  const inactive = h('details.advanced', {}, h('summary', {}, icon('chevron-down', 16), awayTitle), h('p.sub', {}, tr`Mais de 7 dias sem acessar. Não ocupam vaga e precisam digitar a palavra-chave para voltar.`), away);
  const [showMembers, showAway] = [members, away].map((el) => keyed(el, memberRow));
  const el = h('section.group-card', {},
    h('header', {}, name, count, h('div.actions', {},
      h('button.btn', { type: 'button', onclick: () => editGroup(g) }, tr`Editar`),
      h('button.btn', { type: 'button', onclick: () => removeGroup(g) }, tr`Remover`))),
    copy, members, none, inactive);
  return { el, update(next) {
    g = next;
    put(name, g.name);
    put(count, tr`${g.taken} de ${g.limit}`);
    count.title = tr`${people(g.taken)} com acesso. Limite: ${g.limit}.`;
    count.classList.toggle('full', g.taken >= g.limit);
    put(keyword, g.keyword);
    const byName = [...g.members].sort((a, b) => a.name.localeCompare(b.name, locale) || (a.id < b.id ? -1 : 1));
    const gone = byName.filter((m) => !m.active);
    showMembers(byName.filter((m) => m.active));
    showAway(gone);
    none.hidden = g.members.some((m) => m.active);
    inactive.hidden = !gone.length;
    put(awayTitle, tr`Inativos (${gone.length})`);
  } };
}

/** A dialog with fields, a place for the error, and Cancel. Nothing in it changes while the panel updates behind. */
function ask({ title, children, button, danger, run, errors = {} }) {
  if (document.querySelector('dialog[open]')) return;
  const error = h('p.error', { role: 'alert' });
  const go = h(`button.btn.${danger ? 'danger' : 'primary'}`, { type: 'submit' }, button);
  const body = h('form.fields', { noValidate: true }, h('h2', {}, title), children, error,
    h('div.actions', {}, h('button.btn', { type: 'button', onclick: () => box.close() }, tr`Cancelar`), go));
  body.onsubmit = async (e) => {
    e.preventDefault();
    if (go.disabled) return;
    go.disabled = true;
    error.textContent = '';
    try {
      const done = await run();
      box.close();
      if (done) toast(done);
      refresh();
    } catch (err) {
      error.textContent = errors[err.code] ?? problem(err);
    }
    go.disabled = false;
  };
  const box = dialog(body);
  body.querySelector('input:not([type=checkbox])')?.focus();
}

function editLimits() {
  const number = (label, value, min, max) => field(label, { type: 'number', value: String(value), min, max, step: 1, inputMode: 'numeric' });
  const rooms = number(tr`Salas abertas ao mesmo tempo`, latest.limits.rooms, 1, 1000);
  const members = number(tr`Pessoas por sala`, latest.limits.members, 2, 30);
  ask({
    title: tr`Limites das salas`,
    button: tr`Salvar`,
    children: [rooms.el, members.el, h('p.sub', {}, tr`O vídeo sai do computador de quem transmite, e cada espectador a mais pesa no upload dessa pessoa. Diminuir um limite não encerra salas nem tira ninguém.`)],
    async run() {
      await post('limits', { rooms: Number(rooms.input.value), members: Number(members.input.value) });
      return tr`Limites atualizados`;
    },
  });
}

function editGroup(g) {
  const name = field(tr`Nome`, { value: g?.name ?? '', maxLength: 24, autocomplete: 'off', placeholder: tr`Ex.: Amigos do jogo` });
  const keyword = field(tr`Palavra-chave`, { value: g?.keyword ?? suggestion(), maxLength: 80, autocomplete: 'off', autocapitalize: 'none', spellcheck: false });
  const limit = field(tr`Limite de pessoas`, { type: 'number', value: String(g?.limit ?? 10), min: 1, max: 500, step: 1, inputMode: 'numeric' });
  ask({
    title: g ? tr`Editar grupo` : tr`Adicionar grupo`,
    button: g ? tr`Salvar` : tr`Adicionar`,
    children: [name.el, keyword.el, limit.el, h('p.sub', {}, g ? tr`Quem já tem acesso continua no grupo, mesmo com outra palavra-chave ou um limite menor.` : tr`Envie a palavra-chave para quem vai usar o servidor. Maiúsculas, acentos e espaços não fazem diferença.`)],
    async run() {
      const values = { name: name.input.value, keyword: keyword.input.value, limit: Number(limit.input.value) };
      await post('group', g ? { op: 'change', id: g.id, ...values } : { op: 'add', ...values });
      return g ? tr`Grupo atualizado` : tr`Grupo adicionado`;
    },
  });
}

async function removeGroup(g) {
  const all = g.taken;
  const text = all === 1 ? tr`1 pessoa perderá o acesso ao servidor imediatamente.` : all ? tr`${all} pessoas perderão o acesso ao servidor imediatamente.` : tr`Ninguém tem acesso por este grupo no momento.`; // english-ok
  if (await confirm({ title: tr`Remover o grupo ${g.name}?`, text, yes: tr`Remover` })) await act(() => post('group', { op: 'remove', id: g.id }), tr`Grupo removido`);
}

function removeMember(m) {
  const g = latest.groups.find((x) => x.members.some((y) => y.id === m.id));
  if (!g) return;
  const next = field(tr`Nova palavra-chave`, { value: suggestion(), maxLength: 80, autocomplete: 'off', autocapitalize: 'none', spellcheck: false });
  next.el.classList.add('expand');
  const change = h('input', { type: 'checkbox', checked: true, onchange: () => (next.el.hidden = !change.checked) });
  ask({
    title: m.name ? tr`Remover ${m.name}?` : tr`Remover esta pessoa?`,
    button: tr`Remover`,
    danger: true,
    children: [
      h('p.sub', {}, tr`A pessoa perde o acesso imediatamente. Para voltar, precisa digitar a palavra-chave.`),
      h('label.switch-row', {}, h('span', {}, tr`Alterar também a palavra-chave`, h('span.sub', {}, tr`Os outros participantes continuam com acesso.`)), change),
      next.el,
    ],
    async run() {
      // The keyword first: if it is refused, nothing has changed yet.
      if (change.checked) await post('group', { op: 'change', id: g.id, keyword: next.input.value });
      await post('remove-member', { id: m.id });
      return tr`Pessoa removida`;
    },
  });
}

function changePassword() {
  const old = passwordField(tr`Senha atual`, { autocomplete: 'current-password' });
  const passwords = newPasswords();
  const verb = latest.ready ? tr`Alterar senha` : tr`Criar senha`;
  ask({
    title: verb,
    button: verb,
    children: [
      !host && old.el, passwords.fields.map((f) => f.el),
      h('p.sub', {}, host ? tr`Com esta senha, você também abre o painel pelo navegador, no endereço do servidor com /admin no final.` : tr`As outras sessões abertas serão encerradas.`),
    ],
    async run() {
      await post('password', { old: old.input.value, password: passwords.read() });
      return latest.ready ? tr`Senha alterada` : tr`Senha criada`;
    },
  });
}

function saveFile(text, name) {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  h('a', { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** At the computer of the server there is no password to repeat: the one typed here only protects the file. */
function downloadCopy() {
  const mine = passwordField(tr`Senha do painel`, { autocomplete: 'current-password' });
  const passwords = newPasswords(tr`Senha para proteger a cópia`);
  ask({
    title: tr`Baixar cópia dos grupos`,
    button: tr`Baixar`,
    children: [
      host ? passwords.fields.map((f) => f.el) : mine.el,
      h('p.sub', {}, host ? tr`O arquivo guarda grupos, palavras-chave e pessoas com acesso. Ele só abre com esta senha. Guarde os dois em um lugar seguro e não envie para ninguém.` : tr`O arquivo guarda grupos, palavras-chave e pessoas com acesso. Ele só abre com a senha atual do painel, mesmo que você a altere depois. Guarde os dois em um lugar seguro e não envie para ninguém.`),
    ],
    async run() {
      const { file } = await post('backup', { password: host ? passwords.read() : mine.input.value });
      const today = new Date();
      const date = [today.getFullYear(), today.getMonth() + 1, today.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
      saveFile(file, `ghostseat-${tr`grupos`}-${date}.json`); // english-ok
      return tr`Cópia baixada`;
    },
  });
}

/** The key goes straight to a file: it is not shown, so it does not end up in a picture of the screen. */
function makeCopyKey() {
  const mine = passwordField(tr`Senha do painel`, { autocomplete: 'current-password' });
  ask({
    title: latest.copyKey ? tr`Trocar a chave de cópia?` : tr`Criar chave de cópia`,
    button: latest.copyKey ? tr`Trocar` : tr`Criar`,
    children: [mine.el, h('p.sub', {}, `${tr`A chave vai para um arquivo e só permite baixar a cópia dos grupos, que continua protegida pela senha do painel.`} ${latest.copyKey ? tr`A chave atual deixa de funcionar.` : tr`Alterar a senha do painel cancela a chave.`}`)],
    async run() {
      const { key } = await post('copy-key', { op: 'make', password: mine.input.value });
      saveFile(`${JSON.stringify({ address: location.origin, key }, null, 1)}\n`, `ghostseat-${tr`chave-de-copia`}.json`); // english-ok
      return tr`Chave criada`;
    },
  });
}

async function removeCopyKey() {
  if (await confirm({ title: tr`Apagar a chave de cópia?`, text: tr`O programa que baixa a cópia com ela deixa de funcionar.`, yes: tr`Apagar` })) await act(() => post('copy-key', { op: 'remove' }), tr`Chave apagada`);
}

async function restoreCopy() {
  const file = field(tr`Arquivo da cópia`, { type: 'file', accept: '.json,application/json' });
  const mine = passwordField(tr`Senha do painel`, { autocomplete: 'current-password' });
  const theirs = passwordField(host ? tr`Senha da cópia` : tr`Senha usada na cópia`, { autocomplete: 'off' });
  theirs.el.classList.add('expand');
  theirs.el.hidden = !host;
  let ready = null;
  ask({
    title: tr`Restaurar cópia dos grupos`,
    button: tr`Continuar`,
    children: [file.el, !host && mine.el, theirs.el, h('p.sub', {}, tr`Antes de substituir os grupos atuais, você verá o que há na cópia.`)],
    errors: { no_file: tr`Escolha o arquivo da cópia.` },
    async run() {
      const chosen = file.input.files[0];
      if (!chosen) throw { code: 'no_file' };
      const body = { file: await chosen.text(), password: mine.input.value, filePassword: theirs.input.value };
      try {
        ready = { body, about: await post('restore', { ...body, check: true }) };
      } catch (e) {
        // The panel had another password when the copy was made.
        if (e.code === 'backup_password' && theirs.el.hidden) {
          theirs.el.hidden = false;
          theirs.input.focus();
          throw { code: 'backup_older' };
        }
        throw e;
      }
      setTimeout(replace);
    },
  });
  async function replace() {
    const { groups, people: n, made } = ready.about;
    const when = new Date(made).toLocaleString(locale, { dateStyle: 'short', timeStyle: 'short' });
    const text = tr`A cópia de ${when} tem ${groups === 1 ? tr`1 grupo` : tr`${groups} grupos`} e ${people(n)}. Ela substitui todos os grupos atuais. Quem entrou depois dela perde o acesso e precisa digitar a palavra-chave de novo. Quem você removeu também.`; // english-ok
    if (await confirm({ title: tr`Substituir os grupos atuais?`, text, yes: tr`Substituir` })) await act(() => post('restore', ready.body), tr`Grupos restaurados`);
  }
}

let latest = null;

function panel() {
  const number = (text) => {
    const n = h('strong', {}, '–');
    return { el: h('div', {}, n, h('span.sub', {}, text)), set: (v) => put(n, String(v)) };
  };
  const [rooms, now, all] = [tr`salas abertas`, tr`pessoas conectadas`, tr`pessoas com acesso`].map(number); // english-ok
  const required = toggle({ onchange: async () => {
    const on = required.checked;
    // It only changes on the screen after it changed on the server.
    required.checked = !on;
    const ok = await confirm(on
      ? { title: tr`Exigir palavra-chave?`, text: tr`Quem não estiver em um grupo não poderá criar salas nem entrar nelas. Versões do aplicativo anteriores à 0.6 deixarão de funcionar neste servidor.`, yes: tr`Exigir`, danger: false }
      : { title: tr`Liberar o acesso sem palavra-chave?`, text: tr`Qualquer pessoa com o endereço do servidor poderá criar salas.`, yes: tr`Liberar` });
    if (ok) await act(() => post('required', { on }));
  } });
  const needed = row(tr`Exigir palavra-chave`, tr`Só quem estiver em um grupo pode usar o servidor.`, required);
  const limits = row(tr`Limites das salas`, ' ', h('button.btn', { type: 'button', onclick: editLimits }, tr`Alterar limites`));
  const groups = h('div.groups');
  const showGroups = keyed(groups, groupCard);
  const none = h('p.sub', {}, tr`Nenhum grupo. Adicione um para criar a primeira palavra-chave.`);
  const copy = row(tr`Cópia dos grupos`, tr`Um arquivo protegido por senha, para refazer tudo se o servidor for perdido.`, h('div.actions', {},
    h('button.btn', { type: 'button', onclick: downloadCopy }, tr`Baixar cópia`), h('button.btn', { type: 'button', onclick: restoreCopy }, tr`Restaurar`)));
  const make = h('button.btn', { type: 'button', onclick: makeCopyKey });
  const drop = h('button.btn', { type: 'button', onclick: removeCopyKey }, tr`Apagar`);
  const copyKey = row(tr`Chave de cópia`, '', h('div.actions', {}, make, drop));
  const state = h('p.state', { role: 'status' });
  const folder = h('code');
  const password = h('button.btn', { type: 'button', onclick: changePassword }, tr`Alterar senha`);
  const el = h('main.admin', {}, h('div.sheet', {},
    h('header.top', {}, h('img', { src: '/images/icon-192.png', alt: '', width: 40, height: 40 }), h('h1', {}, title), state,
      h('div.actions', {}, languageButton(), password, host ? host.stopButton() : h('button.btn', { type: 'button', onclick: () => act(() => post('logout')) }, tr`Sair||panel`))),
    h('div.numbers.three', {}, rooms.el, now.el, all.el),
    host?.hostSection(ask),
    h('div.rows.boxed', {}, needed.el, limits.el),
    h('header.list', {}, h('h2', {}, tr`Grupos`), h('button.btn.primary', { type: 'button', onclick: () => editGroup() }, tr`Adicionar grupo`)),
    groups, none,
    h('div.rows.boxed', {}, copy.el, !host && copyKey.el),
    h('p.sub.fine', {}, tr`Grupos, nomes, últimos acessos e a senha deste painel (só um código que não permite descobri-la) ficam no servidor, na pasta `, folder, tr`. A página pública não tem acesso a ela.`))); // english-ok
  return { el, update(s) {
    latest = s;
    put(folder, s.folder);
    put(password, host ? tr`Senha do painel` : tr`Alterar senha`);
    rooms.set(s.rooms);
    now.set(s.people);
    all.set(s.groups.reduce((n, g) => n + g.taken, 0));
    if (!document.querySelector('dialog[open]')) required.checked = s.required;
    required.disabled = !s.groups.length && !s.required;
    needed.note(required.disabled ? tr`Adicione um grupo para poder ativar.` : tr`Só quem estiver em um grupo pode usar o servidor.`);
    limits.note((s.limits.rooms === 1 ? tr`Até 1 sala aberta ao mesmo tempo, com até ${s.limits.members} pessoas em cada uma.` : tr`Até ${s.limits.rooms.toLocaleString(locale)} salas abertas ao mesmo tempo, com até ${s.limits.members} pessoas em cada uma.`) + ' ' + (s.rooms === 1 ? tr`1 aberta agora.` : tr`${s.rooms} abertas agora.`)); // english-ok
    put(make, s.copyKey ? tr`Trocar` : tr`Criar chave`);
    drop.hidden = !s.copyKey;
    const used = s.copyKey?.used ? tr`Última cópia ${ago(Date.now() - s.copyKey.used)}.` : tr`Ainda não foi usada.`;
    copyKey.note(s.copyKey ? `${tr`Só permite baixar a cópia.`} ${used}` : tr`Permite que um programa baixe a cópia antes de cada atualização, e nada mais.`);
    showGroups(s.groups);
    none.hidden = s.groups.length > 0;
  }, connected(ok) {
    el.classList.toggle('offline', !ok);
    state.replaceChildren(...(ok ? [h('span.dot.on'), tr`Ao vivo`] : [icon('wifi-off', 16), tr`Sem conexão. Tentando novamente…`]));
  } };
}

// --- updates ---

const modeOf = (s) => (s.signedIn ? 'panel' : s.ready ? 'login' : s.setup ? 'setup' : 'closed');
let running = null;
let online = null;

function connected(ok) {
  if (online === ok) return;
  online = ok;
  screen.connected?.(ok);
}

/** One request at a time. Whoever asks in the middle of one gets a fresh answer, not the old one. */
function refresh() {
  running = (running ?? Promise.resolve()).then(load, load);
  return running;
}

async function load() {
  let s;
  try {
    s = await post('state', key ? { key } : {});
  } catch (e) {
    if (!screen.mode) show(failed(e));
    return connected(false);
  }
  const mode = modeOf(s);
  if (screen.mode !== mode) {
    for (const d of document.querySelectorAll('dialog[open]')) d.close();
    online = null;
    show({ mode, ...screens[mode]() });
  }
  screen.update?.(s);
  connected(true);
}

const failed = (e) => ({ mode: '', el: h('main.home', {}, h('div.card', {}, h('h1', {}, tr`Painel`), h('p.sub', { role: 'alert' }, problem(e)))) });

function show(next) {
  screen = next;
  if (next.mode !== 'panel') next.el.prepend(languageButton('.corner'));
  root.replaceChildren(next.el);
}

document.title = title;
addEventListener('hashchange', () => {
  key = decodeURIComponent(location.hash.slice(1));
  refresh();
});
document.addEventListener('visibilitychange', () => document.hidden || refresh());
refresh();
setInterval(() => document.hidden || refresh(), EVERY_MS);
