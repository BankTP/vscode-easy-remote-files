import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';

/** A webview page that loads only the extension's own files. */
export function page(webview: vscode.Webview, extension: vscode.Uri, assets: { styles: string[]; script: string }, body: string): string {
  const nonce = randomBytes(16).toString('hex');
  const url = (file: string) => webview.asWebviewUri(vscode.Uri.joinPath(extension, file)).toString();
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; font-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
${assets.styles.map((file) => `<link rel="stylesheet" href="${url(file)}">`).join('\n')}
</head>
<body>
${body}
<script nonce="${nonce}" src="${url(assets.script)}"></script>
</body>
</html>`;
}
