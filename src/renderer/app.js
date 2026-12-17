'use strict';
/* global Terminal, FitAddon, api */


// ===========================================================================
// Small helpers
// ===========================================================================

const $ = (sel, root = document) => root.querySelector(sel);

// Builds DOM nodes. Text is always set via textContent, never parsed as HTML,
// so file names and host names cannot inject markup.
function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (k === 'dataset') Object.assign(node.dataset, v);
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null) node.append(c);
  return node;
}

function fmtSize(n) {
  if (n == null) return '';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${i ? n.toFixed(n < 10 ? 1 : 0) : n} ${u[i]}`;
}

function fmtDate(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  const pad = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fmtMode(mode, isDir) {
  const r = (b, c) => (mode & b ? c : '-');
  return (isDir ? 'd' : '-')
    + r(0o400, 'r') + r(0o200, 'w') + r(0o100, 'x')
    + r(0o040, 'r') + r(0o020, 'w') + r(0o010, 'x')
    + r(0o004, 'r') + r(0o002, 'w') + r(0o001, 'x');
}

const remotePath = {
  sep: '/',
  join: (dir, name) => (dir.endsWith('/') ? dir + name : `${dir}/${name}`),
  isAbs: (p) => p.startsWith('/'),
  parent: (p) => {
    const s = p.replace(/\/+$/, '');
    const i = s.lastIndexOf('/');
    return i <= 0 ? '/' : s.slice(0, i);
  },
};

const localSep = api.platform === 'win32' ? '\\' : '/';
const localPath = {
  sep: localSep,
  join: (dir, name) => (dir.endsWith(localSep) ? dir + name : dir + localSep + name),
  isAbs: (p) => p.startsWith('~') || (localSep === '/' ? p.startsWith('/') : /^([A-Za-z]:[\\/]|\\\\)/.test(p)),
  parent: (p) => {
    if (localSep === '/') return remotePath.parent(p);
    const s = p.replace(/\\+$/, '');
    const i = s.lastIndexOf('\\');
    if (i < 0) return p;
    const up = s.slice(0, i);
    return /^[A-Za-z]:$/.test(up) ? `${up}\\` : up;
  },
};

// Unwraps {ok,data} from the main process or throws.
async function call(promise) {
  const r = await promise;
  if (!r.ok) {
    const e = new Error(r.message);
    e.code = r.code;
    throw e;
  }
  return r.data;
}

// ===========================================================================
// Prompt / confirm dialogs
// ===========================================================================

let dialogResolve = null;

// cursorEnd: put the cursor after the value instead of selecting the name (for paths).
// check: { label, checked } adds a checkbox; the dialog then resolves to { value, checked }.
function openDialog({ title, message = '', input = false, type = 'text', value = '', okText = 'OK', danger = false, cursorEnd = false, check = null }) {
  if (dialogResolve) dialogResolve(null);
  const modal = $('#dialog-modal');
  const inp = $('#dialog-input');
  $('#dialog-title').textContent = title;
  $('#dialog-message').textContent = message;
  $('#dialog-message').hidden = !message;
  inp.hidden = !input;
  inp.type = type;
  inp.value = value;
  $('#dialog-check-row').classList.toggle('hidden', !check);
  $('#dialog-check-label').textContent = check?.label || '';
  $('#dialog-check').checked = !!check?.checked;
  const ok = $('#dialog-ok');
  ok.textContent = okText;
  ok.className = `btn ${danger ? 'danger' : 'primary'}`;
  modal.classList.remove('hidden');
  setTimeout(() => {
    if (input) {
      inp.focus();
      // Select the name without extension, like a file manager does.
      const dot = value.lastIndexOf('.');
      if (cursorEnd) inp.setSelectionRange(value.length, value.length);
      else inp.setSelectionRange(0, dot > 0 ? dot : value.length);
    } else ok.focus();
  }, 0);
  return new Promise((resolve) => {
    dialogResolve = (v) => {
      dialogResolve = null;
      modal.classList.add('hidden');
      resolve(check && v !== null ? { value: v, checked: $('#dialog-check').checked } : v);
    };
  });
}

const promptDialog = (opts) => openDialog({ ...opts, input: true });
const confirmDialog = async (opts) => (await openDialog(opts)) !== null;

$('#dialog-form').addEventListener('submit', (e) => {
  e.preventDefault();
  if (dialogResolve) dialogResolve($('#dialog-input').hidden ? true : $('#dialog-input').value);
});
$('#dialog-cancel').addEventListener('click', () => dialogResolve && dialogResolve(null));

function alertError(title, err) {
  return openDialog({ title, message: String(err && err.message || err), okText: 'Close' });
}

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!$('#dialog-modal').classList.contains('hidden')) dialogResolve && dialogResolve(null);
  else if (!$('#group-modal').classList.contains('hidden')) closeGroupEditor();
  else if (!$('#import-modal').classList.contains('hidden')) closeImport();
  else if (!$('#host-modal').classList.contains('hidden')) closeHostEditor();
});

// ===========================================================================
// Hosts sidebar + editor
// ===========================================================================

let hosts = [];
let groupSettings = {}; // group path -> { commands }

async function loadHosts() {
  try {
    [hosts, groupSettings] = await Promise.all([call(api.hosts.list()), call(api.groups.list())]);
  } catch (e) {
    hosts = [];
    groupSettings = {};
    alertError('Could not read hosts.json', e);
  }
  renderHostList();
  for (const t of tabs) t.refreshCommands?.(); // command bars follow edits
}

// Sets --env (and a background tint for terminals) on an element for a host's environment colour.
function applyEnvColor(node, h) {
  if (!h.color) return;
  node.style.setProperty('--env', h.color);
}

// Mixes an environment colour into the terminal background so it is noticeable but stays readable.
function tint(base, color, amount) {
  const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const [a, b] = [rgb(base), rgb(color)];
  return '#' + a.map((v, i) => Math.round(v + (b[i] - v) * amount).toString(16).padStart(2, '0')).join('');
}

// Pseudo-host for terminals on this computer.
const LOCAL_HOST = { id: '__local__', name: 'Local', local: true };

function hostLabel(h) {
  return `${h.username}@${h.host}${h.port && h.port !== 22 ? `:${h.port}` : ''}`;
}

// ---- sidebar: hosts in collapsible groups (subgroups: "Parent / Child") ----

const COLLAPSED_KEY = 'shellfish.collapsedGroups';
let collapsedGroups = new Set();
try { collapsedGroups = new Set(JSON.parse(localStorage.getItem(COLLAPSED_KEY) || '[]')); } catch { /* storage unavailable */ }

function saveCollapsed() {
  try { localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...collapsedGroups])); } catch { /* storage unavailable */ }
}

const groupParts = (g) => (g || '').split('/').map((s) => s.trim()).filter(Boolean);

// Saved commands of a host's group and its parent groups, innermost first: [{ path, commands }].
function groupCommandSets(group) {
  const parts = groupParts(group);
  const out = [];
  for (let i = parts.length; i > 0; i--) {
    const path = parts.slice(0, i).join(' / ');
    const commands = groupSettings[path]?.commands;
    if (commands?.length) out.push({ path, commands });
  }
  return out;
}

// Builds { name, path, groups: Map, hosts: [] } from the hosts' group paths.
function buildGroupTree(list) {
  const root = { name: '', path: '', groups: new Map(), hosts: [] };
  for (const h of list) {
    let node = root;
    for (const part of groupParts(h.group)) {
      if (!node.groups.has(part)) {
        node.groups.set(part, { name: part, path: node.path ? `${node.path} / ${part}` : part, groups: new Map(), hosts: [] });
      }
      node = node.groups.get(part);
    }
    node.hosts.push(h);
  }
  return root;
}

const countHosts = (node) => node.hosts.length + [...node.groups.values()].reduce((n, g) => n + countHosts(g), 0);

function allGroupPaths(node = buildGroupTree(hosts), out = []) {
  for (const g of node.groups.values()) { out.push(g.path); allGroupPaths(g, out); }
  return out;
}

function hostItem(h, depth) {
  const item = el('div', {
    class: `host${h.color ? ' has-env' : ''}${depth ? ' nested' : ''}`,
    style: `--depth: ${depth - 1}`,
    title: `${hostLabel(h)}${h.legacyAlgorithms ? '\nOlder algorithms allowed (old server)' : ''}\nClick to open a terminal, or drag onto a terminal to open it next to that one${h.notes ? `\n\n${h.notes}` : ''}`,
    draggable: 'true',
    ondragstart: (e) => startTermDrag(e, { host: h }),
    onclick: () => openTerminal(h),
  },
  el('div', { class: 'host-main' },
    el('div', { class: 'host-name', text: h.name }),
    el('div', { class: 'host-sub', text: hostLabel(h) }),
    h.jumpHostId ? el('div', { class: 'host-via', text: `via ${jumpPath(h).join(' → ') || '(missing jump host)'}` }) : null),
  h.label ? el('span', { class: 'env-badge', text: h.label }) : null,
  el('span', { class: 'auth-badge', title: h.authType === 'key' ? 'Private key' : 'Password', text: h.authType === 'key' ? 'key' : 'pw' }),
  el('div', { class: 'host-actions' },
    el('button', { class: 'btn small', title: 'Open SSH terminal', text: 'SSH', onclick: (e) => { e.stopPropagation(); openTerminal(h); } }),
    el('button', { class: 'btn small', title: 'Open SFTP file browser', text: 'SFTP', onclick: (e) => { e.stopPropagation(); openSftp(h); } }),
    el('button', { class: 'btn small icon', title: 'Duplicate host', text: '⧉', onclick: (e) => { e.stopPropagation(); openHostEditor(h, { duplicate: true }); } }),
    el('button', { class: 'btn small icon', title: 'Edit host', text: '✎', onclick: (e) => { e.stopPropagation(); openHostEditor(h); } })));
  applyEnvColor(item, h);
  return item;
}

// Renders a node's subgroups (folders first, like a file manager), then its hosts.
function renderGroupNode(node, depth, searching, out) {
  const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  for (const g of [...node.groups.values()].sort(byName)) {
    const open = searching || !collapsedGroups.has(g.path);
    const toggle = () => {
      if (collapsedGroups.has(g.path)) collapsedGroups.delete(g.path);
      else collapsedGroups.add(g.path);
      saveCollapsed();
      renderHostList();
    };
    out.push(el('div', {
      class: `group-row${open ? ' open' : ''}${depth ? ' sub' : ''}`,
      style: `--depth: ${depth}`,
      role: 'button',
      tabindex: '0',
      title: `${g.path}\nClick to ${open ? 'collapse' : 'expand'}`,
      dataset: { group: g.path },
      onclick: toggle,
      onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } },
    },
    el('span', { class: 'group-chevron', text: '▸' }),
    el('span', { class: 'group-icon', text: open ? '📂' : '📁' }),
    el('span', { class: 'group-name', text: g.name }),
    el('span', { class: 'group-count', text: String(countHosts(g)) }),
    (() => {
      const n = groupSettings[g.path]?.commands?.length || 0;
      return el('button', {
        class: `group-cmds${n ? ' has' : ''}`,
        title: `Saved commands for ${g.path}${n ? ` (${n})` : ''}: shown in the terminal of every host in this group`,
        text: n ? `>_ ${n}` : '>_',
        onclick: (e) => { e.stopPropagation(); openGroupEditor(g.path); },
      });
    })(),
    el('button', {
      class: 'group-add', title: `New host in ${g.path}`, text: '+',
      onclick: (e) => { e.stopPropagation(); openHostEditor(null, { group: g.path }); },
    })));
    if (open) renderGroupNode(g, depth + 1, searching, out);
  }
  for (const h of [...node.hosts].sort(byName)) out.push(hostItem(h, depth));
}

function setAllGroups(collapsed) {
  collapsedGroups = collapsed ? new Set(allGroupPaths()) : new Set();
  saveCollapsed();
  renderHostList();
}

function renderHostList() {
  const list = $('#host-list');
  const q = $('#host-search').value.trim().toLowerCase();
  list.replaceChildren(el('div', {
    class: 'host local-host',
    title: 'Open a terminal on this computer (Ctrl+Shift+T), or drag onto a terminal to open it next to that one',
    draggable: 'true',
    ondragstart: (e) => startTermDrag(e, { host: LOCAL_HOST }),
    onclick: () => openTerminal(LOCAL_HOST),
  },
  el('span', { class: 'local-icon', text: '>_' }),
  el('div', { class: 'host-main' },
    el('div', { class: 'host-name', text: 'Local terminal' }),
    el('div', { class: 'host-sub', text: 'this computer' }))));

  if (!hosts.length) {
    list.append(el('div', { class: 'empty', text: 'No saved hosts yet.' }));
    return;
  }
  // A search also matches group names, so typing a group shows everything in it.
  const matches = hosts.filter((h) => !q || [h.name, h.host, h.username, h.group, h.label, h.notes].some((v) => v && v.toLowerCase().includes(q)));
  if (!matches.length) {
    list.append(el('div', { class: 'empty', text: 'No matches.' }));
    return;
  }

  const tree = buildGroupTree(matches);
  if (tree.groups.size) {
    list.append(el('div', { class: 'list-tools' },
      el('span', { text: q ? `${matches.length} match${matches.length === 1 ? '' : 'es'}` : 'Hosts' }),
      el('button', { class: 'btn small icon', title: 'Collapse all groups', text: '⊟', onclick: () => setAllGroups(true) }),
      el('button', { class: 'btn small icon', title: 'Expand all groups', text: '⊞', onclick: () => setAllGroups(false) })));
  }
  const rows = [];
  renderGroupNode(tree, 0, !!q, rows);
  list.append(...rows);
}

async function renderStoreInfo() {
  try {
    const info = await call(api.store.info());
    const box = $('#store-info');
    box.replaceChildren(
      el('div', { class: info.encrypted ? 'ok' : 'warn', text: info.encrypted ? '🔒 Secrets encrypted with OS keychain' : '⚠ No OS keychain: secrets saved in plain text' }),
      el('a', { href: '#', title: info.file, text: 'Show hosts.json', onclick: (e) => { e.preventDefault(); api.store.reveal(); } }),
    );
  } catch { /* non-fatal */ }
}

// ---- updates ----

function renderUpdate(st) {
  const box = $('#update-box');
  const btn = (text, onclick, cls = 'btn small') => el('button', { class: cls, text, onclick });
  const check = () => api.updates.check().then((r) => r.ok && renderUpdate(r.data));
  let line, action = null;
  switch (st.state) {
    case 'dev': line = 'Running from source: updates only in the installed app'; break;
    case 'checking': line = 'Checking for updates…'; break;
    case 'up-to-date': line = 'Up to date'; action = btn('Check again', check); break;
    case 'downloading': line = `Downloading ${st.newVersion || 'update'}… ${st.percent || 0}%`; break;
    case 'ready':
      line = `Version ${st.newVersion} is ready`;
      action = btn(st.platform === 'linux' ? 'Install & restart (asks password)' : 'Restart to update', () => api.updates.install(), 'btn small primary');
      break;
    case 'available-manual':
      line = `Version ${st.newVersion} is available`;
      action = btn('Download', () => api.updates.install(), 'btn small primary');
      break;
    case 'error': line = `Update check failed: ${st.message}`; action = btn('Retry', check); break;
    default: line = ''; action = btn('Check for updates', check);
  }
  box.className = `update-box state-${st.state}`;
  box.replaceChildren(
    el('div', { class: 'update-line' }, el('b', { text: `Shellfish ${st.version}` }), line ? el('span', { text: ` · ${line}`, title: line }) : null),
    ...(action ? [action] : [])); // replaceChildren(null) would insert the text "null"
}

api.updates.onStatus(renderUpdate);
api.updates.status().then((r) => r.ok && renderUpdate(r.data));

// ---- import (Termius CSV / SSH config) ----

const TERMIUS_HELP = 'https://github.com/y01and3/termius-export';

function closeImport() {
  $('#import-modal').classList.add('hidden');
  $('#import-card').replaceChildren();
  api.importer.cancel(); // drop parsed secrets in the main process
}

function openImport() {
  const card = $('#import-card');
  card.replaceChildren(
    el('h2', { text: 'Import hosts' }),
    el('p', { class: 'muted', text: 'From PuTTY, Termius, an OpenSSH config file or a CSV file. You get a preview first.' }),
    el('div', { class: 'import-choices' },
      el('button', { class: 'btn primary', text: 'Choose a file…', onclick: () => loadImport({}) }),
      el('button', { class: 'btn', text: 'Import from PuTTY', title: api.platform === 'win32' ? 'Reads your PuTTY sessions from the Windows registry' : 'Reads your PuTTY sessions from ~/.putty/sessions', onclick: () => loadImport({ putty: true }) }),
      el('button', { class: 'btn', text: 'Import ~/.ssh/config', onclick: () => loadImport({ sshConfig: true }) })),
    el('p', { class: 'muted small', text: 'PuTTY on another computer? Export its sessions there with: reg export HKCU\\Software\\SimonTatham\\PuTTY\\Sessions putty.reg, and choose that file here. PuTTY keys (.ppk) work as they are.' }),
    el('div', { class: 'import-help' },
      el('b', { text: 'From Termius' }),
      el('p', { text: 'Termius no longer has an export function. The open-source tool termius-export reads your Termius data on this computer (offline) and writes hosts.csv and sshconfig files.' }),
      el('ol', {},
        el('li', { text: 'Run termius-export (see its README) with Termius closed.' }),
        el('li', { text: 'Choose its hosts.csv here: that includes passwords, which Shellfish stores encrypted. sshconfig works too, without passwords.' }),
        el('li', { text: 'Delete the exported files afterwards: they contain your passwords and keys in plain text.' })),
      el('code', { text: TERMIUS_HELP })),
    el('p', { class: 'error', id: 'import-error' }),
    el('div', { class: 'modal-actions' }, el('span', { class: 'spacer' }), el('button', { class: 'btn', text: 'Cancel', onclick: closeImport })));
  $('#import-modal').classList.remove('hidden');
}

async function loadImport(opts) {
  let res;
  try {
    res = await call(api.importer.open(opts));
  } catch (e) {
    $('#import-error').textContent = e.message;
    return;
  }
  if (!res) return; // file dialog cancelled
  showImportPreview(res);
}

function showImportPreview(res) {
  const card = $('#import-card');
  const importable = res.hosts.filter((h) => !h.exists);
  const checks = new Map();
  const count = el('span');
  const importBtn = el('button', { class: 'btn primary' });
  const update = () => {
    const n = [...checks.values()].filter((c) => c.checked).length;
    count.textContent = `${n} of ${res.hosts.length} selected`;
    importBtn.textContent = n ? `Import ${n} host${n === 1 ? '' : 's'}` : 'Import';
    importBtn.disabled = !n;
  };
  const rows = res.hosts.map((h) => {
    const box = el('input', { type: 'checkbox', checked: !h.exists, disabled: h.exists, onchange: update });
    checks.set(h.key, box);
    const auth = h.authType === 'key' ? `key ${h.privateKeyPath}` : h.hasPassword ? 'password (saved)' : 'password (asked)';
    return el('tr', { class: h.exists ? 'exists' : '' },
      el('td', {}, box),
      el('td', { title: h.name }, el('b', { text: h.name }), h.group ? el('div', { class: 'muted', text: h.group }) : null),
      el('td', { class: 'mono', text: `${h.username || '?'}@${h.host}${h.port !== 22 ? `:${h.port}` : ''}` }),
      el('td', { class: 'mono small', title: auth, text: auth }),
      el('td', { text: h.via.length ? `via ${h.via.join(' → ')}` : '' }),
      el('td', { class: 'small' },
        h.exists ? el('div', { class: 'muted', text: 'already saved' }) : null,
        ...h.warnings.map((w) => el('div', { class: 'warn', text: w }))));
  });
  const all = el('input', { type: 'checkbox', checked: importable.length > 0, onchange: (e) => { for (const [k, c] of checks) if (!c.disabled) c.checked = e.target.checked; update(); } });
  const group = el('input', { placeholder: 'keep the groups from the file', spellcheck: 'false', list: 'group-options' });

  importBtn.addEventListener('click', async () => {
    const keys = [...checks].filter(([, c]) => c.checked).map(([k]) => k);
    importBtn.disabled = true;
    try {
      const r = await call(api.importer.apply(res.id, keys, group.value.trim()));
      $('#import-modal').classList.add('hidden');
      await loadHosts();
      const extra = r.pulledIn.length ? `\n\nAlso added as jump host${r.pulledIn.length === 1 ? '' : 's'}: ${r.pulledIn.join(', ')}` : '';
      openDialog({ title: 'Import done', message: `Added ${r.added.length} host${r.added.length === 1 ? '' : 's'}.${extra}\n\nHosts without a saved password ask for it on first connect.`, okText: 'OK' });
    } catch (e) {
      $('#import-error').textContent = e.message;
      importBtn.disabled = false;
    }
  });

  card.replaceChildren(
    el('h2', { text: `Import from ${res.format}` }),
    el('p', { class: 'muted mono small', text: res.file }),
    ...res.warnings.map((w) => el('p', { class: 'warn', text: w })),
    el('div', { class: 'import-table-wrap' },
      el('table', { class: 'import-table' },
        el('thead', {}, el('tr', {}, el('th', {}, all), el('th', { text: 'Name' }), el('th', { text: 'Address' }), el('th', { text: 'Login' }), el('th', { text: 'Route' }), el('th', { text: 'Notes' }))),
        el('tbody', {}, ...rows))),
    el('label', { class: 'import-group' }, 'Put the imported hosts in group', group),
    el('p', { class: 'error', id: 'import-error' }),
    el('div', { class: 'modal-actions' }, count, el('span', { class: 'spacer' }), el('button', { class: 'btn', text: 'Cancel', onclick: closeImport }), importBtn));
  update();
}

$('#btn-import').addEventListener('click', openImport);

$('#host-search').addEventListener('input', renderHostList);
$('#btn-new-host').addEventListener('click', () => openHostEditor(null));

// ---- editor ----

const form = $('#host-form');
let clearFlags = {};
let duplicateFrom = null; // host id whose saved secrets a duplicate inherits

function setEnv(label, color) {
  form.elements.label.value = label;
  form.elements.color.value = color;
  $('#color-swatch').style.background = color || 'transparent';
  $('#color-swatch').classList.toggle('none', !color);
  if (color) $('#color-picker').value = color;
  for (const chip of form.querySelectorAll('.env-chip')) chip.classList.toggle('active', chip.dataset.color === color);
}

for (const chip of form.querySelectorAll('.env-chip')) {
  chip.style.setProperty('--env', chip.dataset.color || 'var(--muted)');
  chip.addEventListener('click', () => setEnv(chip.dataset.label, chip.dataset.color));
}
$('#color-picker').addEventListener('input', (e) => setEnv(form.elements.label.value, e.target.value));

function setAuthPane(type) {
  for (const pane of form.querySelectorAll('.auth-pane')) pane.classList.toggle('hidden', pane.dataset.auth !== type);
}

// opts.duplicate: open a new, unsaved copy of h (including its saved secrets).
// opts.group: group for a new host (the "+" on a group header).
function openHostEditor(h, { duplicate = false, group = '' } = {}) {
  form.reset();
  clearFlags = {};
  duplicateFrom = duplicate ? h.id : null;
  const editing = h && !duplicate;
  $('#host-form-error').textContent = '';
  $('#host-form-title').textContent = duplicate ? `Copy of ${h.name}` : editing ? `Edit ${h.name}` : 'New host';
  $('#btn-delete-host').hidden = !editing;
  $('#btn-duplicate-host').hidden = !editing;
  const f = form.elements;
  f.id.value = editing ? h.id : '';
  f.name.value = duplicate ? `${h.name} (copy)` : h?.name || '';
  f.group.value = h?.group || group;
  f.host.value = h?.host || '';
  f.port.value = h?.port || 22;
  f.username.value = h?.username || '';
  f.privateKeyPath.value = h?.privateKeyPath || '';
  f.notes.value = h?.notes || '';
  f.legacyAlgorithms.checked = !!h?.legacyAlgorithms;
  f.becomeRoot.checked = !!h?.becomeRoot;
  f.rootCommand.value = h?.rootCommand || '';
  f.rootCommand.disabled = !f.becomeRoot.checked;
  $('#cmd-list').replaceChildren(...(h?.commands || []).map((c) => commandRow(c)));
  fillFolderOptions();
  renderInheritedCommands();
  const auth = h?.authType || 'password';
  form.querySelector(`input[name=authType][value=${auth}]`).checked = true;
  setAuthPane(auth);
  setEnv(h?.label || '', h?.color || '');
  // "Connect via": any other host. Loops are rejected when saving.
  $('#jump-select').replaceChildren(
    el('option', { value: '', text: 'Direct connection' }),
    ...hosts.filter((x) => !editing || x.id !== h.id)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((x) => el('option', { value: x.id, text: `${x.name} (${hostLabel(x)})` })));
  f.jumpHostId.value = h?.jumpHostId || '';
  const saved = duplicate ? '•••••• copied from original (type to replace)' : '•••••• saved (type to replace)';
  f.password.placeholder = h?.hasPassword ? saved : 'leave empty to be asked on connect';
  f.passphrase.placeholder = h?.hasPassphrase ? saved : 'only if the key is encrypted';
  form.querySelector('[data-clear=password]').hidden = !h?.hasPassword;
  form.querySelector('[data-clear=passphrase]').hidden = !h?.hasPassphrase;

  $('#group-options').replaceChildren(...allGroupPaths().sort().map((g) => el('option', { value: g })));
  $('#host-modal').classList.remove('hidden');
  if (duplicate) { f.host.focus(); f.host.select(); } else (h ? f.name : f.host).focus();
}

// ---- saved commands (editor) ----

// Drag to reorder the items (matching selector) of a container. Items only trade
// places with items of the same data-scope. onDrop(item) runs after a drag.
function sortable(container, selector, { axis = 'y', onDrop = null } = {}) {
  let dragged = null;
  container.addEventListener('dragstart', (e) => {
    const item = e.target.closest?.(selector);
    if (!item || !container.contains(item)) return;
    dragged = item;
    item.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('application/x-shellfish-sort', '');
    if (e.target !== item) e.dataTransfer.setDragImage(item, 12, 12); // dragged by its handle
    e.stopPropagation();
  });
  container.addEventListener('dragover', (e) => {
    if (!dragged) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const over = e.target.closest?.(selector);
    if (!over || over === dragged || over.dataset.scope !== dragged.dataset.scope) return;
    const r = over.getBoundingClientRect();
    const after = axis === 'x' ? e.clientX > r.left + r.width / 2 : e.clientY > r.top + r.height / 2;
    over.parentNode.insertBefore(dragged, after ? over.nextSibling : over);
  });
  container.addEventListener('drop', (e) => { if (dragged) e.preventDefault(); });
  container.addEventListener('dragend', () => {
    if (!dragged) return;
    const item = dragged;
    dragged = null;
    item.classList.remove('dragging');
    onDrop?.(item);
  });
}

function commandRow(c = { name: '', command: '', run: false, folder: '' }) {
  const row = el('div', { class: 'cmd-row' },
    el('span', { class: 'drag-handle', draggable: 'true', title: 'Drag to reorder', text: '⠿' }),
    el('div', { class: 'cmd-names' },
      el('input', { class: 'cmd-name', placeholder: 'Name, e.g. Disk usage', value: c.name, maxlength: '60', spellcheck: 'false' }),
      el('input', { class: 'cmd-folder', placeholder: '📁 Folder (optional)', value: c.folder || '', maxlength: '40', spellcheck: 'false', list: 'folder-options', title: 'Commands with the same folder share one button in the terminal, with "Run all" to run them one after the other' })),
    el('textarea', { class: 'cmd-text', rows: String(Math.min(4, Math.max(1, c.command.split('\n').length))), placeholder: 'Command, e.g. df -h', spellcheck: 'false' }),
    el('label', { class: 'cmd-run', title: 'Press Enter after pasting, so the command runs immediately' },
      el('input', { type: 'checkbox', class: 'cmd-run-box', checked: c.run }), 'Run'),
    el('button', { type: 'button', class: 'btn small icon', title: 'Move up', text: '↑', onclick: () => row.previousElementSibling && row.parentNode.insertBefore(row, row.previousElementSibling) }),
    el('button', { type: 'button', class: 'btn small icon', title: 'Remove', text: '×', onclick: () => row.remove() }));
  row.querySelector('.cmd-text').value = c.command;
  return row;
}

// The open folder menu of a command bar (one at a time, closed by a click elsewhere or Escape).
let openCmdMenu = null;
function closeCmdMenu() {
  openCmdMenu?.remove();
  openCmdMenu = null;
}
document.addEventListener('mousedown', (e) => {
  if (openCmdMenu && !openCmdMenu.contains(e.target) && !e.target.closest?.('.cmd-chip.folder')) closeCmdMenu();
}, true);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && openCmdMenu) { e.stopPropagation(); closeCmdMenu(); } }, true);
window.addEventListener('resize', closeCmdMenu);

function readCommandRows(list = $('#cmd-list')) {
  return [...list.querySelectorAll('.cmd-row')].map((row) => ({
    name: row.querySelector('.cmd-name').value,
    command: row.querySelector('.cmd-text').value,
    run: row.querySelector('.cmd-run-box').checked,
    folder: row.querySelector('.cmd-folder').value.trim(),
  })).filter((c) => c.command.trim());
}

// Folder names already in use, offered when typing a folder.
function fillFolderOptions() {
  const names = new Set();
  for (const list of [...hosts.map((h) => h.commands || []), ...Object.values(groupSettings).map((g) => g.commands || [])]) {
    for (const c of list) if (c.folder) names.add(c.folder);
  }
  $('#folder-options').replaceChildren(...[...names].sort().map((n) => el('option', { value: n })));
}

for (const [btn, list] of [['#btn-add-cmd', '#cmd-list'], ['#btn-add-group-cmd', '#group-cmd-list']]) {
  $(btn).addEventListener('click', () => {
    const row = commandRow();
    $(list).append(row);
    row.querySelector('.cmd-name').focus();
  });
  sortable($(list), '.cmd-row');
}

// In the host editor: which group commands this host also gets.
function renderInheritedCommands() {
  const sets = groupCommandSets(form.elements.group.value);
  $('#cmd-inherited').replaceChildren(...sets.flatMap((s, i) => [
    i ? ' · ' : 'Also shown: ',
    `${s.commands.length} command${s.commands.length === 1 ? '' : 's'} from group ${s.path} `,
    el('button', { type: 'button', class: 'link-btn', text: '(edit)', onclick: () => openGroupEditor(s.path) }),
  ]));
}
form.elements.group.addEventListener('input', renderInheritedCommands);
form.elements.becomeRoot.addEventListener('change', (e) => {
  form.elements.rootCommand.disabled = !e.target.checked;
  if (e.target.checked) form.elements.rootCommand.focus();
});

// ---- group editor: saved commands shared by all hosts in a group ----

const groupForm = $('#group-form');

function openGroupEditor(path) {
  const inGroup = hosts.filter((h) => { const g = groupParts(h.group).join(' / '); return g === path || g.startsWith(`${path} / `); });
  const hasSub = inGroup.some((h) => groupParts(h.group).join(' / ') !== path);
  groupForm.dataset.group = path;
  $('#group-form-title').textContent = `Commands for group ${path}`;
  $('#group-form-info').textContent = `Shown in the terminal of every host in this group${hasSub ? ' and its subgroups' : ''} (${inGroup.length} host${inGroup.length === 1 ? '' : 's'}), after the host's own commands.`;
  $('#group-form-error').textContent = '';
  $('#group-cmd-list').replaceChildren(...(groupSettings[path]?.commands || []).map((c) => commandRow(c)));
  fillFolderOptions();
  $('#group-modal').classList.remove('hidden');
  if (!$('#group-cmd-list').children.length) $('#btn-add-group-cmd').click();
}

