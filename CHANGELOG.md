# Changelog

## 0.19.2

- The files on your servers open in a tab of their own in the editor area, with size and date columns. Right-click a target or server in the sidebar and choose **Browse Files of Target…** or **Browse Files of Server…**. The one you chose is at the top, open at its root folder.
- Every file opened from there gets its own tab instead of replacing the one before.
- Closing the tab disconnects from the servers.

## 0.18.1

- Donation link in the README.

## 0.18.0

- **Files** tab in the sidebar: browse the server of a target, or any server, over SFTP, FTPS and FTP.
- Open a file on the server and save it there. You are warned if it changed on the server in the meantime.
- Create, rename and delete files and folders on the server, upload files into a folder, download to the project or anywhere else, and compare with the file in the project.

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
