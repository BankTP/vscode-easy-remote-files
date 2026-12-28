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
/** What the open target uploads on save. */
let onSave;
/** Set once it was edited in the form; until then changes made from the menus are shown. */
let onSaveEdited = false;

const folderName = () => state.folders.find((f) => f.uri === state.folder)?.name ?? '';

function showPage(name) {
  page = name;
  for (const id of ['servers', 'project']) $(`page-${id}`).hidden = id !== name;
  showTitle();
}

/** Says what is open. Items are chosen and added in the sidebar. */
function showTitle() {
  if (!state) return;
  const folder = state.folders.length > 1 ? folderName() : '';
  let title;
  let kind;
  if (page === 'servers') {
    const server = state.servers.find((s) => s.id === serverId);
    title = server?.name ?? (serverId === '' ? 'New server' : 'Servers');
    kind = server ? ['Server', server.scope === 'project' ? `only in ${folderName()}` : 'all projects'] : [];
  } else {
    title = targetName || (targetName === '' ? 'New target' : 'Targets');
    kind = [targetName ? 'Target' : '', targetName && targetName === state.project?.defaultTarget ? 'default' : '', folder];
  }
  $('title').textContent = title;
  $('kind').textContent = kind.filter(Boolean).join(' · ');
}

// Servers

const blankServer = () => ({ id: '', name: '', scope: newScope, type: 'sftp', auth: 'password', host: '', port: 22, username: '', keyPath: '', sshHost: '' });

function openServer(id) {
  serverId = id;
  dirty.servers = false;
  showTitle();
  $('serverForm').hidden = id === undefined;
  $('noServer').hidden = id !== undefined;
  if (id === undefined) return;

  const server = { ...blankServer(), ...state.servers.find((s) => s.id === id) };
  for (const key of ['name', 'scope', 'type', 'auth', 'host', 'port', 'username', 'keyPath', 'sshHost']) $(key).value = server[key];
  const stored = state.stored[id] ?? {};
  for (const key of ['password', 'passphrase']) {
    $(key).value = '';
    $(key).placeholder = stored[key] ? 'Saved. Type to replace.' : key === 'password' ? 'Asked when connecting if left blank' : 'Only if the key has one';
  }
  $('savePassword').checked = id === '' || Boolean(stored.password || stored.passphrase);
  $('deleteServer').hidden = id === '';
  $('useServer').hidden = id === '' || !state.folder;
  shownType = server.type;
  showAuth();
  showScope();
  showResult('servers', '');
}

const DEFAULT_PORTS = { sftp: 22, ftp: 21, ftps: 21, 'ftps-implicit': 990 };
/** Type before a change, to tell whether the port was the usual one. */
let shownType = 'sftp';

function changeType() {
  const type = $('type').value;
  if (!$('port').value || Number($('port').value) === DEFAULT_PORTS[shownType]) $('port').value = DEFAULT_PORTS[type];
  shownType = type;
  showAuth();
}

/** FTP knows only passwords. */
const authOf = () => ($('type').value === 'sftp' ? $('auth').value : 'password');

function showAuth() {
  const auth = authOf();
  for (const el of document.querySelectorAll('[data-type]')) el.hidden = el.dataset.type !== $('type').value;
  $('typeHint').hidden = $('type').value !== 'ftp';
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
      id: serverId, type: value('type'), name: value('name'), auth: authOf(), host: value('host'), port: Number(value('port')),
      username: value('username'), keyPath: value('keyPath'), sshHost: value('sshHost'),
    },
    scope: value('scope'),
    password: value('password') || undefined,
    passphrase: value('passphrase') || undefined,
    savePassword: $('savePassword').checked,
  };
}

// Targets of this project