function closeGroupEditor() {
  $('#group-modal').classList.add('hidden');
  $('#group-cmd-list').replaceChildren();
}

groupForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await call(api.groups.save(groupForm.dataset.group, { commands: readCommandRows($('#group-cmd-list')) }));
    closeGroupEditor();
    await loadHosts();
    if (!$('#host-modal').classList.contains('hidden')) renderInheritedCommands();
  } catch (err) {
    $('#group-form-error').textContent = err.message;
  }
});
groupForm.querySelector('[data-close]').addEventListener('click', closeGroupEditor);
$('#group-modal').addEventListener('mousedown', (e) => { if (e.target.id === 'group-modal') closeGroupEditor(); });

function closeHostEditor() {
  $('#host-modal').classList.add('hidden');
  form.reset(); // drop any typed secret from the DOM
}

form.addEventListener('change', (e) => {
  if (e.target.name === 'authType') setAuthPane(e.target.value);
});

for (const btn of form.querySelectorAll('[data-clear]')) {
  btn.addEventListener('click', () => {
    const field = btn.dataset.clear;
    clearFlags[field] = true;
    form.elements[field].value = '';
    form.elements[field].placeholder = 'will be forgotten on save';
    btn.hidden = true;
  });
}

form.querySelector('[data-close]').addEventListener('click', closeHostEditor);

