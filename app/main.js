const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const fs = require('fs'), path = require('path'), os = require('os'), https = require('https'), http = require('http');
const { exec, spawn } = require('child_process');
const P = process.platform, UA = { 'User-Agent': 'BootForge/1.0' };
const run = c => new Promise((ok, no) => exec(c, { maxBuffer: 1 << 28 }, (e, o, s) => e ? no(new Error((s || e.message).trim())) : ok(o)));
const sleep = ms => new Promise(r => setTimeout(r, ms));
let win; const send = (c, d) => win && !win.isDestroyed() && win.webContents.send(c, d);
const isoDir = () => { const d = path.join(app.getPath('userData'), 'downloads'); fs.mkdirSync(d, { recursive: true }); return d; };

app.whenReady().then(() => {
  win = new BrowserWindow({ width: 1200, height: 780, minWidth: 980, minHeight: 640, backgroundColor: '#0c0e14',
    autoHideMenuBar: true, title: 'BootForge', webPreferences: { preload: path.join(__dirname, 'preload.js') } });
  win.loadFile('index.html');
});
app.on('window-all-closed', () => app.quit());

const isAdmin = async () => P === 'win32' ? run('net session').then(() => true, () => false) : process.getuid() === 0;
ipcMain.handle('admin', isAdmin);
ipcMain.handle('open', (_, u) => shell.openExternal(u));
ipcMain.handle('pickIso', async () => (await dialog.showOpenDialog(win, { filters: [{ name: 'Образы', extensions: ['iso', 'img'] }], properties: ['openFile'] })).filePaths[0]);
ipcMain.handle('pickFiles', async () => (await dialog.showOpenDialog(win, { properties: ['openFile', 'multiSelections'] })).filePaths);
ipcMain.handle('isos', () => fs.readdirSync(isoDir()).filter(f => /\.(iso|img)$/i.test(f)).map(f => ({ name: f, path: path.join(isoDir(), f), size: fs.statSync(path.join(isoDir(), f)).size })));

// ---------- диски ----------
ipcMain.handle('drives', async () => {
  if (P === 'win32') {
    const o = await run(`powershell -NoProfile -Command "Get-Disk | Where-Object BusType -eq 'USB' | Select-Object Number,FriendlyName,Size | ConvertTo-Json -Compress"`);
    if (!o.trim()) return []; let a = JSON.parse(o); if (!Array.isArray(a)) a = [a];
    return a.map(d => ({ id: String(d.Number), path: '\\\\.\\PhysicalDrive' + d.Number, name: d.FriendlyName, size: d.Size }));
  }
  if (P === 'linux') {
    const j = JSON.parse(await run('lsblk -J -b -d -o NAME,SIZE,MODEL,TRAN,RM,PATH'));
    return j.blockdevices.filter(d => d.tran === 'usb' || d.rm === true || d.rm == 1 || d.rm === '1')
      .map(d => ({ id: d.name, path: d.path, name: (d.model || 'USB-накопитель').trim(), size: +d.size }));
  }
  const out = await run('diskutil list external physical'), res = [];
  for (const m of out.matchAll(/^\/dev\/(disk\d+)/gm)) {
    const i = await run(`diskutil info /dev/${m[1]}`);
    res.push({ id: m[1], path: '/dev/r' + m[1], name: (i.match(/Media Name:\s+(.+)/) || [, 'USB'])[1].trim(), size: +(i.match(/\((\d+) Bytes\)/) || [, 0])[1] });
  }
  return res;
});

