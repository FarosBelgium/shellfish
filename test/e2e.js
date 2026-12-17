// End-to-end tests. Runs inside Electron on Linux, Windows and macOS:
//   npm test            (on Linux CI: xvfb-run npm test)
// Starts its own SSH servers (test/ssh-test-server.js): two jump hosts and a target.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { app, dialog } = require('electron');
const { utils } = require('ssh2');
const { startServer, generateKey } = require('./ssh-test-server');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shellfish-test-'));
process.env.SHELLFISH_DATA_DIR = path.join(tmp, 'data');

// Host key dialogs: always "trust", but record which hosts asked.
const hostKeyPrompts = [];
// File dialogs: return whatever the test sets here.
let nextOpenFile = null;
dialog.showOpenDialog = async () => (nextOpenFile ? { canceled: false, filePaths: [nextOpenFile] } : { canceled: true, filePaths: [] });
dialog.showMessageBox = async (_win, opts) => {
  hostKeyPrompts.push(opts.message);
  return { response: 1 };
};

require('../src/main/main.js'); // the real app: window, IPC, store
const { Store } = require('../src/main/store');
const ssh = require('../src/main/ssh');
const importer = require('../src/main/importer');

const results = [];
async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ✓ ${name} (${Date.now() - t0} ms)`);
  } catch (e) {
    results.push({ name, ok: false });
    console.log(`  ✗ ${name}\n      ${String(e && e.stack || e).split('\n').slice(0, 4).join('\n      ')}`);
  }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 8000, what = 'condition') {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await wait(50);
  }
}

// Collects terminal output per session id, like the renderer does.
function makeSender() {
  const out = {};
  const closed = new Set();
  const progress = [];
  return {
    out, closed, progress,
    isDestroyed: () => false,
    send(ch, a, b) {
      if (ch === 'ssh:data') out[a] = (out[a] || '') + Buffer.from(b).toString();
      else if (ch === 'ssh:closed' || ch === 'sftp:closed') closed.add(a);
      else if (ch === 'sftp:progress') progress.push(a);
    },
  };
}

process.on('unhandledRejection', (e) => { console.log('\nUNHANDLED:', e && e.stack || e); app.exit(3); });

app.whenReady().then(async () => {
  console.log(`Shellfish e2e on ${process.platform}-${process.arch}, Electron ${process.versions.electron}`);
  const win = await until(() => require('electron').BrowserWindow.getAllWindows()[0], 10000, 'main window');
  await until(() => !win.webContents.isLoading(), 10000, 'window load');

  // ---- servers ----
  const keyPair = generateKey('ed25519', { passphrase: 'key-pass', cipher: 'aes256-ctr' });
  const keyFile = path.join(tmp, 'id_test');
  fs.writeFileSync(keyFile, keyPair.private, { mode: 0o600 });
  const remoteRoot = path.join(tmp, 'remote');
  fs.mkdirSync(remoteRoot);

  // 'importer' is the user of the hosts the import tests create (so they are not duplicates).
  const jump1 = await startServer({ name: 'jump1', username: ['tester', 'importer', 'importer3'], password: 'jump1-pass' });
  const jump2 = await startServer({ name: 'jump2', publicKey: keyPair.public });
  const target = await startServer({ name: 'target', username: ['tester', 'importer', 'importer2'], password: 'target-pass', root: remoteRoot });
  const noFwd = await startServer({ name: 'nofwd', password: 'nofwd-pass', allowForwarding: false });

  const store = new Store(process.env.SHELLFISH_DATA_DIR);
  const add = (h) => store.saveHost({ host: '127.0.0.1', username: 'tester', authType: 'password', ...h });
  const hJump1 = add({ name: 'jump1', port: jump1.port, password: 'jump1-pass' });
  const hJump2 = add({ name: 'jump2', port: jump2.port, authType: 'key', privateKeyPath: keyFile, passphrase: 'key-pass', jumpHostId: hJump1.id });
  const hDirect = add({ name: 'target-direct', port: target.port, password: 'target-pass' });
  const hVia1 = add({ name: 'target-via-jump1', port: target.port, password: 'target-pass', jumpHostId: hJump1.id });
  const hVia2 = add({ name: 'target-via-chain', port: target.port, password: 'target-pass', jumpHostId: hJump2.id });
  const hNoFwd = add({ name: 'nofwd', port: noFwd.port, password: 'nofwd-pass' });
  const hBehindNoFwd = add({ name: 'behind-nofwd', port: target.port, password: 'target-pass', jumpHostId: hNoFwd.id });
  const hNoPwJump = add({ name: 'jump1-nopw', port: jump1.port });
  const hBehindNoPw = add({ name: 'behind-nopw-jump', port: target.port, password: 'target-pass', jumpHostId: hNoPwJump.id });

  async function shellRoundTrip(hostId, opts = {}) {
    const sender = makeSender();
    const r = await ssh.openShell(win, store, sender, { hostId, cols: 80, rows: 24, ...opts });
    assert(r.ok, `openShell failed: ${r.message}`);
    await until(() => (sender.out[r.id] || '').includes('Welcome to target'), 8000, 'target banner');
    ssh.shellWrite(r.id, 'hello\r');
    await until(() => (sender.out[r.id] || '').includes('target says: hello'), 8000, 'echo');
    return { r, sender };
  }

  console.log('\nJump hosts');
  await test('direct connection still works', async () => {
    const { r } = await shellRoundTrip(hDirect.id);
    ssh.closeSession(r.id);
  });

  await test('shell via one jump host goes through the tunnel', async () => {
    const before = jump1.stats.forwards.length;
    const { r } = await shellRoundTrip(hVia1.id);
    assert(jump1.stats.forwards.slice(before).includes(`127.0.0.1:${target.port}`), 'jump1 did not forward to the target');
    ssh.closeSession(r.id);
  });

  await test('shell via a chain (jump1 → jump2 with encrypted key → target)', async () => {
    const f1 = jump1.stats.forwards.length;
    const f2 = jump2.stats.forwards.length;
    const { r } = await shellRoundTrip(hVia2.id);
    assert(jump1.stats.forwards.slice(f1).includes(`127.0.0.1:${jump2.port}`), 'jump1 did not forward to jump2');
    assert(jump2.stats.forwards.slice(f2).includes(`127.0.0.1:${target.port}`), 'jump2 did not forward to the target');
    ssh.closeSession(r.id);
  });

  await test('closing the session closes every jump connection', async () => {
    const { r } = await shellRoundTrip(hVia2.id);
    assert(jump1.stats.open >= 1 && jump2.stats.open >= 1, 'jump connections not open');
    ssh.closeSession(r.id);
    await until(() => jump1.stats.open === 0 && jump2.stats.open === 0 && target.stats.open === 0, 5000, 'all connections closed');
  });

  await test('each hop gets its own host key check, once', async () => {
    const hosts = hostKeyPrompts.join('\n');
    for (const port of [jump1.port, jump2.port, target.port]) assert(hosts.includes(`[127.0.0.1]:${port}`), `no host key prompt for port ${port}`);
    const known = JSON.parse(fs.readFileSync(path.join(process.env.SHELLFISH_DATA_DIR, 'known_hosts.json'), 'utf8'));
    for (const port of [jump1.port, jump2.port, target.port]) assert(known[`[127.0.0.1]:${port}`], `port ${port} not in known_hosts.json`);
    const n = hostKeyPrompts.length;
    const { r } = await shellRoundTrip(hVia2.id);
    ssh.closeSession(r.id);
    assert(hostKeyPrompts.length === n, 'trusted hosts were prompted again');
  });

  await test('missing jump password reports the jump host, then succeeds with it', async () => {
    const sender = makeSender();
    const r1 = await ssh.openShell(win, store, sender, { hostId: hBehindNoPw.id });
    assert(!r1.ok && r1.code === 'AUTH_FAILED', `expected AUTH_FAILED, got ${r1.code}: ${r1.message}`);
    assert(r1.hostId === hNoPwJump.id, 'error should point at the jump host');
    const wrong = await ssh.openShell(win, store, sender, { hostId: hBehindNoPw.id, secrets: { [hNoPwJump.id]: { password: 'nope' } } });
    assert(!wrong.ok && wrong.hostId === hNoPwJump.id && wrong.code === 'AUTH_FAILED', 'wrong jump password should fail on the jump host');
    const { r } = await shellRoundTrip(hBehindNoPw.id, { secrets: { [hNoPwJump.id]: { password: 'jump1-pass' } } });
    ssh.closeSession(r.id);
  });

  await test('wrong target password behind a jump reports the target', async () => {
    const res = await ssh.openShell(win, store, makeSender(), { hostId: hVia1.id, secrets: { [hVia1.id]: { password: 'wrong' } } });
    assert(!res.ok && res.code === 'AUTH_FAILED' && res.hostId === hVia1.id, `got ${res.code} for ${res.hostName}`);
    await until(() => jump1.stats.open === 0, 5000, 'jump connection closed after failure');
  });

  await test('jump host that refuses forwarding gives a clear error', async () => {
    const res = await ssh.openShell(win, store, makeSender(), { hostId: hBehindNoFwd.id });
    assert(!res.ok && /could not reach/.test(res.message) && /nofwd/.test(res.message), res.message);
  });

  await test('loops and missing jump hosts are rejected', async () => {
    let err;
    try { store.saveHost({ ...store.getHost(hJump1.id), jumpHostId: hVia2.id }); } catch (e) { err = e; }
    assert(err && /loop/.test(err.message), 'loop was not rejected');
    err = null;
    try { add({ name: 'x', port: 22, password: 'x', jumpHostId: 'does-not-exist' }); } catch (e) { err = e; }
    assert(err && /no longer exists/.test(err.message), 'missing jump host was not rejected');
  });

  console.log('\nSFTP through a jump chain');
  const localDir = path.join(tmp, 'local');
  fs.mkdirSync(path.join(localDir, 'folder', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(localDir, 'folder', 'sub', 'a.txt'), 'hello from shellfish');
  fs.writeFileSync(path.join(localDir, 'big.bin'), Buffer.alloc(3 * 1024 * 1024, 7));
  let sftpId;
  const sftpSender = makeSender();
  const transfer = async (dir, sources, targetDir) => {
    const n = sftpSender.progress.length;
    await ssh.runTransfer(sftpSender, sftpId, dir, sources, targetDir);
    const done = await until(() => sftpSender.progress.slice(n).find((p) => p.state === 'done' || p.state === 'error'), 20000, `${dir} to finish`);
    assert(done.state === 'done', `${dir} failed: ${done.message}`);
  };

  await test('open SFTP via jump1 → jump2', async () => {
    const r = await ssh.openSftp(win, store, sftpSender, { hostId: hVia2.id });
    assert(r.ok, r.message);
    sftpId = r.id;
  });
  await test('upload a folder recursively and a 3 MB file', async () => {
    await transfer('upload', [path.join(localDir, 'folder'), path.join(localDir, 'big.bin')], '/');
    assert(fs.readFileSync(path.join(remoteRoot, 'folder', 'sub', 'a.txt'), 'utf8') === 'hello from shellfish', 'a.txt content');
    assert(fs.statSync(path.join(remoteRoot, 'big.bin')).size === 3 * 1024 * 1024, 'big.bin size');
  });
  await test('list, mkdir, rename, delete remotely', async () => {
    const list = await ssh.remoteList(sftpId, '/');
    assert(list.entries.some((e) => e.name === 'folder' && e.isDir), 'folder not listed as dir');
    await ssh.remoteMkdir(sftpId, '/newdir');
    await ssh.remoteRename(sftpId, '/newdir', '/renamed');
    assert(fs.existsSync(path.join(remoteRoot, 'renamed')), 'rename failed');
    await ssh.remoteDelete(sftpId, '/renamed');
    assert(!fs.existsSync(path.join(remoteRoot, 'renamed')), 'delete failed');
  });
  await test('download a folder recursively', async () => {
    const back = path.join(tmp, 'back');
    fs.mkdirSync(back);
    await transfer('download', ['/folder', '/big.bin'], back);
    assert(fs.readFileSync(path.join(back, 'folder', 'sub', 'a.txt'), 'utf8') === 'hello from shellfish', 'downloaded a.txt');
    assert(fs.statSync(path.join(back, 'big.bin')).size === 3 * 1024 * 1024, 'downloaded big.bin');
    await ssh.remoteDelete(sftpId, '/folder');
    assert(!fs.existsSync(path.join(remoteRoot, 'folder')), 'recursive delete failed');
    ssh.closeSession(sftpId);
  });

  console.log('\nLocal terminal');
  await test('local shell runs a command', async () => {
    const sender = makeSender();
    const r = ssh.openLocalShell(sender, { cols: 100, rows: 30 });
    assert(r.ok, r.message);
    await wait(process.platform === 'win32' ? 3000 : 800);
    // The marker is only printed by running the command, not by echoing what was typed.
    ssh.shellWrite(r.id, process.platform === 'win32' ? "Write-Output ('SHELL' + 'FISH_OK')\r" : "echo SHELL''FISH_OK\r");
    await until(() => (sender.out[r.id] || '').includes('SHELLFISH_OK'), 15000, `shell output (got: ${JSON.stringify((sender.out[r.id] || '').slice(-300))})`);
    ssh.shellResize(r.id, 120, 40);
    ssh.closeSession(r.id);
  });

  console.log('\nUser interface');
  const js = (code) => win.webContents.executeJavaScript(code);
  // Text in the active terminal, read from xterm's buffer: the DOM rows are only
  // repainted when the window is actually on screen, which is not the case on CI.
  const termText = () => js(`(() => { const b = activeTab?.term?.buffer.active; if (!b) return ''; let t = ''; for (let i = 0; i < b.length; i++) t += b.getLine(i).translateToString(true) + '\\n'; return t; })()`);
  win.show();
  win.focus();
  await js('loadHosts()');
  await test('sidebar shows the jump path', async () => {
    const via = await until(() => js(`[...document.querySelectorAll('.host')].find(h => h.querySelector('.host-name')?.textContent === 'target-via-chain')?.querySelector('.host-via')?.textContent`), 5000, 'via label');
    assert(via === 'via jump1 → jump2', `label was "${via}"`);
  });
  await test('host editor offers jump hosts, not the host itself', async () => {
    const opts = await js(`(() => {
      const h = hosts.find(x => x.name === 'target-via-chain');
      openHostEditor(h);
      const r = { options: [...document.querySelectorAll('#jump-select option')].map(o => o.textContent), value: document.querySelector('#jump-select').value };
      closeHostEditor();
      return r;
    })()`);
    assert(opts.options[0] === 'Direct connection', 'first option should be Direct connection');
    assert(!opts.options.some((o) => o.startsWith('target-via-chain ')), 'host is offered as its own jump host');
    assert(opts.value === hJump2.id, 'saved jump host not selected');
  });
  await test('terminal tab connects via the chain', async () => {
    await js(`openTerminal(hosts.find(x => x.name === 'target-via-chain'))`);
    const text = await until(() => termText().then((t) => t.includes('Welcome to target') && t), 10000, 'banner in terminal');
    assert(text.includes('via jump1 → jump2'), 'connecting message should show the route');
    await js('closeTab(activeTab)');
  });
  await test('SFTP tab connects via the chain and lists files', async () => {
    fs.writeFileSync(path.join(remoteRoot, 'visible.txt'), 'x');
    await js(`openSftp(hosts.find(x => x.name === 'target-via-chain'))`);
    await until(() => js(`[...document.querySelectorAll('.tabview.active .pane')[1].querySelectorAll('tr[data-name]')].some(r => r.dataset.name === 'visible.txt')`), 10000, 'remote listing');
    await js('closeTab(activeTab)');
  });
  await test('update box shows the version (and that updates need the installed app)', async () => {
    const text = await until(() => js(`document.querySelector('#update-box')?.textContent || ''`), 5000, 'update box');
    assert(text.includes(`Shellfish ${app.getVersion()}`), `update box: "${text}"`);
    assert(/only in the installed app/.test(text), `expected the from-source note, got "${text}"`);
    assert(!text.includes('null'), `update box shows "null": "${text}"`);
  });
  await test('UI asks for a missing jump host password and connects', async () => {
    // Answer the prompt from inside the page, as a user would.
    await js(`(() => {
      const obs = new MutationObserver(() => {
        const m = document.querySelector('#dialog-modal');
        if (!m.classList.contains('hidden') && /jump1-nopw/.test(document.querySelector('#dialog-title').textContent)) {
          document.querySelector('#dialog-input').value = 'jump1-pass';
          document.querySelector('#dialog-ok').click();
        }
      });
      obs.observe(document.querySelector('#dialog-modal'), { attributes: true });
      window.__obs = obs;
      openTerminal(hosts.find(x => x.name === 'behind-nopw-jump'));
    })()`);
    await until(() => termText().then((t) => t.includes('Welcome to target')), 10000, 'banner after prompt');
    await js('window.__obs.disconnect(); closeTab(activeTab)');
  });

  console.log('\nGroups');
  await test('group names are normalised: "A/B", " A / / B " -> "A / B"', async () => {
    const a = add({ name: 'tree-a', port: 22, password: 'x', group: 'Tree/Prod' });
    const b = add({ name: 'tree-b', port: 22, password: 'x', group: '  Tree /  / Prod ' });
    assert(a.group === 'Tree / Prod' && b.group === 'Tree / Prod', `${a.group} | ${b.group}`);
    add({ name: 'tree-c', port: 22, password: 'x', group: 'Tree / Test' });
    add({ name: 'tree-d', port: 22, password: 'x', group: 'Tree' });
  });

  const groupRows = () => js(`[...document.querySelectorAll('#host-list .group-row')].filter(r => r.dataset.group.startsWith('Tree')).map(r => r.dataset.group + '=' + r.querySelector('.group-count').textContent)`);
  const visibleTreeHosts = () => js(`[...document.querySelectorAll('#host-list .host .host-name')].map(n => n.textContent).filter(n => n.startsWith('tree-'))`);

  await test('sidebar shows groups as a tree: subgroups first, then hosts, with counts', async () => {
    await js(`localStorage.removeItem('shellfish.collapsedGroups'); collapsedGroups = new Set(); loadHosts()`);
    await until(() => visibleTreeHosts().then((h) => h.length === 4), 3000, 'tree hosts');
    assert((await groupRows()).join('|') === 'Tree=4|Tree / Prod=2|Tree / Test=1', (await groupRows()).join('|'));
    assert((await visibleTreeHosts()).join('|') === 'tree-a|tree-b|tree-c|tree-d', (await visibleTreeHosts()).join('|'));
  });

  await test('collapsing a group hides its hosts and subgroups, and is remembered', async () => {
    await js(`document.querySelector('.group-row[data-group="Tree / Prod"]').click()`);
    assert((await visibleTreeHosts()).join('|') === 'tree-c|tree-d', 'Tree / Prod should be collapsed');
    await js(`document.querySelector('.group-row[data-group="Tree"]').click()`);
    assert((await visibleTreeHosts()).length === 0 && (await groupRows()).join('|') === 'Tree=4', 'Tree should hide everything');
    await js('loadHosts()');
    await wait(200);
    assert((await groupRows()).join('|') === 'Tree=4', 'collapse state lost after reload of the host list');
    const saved = await js(`JSON.parse(localStorage.getItem('shellfish.collapsedGroups'))`);
    assert(saved.includes('Tree') && saved.includes('Tree / Prod'), JSON.stringify(saved));
    await js(`document.querySelector('.group-row[data-group="Tree"]').click()`);
    assert((await visibleTreeHosts()).join('|') === 'tree-c|tree-d', 'reopening Tree keeps Tree / Prod collapsed');
  });

  await test('search shows matches inside collapsed groups, and matches group names', async () => {
    await js(`document.querySelector('#host-search').value = 'tree-a'; renderHostList()`);
    assert((await visibleTreeHosts()).join('|') === 'tree-a', 'match inside a collapsed group not shown');
    await js(`document.querySelector('#host-search').value = 'tree / test'; renderHostList()`);
    assert((await visibleTreeHosts()).join('|') === 'tree-c', 'searching a group name should show its hosts');
    await js(`document.querySelector('#host-search').value = ''; renderHostList()`);
    assert((await visibleTreeHosts()).join('|') === 'tree-c|tree-d', 'collapse state should return after the search');
  });

  await test('collapse all / expand all', async () => {
    await js(`document.querySelector('.list-tools [title="Collapse all groups"]').click()`);
    assert((await visibleTreeHosts()).length === 0, 'collapse all');
    await js(`document.querySelector('.list-tools [title="Expand all groups"]').click()`);
    assert((await visibleTreeHosts()).length === 4, 'expand all');
  });

  await test('"+" on a group header creates a host in that group', async () => {
    await js(`document.querySelector('.group-row[data-group="Tree / Test"] .group-add').click()`);
    const v = await js(`(() => { const f = document.querySelector('#host-form'); return { group: f.elements.group.value, title: document.querySelector('#host-form-title').textContent, options: [...document.querySelectorAll('#group-options option')].map(o => o.value) }; })()`);
    await js('closeHostEditor()');
    assert(v.group === 'Tree / Test' && v.title === 'New host', JSON.stringify(v));
    assert(['Tree', 'Tree / Prod', 'Tree / Test'].every((g) => v.options.includes(g)), 'group suggestions should include parents and subgroups');
  });

  console.log('\nOld servers (legacy algorithms)');
  // Like securedata.groupjoos.com: only SHA-1 key exchange and an ssh-rsa host key.
  const oldServer = await startServer({
    name: 'oldserver', password: 'old-pass', hostKeyType: 'rsa',
    algorithms: { kex: ['diffie-hellman-group14-sha1', 'diffie-hellman-group1-sha1'], serverHostKey: ['ssh-rsa'] },
  });
  const hOld = add({ name: 'old-server', port: oldServer.port, password: 'old-pass' });

  await test('an old server fails with a clear code when older algorithms are not allowed', async () => {
    const r = await ssh.openShell(win, store, makeSender(), { hostId: hOld.id });
    assert(!r.ok && r.code === 'LEGACY_ALGOS' && r.hostId === hOld.id, `${r.code}: ${r.message}`);
    assert(/key exchange/.test(r.message), r.message);
  });

  await test('with "Allow older algorithms" the old server connects (and prefers group14 over group1)', async () => {
    store.saveHost({ ...store.getHost(hOld.id), password: null, legacyAlgorithms: true });
    const sender = makeSender();
    const r = await ssh.openShell(win, store, sender, { hostId: hOld.id });
    assert(r.ok, r.message);
    await until(() => (sender.out[r.id] || '').includes('Welcome to oldserver'), 8000, 'banner');
    assert(oldServer.stats.kex === 'diffie-hellman-group14-sha1', `negotiated ${oldServer.stats.kex}`);
    ssh.closeSession(r.id);
    store.saveHost({ ...store.getHost(hOld.id), password: null, legacyAlgorithms: false });
  });

  await test('modern servers are unaffected by the setting', async () => {
    store.saveHost({ ...store.getHost(hDirect.id), password: null, legacyAlgorithms: true });
    const { r } = await shellRoundTrip(hDirect.id);
    ssh.closeSession(r.id);
    store.saveHost({ ...store.getHost(hDirect.id), password: null, legacyAlgorithms: false });
  });

  await test('UI: connecting asks to allow older algorithms, saves it for the host, and connects', async () => {
    await js('loadHosts()');
    await js(`(() => {
      const obs = new MutationObserver(() => {
        const m = document.querySelector('#dialog-modal');
        if (!m.classList.contains('hidden') && /uses old encryption/.test(document.querySelector('#dialog-title').textContent)) {
          window.__legacyPrompt = document.querySelector('#dialog-message').textContent;
          document.querySelector('#dialog-ok').click();
        }
      });
      obs.observe(document.querySelector('#dialog-modal'), { attributes: true });
      window.__obs3 = obs;
      openTerminal(hosts.find(x => x.name === 'old-server'));
    })()`);
    await until(() => termText().then((t) => t.includes('Welcome to oldserver')), 10000, 'banner after allowing');
    assert(/key exchange/.test(await js('window.__legacyPrompt')), 'the question should show the reason');
    assert(store.getHost(hOld.id).legacyAlgorithms === true, 'the choice was not saved');
    assert(store.getHost(hOld.id).password, 'saving the choice must keep the password');
    await js('window.__obs3.disconnect(); closeTab(activeTab)');
  });

  await test('the host editor keeps the setting when saving other changes', async () => {
    await js(`(() => { openHostEditor(hosts.find(x => x.name === 'old-server')); const f = document.querySelector('#host-form'); window.__legacyBox = f.elements.legacyAlgorithms.checked; f.elements.notes.value = 'edited'; document.querySelector('#host-form [type=submit]').click(); })()`);
    await until(() => store.getHost(hOld.id).notes === 'edited', 3000, 'saved');
    assert(await js('window.__legacyBox') === true, 'checkbox should show the saved setting');
    assert(store.getHost(hOld.id).legacyAlgorithms === true, 'saving in the editor turned the setting off');
  });
  oldServer.close();

  console.log('\nSaved commands');
  await test('commands are stored cleanly in hosts.json', async () => {
    const h = store.saveHost({ ...store.getHost(hDirect.id), password: null, commands: [
      { name: '  Disk ', command: 'df -h\r\n', run: false },
      { name: '', command: 'uptime', run: 1 },
      { name: 'empty', command: '   ' },
    ] });
    assert(JSON.stringify(h.commands) === JSON.stringify([
      { name: 'Disk', command: 'df -h', run: false },
      { name: 'uptime', command: 'uptime', run: true },
    ]), `got ${JSON.stringify(h.commands)}`);
    assert(store.getHost(hDirect.id).password, 'saving commands must keep the saved password');
    store.saveHost({ ...store.getHost(hDirect.id), password: null, commands: [] });
    await js('loadHosts()');
  });

  await test('commands can be added in the host editor', async () => {
    await js(`(async () => {
      openHostEditor(hosts.find(x => x.name === 'target-direct'));
      const add = (name, cmd, run) => {
        document.querySelector('#btn-add-cmd').click();
        const row = [...document.querySelectorAll('#cmd-list .cmd-row')].pop();
        row.querySelector('.cmd-name').value = name;
        row.querySelector('.cmd-text').value = cmd;
        row.querySelector('.cmd-run-box').checked = run;
      };
      add('Paste only', 'ls -la /tmp', false);
      add('Echo hi', 'echo hi', true);
      document.querySelector('#host-form [type=submit]').click();
    })()`);
    await until(() => js(`(hosts.find(x => x.name === 'target-direct').commands || []).length === 2`), 5000, 'commands saved');
    const saved = store.getHost(hDirect.id).commands;
    assert(saved[0].name === 'Paste only' && saved[1].run === true, JSON.stringify(saved));
  });

  await test('clicking a command pastes it; "Run" commands also press Enter', async () => {
    await js(`openTerminal(hosts.find(x => x.name === 'target-direct'))`);
    await until(() => termText().then((t) => t.includes('Welcome to target')), 10000, 'banner');
    const chips = await js(`[...document.querySelectorAll('.tabview.active .cmd-chip')].map(c => c.textContent)`);
    assert(chips.join('|') === 'Paste only|▶Echo hi|+', `chips: ${chips.join('|')}`);
    await js(`[...document.querySelectorAll('.tabview.active .cmd-chip')].find(c => c.textContent === 'Paste only').click()`);
    await until(() => termText().then((t) => t.includes('ls -la /tmp')), 5000, 'pasted text');
    await wait(500);
    assert(!(await termText()).includes('target says: ls -la /tmp'), 'paste-only command was executed');
    await js(`[...document.querySelectorAll('.tabview.active .cmd-chip')].find(c => c.textContent.endsWith('Echo hi')).click()`);
    // The server sees one line: the pasted text followed by the run command.
    await until(() => termText().then((t) => t.includes('target says: ls -la /tmpecho hi')), 5000, 'run command executed');
  });

  await test('Ctrl+Shift+V pastes the clipboard once', async () => {
    require('electron').clipboard.writeText('pasted-once');
    await js(`document.querySelector('.tabview.active .xterm-helper-textarea').focus()`);
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'V', modifiers: ['control', 'shift'] });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'V', modifiers: ['control', 'shift'] });
    await wait(500);
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
    win.webContents.sendInputEvent({ type: 'char', keyCode: '\r' });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
    const line = await until(() => termText().then((t) => (t.match(/target says: (\S*pasted-once\S*)/) || [])[1]), 5000, 'pasted line');
    assert(line === 'pasted-once', `server got: ${line}`);
  });

  await test('"+" in the terminal saves a command for the host', async () => {
    await js(`(() => {
      const answers = ['whoami', 'Who am I'];
      const obs = new MutationObserver(() => {
        const m = document.querySelector('#dialog-modal');
        if (!m.classList.contains('hidden') && answers.length) {
          document.querySelector('#dialog-input').value = answers.shift();
          // The second question (the name) also asks whether the command runs right away.
          if (!answers.length) {
            window.__checkShown = !document.querySelector('#dialog-check-row').classList.contains('hidden');
            window.__checkDefault = document.querySelector('#dialog-check').checked;
            document.querySelector('#dialog-check').checked = true;
          }
          document.querySelector('#dialog-ok').click();
        }
      });
      obs.observe(document.querySelector('#dialog-modal'), { attributes: true });
      window.__obs2 = obs;
      [...document.querySelectorAll('.tabview.active .cmd-chip')].find(c => c.classList.contains('add')).click();
    })()`);
    await until(() => js(`[...document.querySelectorAll('.tabview.active .cmd-chip')].some(c => c.textContent.endsWith('Who am I'))`), 5000, 'new chip');
    assert(store.getHost(hDirect.id).commands.some((c) => c.command === 'whoami' && c.name === 'Who am I' && c.run === true), 'not saved to hosts.json (with Run)');
    assert(await js('window.__checkShown') === true && await js('window.__checkDefault') === false, 'the "run right away" choice should be offered, off by default');
    assert(await js(`[...document.querySelectorAll('.tabview.active .cmd-chip')].find(c => c.textContent.endsWith('Who am I')).querySelector('.cmd-run-icon') !== null`), 'chip should show ▶');
    await js('window.__obs2.disconnect(); closeTab(activeTab)');
  });

  await test('local terminal has no command bar', async () => {
    await js('openTerminal(LOCAL_HOST)');
    await wait(300);
    assert(!(await js(`!!document.querySelector('.tabview.active .cmd-bar')`)), 'local terminal shows a command bar');
    await js('closeTab(activeTab)');
  });

  console.log('\nGroup commands, reordering, become root');
  await test('group commands show in the terminal of hosts in that group and its subgroups, after the host\'s own', async () => {
    const hCmd = store.saveHost({ host: '127.0.0.1', username: 'tester', authType: 'password', name: 'cmd-host', group: 'Cmd / Sub', port: target.port, password: 'target-pass', commands: [{ name: 'Own', command: 'echo own' }] });
    store.saveGroup('Cmd', { commands: [{ name: 'Top A', command: 'echo topa' }, { name: 'Top B', command: 'echo topb' }] });
    store.saveGroup('Cmd/Sub', { commands: [{ name: 'Sub', command: 'echo sub', run: true }] });
    await js('loadHosts()');
    const sidebar = await js(`document.querySelector('.group-row[data-group="Cmd"] .group-cmds').textContent`);
    assert(sidebar === '>_ 2', `group command count in the sidebar: ${sidebar}`);
    await js(`openTerminal(hosts.find(x => x.id === '${hCmd.id}'))`);
    await until(() => termText().then((t) => t.includes('Welcome to target')), 10000, 'banner');
    const chips = await js(`[...document.querySelectorAll('.tabview.active .cmd-chip[data-scope]')].map(c => c.dataset.scope + ':' + c.textContent)`);
    assert(JSON.stringify(chips) === JSON.stringify(['host:Own', 'group:Cmd / Sub:▶Sub', 'group:Cmd:Top A', 'group:Cmd:Top B']), `chips: ${chips}`);
    await js(`[...document.querySelectorAll('.tabview.active .cmd-chip')].find(c => c.textContent === '▶Sub').click()`);
    await until(() => termText().then((t) => t.includes('target says: echo sub')), 5000, 'group command ran');
  });
  await test('drag a command chip to reorder: saved for the group', async () => {
    await js(`(() => {
      const bar = document.querySelector('.tabview.active .cmd-bar');
      const chip = (t) => [...bar.querySelectorAll('.cmd-chip')].find(c => c.textContent === t);
      const src = chip('Top B'), dst = chip('Top A');
      const dt = new DataTransfer();
      src.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
      const r = dst.getBoundingClientRect();
      dst.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt, clientX: r.left + 2, clientY: r.top + 2 }));
      // A chip of another scope is not a place to drop.
      const own = chip('Own').getBoundingClientRect();
      chip('Own').dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt, clientX: own.left + 2, clientY: own.top + 2 }));
      src.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
    })()`);
    await until(() => (store.listGroups().Cmd.commands[0].name === 'Top B'), 5000, 'order saved');
    assert(store.listGroups().Cmd.commands.map((c) => c.name).join() === 'Top B,Top A', 'group order');
    await until(() => js(`[...document.querySelectorAll('.tabview.active .cmd-chip[data-scope]')].map(c => c.textContent).join()`).then((t) => t === 'Own,▶Sub,Top B,Top A'), 5000, 'bar re-rendered in the new order');
    await js('closeTab(activeTab)');
  });
  await test('host editor: drag ⠿ reorders commands, shows group commands, group editor saves', async () => {
    const r = await js(`(() => {
      openHostEditor(hosts.find(x => x.name === 'cmd-host'));
      document.querySelector('#btn-add-cmd').click();
      const rows = () => [...document.querySelectorAll('#cmd-list .cmd-row')];
      rows()[1].querySelector('.cmd-name').value = 'Second';
      rows()[1].querySelector('.cmd-text').value = 'echo second';
      const dt = new DataTransfer();
      rows()[1].querySelector('.drag-handle').dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
      const b = rows()[0].getBoundingClientRect();
      rows()[0].dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt, clientX: b.left + 5, clientY: b.top + 2 }));
      rows()[0].dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
      return { order: readCommandRows().map(c => c.name), inherited: document.querySelector('#cmd-inherited').textContent };
    })()`);
    assert(r.order.join() === 'Second,Own', `editor order: ${r.order}`);
    assert(/1 command from group Cmd \/ Sub/.test(r.inherited) && /2 commands from group Cmd /.test(r.inherited), `inherited line: ${r.inherited}`);
    await js(`document.querySelector('#host-form [type=submit]').click()`);
    await until(() => js(`hosts.find(x => x.name === 'cmd-host').commands.map(c => c.name).join() === 'Second,Own'`), 5000, 'host order saved');
    await js(`(() => {
      openGroupEditor('Cmd / Sub');
      document.querySelector('#group-cmd-list .cmd-name').value = 'Renamed';
      document.querySelector('#group-form [type=submit]').click();
    })()`);
    await until(() => store.listGroups()['Cmd / Sub'].commands[0].name === 'Renamed', 5000, 'group saved');
  });
  await test('command folders: one button with a menu, each command on its own, "Run all" runs them in order', async () => {
    const h = store.saveHost({ host: '127.0.0.1', username: 'tester', authType: 'password', name: 'folder-host', port: target.port, password: 'target-pass', commands: [
      { name: 'Loose', command: 'echo loose' },
      { name: 'First', command: 'echo first', folder: 'Deploy' },
      { name: 'Other', command: 'echo other', folder: 'Logs' },
      { name: 'Second', command: 'echo second', folder: 'Deploy' },
    ] });
    await js('loadHosts()');
    await js(`openTerminal(hosts.find(x => x.id === '${h.id}'))`);
    await until(() => termText().then((t) => t.includes('Welcome to target')), 10000, 'banner');
    const bar = () => js(`[...document.querySelectorAll('.tabview.active .cmd-chip[data-scope]')].map(c => c.textContent + '=' + c.dataset.index)`);
    let chips = await bar();
    assert(JSON.stringify(chips) === JSON.stringify(['Loose=0', '📁Deploy 2 ▾=1,3', '📁Logs 1 ▾=2']), `bar: ${chips}`);
    await js(`[...document.querySelectorAll('.tabview.active .cmd-chip')].find(c => c.textContent.startsWith('📁Deploy')).click()`);
    const items = await js(`[...document.querySelectorAll('.cmd-menu .cmd-menu-item')].map(b => b.textContent)`);
    assert(JSON.stringify(items) === JSON.stringify(['▶Run all (2)', 'First', 'Second']), `menu: ${items}`);
    await js(`[...document.querySelectorAll('.cmd-menu .cmd-menu-item')].find(b => b.textContent === 'Second').click()`);
    assert(!(await js(`!!document.querySelector('.cmd-menu')`)), 'menu should close after a click');
    await js(`activeTab.term.paste('\\r')`);
    await until(() => termText().then((t) => t.includes('target says: echo second')), 5000, 'single command from the folder');
    await js(`[...document.querySelectorAll('.tabview.active .cmd-chip')].find(c => c.textContent.startsWith('📁Deploy')).click()`);
    await js(`document.querySelector('.cmd-menu .cmd-menu-item').click()`);
    await until(() => termText().then((t) => /target says: echo first[\s\S]*target says: echo second[\s\S]*$/.test(t) && t.split('target says: echo second').length === 3), 5000, 'run all, in order');
    // Escape closes an open menu.
    await js(`[...document.querySelectorAll('.tabview.active .cmd-chip')].find(c => c.textContent.startsWith('📁Logs')).click()`);
    await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    assert(!(await js(`!!document.querySelector('.cmd-menu')`)), 'Escape should close the menu');
    // Dragging the folder button moves all its commands, which end up together.
    await js(`(() => {
      const bar = document.querySelector('.tabview.active .cmd-bar');
      const chip = (t) => [...bar.querySelectorAll('.cmd-chip')].find(c => c.textContent.startsWith(t));
      const src = chip('📁Deploy'), dst = chip('Loose');
      const dt = new DataTransfer();
      src.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
      const r = dst.getBoundingClientRect();
      dst.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt, clientX: r.left + 2, clientY: r.top + 2 }));
      src.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
    })()`);
    await until(() => store.getHost(h.id).commands.map((c) => c.name).join() === 'First,Second,Loose,Other', 5000, `folder moved (got ${store.getHost(h.id).commands.map((c) => c.name)})`);
    await js('closeTab(activeTab)');
  });
  await test('host editor saves a command\'s folder', async () => {
    await js(`(() => {
      openHostEditor(hosts.find(x => x.name === 'folder-host'));
      const row = [...document.querySelectorAll('#cmd-list .cmd-row')].find(r => r.querySelector('.cmd-name').value === 'Loose');
      row.querySelector('.cmd-folder').value = ' Logs ';
      window.__folderOptions = [...document.querySelectorAll('#folder-options option')].map(o => o.value);
      document.querySelector('#host-form [type=submit]').click();
    })()`);
    await until(() => js(`hosts.find(x => x.name === 'folder-host').commands.find(c => c.name === 'Loose').folder === 'Logs'`), 5000, 'folder saved');
    const opts = await js('window.__folderOptions');
    assert(opts.includes('Deploy') && opts.includes('Logs'), `folder suggestions: ${opts}`);
  });
  await test('become root after login: types sudo su - and answers sudo with the saved password', async () => {
    const h = store.saveHost({ host: '127.0.0.1', username: 'tester', authType: 'password', name: 'root-host', port: target.port, password: 'target-pass', becomeRoot: true });
    const sender = makeSender();
    const r = await ssh.openShell(win, store, sender, { hostId: h.id, cols: 80, rows: 24 });
    assert(r.ok, r.message);
    await until(() => (sender.out[r.id] || '').includes('target root shell'), 8000, `root shell (got ${JSON.stringify((sender.out[r.id] || '').slice(-200))})`);
    assert(target.stats.sudoCommand === 'sudo su -', `command: ${target.stats.sudoCommand}`);
    assert(!sender.out[r.id].includes('target-pass'), 'password visible in the terminal');
    ssh.closeSession(r.id);
  });
  await test('become root: own command, sudo answered only once, a typed password works too', async () => {
    const h = store.saveHost({ host: '127.0.0.1', username: 'tester', authType: 'password', name: 'root-host-2', port: target.port, password: 'target-pass', becomeRoot: true, rootCommand: 'sudo -i' });
    const before = target.stats.sudoAttempts || 0;
    const sender = makeSender();
    const r = await ssh.openShell(win, store, sender, { hostId: h.id, cols: 80, rows: 24 });
    assert(r.ok, r.message);
    await until(() => (sender.out[r.id] || '').includes('root shell'), 8000, 'root shell');
    assert(target.stats.sudoCommand === 'sudo -i', `custom command: ${target.stats.sudoCommand}`);
    assert(target.stats.sudoAttempts - before === 1, 'password answered more than once');
    ssh.closeSession(r.id);
    // No saved password: the one typed at login answers sudo.
    const h3 = store.saveHost({ host: '127.0.0.1', username: 'tester', authType: 'password', name: 'root-host-3', port: target.port, becomeRoot: true });
    const s3 = makeSender();
    const r3 = await ssh.openShell(win, store, s3, { hostId: h3.id, cols: 80, rows: 24, secrets: { [h3.id]: { password: 'target-pass' } } });
    assert(r3.ok, r3.message);
    await until(() => (s3.out[r3.id] || '').includes('root shell'), 8000, 'typed password used for sudo');
    ssh.closeSession(r3.id);
  });
  await test('host editor saves "become root"', async () => {
    await js(`(() => {
      openHostEditor(hosts.find(x => x.name === 'cmd-host'));
      const f = document.querySelector('#host-form');
      window.__disabledBefore = f.elements.rootCommand.disabled;
      f.elements.becomeRoot.click();
      f.elements.rootCommand.value = 'sudo su - postgres';
      document.querySelector('#host-form [type=submit]').click();
    })()`);
    await until(() => js(`(() => { const h = hosts.find(x => x.name === 'cmd-host'); return h.becomeRoot && h.rootCommand === 'sudo su - postgres'; })()`), 5000, 'saved');
    assert(await js('window.__disabledBefore') === true, 'command field should be disabled while unchecked');
  });

  console.log('\nSplit terminals');
  const paneTexts = () => js(`termPanes(activeTab.layout).map(p => { const b = p.term.buffer.active; let t = ''; for (let i = 0; i < b.length; i++) t += b.getLine(i).translateToString(true) + '\\n'; return t; })`);
  await test('split right opens the same host again, side by side', async () => {
    await js(`openTerminal(hosts.find(x => x.name === 'target-direct'))`);
    await until(() => termText().then((t) => t.includes('Welcome to target')), 10000, 'first banner');
    await js(`document.querySelector('#btn-split-right').click()`);
    await until(() => paneTexts().then((t) => t.length === 2 && t.every((x) => x.includes('Welcome to target'))), 10000, 'both panes connected');
    const info = await js(`(() => { const [a, b] = termPanes(activeTab.layout).map(p => p.root.getBoundingClientRect()); return { dir: activeTab.layout.dir, multi: activeTab.view.classList.contains('multi'), a: [a.left, a.width], b: [b.left, b.width], focusedSecond: activeTab.focused === termPanes(activeTab.layout)[1], title: activeTab.button.querySelector('.tab-title').textContent, tabs: tabs.length }; })()`);
    assert(info.dir === 'row' && info.multi, `layout: ${JSON.stringify(info)}`);
    assert(info.b[0] > info.a[0] && Math.abs(info.a[1] - info.b[1]) < 10, `panes not side by side: ${JSON.stringify(info)}`);
    assert(info.focusedSecond, 'the new terminal should get the focus');
    assert(info.title === 'target-direct | target-direct', `tab title: ${info.title}`);
    assert(info.tabs === 1, 'split should not open a tab');
    // Typing goes to the focused (new) pane only.
    await js(`activeTab.focused.term.paste('right-pane\\r')`);
    await until(() => paneTexts().then((t) => t[1].includes('target says: right-pane') && !t[0].includes('right-pane')), 5000, 'echo in the right pane only');
  });
  await test('a tab dragged onto a terminal docks below it, and keeps its session', async () => {
    const splitTab = await js('activeTab.id');
    await js(`openTerminal(hosts.find(x => x.name === 'target-via-jump1'))`);
    await until(() => termText().then((t) => t.includes('Welcome to target')), 10000, 'second tab banner');
    await js(`activeTab.term.paste('before-move\\r')`);
    await until(() => termText().then((t) => t.includes('target says: before-move')), 5000, 'echo before move');
    // Real drag events: tab button onto the bottom edge of the first pane of the split tab.
    await js(`(() => {
      const src = activeTab;
      const dst = tabs.find(t => t.id === '${splitTab}');
      const dt = new DataTransfer();
      src.button.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
      activateTab(dst);
      const root = termPanes(dst.layout)[0].root;
      const r = root.getBoundingClientRect();
      const at = { bubbles: true, cancelable: true, dataTransfer: dt, clientX: r.left + r.width / 2, clientY: r.bottom - 5 };
      root.dispatchEvent(new DragEvent('dragover', at));
      root.dispatchEvent(new DragEvent('drop', at));
    })()`);
    const info = await js(`({ tabs: tabs.length, n: termPanes(activeTab.layout).length, top: activeTab.layout.dir, inner: activeTab.layout.a.dir, focused: activeTab.focused.host.name })`);
    assert(info.tabs === 1 && info.n === 3, `after dock: ${JSON.stringify(info)}`);
    assert(info.top === 'row' && info.inner === 'column', `layout after dock: ${JSON.stringify(info)}`);
    assert(info.focused === 'target-via-jump1', 'docked terminal should be focused');
    const moved = (await paneTexts())[1];
    assert(moved.includes('target says: before-move'), 'scrollback lost when docking');
    await js(`activeTab.term.paste('after-move\\r')`);
    await until(() => paneTexts().then((t) => t[1].includes('target says: after-move')), 5000, 'session still alive after docking');
  });
  await test('a host dragged from the sidebar opens next to a terminal', async () => {
    await js(`(() => {
      const item = [...document.querySelectorAll('#host-list .local-host')][0];
      const dt = new DataTransfer();
      item.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
      const root = termPanes(activeTab.layout)[2].root;
      const r = root.getBoundingClientRect();
      const at = { bubbles: true, cancelable: true, dataTransfer: dt, clientX: r.right - 5, clientY: r.top + r.height / 2 };
      root.dispatchEvent(new DragEvent('dragover', at));
      root.dispatchEvent(new DragEvent('drop', at));
    })()`);
    const names = await js('termPanes(activeTab.layout).map(p => p.host.name)');
    assert(JSON.stringify(names) === JSON.stringify(['target-direct', 'target-via-jump1', 'target-direct', 'Local']), `panes: ${names}`);
  });
  await test('move a terminal to its own tab, close one, Ctrl+Shift+W closes only the focused one', async () => {
    await js(`popOutPane(termPanes(activeTab.layout)[1])`);
    let info = await js(`({ tabs: tabs.length, title: activeTab.button.querySelector('.tab-title').textContent, split: isSplit(activeTab) })`);
    assert(info.tabs === 2 && !info.split && info.title.startsWith('target-via-jump1'), `pop out: ${JSON.stringify(info)}`);
    await until(() => termText().then((t) => t.includes('target says: after-move')), 3000, 'popped-out terminal keeps its scrollback');
    await js('closeTab(activeTab)');
    await js(`closePane(termPanes(activeTab.layout).find(p => p.host.local))`);
    info = await js(`({ tabs: tabs.length, n: termPanes(activeTab.layout).length })`);
    assert(info.tabs === 1 && info.n === 2, `after close pane: ${JSON.stringify(info)}`);
    await js(`activeTab.focused.focus(); document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'W', code: 'KeyW', ctrlKey: true, shiftKey: true, bubbles: true }))`);
    info = await js(`({ tabs: tabs.length, n: termPanes(activeTab.layout).length, multi: activeTab.view.classList.contains('multi') })`);
    assert(info.tabs === 1 && info.n === 1 && !info.multi, `after Ctrl+Shift+W: ${JSON.stringify(info)}`);
    await js('closeTab(activeTab)');
  });

  console.log('\nMoving files over SFTP');
  await test('move files between folders on the server: cut/paste, Move to…, drag onto a folder', async () => {
    const mv = path.join(remoteRoot, 'mv');
    fs.mkdirSync(path.join(mv, 'sub'), { recursive: true });
    fs.mkdirSync(path.join(mv, 'other'));
    for (const f of ['a.txt', 'b.txt', 'c.txt', 'dup.txt']) fs.writeFileSync(path.join(mv, f), f);
    fs.writeFileSync(path.join(mv, 'sub', 'dup.txt'), 'already there');
    await js(`openSftp(hosts.find(x => x.name === 'target-direct'))`);
    const R = `document.querySelectorAll('.tabview.active .pane')[1]`;
    const rows = () => js(`[...${R}.querySelectorAll('tr[data-name]')].map(r => r.dataset.name)`);
    await until(() => js(`${R}.querySelectorAll('tr[data-name]').length > 0`), 10000, 'remote listing');
    const go = (dir) => js(`(() => { const i = ${R}.querySelector('.path-input'); i.value = '${dir}'; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
    const click = (name, extra = '') => js(`${R}.querySelector('tr[data-name="${name}"]').dispatchEvent(new MouseEvent('click', { bubbles: true${extra} }))`);
    const key = (k, ctrl = false) => js(`${R}.querySelector('.table-wrap').dispatchEvent(new KeyboardEvent('keydown', { key: '${k}', ctrlKey: ${ctrl}, bubbles: true, cancelable: true }))`);
    await go('/mv');
    await until(() => rows().then((r) => r.includes('a.txt')), 5000, '/mv listing');

    // Cut a.txt, open sub, paste.
    await click('a.txt');
    await key('x', true);
    assert(await js(`${R}.querySelector('tr[data-name="a.txt"]').classList.contains('cut')`), 'cut file should be marked');
    await go('/mv/sub');
    await until(() => rows().then((r) => r.includes('dup.txt') && !r.includes('a.txt')), 5000, 'sub listing');
    await key('v', true);
    await until(() => rows().then((r) => r.includes('a.txt')), 5000, 'a.txt pasted into sub');
    assert(fs.existsSync(path.join(mv, 'sub', 'a.txt')) && !fs.existsSync(path.join(mv, 'a.txt')), 'a.txt not moved on disk');

    // Move to… (F6) with a relative path.
    await go('/mv');
    await until(() => rows().then((r) => !r.includes('a.txt') && r.includes('b.txt')), 5000, '/mv listing again');
    await click('b.txt');
    await key('F6');
    await until(() => js(`!document.querySelector('#dialog-modal').classList.contains('hidden')`), 3000, 'move dialog');
    assert(await js(`document.querySelector('#dialog-input').value`) === '/mv', 'dialog should start at the current folder');
    await js(`document.querySelector('#dialog-input').value = 'other'; document.querySelector('#dialog-ok').click()`);
    await until(() => rows().then((r) => !r.includes('b.txt')), 5000, 'b.txt moved away');
    assert(fs.existsSync(path.join(mv, 'other', 'b.txt')), 'b.txt not in other/');

    // Drag c.txt onto the "sub" row.
    await js(`(() => {
      const src = ${R}.querySelector('tr[data-name="c.txt"]');
      const dst = ${R}.querySelector('tr[data-name="sub"]');
      const dt = new DataTransfer();
      src.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
      dst.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
      dst.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    })()`);
    await until(() => rows().then((r) => !r.includes('c.txt')), 5000, 'c.txt dragged into sub');
    assert(fs.existsSync(path.join(mv, 'sub', 'c.txt')), 'c.txt not in sub/');

    // Never overwrites: dup.txt already exists in sub.
    await click('dup.txt');
    await key('F6');
    await until(() => js(`!document.querySelector('#dialog-modal').classList.contains('hidden')`), 3000, 'move dialog 2');
    await js(`document.querySelector('#dialog-input').value = '/mv/sub'; document.querySelector('#dialog-ok').click()`);
    await until(() => js(`/already exists/.test(document.querySelector('#dialog-message').textContent)`), 5000, 'conflict message');
    await js(`document.querySelector('#dialog-ok').click()`);
    assert(fs.readFileSync(path.join(mv, 'sub', 'dup.txt'), 'utf8') === 'already there', 'existing file was overwritten');
    assert(fs.existsSync(path.join(mv, 'dup.txt')), 'conflicting file should stay');

    // A folder cannot go into itself.
    await click('sub');
    await key('F6');
    await until(() => js(`!document.querySelector('#dialog-modal').classList.contains('hidden')`), 3000, 'move dialog 3');
    await js(`document.querySelector('#dialog-input').value = 'sub'; document.querySelector('#dialog-ok').click()`);
    await until(() => js(`/into itself/.test(document.querySelector('#dialog-message').textContent)`), 5000, 'into-itself message');
    await js(`document.querySelector('#dialog-ok').click()`);
    await js('closeTab(activeTab)');
  });

  console.log('\nImport (Termius CSV / SSH config)');
  const impDir = path.join(tmp, 'import');
  fs.mkdirSync(path.join(impDir, 'config.d'), { recursive: true });
  fs.mkdirSync(path.join(impDir, 'keys'));
  fs.writeFileSync(path.join(impDir, 'keys', 'id_extra'), 'x');
  fs.writeFileSync(path.join(impDir, 'config'), [
    '# comment',
    'Include config.d/*',
    'Host bastion',
    '    HostName 127.0.0.1',
    `    Port ${jump1.port}`,
    '    User importer',
    'Host inner',
    '    HostName 127.0.0.1',
    `    Port ${target.port}`,
    '    User importer2',
    '    ProxyJump bastion',
    'Host legacy',
    '    HostName 10.0.0.5',
    '    ProxyCommand ssh -W %h:%p bastion',
    'Host web-*',
    '    User www',
    'Match host foo',
    '    User nope',
    'Host *',
    '    User defaultuser',
    '    ServerAliveInterval 30',
  ].join('\n'));
  fs.writeFileSync(path.join(impDir, 'config.d', 'extra'), [
    'Host extra',
    '  HostName=extra.example.com',
    '  IdentityFile keys/id_extra',
    '  ProxyJump admin@gateway.example.com:2222,jumpbox.example.com',
  ].join('\n'));
  // Exactly the columns termius-export writes (Termius' import template plus key/proxy columns).
  const csvFile = path.join(impDir, 'hosts.csv');
  fs.writeFileSync(csvFile, [
    'Groups,Label,Tags,Hostname,Protocol,Port,Username,Password,IdentityFile,KeyLabel,KeyPassphrase,ProxyType,ProxyHost,ProxyPort',
    `Klant B/Prod,csv-target,"web,prod",127.0.0.1,ssh,${target.port},importer,target-pass,,,,,,`,
    ',old switch,,10.0.0.9,telnet,23,admin,,,,,,,',
    ',"Web, ""main""",,web1.example.com,ssh,2200,deploy,,keys/id_extra,deploy-key,secret-pp,,,',
  ].join('\r\n') + '\r\n');

  await test('SSH config: hosts, Host * defaults, Include, ProxyJump and ProxyCommand -W', async () => {
    const r = importer.analyze(path.join(impDir, 'config'), store.listHosts());
    const by = (n) => r.candidates.find((c) => c.name === n);
    assert(!by('web-*') && !r.candidates.some((c) => c.username === 'nope'), 'wildcard/Match blocks must be skipped');
    assert(by('bastion').port === jump1.port && by('bastion').username === 'importer', 'bastion');
    assert(by('inner').jump && by('inner').jump.candidate === by('bastion').key, 'inner should go via bastion');
    assert(by('legacy').jump && by('legacy').jump.candidate === by('bastion').key, 'ProxyCommand ssh -W should become a jump host');
    assert(by('legacy').username === 'defaultuser', 'Host * default user not applied');
    const extra = by('extra');
    assert(extra && extra.host === 'extra.example.com', 'Include not followed');
    assert(extra.authType === 'key' && extra.privateKeyPath === path.join(impDir, 'keys', 'id_extra'), `key path ${extra.privateKeyPath}`);
    const jb = r.candidates.find((c) => c.key === extra.jump.candidate);
    const gw = r.candidates.find((c) => c.key === jb.jump.candidate);
    assert(jb.host === 'jumpbox.example.com' && gw.host === 'gateway.example.com' && gw.port === 2222 && gw.username === 'admin', 'ProxyJump chain');
    const pv = importer.preview(extra, r.candidates, store.listHosts());
    assert(pv.via.join(' → ') === 'gateway.example.com → jumpbox.example.com', `preview route: ${pv.via.join(' → ')}`);
  });

  await test('CSV (Termius / termius-export): columns, quotes, skipped protocols, keys', async () => {
    const r = importer.analyze(csvFile, store.listHosts());
    assert(r.format === 'CSV' && r.candidates.length === 2, `got ${r.candidates.length} hosts`);
    assert(r.warnings.some((w) => /telnet is not supported/.test(w)), 'telnet row should be reported');
    const [a, b] = r.candidates;
    assert(a.name === 'csv-target' && a.group === 'Klant B / Prod' && a.password === 'target-pass' && a.notes === 'Tags: web,prod', JSON.stringify({ ...a, password: !!a.password }));
    assert(b.name === 'Web, "main"' && b.port === 2200 && b.authType === 'key' && b.passphrase === 'secret-pp' && b.privateKeyPath === path.join(impDir, 'keys', 'id_extra'), JSON.stringify({ ...b, passphrase: !!b.passphrase }));
    assert(!JSON.stringify(importer.preview(a, r.candidates, [])).includes('target-pass'), 'the preview must not contain passwords');
    assert(!b.warnings.some((w) => /key file not found/.test(w)), 'existing key reported as missing');
    fs.writeFileSync(path.join(impDir, 'missing-key.csv'), 'Label,Hostname,Username,IdentityFile\nx,h.example.com,u,keys/nope\n');
    const m = importer.analyze(path.join(impDir, 'missing-key.csv'), []);
    assert(m.candidates[0].warnings.some((w) => /key file not found/.test(w)), 'missing key should be reported');
  });

  await test('imported CSV host connects with its imported (encrypted) password', async () => {
    const r = importer.analyze(csvFile, store.listHosts());
    const res = importer.apply(store, r, [r.candidates[0].key], '');
    assert(res.added.length === 1, JSON.stringify(res));
    const saved = store.listHosts().find((h) => h.name === 'csv-target');
    const raw = fs.readFileSync(path.join(process.env.SHELLFISH_DATA_DIR, 'hosts.json'), 'utf8');
    assert(!raw.includes('target-pass') || !store.canEncrypt(), 'password stored in plain text although encryption is available');
    const { r: sh } = await shellRoundTrip(saved.id);
    ssh.closeSession(sh.id);
    const again = importer.analyze(csvFile, store.listHosts());
    assert(again.candidates[0].existingId === saved.id, 'second import should recognise the saved host');
  });

  await test('importing a host also adds the jump hosts it needs, and connects through them', async () => {
    const r = importer.analyze(path.join(impDir, 'config'), store.listHosts());
    const inner = r.candidates.find((c) => c.name === 'inner');
    const res = importer.apply(store, r, [inner.key], 'Imported');
    assert(res.added.join(',') === 'bastion,inner' && res.pulledIn.join(',') === 'bastion', JSON.stringify(res));
    const hs = store.listHosts();
    const hInner = hs.find((h) => h.name === 'inner');
    const bastionId = hs.find((h) => h.name === 'bastion').id;
    assert(hInner.jumpHostId === bastionId && hInner.group === 'Imported', 'jump link / group');
    // The config has no passwords: supply them like the password prompts would.
    const { r: sh } = await shellRoundTrip(hInner.id, { secrets: { [bastionId]: { password: 'jump1-pass' }, [hInner.id]: { password: 'target-pass' } } });
    ssh.closeSession(sh.id);
  });

  await test('import through the UI: choose file, preview, import', async () => {
    nextOpenFile = csvFile;
    await js(`document.querySelector('#btn-import').click()`);
    await until(() => js(`!document.querySelector('#import-modal').classList.contains('hidden')`), 3000, 'import window');
    await js(`[...document.querySelectorAll('#import-card button')].find(b => b.textContent.startsWith('Choose a file')).click()`);
    await until(() => js(`document.querySelectorAll('.import-table tbody tr').length === 2`), 5000, 'preview rows');
    const rows = await js(`[...document.querySelectorAll('.import-table tbody tr')].map(r => ({ text: r.textContent, checked: r.querySelector('input').checked, disabled: r.querySelector('input').disabled }))`);
    assert(rows[0].disabled && /already saved/.test(rows[0].text), 'existing host should be shown as already saved');
    assert(rows[1].checked && !rows[1].disabled && /Web, "main"/.test(rows[1].text), JSON.stringify(rows));
    assert(!(await js(`document.querySelector('#import-card').textContent`)).includes('secret-pp'), 'passphrase leaked into the UI');
    await js(`[...document.querySelectorAll('#import-card button')].find(b => b.textContent.startsWith('Import 1')).click()`);
    await until(() => js(`hosts.some(h => h.name === 'Web, "main"')`), 5000, 'imported host in the sidebar');
    await until(() => js(`/Added 1 host/.test(document.querySelector('#dialog-message').textContent)`), 3000, 'done message');
    await js(`document.querySelector('#dialog-ok').click()`);
    assert(store.getHost(store.listHosts().find((h) => h.name === 'Web, "main"').id).passphrase, 'passphrase not saved');
    nextOpenFile = null;
  });

  console.log('\nPuTTY');
  const fixtures = path.join(__dirname, 'fixtures', 'putty');
  const ppkFile = (n) => path.join(fixtures, n);
  const puttyHost = await startServer({ name: 'puttyhost', username: ['putty', 'putty2'], publicKey: ['ed25519', 'rsa', 'ecdsa256'].map((k) => fs.readFileSync(ppkFile(`${k}.pub`), 'utf8')) });

  await test('all PuTTY key variants (PPK v2/v3, Ed25519/RSA/ECDSA, with/without passphrase) convert correctly', async () => {
    const ppk = require('../src/main/ppk');
    const files = fs.readdirSync(fixtures).filter((f) => f.endsWith('.ppk'));
    assert(files.length === 16, `expected 16 fixtures, found ${files.length}`);
    for (const f of files) {
      const text = fs.readFileSync(ppkFile(f), 'utf8');
      const enc = f.includes('-enc');
      const key = utils.parseKey(await ppk.ppkToOpenSsh(text, enc ? 'ppk-test-pass' : undefined));
      assert(!(key instanceof Error), `${f}: ${key && key.message}`);
      const pub = utils.parseKey(fs.readFileSync(ppkFile(f.replace(/-v\d(-enc)?\.ppk$/, '.pub')), 'utf8'));
      assert(key.getPublicSSH().equals(pub.getPublicSSH()), `${f}: public key differs from puttygen's`);
      assert(pub.verify(Buffer.from('x'), key.sign(Buffer.from('x'))), `${f}: signature does not verify`);
      if (enc) {
        let code = null;
        try { await ppk.ppkToOpenSsh(text, 'wrong'); } catch (e) { code = e.code; }
        assert(code === 'NEED_PASSPHRASE', `${f}: wrong passphrase gave ${code}`);
      }
    }
  });

  await test('connect with a PuTTY key (.ppk v3, Argon2 passphrase): prompts, wrong and right passphrase', async () => {
    const h = add({ name: 'ppk-host', port: puttyHost.port, username: 'putty', authType: 'key', privateKeyPath: ppkFile('ed25519-v3-enc.ppk') });
    const r1 = await ssh.openShell(win, store, makeSender(), { hostId: h.id });
    assert(!r1.ok && r1.code === 'NEED_PASSPHRASE', `no passphrase: ${r1.code} ${r1.message}`);
    const r2 = await ssh.openShell(win, store, makeSender(), { hostId: h.id, secrets: { [h.id]: { passphrase: 'wrong' } } });
    assert(!r2.ok && r2.code === 'NEED_PASSPHRASE', `wrong passphrase: ${r2.code} ${r2.message}`);
    const sender = makeSender();
    const r3 = await ssh.openShell(win, store, sender, { hostId: h.id, secrets: { [h.id]: { passphrase: 'ppk-test-pass' } } });
    assert(r3.ok, r3.message);
    await until(() => (sender.out[r3.id] || '').includes('Welcome to puttyhost'), 8000, 'puttyhost banner');
    ssh.closeSession(r3.id);
    const h2 = add({ name: 'ppk-rsa-v2', port: puttyHost.port, username: 'putty', authType: 'key', privateKeyPath: ppkFile('rsa-v2.ppk') });
    const r4 = await ssh.openShell(win, store, makeSender(), { hostId: h2.id });
    assert(r4.ok, `rsa v2 unencrypted: ${r4.message}`);
    ssh.closeSession(r4.id);
  });

  // A .reg file exactly as `reg export` writes it: UTF-16LE with BOM, CRLF, escaped backslashes.
  const regEsc = (s) => s.replace(/\\/g, '\\\\');
  const regSession = (name, values) => [`[HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\${name}]`,
    ...Object.entries(values).map(([k, v]) => (typeof v === 'number' ? `"${k}"=dword:${v.toString(16).padStart(8, '0')}` : `"${k}"="${regEsc(v)}"`)), ''];
  const regText = ['Windows Registry Editor Version 5.00', '',
    '[HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions]', '',
    ...regSession('Default%20Settings', { HostName: '', Protocol: 'ssh', PortNumber: 22 }),
    ...regSession('Bastion%20Host', { HostName: '127.0.0.1', Protocol: 'ssh', PortNumber: jump1.port, UserName: 'importer3', ProxyMethod: 0 }),
    ...regSession('Web%20Behind', { HostName: '127.0.0.1', Protocol: 'ssh', PortNumber: puttyHost.port, UserName: 'putty2', PublicKeyFile: ppkFile('ed25519-v3-enc.ppk'), ProxyMethod: 6, ProxyHost: 'Bastion Host', ProxyPort: 22 }),
    ...regSession('Old%20Switch', { HostName: '10.0.0.9', Protocol: 'telnet', PortNumber: 23 }),
    ...regSession('Via%20Socks', { HostName: 'deploy@10.1.1.1', Protocol: 'ssh', PortNumber: 22, ProxyMethod: 2, ProxyHost: 'socks.local' }),
  ].join('\r\n');
  const regFile = path.join(tmp, 'putty.reg');
  fs.writeFileSync(regFile, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(regText, 'utf16le')]));

  await test('PuTTY .reg export: sessions, SSH proxy as jump host, user@host, skipped protocols', async () => {
    const r = importer.analyze(regFile, store.listHosts());
    assert(r.format === 'PuTTY', r.format);
    const names = r.candidates.map((c) => c.name).sort().join('|');
    assert(names === 'Bastion Host|Via Socks|Web Behind', names);
    assert(r.warnings.some((w) => /Old Switch: telnet/.test(w)), 'telnet session should be reported');
    const by = (n) => r.candidates.find((c) => c.name === n);
    const web = by('Web Behind');
    assert(web.authType === 'key' && web.privateKeyPath === ppkFile('ed25519-v3-enc.ppk') && web.port === puttyHost.port, JSON.stringify(web));
    assert(web.jump && web.jump.candidate === by('Bastion Host').key, 'SSH proxy should become the jump host');
    const socks = by('Via Socks');
    assert(socks.username === 'deploy' && socks.host === '10.1.1.1' && socks.warnings.some((w) => /SOCKS 5/.test(w)), JSON.stringify(socks));
  });

  await test('imported PuTTY session connects through its jump host with its .ppk key', async () => {
    const r = importer.analyze(regFile, store.listHosts());
    const res = importer.apply(store, r, [r.candidates.find((c) => c.name === 'Web Behind').key], 'PuTTY');
    assert(res.added.join(',') === 'Bastion Host,Web Behind', JSON.stringify(res));
    const hs = store.listHosts();
    const web = hs.find((h) => h.name === 'Web Behind');
    const bastion = hs.find((h) => h.name === 'Bastion Host');
    const sender = makeSender();
    const before = jump1.stats.forwards.length;
    const sh = await ssh.openShell(win, store, sender, { hostId: web.id, secrets: { [bastion.id]: { password: 'jump1-pass' }, [web.id]: { passphrase: 'ppk-test-pass' } } });
    assert(sh.ok, sh.message);
    await until(() => (sender.out[sh.id] || '').includes('Welcome to puttyhost'), 8000, 'banner');
    assert(jump1.stats.forwards.slice(before).includes(`127.0.0.1:${puttyHost.port}`), 'did not go through the bastion');
    ssh.closeSession(sh.id);
  });

  await test('PuTTY sessions folder (Linux/macOS ~/.putty/sessions)', async () => {
    const dir = path.join(tmp, 'putty-sessions');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'My%20Box'), 'HostName=box.example.com\nPortNumber=2200\nUserName=admin\nProtocol=ssh\nPublicKeyFile=\n');
    fs.writeFileSync(path.join(dir, 'Default%20Settings'), 'HostName=\nProtocol=ssh\n');
    const r = importer.analyze(dir, []);
    assert(r.candidates.length === 1 && r.candidates[0].name === 'My Box' && r.candidates[0].port === 2200 && r.candidates[0].authType === 'password', JSON.stringify(r.candidates));
  });

  if (process.platform === 'win32' && process.env.CI) {
    // Only on CI: writes PuTTY sessions into this machine's registry.
    await test('Windows: "Import from PuTTY" reads the sessions from the real registry', async () => {
      const { execFileSync } = require('child_process');
      execFileSync('reg', ['import', regFile]);
      const r = importer.analyzeLocalPutty([]);
      assert(r.candidates.map((c) => c.name).sort().join('|') === 'Bastion Host|Via Socks|Web Behind', JSON.stringify(r));
      assert(r.candidates.find((c) => c.name === 'Web Behind').privateKeyPath === ppkFile('ed25519-v3-enc.ppk'), 'key path from the registry');
    });
  }

  await test('import window offers "Import from PuTTY"', async () => {
    await js(`document.querySelector('#btn-import').click()`);
    const labels = await js(`[...document.querySelectorAll('#import-card button')].map(b => b.textContent)`);
    assert(labels.includes('Import from PuTTY'), labels.join('|'));
    await js('closeImport()');
  });
  puttyHost.close();

  if (process.platform === 'linux') {
    console.log('\nLinux: privileges after an update restart');
    const updater = require('../src/main/updater');
    const nnpOf = (pid) => (/^NoNewPrivs:\s*1$/m.test(fs.readFileSync(`/proc/${pid}/status`, 'utf8')) ? 1 : 0);

    await test('Shellfish restarts itself without the "no new privileges" flag (pkexec and sudo keep working)', async () => {
      assert(!updater.hasNoNewPrivs(), 'the test process itself has NoNewPrivs set');
      const child = updater.relaunchCleanly('sleep', ['5']);
      await until(() => fs.existsSync(`/proc/${child.pid}/status`), 2000, 'restarted process');
      assert(nnpOf(child.pid) === 0, 'the restarted process has NoNewPrivs set');
      child.kill();
    });

    await test('a process that has the flag is detected (clear message instead of a pkexec error)', async () => {
      const { execFileSync } = require('child_process');
      const res = execFileSync('setpriv', ['--no-new-privs', process.execPath, '-e',
        "console.log(require(process.argv[1]).hasNoNewPrivs())", path.join(__dirname, '..', 'src', 'main', 'updater.js')],
        { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8' }).trim();
      assert(res === 'true', `hasNoNewPrivs() in a NoNewPrivs process returned ${res}`);
    });
  }

  // ---- summary ----
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed${failed.length ? `, FAILED: ${failed.map((f) => f.name).join('; ')}` : ''}`);
  for (const s of [jump1, jump2, target, noFwd]) s.close();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows may hold files briefly */ }
  // Quit the way a user does (close the window → app.quit()); app.exit() with the
  // window still open can stall. Electron ignores process.exitCode, so set it here.
  const code = failed.length ? 1 : 0;
  app.once('will-quit', (e) => { e.preventDefault(); app.exit(code); });
  win.close();
});

setTimeout(() => { console.log('\nTIMEOUT: test run took longer than 3 minutes'); process.exit(2); }, 180000);