$('#btn-pick-key').addEventListener('click', async () => {
  const p = await call(api.pickKey());
  if (p) form.elements.privateKeyPath.value = p;
});

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = form.elements;
  const input = {
    id: f.id.value || undefined,
    name: f.name.value,
    group: f.group.value,
    host: f.host.value,
    port: Number(f.port.value),
    username: f.username.value,
    authType: form.querySelector('input[name=authType]:checked').value,
    privateKeyPath: f.privateKeyPath.value,
    notes: f.notes.value,
    commands: readCommandRows(),
    label: f.label.value,
    color: f.color.value,
    jumpHostId: f.jumpHostId.value,
    legacyAlgorithms: f.legacyAlgorithms.checked,
    becomeRoot: f.becomeRoot.checked,
    rootCommand: f.rootCommand.value,
    copySecretsFrom: duplicateFrom || undefined,
    password: f.password.value || null,
    passphrase: f.passphrase.value || null,
    clearPassword: !!clearFlags.password,
    clearPassphrase: !!clearFlags.passphrase,
  };
  try {
    await call(api.hosts.save(input));
    closeHostEditor();
    await loadHosts();
  } catch (err) {
    $('#host-form-error').textContent = err.message;
  }
});

$('#btn-duplicate-host').addEventListener('click', () => {
  const h = hosts.find((x) => x.id === form.elements.id.value);
  if (h) openHostEditor(h, { duplicate: true });
});

