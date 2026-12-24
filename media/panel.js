const vscode = acquireVsCodeApi();
const $ = (id) => document.getElementById(id);
const post = (type, data = {}) => vscode.postMessage({ type, ...data });

const forms = { servers: $('serverForm'), project: $('targetForm') };

let state;
let page = 'servers';
/** Id of the server in the form; '' for a new one, undefined when the form is closed. */
let serverId;
/** Scope preselected for a new server. */
let newScope = 'shared';
/** Name of the target in the form; '' for a new one, undefined when the form is closed. */
let targetName;
/** Forms with unsaved edits. */
const dirty = { servers: false, project: false };

const folderName = () => state.folders.find((f) => f.uri === state.folder)?.name ?? '';

function showPage(name) {
  page = name;
  for (const tab of document.querySelectorAll('[role="tab"]')) {
    const active = tab.dataset.page === name;
    tab.setAttribute('aria-selected', String(active));
    $(`page-${tab.dataset.page}`).hidden = !active;
  }
}

function listItem({ label, note, current, open }) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = label;
  button.title = label;
  if (note) button.append(Object.assign(document.createElement('small'), { textContent: note }));
  button.setAttribute('aria-current', String(current));
  button.onclick = () => current || open();
  const li = document.createElement('li');
  li.append(button);
  return li;
}

// Servers

const blankServer = () => ({ id: '', name: '', scope: newScope, auth: 'password', host: '', port: 22, username: '', keyPath: '', sshHost: '' });

function renderServers() {
  const items = [...state.servers];
  if (serverId === '') items.push({ id: '', name: 'New server', scope: newScope });
  const group = (scope, title) => {
    const own = items.filter((i) => i.scope === scope);
    if (!own.length) return [];
    const heading = Object.assign(document.createElement('li'), { className: 'group', textContent: title });
    return [heading, ...own.map(({ id, name }) => listItem({ label: name, current: id === serverId, open: () => openServer(id) }))];
  };
  $('servers').replaceChildren(...group('shared', 'All projects'), ...group('project', `Only in ${folderName()}`));
}

function openServer(id) {
  serverId = id;
  dirty.servers = false;
  renderServers();
  $('serverForm').hidden = id === undefined;
  $('noServer').hidden = id !== undefined;
  if (id === undefined) return;

  const server = { ...blankServer(), ...state.servers.find((s) => s.id === id) };
  for (const key of ['name', 'scope', 'auth', 'host', 'port', 'username', 'keyPath', 'sshHost']) $(key).value = server[key];
  const stored = state.stored[id] ?? {};
  for (const key of ['password', 'passphrase']) {
    $(key).value = '';
    $(key).placeholder = stored[key] ? 'Saved. Type to replace.' : key === 'password' ? 'Asked when connecting if left blank' : 'Only if the key has one';
  }
  $('savePassword').checked = id === '' || Boolean(stored.password || stored.passphrase);
  $('deleteServer').hidden = id === '';
  $('useServer').hidden = id === '' || !state.folder;
  showAuth();
  showScope();
  showResult('servers', '');
}

function showAuth() {
  const auth = $('auth').value;
  for (const el of document.querySelectorAll('[data-auth]')) el.hidden = !el.dataset.auth.split(' ').includes(auth);
  if (auth === 'sshConfig') post('resolveSsh', { host: $('sshHost').value });
}

function showScope() {
  const [, project] = $('scope').options;
  project.disabled = !state.folder;
  project.textContent = state.folder ? `This project only (${folderName()})` : 'This project only (open a folder first)';
  $('scopeHint').textContent = $('scope').value === 'project'
    ? "Saved in .vscode/easy-remote-files.json. Anyone who gets the project's files sees the host and user name, never the password."
    : 'Saved in your VS Code user settings. Every project can use this server, each with its own folders.';
}

function serverDraft() {
  const value = (id) => $(id).value;
  return {
    server: {
      id: serverId, type: 'sftp', name: value('name'), auth: value('auth'), host: value('host'), port: Number(value('port')),
      username: value('username'), keyPath: value('keyPath'), sshHost: value('sshHost'),
    },
    scope: value('scope'),
    password: value('password') || undefined,
    passphrase: value('passphrase') || undefined,
    savePassword: $('savePassword').checked,
  };
}

// Targets of this project

