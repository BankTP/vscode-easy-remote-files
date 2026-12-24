# Easy Remote Files

อัปโหลดและดาวน์โหลดไฟล์ผ่าน SFTP จาก VS Code ในแบบเดียวกับ Deployment ของ JetBrains

![หน้าตั้งค่า target ของ Easy Remote Files](docs/target.png)

- ตั้งค่า server ครั้งเดียวแล้วใช้ได้ทุกโปรเจกต์ ด้วยรหัสผ่าน ไฟล์ key หรือ SSH config ของเครื่อง
- จับคู่โฟลเดอร์ในโปรเจกต์กับโฟลเดอร์บน server และมีหลายปลายทางต่อโปรเจกต์ได้
- อัปโหลดและดาวน์โหลดจากเมนูคลิกขวา พร้อม log ผลของแต่ละไฟล์
- อัปโหลดอัตโนมัติเมื่อบันทึก เลือกได้เป็นรายไฟล์ รายโฟลเดอร์ หรือทั้งโปรเจกต์

ยังไม่มี: หน้าดูไฟล์บน server การเปรียบเทียบหรือ sync โฟลเดอร์ และ FTP

## ติดตั้ง

ต้องใช้ VS Code 1.100 ขึ้นไป และโฟลเดอร์ที่เปิดต้องเป็น trusted workspace

ปลั๊กอินยังไม่อยู่บน Marketplace ให้สร้างไฟล์ `.vsix` จากซอร์ส (ต้องมี Git และ Node.js 22.18 ขึ้นไป) แล้วติดตั้ง:

```
git clone https://github.com/BankTP/vscode-easy-remote-files.git
cd vscode-easy-remote-files
npm ci --ignore-scripts && node node_modules/esbuild/install.js
npm run package
code --install-extension easy-remote-files-*.vsix
```

ถ้ามีไฟล์ `.vsix` อยู่แล้ว เปิด VS Code แล้วเลือกจาก **Extensions → … → Install from VSIX…** ได้เลย

## แนวคิด

- **Server** คือข้อมูลการเชื่อมต่อ (ที่อยู่ ผู้ใช้ รหัสผ่านหรือ key) ตั้งครั้งเดียวแล้วใช้ได้ทุกโปรเจกต์
- **Target** คือปลายทางของโปรเจกต์: เลือก server แล้วตั้ง root กับ mapping ของโปรเจกต์นั้นเอง

หลายโปรเจกต์จึงใช้ server เดียวกันได้ และโปรเจกต์เดียวมีหลาย target ได้ เช่น staging กับ production หรือสองโฟลเดอร์บน server เดียว

## เริ่มใช้งาน

กด icon ของ Easy Remote Files ใน Activity Bar

1. ที่ **Servers** กด `+` เลือกวิธียืนยันตัวตน กด **Test Connection** แล้วกด **Save**
   - **Password**: ชื่อผู้ใช้และรหัสผ่าน ถ้าเว้นรหัสผ่านไว้ จะถามทุกครั้งที่เชื่อมต่อ
   - **Key file**: ไฟล์ private key แบบ OpenSSH หรือ PuTTY (`.ppk`) มี passphrase ได้
   - **SSH config**: เลือก Host จาก `~/.ssh/config` รองรับ `HostName`, `Port`, `User`, `IdentityFile`, `IdentitiesOnly`, `IdentityAgent`, `ProxyJump`, `ProxyCommand`, `HostKeyAlias`, `Include` และ ssh-agent
2. กด **Use in This Project…** ตั้ง **Project root** (ฝั่งเครื่อง) กับ **Server root** (ฝั่ง server) จับคู่โฟลเดอร์ แล้วกด **Save**

โปรเจกต์ถัดไปที่ใช้ server เดิม ทำแค่ข้อ 2

ตัวอย่าง เมื่อ Server root คือ `/var/www/app`

| Local path | Server path | ผลลัพธ์ |
| --- | --- | --- |
| `/` | `/` | `src/a.php` → `/var/www/app/src/a.php` |
| `/public` | `/html` | `public/index.html` → `/var/www/app/html/index.html` |

ถ้าไฟล์ตรงกับหลาย mapping จะใช้อันที่เจาะจงที่สุด

## อัปโหลดและดาวน์โหลด

คลิกขวาที่ไฟล์หรือโฟลเดอร์ใน Explorer ในหน้าแก้ไขไฟล์ หรือที่แท็บของไฟล์ แล้วเลือก **Easy Remote Files**

