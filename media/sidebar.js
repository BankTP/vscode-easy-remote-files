const vscode = acquireVsCodeApi();
// Also draws the Server Files tab in the editor area, which has a single list and no buttons.
const content = document.getElementById('content');
const tabButtons = [...document.querySelectorAll('[role="tab"]')];

let tabs;
/** `toggled` holds the rows the user opened or closed, by key. */
const view = { tab: 'targets', toggled: {}, ...vscode.getState() };
if (content.dataset.tab) view.tab = content.dataset.tab;
else if (!tabButtons.some((b) => b.dataset.tab === view.tab)) view.tab = 'targets';

const element = (tag, properties, ...children) => {
  const el = Object.assign(document.createElement(tag), properties);
  el.append(...children);
  return el;
};
const icon = (name, tone = '') => element('i', { className: `codicon codicon-${name} ${tone}` });
const run = (command, item) => vscode.postMessage({ type: 'run', command, item });

function selectTab(name) {
  view.tab = name;
  vscode.setState(view);
  for (const button of tabButtons) {
    const selected = button.dataset.tab === name;
    button.setAttribute('aria-selected', String(selected));
    button.tabIndex = selected ? 0 : -1;
  }
  vscode.postMessage({ type: 'tab', tab: name });
  render();
}

function render() {
  if (!tabs) return;
  const focused = document.activeElement?.dataset.key;
  const { rows, empty, tree } = tabs[view.tab];
  content.replaceChildren(...(rows.length ? rows.flatMap((row) => renderRow(row, tree ? 0 : undefined)) : [renderEmpty(empty)]));
  if (focused) content.querySelector(`[data-key="${CSS.escape(focused)}"]`)?.focus();
}

function renderEmpty({ text, action }) {
  const box = element('div', { className: 'empty' }, element('p', { textContent: text }));
  if (action) box.append(element('button', { type: 'button', textContent: action.title, onclick: () => run(action.command) }));
  return box;
}

/** `depth` is set in trees. Elsewhere the style sheet indents the only level there is. */
function renderRow(row, depth) {
  const remote = row.expanded !== undefined;
  const open = remote ? row.expanded : row.children && (view.toggled[row.key] ?? row.open);
  const main = element('button', { type: 'button', className: 'main', title: row.tooltip ?? row.label });
  main.dataset.key = row.key;
  if (depth !== undefined) main.style.paddingLeft = `${8 + 12 * depth + (remote ? 0 : 22)}px`;
  if (remote) {
    main.append(icon(open ? 'chevron-down' : 'chevron-right'));
    main.setAttribute('aria-expanded', String(open));
    main.onclick = () => run(row.click, row.item);
  } else if (row.children) {
    main.append(icon(open ? 'chevron-down' : 'chevron-right'));
    main.setAttribute('aria-expanded', String(Boolean(open)));
    main.onclick = () => {
      view.toggled[row.key] = !open;
      vscode.setState(view);
      render();
    };
  } else if (row.click) {
    main.onclick = () => run(row.click, row.argument ?? row.item);
  } else if (row.file) {
    main.onclick = () => vscode.postMessage({ type: 'open', file: row.file });
  }
  if (row.icon) main.append(icon(row.icon, row.tone));
  main.append(element('span', { className: 'label', textContent: row.label }), element('span', { className: 'note', textContent: row.note ?? '' }));

  if (row.details && content.dataset.tab) main.append(...row.details.map((text) => element('span', { className: 'detail', textContent: text })));

  const line = element('div', { className: 'row' }, main);
  if (row.actions?.length) {
    line.append(element('div', { className: 'actions' }, ...row.actions.map(({ command, title, icon: name }) => {
      const button = element('button', { type: 'button', title, onclick: () => run(command, row.item) }, icon(name));
      button.setAttribute('aria-label', `${title} ${row.label}`);
      return button;
    })));
  }
  // VS Code reads this to build the right-click menu and passes it to the chosen command.
  line.dataset.vscodeContext = JSON.stringify({ ...row.item, preventDefaultContextMenuItems: true });
  if (!open || !row.children) return [line];
  return [line, element('div', { className: 'children' }, ...row.children.flatMap((child) => renderRow(child, depth === undefined ? undefined : depth + 1)))];
}

for (const button of tabButtons) button.onclick = () => selectTab(button.dataset.tab);
document.getElementById('files')?.addEventListener('click', () => run('showFiles'));
document.querySelector('[role="tablist"]')?.addEventListener('keydown', ({ key }) => {
  const step = { ArrowRight: 1, ArrowLeft: -1 }[key];
  if (!step) return;
  const next = tabButtons.at((tabButtons.findIndex((b) => b.dataset.tab === view.tab) + step) % tabButtons.length);
  selectTab(next.dataset.tab);
  next.focus();
});

window.addEventListener('message', ({ data }) => {
  if (data.type !== 'tabs') return;
  tabs = data.tabs;
  render();
  if (data.show) content.querySelector(`[data-key="${CSS.escape(data.show)}"]`)?.scrollIntoView({ block: 'nearest' });
});

document.body.dataset.vscodeContext = JSON.stringify({ webviewSection: 'none', preventDefaultContextMenuItems: true });
selectTab(view.tab);
vscode.postMessage({ type: 'ready' });