// ---------- загрузка ----------
const text = u => new Promise((ok, no) => https.get(u, { headers: UA }, r => { let s = ''; r.on('data', c => s += c); r.on('end', () => ok(s)); }).on('error', no));
ipcMain.handle('resolve', async (_, { dir, re, url }) => {
  if (url) return url;
  const m = [...new Set((await text(dir)).match(new RegExp(re, 'g')) || [])].sort();
  if (!m.length) throw new Error('Не нашли актуальный образ на сервере');
  return dir + m[m.length - 1];
});
const fetchTo = (u, dest, id, hop = 0) => new Promise((ok, no) => {
  (u.startsWith('https') ? https : http).get(u, { headers: UA }, r => {
    if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location && hop < 8) { r.resume(); return ok(fetchTo(new URL(r.headers.location, u).href, dest, id, hop + 1)); }
    if (r.statusCode !== 200) { r.resume(); return no(new Error('Сервер ответил HTTP ' + r.statusCode)); }
    const total = +r.headers['content-length'] || 0; let got = 0, t0 = Date.now();
    const ws = fs.createWriteStream(dest + '.part');
    r.on('data', c => { got += c.length; send('dl', { id, got, total, speed: got / ((Date.now() - t0) / 1000) }); });
    r.pipe(ws); r.on('error', no);
    ws.on('finish', () => { fs.renameSync(dest + '.part', dest); ok(dest); });
  }).on('error', no);
});
ipcMain.handle('download', async (_, { url, name, id, tools }) => {
  const dir = tools ? path.join(app.getPath('userData'), 'tools') : isoDir(); fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, name || decodeURIComponent(path.basename(new URL(url).pathname)) || 'file.bin');
  if (fs.existsSync(dest)) return dest; return fetchTo(url, dest, id);
});

// ---------- запись ----------
const dp = async s => { const f = path.join(os.tmpdir(), 'bf.dp'); fs.writeFileSync(f, s); return run(`diskpart /s "${f}"`); };
const FS = { fat32: ['vfat', 'mkfs.vfat -F32 -n', 'fat32'], exfat: ['', 'mkfs.exfat -L', 'exfat'], ntfs: ['ntfs', 'mkfs.ntfs -Q -L', 'ntfs'], ext4: ['ext4', 'mkfs.ext4 -F -L', ''] };

// ---------- Windows: запись на физический диск через WinAPI (PowerShell) ----------
const WIN_PS = String.raw`param([string]$Disk,[string]$Iso)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -TypeDefinition @"
using System; using System.IO; using System.Runtime.InteropServices; using Microsoft.Win32.SafeHandles;
public static class RawDisk {
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  static extern SafeFileHandle CreateFile(string n, uint a, uint s, IntPtr sec, uint d, uint f, IntPtr t);
  public static FileStream Open(string path, bool write) {
    uint acc = write ? 0xC0000000u : 0x80000000u;
    SafeFileHandle h = CreateFile(path, acc, 3u, IntPtr.Zero, 3u, 0u, IntPtr.Zero);
    if (h.IsInvalid) throw new IOException("Cannot open disk (Windows error " + Marshal.GetLastWin32Error() + ")");
    return new FileStream(h, write ? FileAccess.ReadWrite : FileAccess.Read, 1, false);
  }
}
"@
function Fill($s, $b, $max) { $t = 0; while ($t -lt $max) { $r = $s.Read($b, $t, $max - $t); if ($r -le 0) { break }; $t += $r }; return $t }
try {
  $path = '\\.\PhysicalDrive' + $Disk
  $src = [IO.File]::OpenRead($Iso); $size = $src.Length
  $d = [RawDisk]::Open($path, $true)
  $buf = New-Object byte[] (4MB)
  $done = 0
  while ($true) {
    $n = Fill $src $buf $buf.Length
    if ($n -le 0) { break }
    $len = $n
    if ($n % 512 -ne 0) { $len = [int]([math]::Ceiling($n / 512) * 512); [Array]::Clear($buf, $n, $len - $n) }
    $d.Write($buf, 0, $len)
    $done += $n
    Write-Output ('P ' + $done)
  }
  $d.Flush(); $d.Dispose()
  $vn = [int][math]::Min($size, 8MB)
  $a = New-Object byte[] $vn; $src.Position = 0; $null = Fill $src $a $vn
  $rd = [RawDisk]::Open($path, $false)
  $c = New-Object byte[] ([int]([math]::Ceiling($vn / 512) * 512)); $null = Fill $rd $c $c.Length; $rd.Dispose()
  $sha = [Security.Cryptography.SHA256]::Create()
  $h1 = [BitConverter]::ToString($sha.ComputeHash($a, 0, $vn)); $h2 = [BitConverter]::ToString($sha.ComputeHash($c, 0, $vn))
  if ($h1 -ne $h2) { Write-Output 'E Verification failed: data on the drive does not match the image. Try another USB port or another drive.'; exit 1 }
  Write-Output 'V ok'
} catch { Write-Output ('E ' + $_.Exception.Message); exit 1 }
`;
const winWrite = (d, iso, size, prog) => new Promise((ok, no) => {
  const f = path.join(os.tmpdir(), 'bootforge-write.ps1'); fs.writeFileSync(f, '\ufeff' + WIN_PS);
  const ch = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', f, '-Disk', String(d.id), '-Iso', iso]);
  let buf = '', err = '', t0 = Date.now(), last = 0; ch.stdout.setEncoding('utf8'); ch.stderr.setEncoding('utf8');
  ch.stdout.on('data', c => { buf += c; let i; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (l[0] === 'P') { const n = +l.slice(2); if (Date.now() - last > 250) { last = Date.now(); prog(n / size * 0.9, 'Запись образа', n / ((Date.now() - t0) / 1000)); } }
    else if (l[0] === 'E') err = l.slice(2); } });
  ch.stderr.on('data', c => { err = err || c.trim(); });
  ch.on('error', no); ch.on('close', code => code === 0 && !err ? ok() : no(new Error(err || 'Запись завершилась с ошибкой (код ' + code + ')')));
});