$('#btn-delete-host').addEventListener('click', async () => {
  const id = form.elements.id.value;
  const h = hosts.find((x) => x.id === id);
  if (!h) return;
  const dependents = hosts.filter((x) => x.jumpHostId === id).map((x) => x.name);
  const warn = dependents.length ? `\n\nIt is the jump host for: ${dependents.join(', ')}. Those hosts will not connect until you choose another jump host.` : '';
  if (!(await confirmDialog({ title: 'Delete host', message: `Remove "${h.name}" (${hostLabel(h)}) from saved hosts?${warn}`, okText: 'Delete', danger: true }))) return;
  try {
    await call(api.hosts.remove(id));
    closeHostEditor();
    await loadHosts();
  } catch (err) {
    $('#host-form-error').textContent = err.message;
  }
});

// ===========================================================================
// Connecting (with password / passphrase prompts)
// ===========================================================================

// Connects, asking for any password/passphrase that is missing or wrong. With jump
// hosts the main process reports which hop failed (res.hostId), so the prompt names
// the right server. Typed secrets are kept for this attempt only, never saved.
async function connectWithPrompts(kind, host, extra = {}) {
  const secrets = {}; // hostId -> { password?, passphrase? }
  const tries = {}; // hostId -> prompts shown
  const open = kind === 'ssh' ? api.ssh.open : api.sftp.open;
  for (;;) {
    const res = await open({ hostId: host.id, ...extra, secrets });
    if (res.ok) return res;

    const hop = hosts.find((x) => x.id === res.hostId) || host;
    const typed = secrets[hop.id] || (secrets[hop.id] = {});
    tries[hop.id] = (tries[hop.id] || 0) + 1;
    if (tries[hop.id] > 3) return { ...res, message: `${res.message} (gave up after 3 attempts)` };
    const viaNote = hop.id !== host.id ? ` (jump host for ${host.name})` : '';

    if (res.code === 'AUTH_FAILED' && hop.authType === 'password') {
      const tried = typed.password != null || hop.hasPassword;
      const pw = await promptDialog({
        title: `Password for ${hop.name} (${hostLabel(hop)})${viaNote}`,
        message: tried ? 'Authentication failed. Try again:' : 'Enter password (not saved):',
        type: 'password',
        okText: 'Connect',
      });
      if (pw == null) return { ok: false, cancelled: true };
      typed.password = pw;
      continue;
    }
    if (res.code === 'LEGACY_ALGOS') {
      const ok = await confirmDialog({
        title: `${hop.name} uses old encryption`,
        message: `${hop.name} (${hostLabel(hop)}) only supports older algorithms that Shellfish, like OpenSSH, does not use by default:\n\n${res.message}\n\nAllow older algorithms for this host? Shellfish still prefers modern ones whenever the server offers them. You can change this later in the host editor.`,
        okText: 'Allow and connect',
      });
      if (!ok) return { ok: false, cancelled: true };
      await call(api.hosts.save({ ...hop, legacyAlgorithms: true, password: null, passphrase: null }));
      await loadHosts();
      continue;
    }
    if (res.code === 'NEED_PASSPHRASE') {
      const pp = await promptDialog({
        title: `Key passphrase${viaNote}`,
        message: `${typed.passphrase != null ? 'Wrong passphrase. ' : ''}The key ${hop.privateKeyPath} is encrypted. Enter its passphrase (not saved):`,
        type: 'password',
        okText: 'Unlock',
      });
      if (pp == null) return { ok: false, cancelled: true };
      typed.passphrase = pp;
      continue;
    }
    return res;
  }
}

// Names of the jump hosts in front of a host, outermost first.
function jumpPath(h) {
  const names = [];
  for (let cur = hosts.find((x) => x.id === h.jumpHostId); cur && names.length < 10; cur = hosts.find((x) => x.id === cur.jumpHostId)) {
    names.unshift(cur.name);
  }
  return names;
}

// ===========================================================================
// Tabs
// ===========================================================================

const tabs = [];
let activeTab = null;
const KIND_LABEL = { ssh: 'SSH', sftp: 'SFTP', local: 'LOCAL' };

function createTab({ title, kind, view, host, draggable = false }) {
  const n = tabs.filter((t) => t.baseTitle === title && t.kind === kind).length;
  const tab = { id: crypto.randomUUID(), baseTitle: title, kind, view, suffix: n ? ` (${n + 1})` : '', onShow: null, onClose: null };
  let hoverTimer = null;
  tab.button = el('div', {
    class: 'tab',
    draggable: draggable ? 'true' : null,
    onclick: () => activateTab(tab),
    onauxclick: (e) => { if (e.button === 1) closeTab(tab); },
    ondragstart: (e) => { if (draggable) startTermDrag(e, { tab }); },
    // Holding a dragged terminal or host over a tab shows that tab, so it can be dropped there.
    ondragenter: () => {
      if (!termDrag || tab === activeTab) return;
      clearTimeout(hoverTimer);
      hoverTimer = setTimeout(() => { if (termDrag) activateTab(tab); }, 450);
    },
    ondragleave: (e) => { if (!tab.button.contains(e.relatedTarget)) clearTimeout(hoverTimer); },
    ondrop: () => clearTimeout(hoverTimer),
  });
  // badges: [{ label, color }]; color: the environment colour of the tab's underline.
  tab.setInfo = ({ kind: k, title: text, badges = [], color = '', tooltip = text }) => {
    for (const x of Object.keys(KIND_LABEL)) tab.button.classList.toggle(`kind-${x}`, x === k);
    tab.button.classList.toggle('has-env', !!color);
    if (color) tab.button.style.setProperty('--env', color);
    tab.button.title = tooltip;
    tab.button.replaceChildren(
      el('span', { class: 'tab-kind', text: KIND_LABEL[k] }),
      ...badges.map((b) => el('span', { class: 'env-badge', style: b.color ? `--env: ${b.color}` : null, text: b.label })),
      el('span', { class: 'tab-title', text }),
      el('span', { class: 'tab-dot' }),
      el('button', { class: 'tab-close', title: 'Close', text: '×', draggable: 'false', onclick: (e) => { e.stopPropagation(); closeTab(tab); } }));
  };
  tab.setInfo({ kind, title: title + tab.suffix, badges: host?.label ? [{ label: host.label, color: host.color }] : [], color: host?.color });
  tab.setState = (state) => { tab.button.dataset.state = state; };
  $('#tabbar').append(tab.button);
  view.classList.add('tabview');
  $('#tabviews').append(view);
  tabs.push(tab);
  activateTab(tab);
  return tab;
}

function activateTab(tab) {
  activeTab = tab;
  closeCmdMenu();
  for (const t of tabs) {
    t.button.classList.toggle('active', t === tab);
    t.view.classList.toggle('active', t === tab);
  }
  $('#welcome').hidden = tabs.length > 0;
  $('#tab-actions').classList.toggle('hidden', !tab?.terminal);
  if (tab && tab.onShow) requestAnimationFrame(tab.onShow);
}

// Removes a tab from the tab bar without closing what is in it (used when its
// terminals move into another tab).
function detachTab(tab) {
  const i = tabs.indexOf(tab);
  if (i < 0) return;
  tabs.splice(i, 1);
  tab.button.remove();
  tab.view.remove();
  if (activeTab === tab) activateTab(tabs[Math.min(i, tabs.length - 1)] || null);
  $('#welcome').hidden = tabs.length > 0;
}

function closeTab(tab) {
  if (!tabs.includes(tab)) return;
  if (tab.onClose) tab.onClose();
  detachTab(tab);
}

const isSplit = (tab) => !!(tab?.terminal && tab.layout.dir);

// Ctrl+Tab / Ctrl+Shift+Tab to cycle, Ctrl+Shift+W to close, Ctrl+Shift+E / O to split,
// Alt+arrows to move between split terminals.
document.addEventListener('keydown', (e) => {
  const stop = () => { e.preventDefault(); e.stopPropagation(); }; // keep the key from reaching a focused terminal
  if (e.ctrlKey && e.shiftKey && e.code === 'KeyT') {
    stop();
    openTerminal(LOCAL_HOST);
  } else if (e.ctrlKey && e.key === 'Tab' && tabs.length) {
    stop();
    const i = tabs.indexOf(activeTab);
    activateTab(tabs[(i + (e.shiftKey ? -1 : 1) + tabs.length) % tabs.length]);
  } else if (e.ctrlKey && e.shiftKey && e.code === 'KeyW' && activeTab) {
    stop();
    if (isSplit(activeTab)) closePane(activeTab.focused);
    else closeTab(activeTab);
  } else if (e.ctrlKey && e.shiftKey && (e.code === 'KeyE' || e.code === 'KeyO') && activeTab?.terminal) {
    stop();
    splitPane(activeTab.focused, e.code === 'KeyE' ? 'right' : 'bottom');
  } else if (e.altKey && !e.ctrlKey && !e.shiftKey && !e.metaKey && e.key.startsWith('Arrow') && isSplit(activeTab)) {
    stop();
    focusNeighbor(e.key.slice(5).toLowerCase());
  }
}, true);

// ===========================================================================
// Terminal tabs: one terminal, or several side by side / one under the other
// ===========================================================================

// A terminal tab has a layout tree: a leaf is { pane } (pane.leaf), a split is
// { dir, a, b, ratio } with dir 'row' (a left of b) or 'column' (a above b).

const termPanes = (node) => (node.pane ? [node.pane] : [...termPanes(node.a), ...termPanes(node.b)]);

function findParent(node, child) {
  if (node.pane) return null;
  if (node.a === child || node.b === child) return node;
  return findParent(node.a, child) || findParent(node.b, child);
}

function replaceNode(tab, oldNode, newNode) {
  if (tab.layout === oldNode) { tab.layout = newNode; return; }
  const parent = findParent(tab.layout, oldNode);
  if (parent.a === oldNode) parent.a = newNode;
  else parent.b = newNode;
}

function createTermTab(layout) {
  const first = termPanes(layout)[0];
  const view = el('div', { class: 'terms' });
  const tab = createTab({ title: first.host.name, kind: first.host.local ? 'local' : 'ssh', view, host: first.host, draggable: true });
  tab.terminal = true;
  tab.layout = layout;
  tab.focused = first;
  for (const p of termPanes(layout)) p.tab = tab;
  Object.defineProperty(tab, 'term', { get: () => tab.focused?.term });
  tab.refreshCommands = () => { for (const p of termPanes(tab.layout)) p.refreshCommands(); };
  tab.onShow = () => {
    for (const p of termPanes(tab.layout)) p.fit();
    tab.focused?.focus();
  };
  tab.onClose = () => { for (const p of termPanes(tab.layout)) p.dispose(); };
  renderLayout(tab);
  activateTab(tab);
  return tab;
}

// Rebuilds the tab's DOM from its layout tree. Terminal elements are moved, not
// recreated, so their sessions and scrollback stay.
function renderLayout(tab) {
  const build = (node) => {
    if (node.pane) return node.pane.root;
    const a = build(node.a);
    const b = build(node.b);
    const setRatio = () => { a.style.flex = `${node.ratio} 1 0`; b.style.flex = `${1 - node.ratio} 1 0`; };
    setRatio();
    const gutter = el('div', {
      class: 'split-gutter',
      title: 'Drag to resize · double-click to make both equal',
      onmousedown: (e) => dragGutter(e, tab, node, setRatio),
      ondblclick: () => { node.ratio = 0.5; setRatio(); },
    });
    node.el = el('div', { class: `split split-${node.dir}` }, a, gutter, b);
    return node.el;
  };
  const root = build(tab.layout);
  root.style.flex = '1 1 0';
  tab.view.replaceChildren(root);
  tab.view.classList.toggle('multi', !!tab.layout.dir);
  updateTermTab(tab);
}