function renderTargets() {
  const { project } = state;
  const items = (project?.targets ?? []).map(({ name, server }) => listItem({
    label: name,
    note: [name === project.defaultTarget ? 'default' : '', state.servers.some((s) => s.id === server) ? '' : 'server not found'].filter(Boolean).join(', '),
    current: name === targetName,
    open: () => openTarget(name),
  }));
  if (targetName === '') items.push(listItem({ label: 'New target', current: true }));
  $('targets').replaceChildren(...items);
  $('folder').hidden = state.folders.length < 2;
  $('folder').replaceChildren(...state.folders.map((f) => new Option(f.name, f.uri, false, f.uri === state.folder)));
  $('addTarget').disabled = !project;
}

function openTarget(name, preselect) {
  const { project } = state;
  targetName = name;
  dirty.project = false;
  renderTargets();
  $('targetForm').hidden = name === undefined;
  $('noTarget').hidden = name !== undefined;
  $('noTarget').textContent = project
    ? 'Add a target to choose the server and folder this project goes to.'
    : 'Open a folder to choose where it is uploaded.';
  if (name === undefined) return;

  const target = project.targets.find((t) => t.name === name) ?? { name: '', server: preselect ?? '', localRoot: '', remoteRoot: '', mappings: [] };
  renderServerChoice(target.server);
  for (const [id, value] of [['targetName', target.name], ['localRoot', target.localRoot], ['remoteRoot', target.remoteRoot]]) $(id).value = value;
  $('rows').replaceChildren();
  for (const m of target.mappings.length ? target.mappings : [{ local: '/', remote: '/' }]) addRow(m);
  $('exclude').value = project.exclude.join('\n');
  $('isDefault').checked = name ? project.defaultTarget === name : !project.defaultTarget;
  $('deleteTarget').hidden = name === '';
  showLocalRoot();
  showResult('project', '');
}

function renderServerChoice(wanted) {
  const selected = wanted || (state.servers[0]?.id ?? '');
  const select = $('targetServer');
  const known = state.servers.some((s) => s.id === selected);
  select.replaceChildren(
    ...(known ? [] : [new Option(selected ? 'Server not found. Choose another.' : 'Add a server first', selected)]),
    ...state.servers.map((s) => new Option(s.scope === 'project' ? `${s.name} (this project only)` : s.name, s.id)),
  );
  select.value = selected;
  showTargetName();
}

/** A target without a name of its own is called after its server. */
function showTargetName() {
  $('targetName').placeholder = state.servers.find((s) => s.id === $('targetServer').value)?.name ?? '';
}

let rowCount = 0;
function addRow({ local, remote }) {
  const row = document.createElement('tr');
  const input = (name, value, label) => {
    const el = document.createElement('input');
    Object.assign(el, { value, name, id: `${name}-${rowCount}` });
    el.setAttribute('aria-label', label);
    return el;
  };
  const localInput = input('local', local, 'Local path');
  const cell = (...children) => {
    const td = document.createElement('td');
    td.append(...children);
    return td;
  };
  const button = (text, onclick) => Object.assign(document.createElement('button'), { type: 'button', className: 'secondary', textContent: text, onclick });
  const localBox = Object.assign(document.createElement('div'), { className: 'row' });
  localBox.append(localInput, button('…', () => post('browseLocal', { field: localInput.id, base: $('localRoot').value })));
  localBox.lastChild.setAttribute('aria-label', 'Browse for the local folder');
  const remove = button('Remove', () => {
    row.remove();
    dirty.project = true;
  });
  row.append(cell(localBox), cell(input('remote', remote, 'Server path')), cell(remove));
  $('rows').append(row);
  rowCount++;
}

function showLocalRoot() {
  const relative = $('localRoot').value.replace(/^[\\/]+/, '');
  $('localRootFull').textContent = state.folderPath ? [state.folderPath, relative].filter(Boolean).join('/') : '';
}

function target() {
  const value = (id) => $(id).value.trim();
  return {
    name: value('targetName') || $('targetName').placeholder,
    server: $('targetServer').value,
    localRoot: value('localRoot'),
    remoteRoot: value('remoteRoot'),
    mappings: [...$('rows').children]
      .map((row) => ({ local: row.querySelector('[name=local]').value.trim() || '/', remote: row.querySelector('[name=remote]').value.trim() || '/' })),
  };
}

function targetDraft() {
  return {
    previousName: targetName || undefined,
    target: target(),
    isDefault: $('isDefault').checked,
    exclude: $('exclude').value.split('\n').map((s) => s.trim()).filter(Boolean),
  };
}

// Requests and answers. One request runs at a time; its answer goes to the form that sent it.

let busyPage;

function showResult(where, text, kind = '') {
  Object.assign(forms[where].querySelector('output'), { textContent: text, className: kind });
}