ipcMain.handle('flash', async (_, { drive: d, iso, volumes, tools }) => {
  volumes = volumes || [];
  const log = m => send('log', m), prog = (p, t, s) => send('prog', { p, t, s });
  try {
    if (!(await isAdmin())) throw new Error('Нужны права администратора: запустите BootForge от имени администратора (Windows) или через sudo (Linux/macOS)');
    const size = fs.statSync(iso).size;
    if (size > d.size) throw new Error('Образ больше, чем флешка');
    log('Размонтирую и очищаю диск…'); prog(0, 'Подготовка');
    if (P === 'win32') await dp(`select disk ${d.id}\nclean`);
    else if (P === 'linux') await run(`for p in $(lsblk -ln -o PATH ${d.path} | tail -n +2); do umount "$p" 2>/dev/null; done; true`);
    else await run(`diskutil unmountDisk force /dev/${d.id}`);

    log('Запись образа…');
    if (P === 'win32') await winWrite(d, iso, size, prog); else {
    const dev = await fs.promises.open(d.path, 'r+'), src = await fs.promises.open(iso, 'r');
    const buf = Buffer.alloc(4 << 20); let done = 0, t0 = Date.now(), last = 0;
    for (;;) {
      const { bytesRead: n } = await src.read(buf, 0, buf.length, done); if (!n) break;
      let len = n; if (n % 512) { len = Math.ceil(n / 512) * 512; buf.fill(0, n, len); }
      await dev.write(buf, 0, len, done); done += n;
      if (Date.now() - last > 250) { last = Date.now(); prog(done / size * 0.9, 'Запись образа', done / ((Date.now() - t0) / 1000)); }
    }
    try { await dev.sync(); } catch {} await dev.close(); await src.close();
    try {
      log('Проверяю запись…'); prog(0.91, 'Проверка');
      const vn = Math.min(size, 8 << 20), a = Buffer.alloc(vn), c = Buffer.alloc(Math.ceil(vn / 512) * 512);
      const rd = await fs.promises.open(d.path, 'r'); await rd.read(c, 0, c.length, 0); await rd.close();
      const sf = await fs.promises.open(iso, 'r'); await sf.read(a, 0, vn, 0); await sf.close();
      if (!c.subarray(0, vn).equals(a)) throw new Error('Проверка не пройдена: данные на флешке не совпали с образом. Флешка может быть неисправна, попробуйте другой порт или другую флешку');
      log('Проверка пройдена');
    } catch (e) { if (/Проверка не пройдена/.test(e.message)) throw e; log('Проверку пропустил: ' + e.message); }
    }
    log('Образ записан');
    if (P === 'win32' && volumes.length) {
      const h = Buffer.alloc(512), sf = await fs.promises.open(iso, 'r'); await sf.read(h, 0, 512, 0); await sf.close();
      if (h[510] !== 0x55 || h[511] !== 0xAA) { log('У этого образа нет загрузочной таблицы разделов: тома пропускаю, чтобы не испортить флешку'); volumes = []; }
    }

    let mp = null;
    if (volumes.length) {
      log('Создаю тома…'); prog(0.92, 'Разметка томов');
      let start = Math.ceil(size / 1048576) + 1; const total = Math.floor(d.size / 1048576) - 1;
      if (P === 'linux') { await run(`sgdisk -e ${d.path} 2>/dev/null; partprobe ${d.path}; true`); await sleep(1500); }
      if (P === 'win32') await dp(`select disk ${d.id}\nrescan`);
      for (const v of volumes) {
        const end = v.size ? Math.min(start + v.size, total) : total, f = FS[v.fs] || FS.exfat, label = (v.label || 'DATA').replace(/[^\w-]/g, '').slice(0, 11);
        if (end - start < 8) { log('Нет места для тома ' + label); break; }
        if (P === 'win32') {
          await dp(`select disk ${d.id}\ncreate partition primary offset=${start * 1024} size=${end - start}\nformat fs=${v.fs === 'ext4' ? 'exfat' : v.fs} quick label=${label}\nassign`);
        } else if (P === 'linux') {
          await run(`parted -s ${d.path} unit MiB mkpart primary ${f[0]} ${start} ${end}`); await run('udevadm settle; true'); await sleep(1200);
          const part = (await run(`lsblk -ln -o PATH ${d.path}`)).trim().split('\n').pop();
          await run(`${f[1]} ${label} ${part}`); mp = mp || part;
        } else log('macOS: создание дополнительных томов пока недоступно, используйте Дисковую утилиту');
        log(`Том ${label} (${v.fs}, ${v.size ? v.size + ' МБ' : 'всё остальное'}) создан`); start = end + 1;
      }
    }

    if (tools.length && volumes.length) {
      log('Копирую программы…'); prog(0.96, 'Копирование программ');
      let root;
      if (P === 'win32') { await sleep(2500); root = (await run(`powershell -NoProfile -Command "(Get-Partition -DiskNumber ${d.id} | Where-Object DriveLetter | Select-Object -Last 1).DriveLetter"`)).trim(); root = root && root + ':\\'; }
      else if (P === 'linux' && mp) { root = '/mnt/bootforge'; await run(`mkdir -p ${root} && mount ${mp} ${root}`); }
      if (!root) log('Не удалось смонтировать том — программы не скопированы');
      else { const t = path.join(root, 'Tools'); fs.mkdirSync(t, { recursive: true });
        for (const f of tools) { fs.copyFileSync(f, path.join(t, path.basename(f))); log('→ ' + path.basename(f)); }
        if (P === 'linux') await run(`sync; umount ${root}`); }
    }
    prog(1, 'Готово'); log('Готово. Флешку можно извлекать.'); return { ok: true };
  } catch (e) { log('Ошибка: ' + e.message); return { ok: false, error: e.message }; }
});