function dragGutter(e, tab, node, setRatio) {
  e.preventDefault();
  const box = node.el.getBoundingClientRect();
  const row = node.dir === 'row';
  document.body.classList.add(row ? 'resizing-cols' : 'resizing-rows');
  const move = (ev) => {
    const r = row ? (ev.clientX - box.left) / box.width : (ev.clientY - box.top) / box.height;
    node.ratio = Math.min(0.9, Math.max(0.1, r));
    setRatio();
  };
  window.addEventListener('mousemove', move);
  window.addEventListener('mouseup', () => {
    window.removeEventListener('mousemove', move);
    document.body.classList.remove('resizing-cols', 'resizing-rows');
    tab.focused?.focus();
  }, { once: true });
}

// Tab button: the names of all its terminals, the badges of their environments.
function updateTermTab(tab) {
  const panes = termPanes(tab.layout);
  if (!panes.includes(tab.focused)) tab.focused = panes[0];
  const f = tab.focused;
  const multi = panes.length > 1;
  const badges = [];
  for (const p of panes) if (p.host.label && !badges.some((b) => b.label === p.host.label)) badges.push({ label: p.host.label, color: p.host.color });
  tab.setInfo({
    kind: f.host.local ? 'local' : 'ssh',
    title: multi ? panes.map((p) => p.host.name).join(' | ') : f.host.name + (f.host.name === tab.baseTitle ? tab.suffix : ''),
    badges,
    color: f.host.color || panes.find((p) => p.host.color)?.host.color || '',
    tooltip: panes.map((p) => (p.host.local ? 'Local terminal' : `${p.host.name} (${hostLabel(p.host)})`)).join('\n')
      + (multi ? '' : '\n\nDrag this tab onto another terminal to show both side by side'),
  });
  for (const p of panes) p.root.classList.toggle('focused', multi && p === f);
  updateTabState(tab);
}

function updateTabState(tab) {
  const states = termPanes(tab.layout).map((p) => p.state);
  tab.setState(states.includes('error') ? 'error' : states.includes('connecting') ? 'connecting' : 'connected');
}

function setFocusedPane(pane) {
  const tab = pane.tab;
  if (!tab || tab.focused === pane) return;
  tab.focused = pane;
  updateTermTab(tab);
}

// Puts node (a pane's leaf or a whole layout) next to target: side is left/right/top/bottom.
function insertNextTo(target, node, side) {
  const tab = target.tab;
  for (const p of termPanes(node)) p.tab = tab;
  const first = side === 'left' || side === 'top';
  replaceNode(tab, target.leaf, {
    dir: side === 'left' || side === 'right' ? 'row' : 'column',
    a: first ? node : target.leaf,
    b: first ? target.leaf : node,
    ratio: 0.5,
  });
  renderLayout(tab);
}

// Takes a pane out of its tab; a tab left empty disappears (without closing anything).
function takeOutPane(pane) {
  const tab = pane.tab;
  pane.tab = null;
  if (tab.layout === pane.leaf) { detachTab(tab); return; }
  const parent = findParent(tab.layout, pane.leaf);
  const sibling = parent.a === pane.leaf ? parent.b : parent.a;
  replaceNode(tab, parent, sibling);
  if (tab.focused === pane) tab.focused = termPanes(sibling)[0];
  renderLayout(tab);
}

function closePane(pane) {
  const tab = pane.tab;
  if (!tab) return;
  if (!isSplit(tab)) { closeTab(tab); return; }
  takeOutPane(pane);
  pane.dispose();
  tab.focused?.focus();
}

// A split terminal goes to a tab of its own.
function popOutPane(pane) {
  if (!isSplit(pane.tab)) return;
  takeOutPane(pane);
  createTermTab(pane.leaf);
}

// Opens a new terminal for host (by default the same host) next to pane.
function splitPane(pane, side, host = pane.host) {
  if (!pane?.tab) return;
  const fresh = createTerminalPane(hosts.find((x) => x.id === host.id) || host);
  insertNextTo(pane, fresh.leaf, side);
  setFocusedPane(fresh);
  fresh.start();
}

// Alt+arrow: the nearest terminal in that direction.
function focusNeighbor(dir) {
  const cur = activeTab.focused;
  const r = cur.root.getBoundingClientRect();
  let best = null;
  let bestDist = Infinity;
  for (const p of termPanes(activeTab.layout)) {
    if (p === cur) continue;
    const q = p.root.getBoundingClientRect();
    const inDir = { left: q.right <= r.left + 1, right: q.left >= r.right - 1, up: q.bottom <= r.top + 1, down: q.top >= r.bottom - 1 }[dir];
    if (!inDir) continue;
    const d = Math.hypot(q.left + q.width / 2 - (r.left + r.width / 2), q.top + q.height / 2 - (r.top + r.height / 2));
    if (d < bestDist) { best = p; bestDist = d; }
  }
  if (best) best.focus();
}

$('#btn-split-right').addEventListener('click', () => activeTab?.terminal && splitPane(activeTab.focused, 'right'));
$('#btn-split-down').addEventListener('click', () => activeTab?.terminal && splitPane(activeTab.focused, 'bottom'));

// ---- dragging terminals: a tab, a split terminal's title bar, or a host from the sidebar ----

const TERM_DRAG_TYPE = 'application/x-shellfish-terminal';
let termDrag = null; // { tab } | { pane } | { host } while one is being dragged

function startTermDrag(e, payload) {
  termDrag = payload;
  e.dataTransfer.effectAllowed = 'copyMove';
  e.dataTransfer.setData(TERM_DRAG_TYPE, '1');
}

function endTermDrag() {
  termDrag = null;
  for (const z of document.querySelectorAll('.drop-zone')) z.classList.add('hidden');
  $('#tabbar').classList.remove('drop-target');
}
// The drag source may already be gone from the page (a tab that was merged), so
// drops also clean up themselves.
document.addEventListener('dragend', endTermDrag, true);

// The side of the pane nearest to the pointer.
function dropSide(e, rect) {
  const x = (e.clientX - rect.left) / rect.width;
  const y = (e.clientY - rect.top) / rect.height;
  const d = { left: x, right: 1 - x, top: y, bottom: 1 - y };
  return Object.keys(d).reduce((a, b) => (d[b] < d[a] ? b : a));
}

function canDropOnPane(pane) {
  if (!termDrag || !pane.tab) return false;
  if (termDrag.pane) return termDrag.pane !== pane;
  if (termDrag.tab) return termDrag.tab !== pane.tab;
  return !!termDrag.host;
}

function dropOnPane(target, drag, side) {
  if (drag.host) {
    splitPane(target, side, drag.host);
    return;
  }
  let moved;
  if (drag.pane) {
    takeOutPane(drag.pane);
    moved = drag.pane;
    insertNextTo(target, moved.leaf, side);
  } else {
    const node = drag.tab.layout;
    moved = drag.tab.focused;
    detachTab(drag.tab);
    insertNextTo(target, node, side);
  }
  activateTab(target.tab);
  setFocusedPane(moved);
}