function openTarget(name, preselect) {
  const { project } = state;
  targetName = name;
  dirty.project = false;
  showTitle();
  $('targetForm').hidden = name === undefined;
  $('noTarget').hidden = name !== undefined;
  $('addTarget').hidden = !project;
  $('noTarget').firstChild.textContent = project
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
  onSaveEdited = false;
  loadOnSave();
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
  const server = state.servers.find((s) => s.id === $('targetServer').value);
  $('targetName').placeholder = server?.name ?? '';
  $('editServer').textContent = server ? 'Edit Server…' : 'Add Server…';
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

function loadOnSave() {
  onSave = structuredClone(state.onSave[targetName] ?? { mode: 'off', on: [], off: [] });
  showOnSave();
}

function editOnSave(change) {
  onSave = { ...onSave, ...change };
  onSaveEdited = true;
  dirty.project = true;
  showOnSave();
}

function showOnSave() {
  const { mode, on, off } = onSave;
  for (const radio of document.querySelectorAll('[name="onSaveMode"]')) radio.checked = radio.value === mode;
  $('onSaveList').hidden = mode === 'off';
  $('onSaveAdd').hidden = mode !== 'selected';
  const line = (list, path) => {
    const remove = Object.assign(document.createElement('button'), { type: 'button', className: 'secondary', textContent: 'Remove' });
    const label = path || 'The whole project';
    remove.setAttribute('aria-label', `Remove ${label}`);
    remove.onclick = () => editOnSave({ [list]: onSave[list].filter((p) => p !== path) });
    const text = Object.assign(document.createElement('span'), { textContent: label, title: label });
    if (list === 'off') text.append(Object.assign(document.createElement('small'), { textContent: 'turned off' }));
    const row = Object.assign(document.createElement('div'), { className: 'path' });
    row.append(text, remove);
    return row;
  };
  // With all files on, only the exceptions matter.
  const rows = [...(mode === 'selected' ? on : []).map((p) => line('on', p)), ...off.map((p) => line('off', p))];
  if (mode === 'selected' && !rows.length) {
    rows.push(Object.assign(document.createElement('p'), { className: 'hint', textContent: 'Nothing selected yet. Add files here, or right-click them in the file list and choose Turn On Upload on Save.' }));
  }
  $('onSavePaths').replaceChildren(...rows);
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
    onSave: onSaveEdited ? onSave : undefined,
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
  if (!state) focus.page ??= data.project && data.servers.length ? 'project' : 'servers';
  const before = state;
  state = data;
  done();
  $('sshHosts').replaceChildren(...data.sshHosts.map((h) => new Option(h, h)));

  // Unsaved edits stay, unless this message opens something else in that form.
  const ids = data.servers.map((s) => s.id);
  const names = data.project?.targets.map((t) => t.name) ?? [];
  const sameFolder = data.folder === before?.folder;
  const gone = page === 'servers' ? serverId && !ids.includes(serverId) : targetName && !names.includes(targetName);
  if (before && !focus.page && gone) return post('close');

  const wantedServer = focus.page === 'servers' ? focus.serverId ?? ids[0] : serverId;
  const newScopeWanted = focus.scope ?? 'shared';
  if (!dirty.servers || focus.saved || wantedServer !== serverId || (serverId === '' && focus.page === 'servers' && newScopeWanted !== newScope)) {
    if (focus.page === 'servers') newScope = newScopeWanted;
    openServer(wantedServer === '' || ids.includes(wantedServer) ? wantedServer : undefined);
  }
  const first = names.includes(data.project?.defaultTarget) ? data.project.defaultTarget : names[0];
  const wantedTarget = focus.page === 'project' ? focus.targetName ?? first : targetName;
  if (!dirty.project || focus.saved || wantedTarget !== targetName || !sameFolder || focus.targetServer) {
    openTarget((wantedTarget === '' && data.project) || names.includes(wantedTarget) ? wantedTarget : undefined, focus.targetServer);
  } else {
    renderServerChoice($('targetServer').value);
    if (!onSaveEdited) loadOnSave();
  }
  showPage(focus.page ?? page);
  if (focus.rename) $(page === 'servers' ? 'name' : 'targetName').select();
  if (focus.test) $('testServer').click();
}

for (const [name, form] of Object.entries(forms)) form.addEventListener('input', () => (dirty[name] = true));

$('addServer').onclick = () => { newScope = 'shared'; openServer(''); $('name').focus(); };
$('serverForm').onsubmit = (e) => { e.preventDefault(); request('saveServer', { draft: serverDraft() }, 'Saving…'); };
$('testServer').onclick = () => request('testServer', { draft: serverDraft() }, 'Connecting…');
$('useServer').onclick = () => { openTarget('', serverId); showPage('project'); $('remoteRoot').focus(); };
$('deleteServer').onclick = () => post('deleteServer', { id: serverId });
$('scope').onchange = showScope;
$('type').onchange = changeType;
$('auth').onchange = showAuth;
$('sshHost').oninput = showAuth;
$('browseKey').onclick = () => post('browseKey');

$('addTarget').onclick = () => { openTarget(''); $('targetServer').focus(); };
$('targetForm').onsubmit = (e) => { e.preventDefault(); request('saveTarget', { draft: targetDraft() }, 'Saving…'); };
$('testTarget').onclick = () => request('testTarget', { target: target() }, 'Connecting…');
$('browseRemote').onclick = () => request('browseRemote', { target: target() }, 'Connecting…');
$('detectRemote').onclick = () => request('detectRemote', { target: target() }, 'Connecting…');
$('deleteTarget').onclick = () => post('deleteTarget', { name: targetName });
$('editServer').onclick = () => {
  const id = $('targetServer').value;
  openServer(state.servers.some((s) => s.id === id) ? id : '');
  showPage('servers');
};
$('targetServer').onchange = showTargetName;
$('localRoot').oninput = showLocalRoot;
$('browseLocalRoot').onclick = () => post('browseLocal', { field: 'localRoot', base: '' });
for (const radio of document.querySelectorAll('[name="onSaveMode"]')) radio.onchange = () => editOnSave({ mode: radio.value });
$('addOnSaveFiles').onclick = () => post('browseOnSave', { kind: 'files' });
$('addOnSaveFolder').onclick = () => post('browseOnSave', { kind: 'folder' });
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
    case 'onSavePaths':
      editOnSave({ on: [...new Set([...onSave.on, ...data.paths])], off: onSave.off.filter((p) => !data.paths.includes(p)) });
      break;
    case 'sshPreview':
      if (data.host === $('sshHost').value) $('sshPreview').textContent = data.text ? `→ ${data.text}` : `Hosts are read from ${state.sshConfigPath}`;
      break;
  }
});

showPage('servers');
post('ready');