// ---------- восстановление флешки в обычное состояние ----------
ipcMain.handle('restore', async (_, { drive: d, fs: f, label }) => {
  const log = m => send('log', m);
  try {
    if (!(await isAdmin())) throw new Error('Нужны права администратора');
    f = ['fat32', 'exfat', 'ntfs'].includes(f) ? f : 'exfat'; if (f === 'fat32' && d.size > 32 * 2 ** 30) f = 'exfat';
    label = (label || 'USB').replace(/[^\w-]/g, '').slice(0, 11) || 'USB';
    log('Восстанавливаю флешку: ' + d.name + ' (' + f + ')…');
    if (P === 'win32') await dp(`select disk ${d.id}\nclean\ncreate partition primary\nformat fs=${f} quick label=${label}\nassign`);
    else if (P === 'linux') {
      await run(`for p in $(lsblk -ln -o PATH ${d.path} | tail -n +2); do umount "$p" 2>/dev/null; done; wipefs -a ${d.path}; parted -s ${d.path} mklabel msdos mkpart primary 1MiB 100%; udevadm settle; true`);
      await sleep(1200); const part = (await run(`lsblk -ln -o PATH ${d.path}`)).trim().split('\n').pop();
      await run(`${(FS[f] || FS.exfat)[1]} ${label} ${part}`);
    } else await run(`diskutil eraseDisk ${f === 'fat32' ? 'FAT32' : f === 'ntfs' ? 'ExFAT' : 'ExFAT'} ${label} MBR /dev/${d.id}`);
    log('Готово: флешка снова обычная, можно пользоваться.'); return { ok: true };
  } catch (e) { log('Ошибка: ' + e.message); return { ok: false, error: e.message }; }
});