const requestButtons = ['testServer', 'testTarget', 'browseRemote', 'detectRemote'].map($).concat([...document.querySelectorAll('[type="submit"]')]);

function request(type, data, text) {
  busyPage = page;
  for (const button of requestButtons) button.disabled = true;
  showResult(page, text);
  post(type, data);
}

function done(text = '', kind = '') {
  for (const button of requestButtons) button.disabled = false;
  showResult(busyPage ?? page, text, kind);
  busyPage = undefined;
}

function applyState(data) {
  const { focus } = data;
  // Opened without a page: start with the project once there is a server to choose.
  if (!state && data.project && data.servers.length) focus.page ??= 'project';
  state = data;
  done();
  $('sshHosts').replaceChildren(...data.sshHosts.map((h) => new Option(h, h)));

  // Unsaved edits stay, unless this message opens something else in that form.
  if (focus.page === 'servers' || !dirty.servers) {
    newScope = focus.scope ?? 'shared';
    const ids = data.servers.map((s) => s.id);
    openServer([focus.serverId, serverId, ids[0]].find((id) => id === '' || ids.includes(id)));
  } else {
    renderServers();
  }
  if (focus.page === 'project' || !dirty.project) {
    const names = data.project?.targets.map((t) => t.name) ?? [];
    const wanted = [focus.targetName, targetName, names[0]].find((name) => (name === '' && data.project) || names.includes(name));
    openTarget(wanted, focus.targetServer);
  } else {
    renderTargets();
    renderServerChoice($('targetServer').value);
  }
  if (focus.page) showPage(focus.page);
  if (focus.rename) $(page === 'servers' ? 'name' : 'targetName').select();
  if (focus.test) $('testServer').click();
}

for (const [name, form] of Object.entries(forms)) form.addEventListener('input', () => (dirty[name] = true));
for (const tab of document.querySelectorAll('[role="tab"]')) tab.onclick = () => showPage(tab.dataset.page);

$('addServer').onclick = () => { newScope = 'shared'; openServer(''); $('name').focus(); };
$('serverForm').onsubmit = (e) => { e.preventDefault(); request('saveServer', { draft: serverDraft() }, 'Saving…'); };
$('testServer').onclick = () => request('testServer', { draft: serverDraft() }, 'Connecting…');
$('useServer').onclick = () => { openTarget('', serverId); showPage('project'); $('remoteRoot').focus(); };
$('deleteServer').onclick = () => post('deleteServer', { id: serverId });
$('scope').onchange = showScope;
$('auth').onchange = showAuth;
$('sshHost').oninput = showAuth;
$('browseKey').onclick = () => post('browseKey');

$('folder').onchange = () => post('folder', { folder: $('folder').value });
$('addTarget').onclick = () => { openTarget(''); $('targetServer').focus(); };
$('targetForm').onsubmit = (e) => { e.preventDefault(); request('saveTarget', { draft: targetDraft() }, 'Saving…'); };
$('testTarget').onclick = () => request('testTarget', { target: target() }, 'Connecting…');
$('browseRemote').onclick = () => request('browseRemote', { target: target() }, 'Connecting…');
$('detectRemote').onclick = () => request('detectRemote', { target: target() }, 'Connecting…');
$('deleteTarget').onclick = () => post('deleteTarget', { name: targetName });
$('manageServers').onclick = () => showPage('servers');
$('targetServer').onchange = showTargetName;
$('localRoot').oninput = showLocalRoot;
$('browseLocalRoot').onclick = () => post('browseLocal', { field: 'localRoot', base: '' });
$('addRow').onclick = () => { addRow({ local: '', remote: '' }); $('rows').lastChild.querySelector('input').focus(); };

window.addEventListener('message', ({ data }) => {
  switch (data.type) {
    case 'state':
      applyState(data);
      break;
    case 'result':
      done(data.text, data.ok ? (data.warn ? 'warn' : 'ok') : 'error');
      break;
    case 'remoteRoot':
      done();
      $('remoteRoot').value = data.path;
      dirty.project = true;
      break;
    case 'keyPath':
      $('keyPath').value = data.path;
      dirty.servers = true;
      break;
    case 'localPath':
      if (!$(data.field)) break;
      $(data.field).value = data.field === 'localRoot' ? data.path : `/${data.path}`;
      dirty.project = true;
      showLocalRoot();
      break;
    case 'sshPreview':
      if (data.host === $('sshHost').value) $('sshPreview').textContent = data.text ? `→ ${data.text}` : `Hosts are read from ${state.sshConfigPath}`;
      break;
  }
});

showPage('servers');
post('ready');
