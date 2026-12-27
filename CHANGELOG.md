# Changelog

## 0.17.0

- FTP and FTPS, with explicit or implicit TLS. Choose the **Type** in the settings of a server.

## 0.13.0

- Upload and download uncommitted files from the context menu of the Source Control view: a file, several files, a folder, or a whole group such as **Changes**.
- Files that were deleted locally are skipped in an upload instead of being reported as failed.

## 0.12.6

First release on the Visual Studio Marketplace.

- Upload and download files and folders over SFTP from the context menu.
- Servers are set up once and can be shared by all projects or kept in one project.
- Each project can have several targets, each with its own roots and folder mappings.
- Sign in with a password, a key file or your SSH config, including `ProxyJump` and ssh-agent.
- Optional upload on save for selected files, folders or everything that is mapped.
- Sidebar with targets, servers and the transfer history.