// ================= Windows-образы и мультизагрузка =================
const esc = x => x.replace(/'/g, "''");
const psf = async c => { const f = path.join(os.tmpdir(), 'bf-cmd.ps1'); fs.writeFileSync(f, '\ufeff' + c); return run(`powershell -NoProfile -ExecutionPolicy Bypass -File "${f}"`); };
const mountIso = async iso => (await psf(`$i = Mount-DiskImage -ImagePath '${esc(iso)}' -PassThru; ($i | Get-Volume).DriveLetter`)).trim();
const umountIso = iso => psf(`Dismount-DiskImage -ImagePath '${esc(iso)}'`).catch(() => {});
const du = p => { let n = 0; for (const e of fs.readdirSync(p, { withFileTypes: true })) { const q = path.join(p, e.name); try { n += e.isDirectory() ? du(q) : fs.statSync(q).size; } catch {} } return n; };
const copyFile = (src, dst, onChunk) => new Promise((ok, no) => { const r = fs.createReadStream(src, { highWaterMark: 4 << 20 }), w = fs.createWriteStream(dst);
  r.on('data', c => onChunk(c.length)); r.on('error', no); w.on('error', no); w.on('finish', ok); r.pipe(w); });

ipcMain.handle('detect', async (_, iso) => {
  if (P !== 'win32') return 'raw';
  try { const L = await mountIso(iso); try { return fs.existsSync(`${L}:\\sources\\boot.wim`) && fs.existsSync(`${L}:\\bootmgr`) ? 'windows' : 'raw'; } finally { await umountIso(iso); } }
  catch { return 'raw'; }
});

ipcMain.handle('flashWin', async (_, { drive: d, iso, tools }) => {
  const log = m => send('log', m), prog = (p, t) => send('prog', { p, t });
  let mounted = false, timer;
  try {
    if (P !== 'win32') throw new Error('Режим Windows-образа пока работает только в Windows');
    if (!(await isAdmin())) throw new Error('Нужны права администратора');
    log('Монтирую образ…'); prog(0, 'Подготовка'); const L = await mountIso(iso); mounted = true;
    const wim = `${L}:\\sources\\install.wim`, big = fs.existsSync(wim) && fs.statSync(wim).size > 4294967295;
    const total = du(`${L}:\\`);
    log('Форматирую флешку: MBR + FAT32 (подходит для BIOS и UEFI)…');
    const mb = Math.min(32000, Math.floor(d.size / 1048576) - 2);
    await dp(`select disk ${d.id}\nclean\nconvert mbr\ncreate partition primary size=${mb}\nactive\nformat fs=fat32 quick label=WINDOWS\nassign`); await sleep(3000);
    const T = (await psf(`(Get-Partition -DiskNumber ${d.id} | Where-Object DriveLetter | Select-Object -First 1).DriveLetter`)).trim();
    if (!T) throw new Error('Windows не назначил букву новой флешке. Отключите и вставьте её снова, затем повторите');
    log(`Копирую файлы Windows на ${T}:${big ? ' (install.wim больше 4 ГБ, разделю отдельно)' : ''}…`);
    timer = setInterval(() => { try { const f = fs.statfsSync(`${T}:\\`); prog(Math.min(0.97, (f.blocks - f.bfree) * f.bsize / total), 'Копирование файлов'); } catch {} }, 600);
    await new Promise((ok, no) => { const c = spawn('robocopy', [`${L}:\\`, `${T}:\\`, '/E', '/NFL', '/NDL', '/NJH', '/NJS', '/NP', '/R:1', '/W:1', ...(big ? ['/XF', 'install.wim'] : [])]);
      c.on('error', no); c.on('close', code => code < 8 ? ok() : no(new Error('Ошибка копирования (robocopy ' + code + ')'))); });
    if (big) { log('Делю install.wim на части по 3,8 ГБ (это долго)…'); prog(0.9, 'Разделение install.wim');
      await run(`dism /Split-Image /ImageFile:${L}:\\sources\\install.wim /SWMFile:${T}:\\sources\\install.swm /FileSize:3800`); }
    clearInterval(timer);
    log('Записываю загрузочный сектор…'); try { await run(`"${L}:\\boot\\bootsect.exe" /nt60 ${T}: /force /mbr`); } catch (e) { log('bootsect не сработал (UEFI-загрузка всё равно будет работать): ' + e.message); }
    if (tools.length) { fs.mkdirSync(`${T}:\\Tools`, { recursive: true }); for (const f of tools) fs.copyFileSync(f, path.join(`${T}:\\Tools`, path.basename(f))); log('Программы скопированы в Tools'); }
    prog(1, 'Готово'); log('Готово. Флешка для установки Windows создана.'); return { ok: true };
  } catch (e) { log('Ошибка: ' + e.message); return { ok: false, error: e.message }; }
  finally { clearInterval(timer); if (mounted) await umountIso(iso); }
});

// ---------- мультизагрузка на основе Ventoy ----------
const VT = () => path.join(app.getPath('userData'), 'ventoy');
const vdir = () => fs.existsSync(VT()) && fs.readdirSync(VT()).find(n => /^ventoy-[\d.]+$/.test(n));
async function getVentoy(log) {
  if (vdir()) return path.join(VT(), vdir());
  fs.mkdirSync(VT(), { recursive: true }); log('Ищу последнюю версию Ventoy…');
  const rel = JSON.parse(await text('https://api.github.com/repos/ventoy/Ventoy/releases/latest'));
  const a = (rel.assets || []).find(x => (P === 'win32' ? /windows\.zip$/ : /linux\.tar\.gz$/).test(x.name));
  if (!a) throw new Error('Не удалось найти Ventoy на GitHub. Проверьте интернет');
  log('Скачиваю ' + a.name + '…'); const f = await fetchTo(a.browser_download_url, path.join(VT(), a.name), 'ventoy');
  log('Распаковываю…'); if (P === 'win32') await psf(`Expand-Archive -LiteralPath '${esc(f)}' -DestinationPath '${esc(VT())}' -Force`); else await run(`tar xzf "${f}" -C "${VT()}"`);
  fs.unlinkSync(f); if (!vdir()) throw new Error('Ventoy распаковался неожиданно'); return path.join(VT(), vdir());
}
async function ventoyRoot(d) {
  if (P === 'win32') {
    for (let i = 0; i < 10; i++) {
      const L = (await psf(`$p = Get-Partition -DiskNumber ${d.id} | Sort-Object PartitionNumber | Select-Object -First 1
if ($p -and -not $p.DriveLetter) { $p | Add-PartitionAccessPath -AssignDriveLetter; $p = Get-Partition -DiskNumber ${d.id} -PartitionNumber $p.PartitionNumber }
$p.DriveLetter`).catch(() => '')).trim();
      if (L) return { root: L + ':\\', done: async () => {} }; await sleep(2000);
    }
    throw new Error('Не нашёл раздел Ventoy на флешке. Отключите и вставьте её, затем повторите');
  }
  const part = (await run(`lsblk -ln -o PATH ${d.path}`)).trim().split('\n')[1];
  await run(`mkdir -p /mnt/bfv && mount ${part} /mnt/bfv`); return { root: '/mnt/bfv/', done: () => run('sync; umount /mnt/bfv').catch(() => {}) };
}
ipcMain.handle('ventoyGui', async () => { try { const dir = await getVentoy(m => send('log', m)); return shell.openPath(path.join(dir, P === 'win32' ? 'Ventoy2Disk.exe' : 'VentoyGUI.x86_64')); } catch (e) { return e.message; } });
ipcMain.handle('ventoy', async (_, { drive: d }) => {
  const log = m => send('log', m), prog = (p, t) => send('prog', { p, t });
  try {
    if (P === 'darwin') throw new Error('Мультизагрузка доступна на Windows и Linux');
    if (!(await isAdmin())) throw new Error('Нужны права администратора');
    prog(0.05, 'Загрузка Ventoy'); const dir = await getVentoy(log);
    log('Устанавливаю Ventoy на «' + d.name + '»…'); prog(0.5, 'Установка загрузчика');
    if (P === 'win32') { await dp(`select disk ${d.id}\nclean`); await run(`cd /d "${dir}" && Ventoy2Disk.exe VTOYCLI /I /PhyDrive:${d.id}`); }
    else { await run(`for p in $(lsblk -ln -o PATH ${d.path} | tail -n +2); do umount "$p" 2>/dev/null; done; cd "${dir}" && printf 'y\ny\n' | sh ./Ventoy2Disk.sh -I ${d.path}`); }
    const r = await ventoyRoot(d); await r.done();
    prog(1, 'Готово'); log('Ventoy установлен. Теперь добавьте образы или просто копируйте .iso на флешку.'); return { ok: true };
  } catch (e) { log('Ошибка: ' + e.message + '. Можно поставить Ventoy вручную кнопкой «Открыть Ventoy».'); return { ok: false, error: e.message }; }
});
ipcMain.handle('addIsos', async (_, { drive: d, files, tools }) => {
  const log = m => send('log', m), prog = (p, t, s) => send('prog', { p, t, s });
  let r;
  try {
    const all = [...files.map(f => [f, path.basename(f)]), ...tools.map(f => [f, 'Tools/' + path.basename(f)])];
    if (!all.length) throw new Error('Ничего не выбрано');
    r = await ventoyRoot(d); if (!fs.existsSync(r.root)) throw new Error('Раздел Ventoy недоступен');
    const total = all.reduce((a, [f]) => a + fs.statSync(f).size, 0); let done = 0; const t0 = Date.now();
    for (const [f, n] of all) { const dst = path.join(r.root, n); fs.mkdirSync(path.dirname(dst), { recursive: true }); log('→ ' + n);
      await copyFile(f, dst, c => { done += c; prog(done / total, 'Копирование образов', done / ((Date.now() - t0) / 1000)); }); }
    await r.done(); prog(1, 'Готово'); log('Готово. Выбранные образы появятся в меню Ventoy при загрузке.'); return { ok: true };
  } catch (e) { if (r) await r.done(); log('Ошибка: ' + e.message); return { ok: false, error: e.message }; }
});