- **Upload to Default Target / Download from Default Target** ใช้ target หลักของโปรเจกต์ ถ้ายังไม่ได้ตั้งไว้และมีหลายอันจะให้เลือก
- **Upload to… / Download from…** เลือก target เองทุกครั้ง

เลือกหลายไฟล์พร้อมกันได้ ผลของแต่ละไฟล์แสดงในช่อง Output ชื่อ **Easy Remote Files** (`OK` หรือ `FAILED` พร้อมสาเหตุ) และมีสรุปแจ้งเตือนเมื่อเสร็จ

ข้อควรรู้

- การอัปโหลดบันทึกไฟล์ที่แก้ค้างอยู่ให้ก่อน และเขียนทับไฟล์บน server โดยไม่ถาม
- การดาวน์โหลดถามก่อนเขียนทับไฟล์ในเครื่อง และข้ามไฟล์ที่ยังไม่ได้บันทึก
- ไม่มีการลบไฟล์ ทั้งฝั่ง server และฝั่งเครื่อง
- ไฟล์ในรายการ **Exclude** จะถูกข้าม ค่าเริ่มต้นมี `.git`, `.vscode` และ `node_modules`

## อัปโหลดเมื่อบันทึก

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

## แถบด้านข้าง

กด icon โฟลเดอร์ใน Activity Bar มี 3 แท็บ

- **Target**: target ของโปรเจกต์ที่เปิดอยู่ คลิกเพื่อแก้ไข คลิกขวาเพื่อตั้งเป็นค่าหลัก ทำสำเนา (**Duplicate**) หรือลบ
- **Servers**: ตัวจัดการ server แยกเป็นกลุ่ม **All Projects** และ **Only in This Project** คลิกเพื่อแก้ไข คลิกขวาเพื่อนำไปใช้ในโปรเจกต์ ทดสอบการเชื่อมต่อ ทำสำเนาพร้อมรหัสผ่านที่บันทึกไว้ (**Duplicate**) หรือลบ
- **Transfers**: ประวัติการอัปโหลดและดาวน์โหลดของหน้าต่างนี้ กางดูผลและสาเหตุของแต่ละไฟล์ได้ ปุ่มด้านบนใช้เปิด log ฉบับเต็มหรือล้างประวัติ

## แถบสถานะ

ด้านล่างของหน้าต่างแสดงชื่อ target หลักของโปรเจกต์ เช่น `◎ Staging` คลิกเพื่อสลับไปใช้ target อื่น ถ้าเปิดหลายโฟลเดอร์จะเปลี่ยนตามไฟล์ที่กำลังแก้

## ที่เก็บข้อมูล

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

## การตั้งค่าอื่น

- `easyRemoteFiles.sshConfigPath`: ตำแหน่ง SSH config
- `easyRemoteFiles.showLog`: เปิด log เมื่อใด (`always`, `onError`, `never`)
- `easyRemoteFiles.confirmOverwrite`: ถามก่อนดาวน์โหลดทับไฟล์ในเครื่อง

## สำหรับผู้พัฒนา

```
npm ci --ignore-scripts && node node_modules/esbuild/install.js
npm run check     # ตรวจ type
npm test          # ส่วนที่ต่อกับ server จริงต้องมี /usr/sbin/sshd ถ้าไม่มีจะถูกข้าม
npm run build     # สร้าง dist/
npm run package   # ตรวจ type, build และสร้างไฟล์ .vsix
```

| ตำแหน่ง | หน้าที่ |
| --- | --- |
| `src/extension.ts` | จุดเริ่มต้นและคำสั่งทั้งหมด |
| `src/config.ts`, `src/targets.ts`, `src/mapping.ts` | server, target และการจับคู่โฟลเดอร์ |
| `src/connection.ts`, `src/sshConfig.ts`, `src/hostKeys.ts` | การเชื่อมต่อ SSH, SSH config และการตรวจ host key |
| `src/transfer.ts`, `src/remoteFs.ts` | การอัปโหลดและดาวน์โหลด |
| `src/onSave.ts`, `src/selection.ts` | อัปโหลดเมื่อบันทึก |
| `src/panel.ts`, `src/sidebar.ts`, `media/` | หน้าตั้งค่าและแถบด้านข้าง |
| `test/` | เทสต์ |