function setupPaneDrop(pane) {
  const { root, zone } = pane;
  root.addEventListener('dragover', (e) => {
    if (!canDropOnPane(pane)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = termDrag.host ? 'copy' : 'move';
    zone.dataset.side = dropSide(e, root.getBoundingClientRect());
    zone.classList.remove('hidden');
  });
  root.addEventListener('dragleave', (e) => { if (!root.contains(e.relatedTarget)) zone.classList.add('hidden'); });
  root.addEventListener('drop', (e) => {
    if (!canDropOnPane(pane)) return;
    e.preventDefault();
    const drag = termDrag;
    const side = dropSide(e, root.getBoundingClientRect());
    endTermDrag();
    dropOnPane(pane, drag, side);
  });
}

// On the tab bar: a split terminal gets its own tab, a host opens in a new tab.
{
  const bar = $('#tabbar');
  const accepts = () => termDrag && (termDrag.host || (termDrag.pane && isSplit(termDrag.pane.tab)));
  bar.addEventListener('dragover', (e) => {
    if (!accepts()) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = termDrag.host ? 'copy' : 'move';
    bar.classList.add('drop-target');
  });
  bar.addEventListener('dragleave', (e) => { if (!bar.contains(e.relatedTarget)) bar.classList.remove('drop-target'); });
  bar.addEventListener('drop', (e) => {
    if (!accepts()) return;
    e.preventDefault();
    const drag = termDrag;
    endTermDrag();
    if (drag.host) openTerminal(drag.host);
    else popOutPane(drag.pane);
  });
}

// ===========================================================================
// Terminal output from the main process
// ===========================================================================

const shellHandlers = new Map(); // sessionId -> { data(d), closed(reason) }
// Output can arrive before the tab has registered its handler (a server may send its
// banner the instant the shell opens), so hold it until registerShell() is called.
const earlyShellEvents = new Map(); // sessionId -> [['data', d] | ['closed', reason]]
function shellEvent(id, kind, value) {
  const h = shellHandlers.get(id);
  if (h) h[kind](value);
  else {
    if (!earlyShellEvents.has(id)) earlyShellEvents.set(id, []);
    // Copy: the IPC byte buffer is not guaranteed to stay valid after this callback.
    earlyShellEvents.get(id).push([kind, value instanceof Uint8Array ? value.slice() : value]);
  }
}
api.ssh.onData((id, data) => shellEvent(id, 'data', data));
api.ssh.onClosed((id, reason) => shellEvent(id, 'closed', reason));

function registerShell(id, handler) {
  shellHandlers.set(id, handler);
  const early = earlyShellEvents.get(id) || [];
  earlyShellEvents.delete(id);
  for (const [kind, value] of early) handler[kind](value);
}

function openTerminal(host) {
  const pane = createTerminalPane(host);
  createTermTab(pane.leaf);
  pane.start();
}

// One terminal with its session. It lives in a tab's layout (pane.tab) and can move
// between tabs; start() opens xterm and connects once it is in the page.
function createTerminalPane(host) {
  const pane = { host, tab: null, state: 'connecting', disposed: false };
  pane.leaf = { pane };
  const overlay = el('div', { class: 'term-overlay hidden' });
  const termEl = el('div', { class: 'term' });
  const tool = (text, title, fn) => el('button', { title, text, draggable: 'false', onclick: (e) => { e.stopPropagation(); fn(); } });
  // Title bar: the environment banner for a coloured host, and when the tab is split
  // the name, buttons and drag handle of each terminal.
  const head = el('div', {
    class: 'term-head',
    draggable: 'true',
    ondragstart: (e) => startTermDrag(e, isSplit(pane.tab) ? { pane } : { tab: pane.tab }),
  },
  el('span', { class: 'tab-dot' }),
  host.color ? el('b', { text: host.label || 'Environment' }) : null,
  el('span', { class: 'term-head-name', text: host.local ? 'Local terminal' : `${host.name} · ${hostLabel(host)}` }),
  el('span', { class: 'term-head-tools' },
    tool('◫', 'Split right (Ctrl+Shift+E)', () => splitPane(pane, 'right')),
    tool('◫', 'Split down (Ctrl+Shift+O)', () => splitPane(pane, 'bottom')),
    tool('↗', 'Move to its own tab', () => popOutPane(pane)),
    tool('×', 'Close this terminal (Ctrl+Shift+W)', () => closePane(pane))));
  head.title = 'Drag onto another terminal to move it there';
  head.querySelectorAll('.term-head-tools button')[1].classList.add('rot');
  const cmdBar = host.local ? null : el('div', { class: 'cmd-bar' });
  pane.zone = el('div', { class: 'drop-zone hidden' });
  const root = el('div', { class: `term-pane term-wrap${host.color ? ' has-env' : ''}` }, head, cmdBar, el('div', { class: 'term-area' }, termEl), overlay, pane.zone);
  pane.root = root;
  const termBg = host.color ? tint('#0f1216', host.color, 0.07) : '#0f1216';
  if (host.color) { applyEnvColor(root, host); root.style.setProperty('--term-bg', termBg); }
  root.addEventListener('focusin', () => setFocusedPane(pane));
  root.addEventListener('mousedown', () => setFocusedPane(pane));
  setupPaneDrop(pane);

  const term = new Terminal({
    cursorBlink: true,
    fontFamily: '"JetBrains Mono", "Fira Code", "Cascadia Mono", "DejaVu Sans Mono", Menlo, monospace',
    fontSize: 14,
    // Some fonts (e.g. DejaVu Sans Mono, the usual fallback on Linux) draw "_" just
    // below the cell; at line height 1 the next row hides it.
    lineHeight: 1.1,
    scrollback: 10000,
    allowProposedApi: false,
    theme: { background: termBg, foreground: '#d7dde5', cursor: '#7cc4ff', selectionBackground: '#2f4a66' },
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  pane.term = term;

  let sessionId = null;
  let closedByUser = false;
  let resizeObserver = null;

  const doFit = () => {
    if (!pane.tab || !pane.tab.view.classList.contains('active')) return;
    try { fit.fit(); } catch { /* not laid out yet */ }
  };
  pane.fit = doFit;
  pane.focus = () => term.focus();
  pane.setState = (state) => {
    pane.state = state;
    head.dataset.state = state;
    if (pane.tab) updateTabState(pane.tab);
  };

  term.onData((d) => { if (sessionId) api.ssh.write(sessionId, d); });

  // ---- saved commands bar ----
  const currentHost = () => hosts.find((x) => x.id === host.id) || host;

  function pasteCommand(c) {
    if (!sessionId) return;
    term.paste(c.command); // like a normal paste: the user reviews it and presses Enter
    if (c.run) api.ssh.write(sessionId, '\r');
    term.focus();
  }

  async function saveCommandFromTerminal() {
    const cmd = await promptDialog({ title: `Save a command for ${host.name}`, message: 'Command (multi-line commands can be added in the host editor):', value: term.getSelection().trim(), okText: 'Next' });
    if (!cmd || !cmd.trim()) { term.focus(); return; }
    const answer = await promptDialog({
      title: 'Name for this command',
      value: cmd.trim().slice(0, 40),
      okText: 'Save',
      check: { label: 'Run it right away when clicked (presses Enter for you)', checked: false },
    });
    if (answer == null) { term.focus(); return; }
    const h = currentHost();
    try {
      await call(api.hosts.save({ ...h, commands: [...(h.commands || []), { name: answer.value, command: cmd, run: answer.checked }] }));
      await loadHosts();
    } catch (e) {
      alertError('Could not save the command', e);
    }
    term.focus();
  }

  // The host's own commands, then those of its group(s). Each set: { scope, path?, commands }.
  const commandSets = () => {
    const h = currentHost();
    return [{ scope: 'host', commands: h.commands || [] }, ...groupCommandSets(h.group).map((g) => ({ scope: `group:${g.path}`, ...g }))];
  };

  // Runs the commands one after the other, as if typed: each is pasted and Enter pressed.
  function runAll(cmds) {
    if (!sessionId) return;
    for (const c of cmds) {
      term.paste(c.command);
      api.ssh.write(sessionId, '\r');
    }
    term.focus();
  }

  const editSet = (set) => (set.path ? openGroupEditor(set.path) : openHostEditor(currentHost()));

  // A folder's button opens a menu: "Run all", then its commands.
  function openFolderMenu(chip, set, folder, cmds) {
    closeCmdMenu();
    const item = (content, title, onclick) => el('button', {
      class: 'cmd-menu-item', title, onclick: () => { closeCmdMenu(); onclick(); },
      oncontextmenu: (e) => { e.preventDefault(); closeCmdMenu(); editSet(set); },
    }, ...content);
    const menu = el('div', { class: 'cmd-menu', role: 'menu' },
      item([el('span', { class: 'cmd-run-icon', text: '▶' }), `Run all (${cmds.length})`],
        `Runs these one after the other:\n\n${cmds.map((c) => c.command).join('\n')}`, () => runAll(cmds)),
      el('div', { class: 'cmd-menu-sep' }),
      ...cmds.map((c) => item([c.run ? el('span', { class: 'cmd-run-icon', text: '▶' }) : null, c.name].filter(Boolean),
        `${c.command}\n\n${c.run ? 'Click to paste and run' : 'Click to paste (then press Enter to run)'}`, () => pasteCommand(c))));
    menu.dataset.folder = folder;
    document.body.append(menu);
    const r = chip.getBoundingClientRect();
    menu.style.left = `${Math.min(r.left, window.innerWidth - menu.offsetWidth - 8)}px`;
    menu.style.top = `${r.bottom + 4}px`;
    openCmdMenu = menu;
  }

  function renderCommandBar() {
    if (!cmdBar) return;
    closeCmdMenu();
    const sets = commandSets();
    const chips = [];
    for (const set of sets) {
      if (chips.length && set.commands.length) chips.push(el('span', { class: 'cmd-sep' }));
      const from = set.path ? `From group ${set.path}\n\n` : '';
      const done = new Set();
      set.commands.forEach((c, i) => {
        if (!c.folder) {
          chips.push(el('button', {
            class: `cmd-chip${c.run ? ' run' : ''}${set.path ? ' group' : ''}`,
            draggable: 'true',
            dataset: { scope: set.scope, index: String(i) },
            title: `${from}${c.command}\n\n${c.run ? 'Click to paste and run' : 'Click to paste (then press Enter to run)'} · drag to reorder · right-click to edit`,
            onclick: () => pasteCommand(c),
            oncontextmenu: (e) => { e.preventDefault(); editSet(set); },
          }, c.run ? el('span', { class: 'cmd-run-icon', text: '▶' }) : null, c.name));
          return;
        }
        if (done.has(c.folder)) return;
        done.add(c.folder);
        // One button for the whole folder, where its first command is.
        const idx = set.commands.map((x, j) => (x.folder === c.folder ? j : -1)).filter((j) => j >= 0);
        const cmds = idx.map((j) => set.commands[j]);
        const chip = el('button', {
          class: `cmd-chip folder${set.path ? ' group' : ''}`,
          draggable: 'true',
          dataset: { scope: set.scope, index: idx.join(',') },
          title: `${from}Folder ${c.folder}: ${cmds.map((x) => x.name).join(', ')}\n\nClick for its commands and "Run all" · drag to reorder · right-click to edit`,
          onclick: () => (openCmdMenu?.dataset.folder === c.folder ? closeCmdMenu() : openFolderMenu(chip, set, c.folder, cmds)),
          oncontextmenu: (e) => { e.preventDefault(); editSet(set); },
        }, el('span', { class: 'cmd-folder-icon', text: '📁' }), c.folder, el('span', { class: 'cmd-folder-count', text: ` ${cmds.length} ▾` }));
        chips.push(chip);
      });
    }
    cmdBar.replaceChildren(...chips,
      el('button', {
        class: 'cmd-chip add',
        title: 'Save a command for this host (uses the selected terminal text)',
        text: sets.some((s) => s.commands.length) ? '+' : '+ Save a command',
        onclick: saveCommandFromTerminal,
      }));
  }

  // A chip dragged to another place: save the new order of its host or group.
  async function saveChipOrder(chip) {
    const scope = chip.dataset.scope;
    const set = commandSets().find((s) => s.scope === scope);
    // A folder's button stands for all its commands (data-index "2,5").
    const order = [...cmdBar.querySelectorAll('.cmd-chip[data-scope]')].filter((c) => c.dataset.scope === scope).flatMap((c) => c.dataset.index.split(',').map(Number));
    if (!set || order.every((n, i) => n === i)) return;
    const commands = order.map((i) => set.commands[i]).filter(Boolean);
    try {
      if (set.path) await call(api.groups.save(set.path, { commands }));
      else await call(api.hosts.save({ ...currentHost(), commands, password: null, passphrase: null }));
    } catch (e) {
      alertError('Could not save the order', e);
    }
    await loadHosts(); // re-renders every command bar
  }
  if (cmdBar) sortable(cmdBar, '.cmd-chip[data-scope]', { axis: 'x', onDrop: saveChipOrder });
  pane.refreshCommands = renderCommandBar;
  renderCommandBar();
  term.onResize(({ cols, rows }) => { if (sessionId) api.ssh.resize(sessionId, cols, rows); });

  // Ctrl+Shift+C / Ctrl+Shift+V copy & paste; right-click copies a selection or pastes.
  term.attachCustomKeyEventHandler((e) => {
    if (e.type !== 'keydown' || !e.ctrlKey || !e.shiftKey) return true;
    if (e.code === 'KeyC') { if (term.hasSelection()) navigator.clipboard.writeText(term.getSelection()); return false; }
    // preventDefault: otherwise Chromium also fires its own "paste as plain text" into
    // xterm's textarea, and the text lands in the shell twice.
    if (e.code === 'KeyV') { e.preventDefault(); navigator.clipboard.readText().then((t) => term.paste(t)); return false; }
    return true;
  });
  termEl.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    if (term.hasSelection()) { navigator.clipboard.writeText(term.getSelection()); term.clearSelection(); }
    else navigator.clipboard.readText().then((t) => term.paste(t));
  });

  function showOverlay(message) {
    overlay.replaceChildren(
      el('div', { class: 'overlay-card' },
        el('div', { text: message }),
        el('div', { class: 'row' },
          el('button', { class: 'btn primary', text: host.local ? 'Restart' : 'Reconnect', onclick: connect }),
          el('button', { class: 'btn', text: 'Close', onclick: () => closePane(pane) }))));
    overlay.classList.remove('hidden');
  }

  async function connect() {
    overlay.classList.add('hidden');
    pane.setState('connecting');
    doFit();
    let res;
    if (host.local) {
      res = await api.ssh.openLocal({ cols: term.cols, rows: term.rows });
    } else {
      const via = jumpPath(host);
      term.write(`\x1b[90mConnecting to ${hostLabel(host)}${via.length ? ` via ${via.join(' → ')}` : ''}…\x1b[0m\r\n`);
      res = await connectWithPrompts('ssh', host, { cols: term.cols, rows: term.rows });
    }
    if (pane.disposed) { if (res.ok) { earlyShellEvents.delete(res.id); api.close(res.id); } return; }
    if (!res.ok) {
      pane.setState('error');
      if (!res.cancelled) term.write(`\x1b[31m${res.message}\x1b[0m\r\n`);
      showOverlay(res.cancelled ? 'Connection cancelled.' : host.local ? res.message : `Connection failed: ${res.message}`);
      return;
    }
    sessionId = res.id;
    pane.setState('connected');
    registerShell(sessionId, {
      data: (d) => term.write(d),
      closed: (reason) => {
        shellHandlers.delete(sessionId);
        sessionId = null;
        if (closedByUser) return;
        pane.setState('error');
        if (host.local) { closePane(pane); return; } // `exit` in a local shell closes it, like other terminals
        term.write(`\r\n\x1b[90m[Connection closed${reason ? `: ${reason}` : ''}]\x1b[0m\r\n`);
        showOverlay('Disconnected.');
      },
    });
    api.ssh.resize(sessionId, term.cols, term.rows);
    if (pane.tab?.focused === pane) term.focus();
  }

  pane.start = () => {
    term.open(termEl);
    resizeObserver = new ResizeObserver(doFit);
    resizeObserver.observe(termEl);
    if (pane.tab?.focused === pane) term.focus();
    connect();
  };

  pane.dispose = () => {
    if (pane.disposed) return;
    pane.disposed = true;
    closedByUser = true;
    resizeObserver?.disconnect();
    if (sessionId) { shellHandlers.delete(sessionId); api.close(sessionId); }
    term.dispose();
  };

  return pane;
}

// ===========================================================================
// SFTP tab: local pane (left) and remote pane (right)
// ===========================================================================

const DRAG_TYPE = 'application/x-shellfish-files';
let dragSource = null; // the FilePane a drag started from
let cutFiles = null; // { pane, dir, names } after Ctrl+X, until pasted with Ctrl+V

class FilePane {
  constructor({ title, subtitle, backend, pathlib, onActivateFiles, onDropFiles, onDropOsFiles }) {
    Object.assign(this, { backend, pathlib, onActivateFiles, onDropFiles, onDropOsFiles });
    this.path = '';
    this.entries = [];
    this.selected = new Set();
    this.anchor = null;
    this.sort = { key: 'name', dir: 1 };
    this.history = [];

    this.pathInput = el('input', { class: 'path-input', spellcheck: 'false' });
    this.pathInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') this.navigate(this.pathInput.value.trim()); });
    this.tbody = el('tbody');
    this.status = el('div', { class: 'pane-status' });
    this.overlay = el('div', { class: 'pane-overlay hidden' });

    const th = (key, label, cls) => el('th', { class: cls, dataset: { key }, onclick: () => this.setSort(key) }, label);
    this.thead = el('thead', {}, el('tr', {}, th('name', 'Name', 'c-name'), th('size', 'Size', 'c-size'), th('mtime', 'Modified', 'c-date'), th('mode', 'Permissions', 'c-mode')));

    const tool = (text, titleText, fn) => el('button', { class: 'btn small icon', title: titleText, text, onclick: fn });
    this.tableWrap = el('div', { class: 'table-wrap', tabindex: '0' }, el('table', { class: 'files' }, this.thead, this.tbody));

    this.root = el('div', { class: 'pane' },
      el('div', { class: 'pane-head' },
        el('div', { class: 'pane-title' }, el('b', { text: title }), el('span', { class: 'muted', text: subtitle || '' })),
        el('div', { class: 'pane-tools' },
          tool('←', 'Back', () => this.back()),
          tool('↑', 'Parent folder (Backspace)', () => this.navigate(this.pathlib.parent(this.path))),
          tool('⌂', 'Home folder', () => this.navigate(this.backend.home)),
          tool('⟳', 'Refresh (F5)', () => this.refresh()),
          tool('+', 'New folder', () => this.mkdir()),
          tool('✎', 'Rename (F2)', () => this.rename()),
          tool('↪', 'Move to another folder (F6). Or drag onto a folder, or Ctrl+X and Ctrl+V', () => this.moveDialog()),
          tool('🗑', 'Delete (Del)', () => this.remove()))),
      this.pathInput,
      this.tableWrap,
      this.status,
      this.overlay);

    this.tableWrap.addEventListener('keydown', (e) => this.onKey(e));
    this.tableWrap.addEventListener('click', (e) => { if (e.target === this.tableWrap) this.select(new Set()); });
    this.setupDrop();
  }

  // ---- data ----

  async navigate(dir, { pushHistory = true } = {}) {
    if (!dir) return;
    try {
      const res = await call(this.backend.list(dir));
      if (pushHistory && this.path && this.path !== res.path) this.history.push(this.path);
      this.path = res.path;
      this.entries = res.entries;
      this.selected = new Set();
      this.anchor = null;
      this.render();
    } catch (e) {
      this.pathInput.value = this.path;
      alertError('Cannot open folder', e);
    }
  }

  refresh() {
    const keep = this.selected;
    return this.navigate(this.path, { pushHistory: false }).then(() => {
      this.select(new Set([...keep].filter((n) => this.entries.some((x) => x.name === n))));
    });
  }

  back() {
    const prev = this.history.pop();
    if (prev) this.navigate(prev, { pushHistory: false });
  }

  full(name) {
    return this.pathlib.join(this.path, name);
  }

  selectedEntries() {
    return this.entries.filter((x) => this.selected.has(x.name));
  }

  // ---- rendering ----

  sorted() {
    const { key, dir } = this.sort;
    return [...this.entries].sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      let r;
      if (key === 'name') r = a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
      else r = (a[key] || 0) - (b[key] || 0);
      return r * dir || a.name.localeCompare(b.name);
    });
  }

  setSort(key) {
    this.sort = { key, dir: this.sort.key === key ? -this.sort.dir : 1 };
    this.render();
  }

  render() {
    this.pathInput.value = this.path;
    for (const th of this.thead.querySelectorAll('th')) {
      th.dataset.sort = th.dataset.key === this.sort.key ? (this.sort.dir > 0 ? 'asc' : 'desc') : '';
    }
    this.view = this.sorted();
    const rows = [];
    if (this.pathlib.parent(this.path) !== this.path) {
      const up = el('tr', { class: 'dir up', ondblclick: () => this.navigate(this.pathlib.parent(this.path)) },
        el('td', { class: 'c-name' }, el('span', { class: 'ico', text: '↰' }), '..'), el('td'), el('td'), el('td'));
      this.dropInto(up, () => this.pathlib.parent(this.path));
      rows.push(up);
    }
    const cut = cutFiles && cutFiles.pane === this && cutFiles.dir === this.path ? cutFiles.names : [];
    for (const entry of this.view) {
      const hidden = entry.name.startsWith('.');
      const tr = el('tr', {
        class: [entry.isDir ? 'dir' : 'file', hidden ? 'dotfile' : '', this.selected.has(entry.name) ? 'selected' : '', cut.includes(entry.name) ? 'cut' : ''].join(' '),
        draggable: 'true',
        dataset: { name: entry.name },
        onclick: (e) => this.onRowClick(e, entry),
        ondblclick: () => this.activate(entry),
        ondragstart: (e) => this.onDragStart(e, entry),
        ondragend: () => { dragSource = null; },
        oncontextmenu: (e) => { if (!this.selected.has(entry.name)) this.select(new Set([entry.name])); e.preventDefault(); },
      },
      el('td', { class: 'c-name', title: entry.name },
        el('span', { class: 'ico', text: entry.isDir ? '📁' : '📄' }),
        entry.name,
        entry.isLink ? el('span', { class: 'muted', text: ' →' }) : null),
      el('td', { class: 'c-size', text: entry.isDir ? '' : fmtSize(entry.size) }),
      el('td', { class: 'c-date', text: fmtDate(entry.mtime) }),
      el('td', { class: 'c-mode', text: fmtMode(entry.mode, entry.isDir) }));
      if (entry.isDir) this.dropInto(tr, () => this.full(entry.name), entry.name);
      rows.push(tr);
    }
    this.tbody.replaceChildren(...rows);
    this.updateStatus();
  }

  updateStatus() {
    const sel = this.selectedEntries();
    const files = this.entries.filter((x) => !x.isDir).length;
    const dirs = this.entries.length - files;
    let s = `${dirs} folder${dirs === 1 ? '' : 's'}, ${files} file${files === 1 ? '' : 's'}`;
    if (sel.length) s += `  ·  ${sel.length} selected (${fmtSize(sel.reduce((n, x) => n + (x.isDir ? 0 : x.size), 0))})`;
    if (cutFiles && cutFiles.pane === this) s += `  ·  ${cutFiles.names.length} cut: open the target folder and press Ctrl+V`;
    this.status.textContent = s;
  }

  select(set) {
    this.selected = set;
    for (const tr of this.tbody.querySelectorAll('tr[data-name]')) tr.classList.toggle('selected', set.has(tr.dataset.name));
    this.updateStatus();
  }

  // ---- interaction ----

  onRowClick(e, entry) {
    this.tableWrap.focus();
    if (e.shiftKey && this.anchor) {
      const names = this.view.map((x) => x.name);
      const [a, b] = [names.indexOf(this.anchor), names.indexOf(entry.name)].sort((x, y) => x - y);
      this.select(new Set(names.slice(a, b + 1)));
      return;
    }
    if (e.ctrlKey || e.metaKey) {
      const s = new Set(this.selected);
      s.has(entry.name) ? s.delete(entry.name) : s.add(entry.name);
      this.anchor = entry.name;
      this.select(s);
      return;
    }
    this.anchor = entry.name;
    this.select(new Set([entry.name]));
  }

  activate(entry) {
    if (entry.isDir) this.navigate(this.full(entry.name));
    else this.onActivateFiles([entry]);
  }

  onKey(e) {
    if (e.target !== this.tableWrap) return;
    const names = this.view.map((x) => x.name);
    if (e.key === 'Enter') {
      const sel = this.selectedEntries();
      if (sel.length === 1 && sel[0].isDir) this.navigate(this.full(sel[0].name));
      else if (sel.length) this.onActivateFiles(sel.filter((x) => !x.isDir));
    } else if (e.key === 'Backspace') this.navigate(this.pathlib.parent(this.path));
    else if (e.key === 'Delete') this.remove();
    else if (e.key === 'F2') this.rename();
    else if (e.key === 'F5') this.refresh();
    else if (e.key === 'F6') this.moveDialog();
    else if (e.key === 'a' && (e.ctrlKey || e.metaKey)) this.select(new Set(names));
    else if (e.key.toLowerCase() === 'x' && (e.ctrlKey || e.metaKey)) this.cut();
    else if (e.key.toLowerCase() === 'v' && (e.ctrlKey || e.metaKey)) this.paste();
    else if (e.key === 'Escape' && cutFiles?.pane === this) { cutFiles = null; this.render(); }
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const cur = names.indexOf(this.anchor);
      const next = Math.max(0, Math.min(names.length - 1, cur + (e.key === 'ArrowDown' ? 1 : -1)));
      if (names[next] === undefined) return;
      this.anchor = names[next];
      this.select(new Set([names[next]]));
      this.tbody.querySelector(`tr[data-name="${CSS.escape(names[next])}"]`)?.scrollIntoView({ block: 'nearest' });
    } else return;
    e.preventDefault();
  }

  async mkdir() {
    const name = await promptDialog({ title: 'New folder', message: `Create in ${this.path}`, okText: 'Create' });
    if (!name) return;
    try {
      await call(this.backend.mkdir(this.full(name)));
      await this.refresh();
      this.select(new Set([name]));
    } catch (e) { alertError('Could not create folder', e); }
  }

  async rename() {
    const [entry] = this.selectedEntries();
    if (!entry) return;
    const name = await promptDialog({ title: 'Rename', value: entry.name, okText: 'Rename' });
    if (!name || name === entry.name) return;
    try {
      await call(this.backend.rename(this.full(entry.name), this.full(name)));
      await this.refresh();
      this.select(new Set([name]));
    } catch (e) { alertError('Could not rename', e); }
  }

  async remove() {
    const sel = this.selectedEntries();
    if (!sel.length) return;
    const what = sel.length === 1 ? `"${sel[0].name}"${sel[0].isDir ? ' and everything inside it' : ''}` : `${sel.length} items`;
    const ok = await confirmDialog({
      title: 'Delete',
      message: this.backend.deleteIsPermanent ? `Permanently delete ${what} on the server? This cannot be undone.` : `Move ${what} to the trash?`,
      okText: 'Delete',
      danger: true,
    });
    if (!ok) return;
    try {
      for (const entry of sel) await call(this.backend.remove(this.full(entry.name)));
    } catch (e) { alertError('Could not delete', e); }
    this.refresh();
  }

  // ---- moving within this side (a rename: nothing is copied) ----

  // Moves `names` from folder fromDir into toDir. Never overwrites: items that already
  // exist in the target are skipped (an SFTP rename cannot replace a file anyway).
  async moveEntries(fromDir, names, toDir) {
    if (!names.length) return false;
    let target;
    try {
      target = await call(this.backend.list(toDir));
    } catch (e) {
      alertError('Cannot move there', e);
      return false;
    }
    if (target.path === fromDir) return false;
    const src = (n) => this.pathlib.join(fromDir, n);
    const inside = names.find((n) => target.path === src(n) || target.path.startsWith(src(n) + this.pathlib.sep));
    if (inside) {
      alertError('Cannot move', `"${inside}" cannot be moved into itself.`);
      return false;
    }
    const taken = names.filter((n) => target.entries.some((x) => x.name === n));
    const todo = names.filter((n) => !taken.includes(n));
    if (taken.length) {
      const msg = `${taken.length === 1 ? `"${taken[0]}" already exists` : `${taken.length} items already exist`} in ${target.path}.`;
      if (!todo.length) {
        alertError('Cannot move', `${msg} Rename or delete ${taken.length === 1 ? 'it' : 'them'} first.`);
        return false;
      }
      const ok = await confirmDialog({ title: 'Move', message: `${msg} ${taken.length === 1 ? 'It is' : 'They are'} skipped. Move the other ${todo.length}?`, okText: 'Move' });
      if (!ok) return false;
    }
    const failed = [];
    for (const n of todo) {
      try {
        await call(this.backend.rename(src(n), this.pathlib.join(target.path, n)));
      } catch (e) { failed.push(`${n}: ${e.message}`); }
    }
    await this.refresh();
    if (failed.length) alertError('Could not move everything', failed.join('\n'));
    return true;
  }

  async moveDialog() {
    const names = [...this.selected];
    if (!names.length) return;
    const dest = await promptDialog({
      title: 'Move to folder',
      message: `Move ${names.length === 1 ? `"${names[0]}"` : `${names.length} items`} to this folder (a full path, or relative to the current folder):`,
      value: this.path,
      okText: 'Move',
      cursorEnd: true,
    });
    const d = dest && dest.trim();
    if (!d) return;
    await this.moveEntries(this.path, names, this.pathlib.isAbs(d) ? d : this.pathlib.join(this.path, d));
  }

  cut() {
    if (!this.selected.size) return;
    const other = cutFiles && cutFiles.pane !== this ? cutFiles.pane : null;
    cutFiles = { pane: this, dir: this.path, names: [...this.selected] };
    this.render();
    other?.render(); // only one pane holds cut files at a time
  }

  async paste() {
    if (!cutFiles || cutFiles.pane !== this) return;
    const { dir, names } = cutFiles;
    cutFiles = null;
    if (!(await this.moveEntries(dir, names, this.path))) this.render();
  }

  // Dropping this pane's own selection onto a folder row moves it into that folder.
  dropInto(tr, targetDir, name = null) {
    const ok = () => dragSource === this && !(name && this.selected.has(name));
    tr.addEventListener('dragover', (e) => {
      if (!ok()) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      tr.classList.add('drop-into');
    });
    tr.addEventListener('dragleave', (e) => { if (!tr.contains(e.relatedTarget)) tr.classList.remove('drop-into'); });
    tr.addEventListener('drop', (e) => {
      tr.classList.remove('drop-into');
      if (!ok()) return;
      e.preventDefault();
      e.stopPropagation();
      dragSource = null;
      this.moveEntries(this.path, [...this.selected], targetDir());
    });
  }

  // ---- drag & drop ----

  onDragStart(e, entry) {
    if (!this.selected.has(entry.name)) this.select(new Set([entry.name]));
    dragSource = this;
    e.dataTransfer.effectAllowed = 'copyMove';
    e.dataTransfer.setData(DRAG_TYPE, JSON.stringify(this.selectedEntries().map((x) => x.name)));
  }

  setupDrop() {
    const accepts = (e) => (dragSource && dragSource !== this) || (this.onDropOsFiles && e.dataTransfer.types.includes('Files') && !dragSource);
    this.root.addEventListener('dragover', (e) => {
      if (!accepts(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      this.root.classList.add('drop-target');
    });
    this.root.addEventListener('dragleave', (e) => { if (!this.root.contains(e.relatedTarget)) this.root.classList.remove('drop-target'); });
    this.root.addEventListener('drop', (e) => {
      this.root.classList.remove('drop-target');
      if (!accepts(e)) return;
      e.preventDefault();
      if (dragSource) {
        const src = dragSource;
        dragSource = null;
        this.onDropFiles(src);
      } else {
        const paths = [...e.dataTransfer.files].map((f) => api.local.pathForFile(f)).filter(Boolean);
        if (paths.length) this.onDropOsFiles(paths);
      }
    });
  }

  setDisconnected(message, onReconnect) {
    if (!message) { this.overlay.classList.add('hidden'); return; }
    this.overlay.replaceChildren(el('div', { class: 'overlay-card' },
      el('div', { text: message }),
      onReconnect ? el('button', { class: 'btn primary', text: 'Reconnect', onclick: onReconnect }) : null));
    this.overlay.classList.remove('hidden');
  }
}

// ---- transfers list ----

const transferHandlers = new Map(); // sftp sessionId -> fn(progress)
api.sftp.onProgress((p) => transferHandlers.get(p.sessionId)?.(p));
const sftpClosedHandlers = new Map();
api.sftp.onClosed((id) => sftpClosedHandlers.get(id)?.());

function openSftp(host) {
  let sessionId = null;

  const localBackend = {
    home: '',
    deleteIsPermanent: false,
    list: (d) => api.local.list(d),
    mkdir: (d) => api.local.mkdir(d),
    rename: (a, b) => api.local.rename(a, b),
    remove: (t) => api.local.remove(t),
  };
  const remoteBackend = {
    home: '/',
    deleteIsPermanent: true,
    list: (d) => api.sftp.list(sessionId, d),
    mkdir: (d) => api.sftp.mkdir(sessionId, d),
    rename: (a, b) => api.sftp.rename(sessionId, a, b),
    remove: (t) => api.sftp.remove(sessionId, t),
  };

  const transfersList = el('div', { class: 'transfers-list' });
  const transfersBox = el('div', { class: 'transfers' },
    el('div', { class: 'transfers-head' },
      el('b', { text: 'Transfers' }),
      el('button', { class: 'btn small', text: 'Clear finished', onclick: () => transfersList.querySelectorAll('.transfer.done, .transfer.error').forEach((n) => n.remove()) })),
    transfersList);

  // Upload = local (left) -> remote (right); Download = remote -> local.
  async function transfer(direction, names, fromPane) {
    if (!sessionId) return;
    const source = fromPane || (direction === 'upload' ? local : remote);
    const target = direction === 'upload' ? remote : local;
    if (!names.length) return;
    const conflicts = names.filter((n) => target.entries.some((x) => x.name === n));
    if (conflicts.length) {
      const ok = await confirmDialog({
        title: 'Overwrite?',
        message: `${conflicts.length === 1 ? `"${conflicts[0]}" already exists` : `${conflicts.length} items already exist`} in ${target.path}. Overwrite?`,
        okText: 'Overwrite',
        danger: true,
      });
      if (!ok) return;
    }
    const sources = names.map((n) => source.full(n));
    const res = direction === 'upload'
      ? await api.sftp.upload(sessionId, sources, target.path)
      : await api.sftp.download(sessionId, sources, target.path);
    if (!res.ok) alertError('Transfer failed', res);
  }

  const transferRows = new Map();
  function onProgress(p) {
    let row = transferRows.get(p.transferId);
    if (!row) {
      row = {
        bar: el('div', { class: 'bar-fill' }),
        text: el('span', { class: 'transfer-text' }),
      };
      row.node = el('div', { class: 'transfer' },
        el('span', { class: 'transfer-dir', text: p.direction === 'upload' ? '↑' : '↓', title: p.direction }),
        el('span', { class: 'transfer-label', text: p.label, title: p.label }),
        el('div', { class: 'bar' }, row.bar),
        row.text);
      transferRows.set(p.transferId, row);
      transfersList.prepend(row.node);
    }
    const pct = p.total ? Math.floor((p.done / p.total) * 100) : (p.state === 'done' ? 100 : 0);
    row.bar.style.width = `${pct}%`;
    row.node.className = `transfer ${p.state}`;
    if (p.state === 'preparing') row.text.textContent = 'Preparing…';
    else if (p.state === 'running') row.text.textContent = `${pct}% · ${fmtSize(p.done)} / ${fmtSize(p.total)} · ${p.filesDone}/${p.files} files`;
    else if (p.state === 'done') {
      row.text.textContent = `Done · ${fmtSize(p.total)} · ${p.files} file${p.files === 1 ? '' : 's'}`;
      (p.direction === 'upload' ? remote : local).refresh();
    } else if (p.state === 'error') {
      row.text.textContent = `Failed: ${p.message}`;
      row.text.title = p.message;
      (p.direction === 'upload' ? remote : local).refresh();
    }
  }

  const local = new FilePane({
    title: 'Local',
    subtitle: 'this computer',
    backend: localBackend,
    pathlib: localPath,
    onActivateFiles: (entries) => transfer('upload', entries.map((x) => x.name)),
    onDropFiles: (src) => src !== local && transfer('download', [...src.selected], src),
  });
  const remote = new FilePane({
    title: host.name,
    subtitle: hostLabel(host),
    backend: remoteBackend,
    pathlib: remotePath,
    onActivateFiles: (entries) => transfer('download', entries.map((x) => x.name)),
    onDropFiles: (src) => src !== remote && transfer('upload', [...src.selected], src),
    // Files dragged in from the OS file manager.
    onDropOsFiles: async (paths) => {
      if (!sessionId) return;
      const res = await api.sftp.upload(sessionId, paths, remote.path);
      if (!res.ok) alertError('Transfer failed', res);
    },
  });

  const middle = el('div', { class: 'sftp-middle' },
    el('button', { class: 'btn primary', title: 'Upload selected local items to the remote folder', text: 'Upload →', onclick: () => transfer('upload', [...local.selected]) }),
    el('button', { class: 'btn primary', title: 'Download selected remote items to the local folder', text: '← Download', onclick: () => transfer('download', [...remote.selected]) }),
    el('button', { class: 'btn small', title: 'Open a terminal on this host', text: 'Terminal', onclick: () => openTerminal(host) }));

  const view = el('div', { class: 'sftp' }, el('div', { class: 'sftp-panes' }, local.root, middle, remote.root), transfersBox);
  if (host.color) { remote.root.classList.add('has-env'); applyEnvColor(remote.root, host); }
  if (host.label) remote.root.querySelector('.pane-title').prepend(el('span', { class: 'env-badge', text: host.label }));
  const tab = createTab({ title: host.name, kind: 'sftp', view, host });

  async function connect() {
    remote.setDisconnected('Connecting…');
    tab.setState('connecting');
    const res = await connectWithPrompts('sftp', host);
    if (!tabs.includes(tab)) { if (res.ok) api.close(res.id); return; }
    if (!res.ok) {
      tab.setState('error');
      remote.setDisconnected(res.cancelled ? 'Connection cancelled.' : `Connection failed: ${res.message}`, connect);
      return;
    }
    sessionId = res.id;
    tab.setState('connected');
    remoteBackend.home = res.home;
    transferHandlers.set(sessionId, onProgress);
    sftpClosedHandlers.set(sessionId, () => {
      transferHandlers.delete(sessionId);
      sftpClosedHandlers.delete(sessionId);
      sessionId = null;
      tab.setState('error');
      remote.setDisconnected('Disconnected.', connect);
    });
    remote.setDisconnected(null);
    await remote.navigate(remote.path || res.home, { pushHistory: false });
  }

  tab.onClose = () => {
    if (sessionId) {
      transferHandlers.delete(sessionId);
      sftpClosedHandlers.delete(sessionId);
      api.close(sessionId);
    }
  };

  (async () => {
    localBackend.home = await call(api.local.home());
    await local.navigate(localBackend.home);
    await connect();
  })();
}

// ===========================================================================
// Boot
// ===========================================================================

$('#host-modal').addEventListener('mousedown', (e) => { if (e.target.id === 'host-modal') closeHostEditor(); });
loadHosts();
renderStoreInfo();
