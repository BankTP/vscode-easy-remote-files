# Easy Remote Files

[![Buy me a coffee: banktpinthu](https://img.shields.io/badge/%E2%98%95%20Buy%20me%20a%20coffee-banktpinthu-FFDD00)](https://buymeacoffee.com/banktpinthu)

Upload and download files over SFTP, FTPS and FTP from VS Code. [อ่านภาษาไทย](#ภาษาไทย)

![Settings of a target in Easy Remote Files](docs/target.png)

- Set up a server once and use it in every project, with a password, a key file or your SSH config.
- Connect over SFTP, FTPS (explicit or implicit TLS) or plain FTP.
- Map project folders to server folders, with several targets per project.
- Upload and download from the context menu, with a result for every file.
- Upload on save for single files, folders or the whole project.
- Browse the server, and open, edit, rename and delete files on it.

Not included yet: folder comparison or sync.

## Install

Open **Extensions** in VS Code, search for **Easy Remote Files** and select **Install**. If you have a `.vsix` file, use **Extensions → … → Install from VSIX…** instead.

Requires VS Code 1.100 or later and a trusted workspace.

## Concepts

- A **server** is a connection: address, user, and password or key. Set it up once and use it in any project.
- A **target** is where a project goes: a server plus the roots and folder mappings of that project.

Several projects can share one server, and one project can have several targets, such as staging and production.

## Get started

Select the Easy Remote Files icon in the Activity Bar.

1. In **Servers**, select `+`, choose the type and how to sign in, select **Test Connection**, then **Save**.
   - **Password**: user name and password. Leave the password empty to be asked on every connection.
   - **Key file**: an OpenSSH or PuTTY (`.ppk`) private key, with or without a passphrase.
   - **SSH config**: pick a Host from `~/.ssh/config`. Supports `HostName`, `Port`, `User`, `IdentityFile`, `IdentitiesOnly`, `IdentityAgent`, `ProxyJump`, `ProxyCommand`, `HostKeyAlias`, `Include` and ssh-agent.

   Key file and SSH config are for SFTP. FTP and FTPS sign in with a password.
2. Select **Use in This Project…**, set the **Project root** (local) and **Server root** (remote), map the folders, then **Save**.

For the next project on the same server, only step 2 is needed.

Example with the server root `/var/www/app`:

| Local path | Server path | Result |
| --- | --- | --- |
| `/` | `/` | `src/a.php` → `/var/www/app/src/a.php` |
| `/public` | `/html` | `public/index.html` → `/var/www/app/html/index.html` |

When several mappings match a file, the most specific one is used.

## FTP and FTPS

Choose the **Type** of a server:

- **FTPS (FTP over TLS)**: encrypted, usually on port 21. Use this one if your host offers FTP.
- **FTPS, implicit TLS**: for older servers, usually on port 990.
- **FTP**: not encrypted. Others on the network can read your password and files, so use it only if the server supports nothing else.

Transfers use passive mode; active mode is not supported. Up to 3 connections are opened at once, or fewer if the server allows fewer.

If the system does not trust the certificate of an FTPS server, you are shown its fingerprint to confirm, and you are warned if the certificate changes.

## Upload and download

Right-click a file or folder in the Explorer, in the editor or on an editor tab, and choose **Easy Remote Files**.

- **Upload to Default Target / Download from Default Target** use the project's default target. If there are several and none is the default, you are asked.
- **Upload to… / Download from…** always ask for the target.

In the **Source Control** view, right-click a changed file, a folder or a group such as **Changes** for the same upload and download commands. The file on disk is uploaded, also for staged changes. Files that were deleted locally are skipped.

You can select several files. The result of each one (`OK`, or `FAILED` with the reason) is in the **Easy Remote Files** output channel, and a notification sums up the transfer.

Good to know:

- Uploads save unsaved changes first and **replace files on the server without asking**.
- Downloads ask before replacing local files, and skip files with unsaved changes.
- Transfers never delete files, neither on the server nor locally. Only **Delete…** in the **Server Files** tab does.
- Files in the **Exclude** list are skipped. By default these are `.git`, `.vscode` and `node_modules`.

## Upload on save

This is off by default. There are two ways to turn it on:

- Right-click a file or folder and choose **Easy Remote Files → Turn On Upload on Save**, or select the cloud button at the top right of an open file. This applies to the default target.
- In the settings of a target, under **Upload on save**, choose **Off**, **Selected files** or **All mapped files**.

Files that will be uploaded are marked with `↑` in the Explorer and on their tab. The colour of the cloud button shows the last result:

- **Grey**: not uploaded on save.
- **Blue**: will be uploaded on save.
- **Green** (check mark): the last save was uploaded.
- **Red** (`!`): the upload failed. Select it to see why and to retry.

Good to know:

- Only files saved in VS Code are uploaded, including by Auto Save. Files changed by `git pull` or a build are not.
- Files on the server are replaced without asking. Deleting or renaming a local file does not change the server.
- You can turn it off for single files inside a folder that is on.
- Your choice stays on this computer and is not written to the project, so teammates don't start uploading too.

## Files on the server

Right-click a target or server in the sidebar and choose **Browse Files of Target…** or **Browse Files of Server…** to open the **Server Files** tab in the editor area. The one you chose is at the top. Below it are the other targets of the project, which open at their server root, and all servers, which open at `/`.

- Click a folder to open it, and a file to edit it in a tab of its own. **Saving writes to the server directly**, also with Auto Save. The tab of such a file is marked with `R`.
- If the file changed on the server since you opened it, you are asked before it is replaced. This needs a server that reports modification times.
- Right-click for **New File…**, **New Folder…**, **Upload Files Here…**, **Download to Project**, **Download to…**, **Compare with Project File**, **Copy Path**, **Rename…** and **Delete…**.
- **Download to Project** and **Compare with Project File** are available under a target, for files that belong to a mapped folder.
- Deleting asks first and cannot be undone. Links are deleted without what they lead to.
- The list is read when you open a folder. Select **Refresh** to see later changes.
- Closing the **Server Files** tab disconnects from the servers. If you save a server file that is still open, the extension connects again just for that.

## Sidebar and status bar

- **Target**: the targets of the open project. Click to edit; right-click to set the default, duplicate or delete.
- **Servers**: grouped into **All Projects** and **Only in This Project**. Click to edit; right-click to use in the project, test, duplicate or delete.
- **Transfers**: uploads and downloads of this window, with the result of each file.

The status bar shows the default target, such as `◎ Staging`. Click it to switch.

## Where data is stored

| Data | Location |
| --- | --- |
| Servers for all projects | `easyRemoteFiles.servers` in your User Settings |
| Servers for one project | `.vscode/easy-remote-files.json` in the project |
| Targets and the exclude list | `.vscode/easy-remote-files.json` in the project |
| Files chosen for upload on save | VS Code's workspace storage on this computer |
| Passwords and passphrases | VS Code's Secret Storage, never a settings file |

If you commit `.vscode/easy-remote-files.json`, others can see the address and user name of project servers, but not the passwords.

On the first connection to a server you are shown its fingerprint to confirm, and you are warned if its host key changes.

## Settings

- `easyRemoteFiles.sshConfigPath`: location of the SSH config
- `easyRemoteFiles.showLog`: when to open the log (`always`, `onError`, `never`)
- `easyRemoteFiles.confirmOverwrite`: ask before a download replaces local files

## Development

Needs Git and Node.js 22.18 or later.

```
git clone https://github.com/BankTP/vscode-easy-remote-files.git
cd vscode-easy-remote-files
npm ci --ignore-scripts && node node_modules/esbuild/install.js
npm run check     # type check
npm test          # tests against a real server need /usr/sbin/sshd and /usr/sbin/vsftpd and are skipped without them
npm run build     # creates dist/
npm run package   # type check, build and create the .vsix
```

| Location | Purpose |
| --- | --- |
| `src/extension.ts` | Entry point and all commands |
| `src/config.ts`, `src/targets.ts`, `src/mapping.ts` | Servers, targets and folder mappings |
| `src/connection.ts`, `src/sshConfig.ts`, `src/hostKeys.ts` | SSH connection, SSH config and host key checks |
| `src/ftp.ts`, `src/certificates.ts` | FTP and FTPS connections and certificate checks |
| `src/transfer.ts`, `src/remoteFs.ts` | Uploads and downloads |
| `src/onSave.ts`, `src/selection.ts` | Upload on save |
| `src/explorer.ts`, `src/explorerPanel.ts`, `src/remoteFiles.ts` | Server Files tab, and changes to files on the server |
| `src/remoteDocs.ts`, `src/sessions.ts` | Files on the server in the editor, and the connections for them |
| `src/panel.ts`, `src/sidebar.ts`, `media/` | Settings page and sidebar |
| `test/` | Tests |

## License

[MIT](LICENSE)

---

## ภาษาไทย

อัปโหลดและดาวน์โหลดไฟล์ผ่าน SFTP, FTPS และ FTP จาก VS Code

- ตั้งค่า server ครั้งเดียวแล้วใช้ได้ทุกโปรเจกต์ ด้วยรหัสผ่าน ไฟล์ key หรือ SSH config ของเครื่อง
- เชื่อมต่อได้ทั้ง SFTP, FTPS (explicit หรือ implicit TLS) และ FTP ธรรมดา
- จับคู่โฟลเดอร์ในโปรเจกต์กับโฟลเดอร์บน server และมีหลายปลายทางต่อโปรเจกต์ได้
- อัปโหลดและดาวน์โหลดจากเมนูคลิกขวา พร้อม log ผลของแต่ละไฟล์
- อัปโหลดอัตโนมัติเมื่อบันทึก เลือกได้เป็นรายไฟล์ รายโฟลเดอร์ หรือทั้งโปรเจกต์
- ดูไฟล์บน server พร้อมเปิด แก้ไข เปลี่ยนชื่อ และลบได้

ยังไม่มี: การเปรียบเทียบหรือ sync โฟลเดอร์

### ติดตั้ง

ต้องใช้ VS Code 1.100 ขึ้นไป และโฟลเดอร์ที่เปิดต้องเป็น trusted workspace

เปิด **Extensions** ใน VS Code ค้นหา **Easy Remote Files** แล้วกด **Install** ถ้ามีไฟล์ `.vsix` ให้เลือก **Extensions → … → Install from VSIX…**

### แนวคิด

- **Server** คือข้อมูลการเชื่อมต่อ (ที่อยู่ ผู้ใช้ รหัสผ่านหรือ key) ตั้งครั้งเดียวแล้วใช้ได้ทุกโปรเจกต์
- **Target** คือปลายทางของโปรเจกต์: เลือก server แล้วตั้ง root กับ mapping ของโปรเจกต์นั้นเอง

หลายโปรเจกต์จึงใช้ server เดียวกันได้ และโปรเจกต์เดียวมีหลาย target ได้ เช่น staging กับ production หรือสองโฟลเดอร์บน server เดียว

### เริ่มใช้งาน

กด icon ของ Easy Remote Files ใน Activity Bar

1. ที่ **Servers** กด `+` เลือกชนิดของ server และวิธียืนยันตัวตน กด **Test Connection** แล้วกด **Save**
   - **Password**: ชื่อผู้ใช้และรหัสผ่าน ถ้าเว้นรหัสผ่านไว้ จะถามทุกครั้งที่เชื่อมต่อ
   - **Key file**: ไฟล์ private key แบบ OpenSSH หรือ PuTTY (`.ppk`) มี passphrase ได้
   - **SSH config**: เลือก Host จาก `~/.ssh/config` รองรับ `HostName`, `Port`, `User`, `IdentityFile`, `IdentitiesOnly`, `IdentityAgent`, `ProxyJump`, `ProxyCommand`, `HostKeyAlias`, `Include` และ ssh-agent

   Key file และ SSH config ใช้ได้กับ SFTP เท่านั้น ส่วน FTP และ FTPS ใช้รหัสผ่าน
2. กด **Use in This Project…** ตั้ง **Project root** (ฝั่งเครื่อง) กับ **Server root** (ฝั่ง server) จับคู่โฟลเดอร์ แล้วกด **Save**

โปรเจกต์ถัดไปที่ใช้ server เดิม ทำแค่ข้อ 2

ตัวอย่าง เมื่อ Server root คือ `/var/www/app`

| Local path | Server path | ผลลัพธ์ |
| --- | --- | --- |
| `/` | `/` | `src/a.php` → `/var/www/app/src/a.php` |
| `/public` | `/html` | `public/index.html` → `/var/www/app/html/index.html` |

ถ้าไฟล์ตรงกับหลาย mapping จะใช้อันที่เจาะจงที่สุด

### FTP และ FTPS

เลือกที่ช่อง **Type** ของ server

- **FTPS (FTP over TLS)**: เข้ารหัส ปกติใช้ port 21 ถ้าโฮสต์ให้ใช้ FTP ให้เลือกแบบนี้ก่อน
- **FTPS, implicit TLS**: สำหรับ server รุ่นเก่า ปกติใช้ port 990
- **FTP**: ไม่เข้ารหัส คนอื่นในเครือข่ายอ่านรหัสผ่านและไฟล์ได้ ใช้เมื่อ server ไม่รองรับแบบอื่นเท่านั้น

ใช้ passive mode เท่านั้น ไม่รองรับ active mode เปิดพร้อมกันได้ไม่เกิน 3 การเชื่อมต่อ และลดลงเองถ้า server ยอมให้น้อยกว่านั้น

ถ้าเครื่องไม่เชื่อถือใบรับรองของ server แบบ FTPS ปลั๊กอินจะแสดง fingerprint ให้ยืนยัน และจะเตือนถ้าใบรับรองเปลี่ยน

### อัปโหลดและดาวน์โหลด

คลิกขวาที่ไฟล์หรือโฟลเดอร์ใน Explorer ในหน้าแก้ไขไฟล์ หรือที่แท็บของไฟล์ แล้วเลือก **Easy Remote Files**

- **Upload to Default Target / Download from Default Target** ใช้ target หลักของโปรเจกต์ ถ้ายังไม่ได้ตั้งไว้และมีหลายอันจะให้เลือก
- **Upload to… / Download from…** เลือก target เองทุกครั้ง

ในหน้า **Source Control** คลิกขวาที่ไฟล์ที่ยังไม่ commit ที่โฟลเดอร์ หรือที่กลุ่มอย่าง **Changes** ก็อัปโหลดและดาวน์โหลดได้เหมือนกัน ไฟล์ที่ส่งคือไฟล์ปัจจุบันในเครื่อง แม้จะเป็นไฟล์ที่ stage ไว้ ส่วนไฟล์ที่ลบในเครื่องแล้วจะถูกข้าม

เลือกหลายไฟล์พร้อมกันได้ ผลของแต่ละไฟล์แสดงในช่อง Output ชื่อ **Easy Remote Files** (`OK` หรือ `FAILED` พร้อมสาเหตุ) และมีสรุปแจ้งเตือนเมื่อเสร็จ

ข้อควรรู้

- การอัปโหลดบันทึกไฟล์ที่แก้ค้างอยู่ให้ก่อน และเขียนทับไฟล์บน server โดยไม่ถาม
- การดาวน์โหลดถามก่อนเขียนทับไฟล์ในเครื่อง และข้ามไฟล์ที่ยังไม่ได้บันทึก
- การอัปโหลดและดาวน์โหลดไม่ลบไฟล์ ทั้งฝั่ง server และฝั่งเครื่อง การลบมีเฉพาะคำสั่ง **Delete…** ในแท็บ **Server Files**
- ไฟล์ในรายการ **Exclude** จะถูกข้าม ค่าเริ่มต้นมี `.git`, `.vscode` และ `node_modules`

### อัปโหลดเมื่อบันทึก

ปิดอยู่ตั้งแต่แรก เปิดได้สองทาง

- คลิกขวาที่ไฟล์หรือโฟลเดอร์ แล้วเลือก **Easy Remote Files → Turn On Upload on Save** หรือกดปุ่มรูปเมฆมุมขวาบนของไฟล์ที่เปิดอยู่ วิธีนี้เปิดให้ target หลัก
- หน้าตั้งค่าของแต่ละ target ที่หัวข้อ **Upload on save** เลือก **Off**, **Selected files** หรือ **All mapped files** พร้อมดูและแก้รายการที่เลือกไว้

ไฟล์ที่จะถูกอัปโหลดมีเครื่องหมาย `↑` ในรายการไฟล์และบนแท็บ ปุ่มเมฆมีสี และแถบสถานะแสดงรูปเมฆกับ `on save` พร้อมชื่อ target ทุกอันที่ไฟล์นั้นจะไป

สีของปุ่มเมฆบอกผลล่าสุดของไฟล์นั้น

- **เทา** ไม่อัปโหลดเมื่อบันทึก
- **ฟ้า** จะอัปโหลดเมื่อบันทึก
- **เขียว** (เครื่องหมายถูก) บันทึกครั้งล่าสุดอัปโหลดสำเร็จ
- **แดง** (`!`) อัปโหลดไม่สำเร็จ กดเพื่อดูสาเหตุและลองใหม่ ไฟล์ในรายการและบนแท็บจะขึ้น `!` ด้วย จนกว่าจะอัปโหลดสำเร็จ

ข้อควรรู้

- อัปโหลดเฉพาะไฟล์ที่บันทึกใน VS Code รวมถึง Auto Save ไฟล์ที่เปลี่ยนจาก git pull หรือการ build จะไม่ถูกส่ง
- เขียนทับไฟล์บน server โดยไม่ถาม การลบหรือเปลี่ยนชื่อไฟล์ในเครื่องไม่มีผลกับ server
- ปิดเฉพาะบางไฟล์ในโฟลเดอร์ที่เปิดไว้ได้ ด้วย **Turn Off Upload on Save**
- ผลสำเร็จแสดงในแท็บ **Transfers** และแจ้งเตือนเฉพาะเมื่ออัปโหลดไม่สำเร็จ
- สิ่งที่เลือกไว้เก็บในเครื่องนี้เท่านั้น ไม่อยู่ในไฟล์ของโปรเจกต์ คนอื่นในทีมจึงไม่เริ่มอัปโหลดตามไปด้วย

### ไฟล์บน server

คลิกขวาที่ target หรือ server ในแถบด้านข้าง แล้วเลือก **Browse Files of Target…** หรือ **Browse Files of Server…** เพื่อเปิดแท็บ **Server Files** ในพื้นที่แก้ไขไฟล์ อันที่เลือกจะอยู่บนสุดและกางไว้ ถัดลงมาคือ target อื่นของโปรเจกต์ (เริ่มที่ Server root) และ server ทั้งหมด (เริ่มที่ `/`)

- คลิกโฟลเดอร์เพื่อกาง คลิกไฟล์เพื่อแก้ไขในแท็บใหม่ **เมื่อบันทึก ไฟล์จะถูกเขียนลง server ทันที** รวมถึงการบันทึกด้วย Auto Save แท็บของไฟล์แบบนี้มีเครื่องหมาย `R`
- ถ้าไฟล์บน server เปลี่ยนไปหลังจากเปิด จะถามก่อนเขียนทับ (server ต้องบอกเวลาแก้ไขไฟล์ได้)
- คลิกขวาเพื่อสร้างไฟล์หรือโฟลเดอร์ อัปโหลดไฟล์เข้าโฟลเดอร์นั้น ดาวน์โหลด เทียบกับไฟล์ในโปรเจกต์ คัดลอก path เปลี่ยนชื่อ หรือลบ
- **Download to Project** และ **Compare with Project File** ใช้ได้กับไฟล์ใต้ target ที่อยู่ในโฟลเดอร์ที่จับคู่ไว้
- การลบจะถามก่อนและย้อนกลับไม่ได้ ถ้าเป็น link จะลบเฉพาะตัว link
- รายการไฟล์ถูกอ่านตอนกางโฟลเดอร์ กด **Refresh** เพื่อดูการเปลี่ยนแปลงหลังจากนั้น
- เมื่อปิดแท็บ **Server Files** จะตัดการเชื่อมต่อกับ server ถ้าบันทึกไฟล์บน server ที่ยังเปิดอยู่ จะเชื่อมต่อใหม่เฉพาะตอนบันทึก

### แถบด้านข้าง

กด icon โฟลเดอร์ใน Activity Bar มี 3 แท็บ

- **Target**: target ของโปรเจกต์ที่เปิดอยู่ คลิกเพื่อแก้ไข คลิกขวาเพื่อตั้งเป็นค่าหลัก ทำสำเนา (**Duplicate**) หรือลบ
- **Servers**: ตัวจัดการ server แยกเป็นกลุ่ม **All Projects** และ **Only in This Project** คลิกเพื่อแก้ไข คลิกขวาเพื่อนำไปใช้ในโปรเจกต์ ทดสอบการเชื่อมต่อ ทำสำเนาพร้อมรหัสผ่านที่บันทึกไว้ (**Duplicate**) หรือลบ
- **Transfers**: ประวัติการอัปโหลดและดาวน์โหลดของหน้าต่างนี้ กางดูผลและสาเหตุของแต่ละไฟล์ได้ ปุ่มด้านบนใช้เปิด log ฉบับเต็มหรือล้างประวัติ

### แถบสถานะ

ด้านล่างของหน้าต่างแสดงชื่อ target หลักของโปรเจกต์ เช่น `◎ Staging` คลิกเพื่อสลับไปใช้ target อื่น ถ้าเปิดหลายโฟลเดอร์จะเปลี่ยนตามไฟล์ที่กำลังแก้

### ที่เก็บข้อมูล

| ข้อมูล | ที่เก็บ |
| --- | --- |
| server แบบ All projects | `easyRemoteFiles.servers` ใน User Settings ใช้ร่วมกันทุกโปรเจกต์ |
| server แบบ This project only | `.vscode/easy-remote-files.json` ในโปรเจกต์ |
| target (root, mapping) และ exclude | `.vscode/easy-remote-files.json` ในโปรเจกต์ |
| ไฟล์ที่อัปโหลดเมื่อบันทึก | Workspace Storage ของ VS Code ในเครื่องนี้ |
| รหัสผ่านและ passphrase | Secret Storage ของ VS Code ไม่เขียนลงไฟล์ตั้งค่า |

เลือกขอบเขตของ server ได้ที่ช่อง **Available in** และเปลี่ยนภายหลังได้ server แบบ **This project only** จะติดไปกับโปรเจกต์ถ้า commit ไฟล์นี้ลง Git คนที่ได้ไฟล์จะเห็นที่อยู่และชื่อผู้ใช้ แต่ไม่เห็นรหัสผ่าน

การลบ server ไม่ลบ target ที่ใช้อยู่ target นั้นจะขึ้นว่า server not found ให้เลือก server ใหม่

ครั้งแรกที่ต่อกับ server ใหม่ ปลั๊กอินจะแสดง fingerprint ให้ยืนยัน และจะเตือนถ้า host key เปลี่ยน

### การตั้งค่าอื่น

- `easyRemoteFiles.sshConfigPath`: ตำแหน่ง SSH config
- `easyRemoteFiles.showLog`: เปิด log เมื่อใด (`always`, `onError`, `never`)
- `easyRemoteFiles.confirmOverwrite`: ถามก่อนดาวน์โหลดทับไฟล์ในเครื่อง
