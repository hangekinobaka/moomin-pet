// 零新增依赖打包脚本：把本地已安装的 Electron 运行时组装成免安装分发文件夹。
// 表层只有「Moomin宠物.exe」启动器和「使用说明.txt」，其余全在二级 app/ 文件夹。
// 用法：npm run build
// 运行：双击 dist/Moomin宠物.exe
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = __dirname;
const DIST = path.join(ROOT, 'dist');
const APP = path.join(DIST, 'app');
const APP_DATA = path.join(APP, 'resources', 'app');
const ELECTRON_DIST = path.join(ROOT, 'node_modules', 'electron', 'dist');

// 需要随程序一起打包的项目文件/目录。
// settings.json 是用户个人设置，不打包进去，让首次运行自动检测系统语言与默认值。
const APP_FILES = [
  'package.json',
  'config.json',
  'index.html',
  'settings.html',
  'style.css',
  'settings.css',
  'SPINE_RUNTIME_LICENSE.txt',
  'js',
  'assets',
];

// 只带生产依赖，electron 本身已由运行时提供。
const PROD_DEPS = ['spine-core', 'spine-webgl'];

// 项目只做了中英文，locales 里其余上百种语言用不到，裁掉可省约 47MB。
// en-US 是 Chromium 的兜底语言，必须保留。
const KEEP_LOCALES = new Set(['en-US.pak', 'en-GB.pak', 'zh-CN.pak', 'zh-TW.pak']);

const LAUNCHER_NAME = 'Moomin宠物.exe';
const INNER_EXE = 'moomin-pet.exe';

const README_TEXT = [
  'Moomin 桌面宠物 — 使用说明',
  '',
  '【启动】',
  '双击本文件夹里的「Moomin宠物.exe」即可运行，无需安装。',
  '请不要单独移动或删除 app 文件夹里的文件。',
  '',
  '【操作】',
  '- 左键拖动：移动姆明',
  '- 左键单击：随机小跳或打招呼',
  '- 右键菜单：置顶 / 鼠标穿透 / 眼睛跟随鼠标 / 回到右下角 / 设置… / 重新加载 / 退出',
  '- 右下角托盘图标：左键或右键都能打开菜单',
  '- Ctrl+Alt+M：切换鼠标穿透',
  '- Ctrl+Alt+H：隐藏 / 显示',
  '',
  '【设置】',
  '右键姆明 →「设置…」可调整大小、行走速度、语言，改动会自动保存。',
  '设置保存在 app 文件夹里的 settings.json，也可以直接编辑；',
  '删除它即可恢复默认，并在下次启动时按系统语言重新选择中文或英文。',
  '',
  '【退出】',
  '请通过右键菜单或托盘菜单的「退出」关闭，确保托盘图标正常清除。',
  '',
].join('\r\n');

// 把 64x64 的托盘 PNG 包成 ICO（Windows Vista+ 支持内嵌 PNG 的 ICO）。
function pngToIco(png, size) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(1, 4); // count: 1
  const entry = Buffer.alloc(16);
  entry.writeUInt8(size, 0);
  entry.writeUInt8(size, 1);
  entry.writeUInt8(0, 2);
  entry.writeUInt8(0, 3);
  entry.writeUInt16LE(1, 4);
  entry.writeUInt16LE(32, 6);
  entry.writeUInt32LE(png.length, 8);
  entry.writeUInt32LE(22, 12);
  return Buffer.concat([header, entry, png]);
}

// 用系统自带的 .NET Framework csc 编译原生启动器，只需几十 KB。
function buildLauncher(iconPath, outPath) {
  const windir = process.env.WINDIR || 'C:\\Windows';
  const csc = path.join(windir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  if (!fs.existsSync(csc)) {
    console.error(`找不到 .NET 编译器：${csc}`);
    process.exit(1);
  }
  const source = [
    'using System;',
    'using System.Diagnostics;',
    'using System.IO;',
    'using System.Windows.Forms;',
    'class Launcher {',
    '  [STAThread]',
    '  static void Main() {',
    '    string dir = Path.GetDirectoryName(Application.ExecutablePath);',
    '    string target = Path.Combine(dir, "app", "' + INNER_EXE + '");',
    '    if (!File.Exists(target)) {',
    '      MessageBox.Show("找不到 app\\\\' + INNER_EXE + '，请确认文件夹完整。", "Moomin 宠物");',
    '      return;',
    '    }',
    '    Process.Start(new ProcessStartInfo(target) {',
    '      WorkingDirectory = Path.GetDirectoryName(target)',
    '    });',
    '  }',
    '}',
  ].join('\r\n');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'moomin-launcher-'));
  const csPath = path.join(tmp, 'Launcher.cs');
  fs.writeFileSync(csPath, source, 'utf8');
  try {
    execFileSync(csc, [
      '/nologo',
      '/target:winexe',
      `/out:${outPath}`,
      `/win32icon:${iconPath}`,
      '/reference:System.Windows.Forms.dll',
      csPath,
    ], { stdio: 'pipe' });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function copy(src, dest) {
  fs.cpSync(src, dest, { recursive: true, force: true });
}

function main() {
  if (!fs.existsSync(ELECTRON_DIST)) {
    console.error('找不到 Electron 运行时，请先执行 npm install');
    process.exit(1);
  }

  // 清空旧的 dist
  fs.rmSync(DIST, { recursive: true, force: true });
  fs.mkdirSync(APP_DATA, { recursive: true });

  // 1. 复制 Electron 运行时到二级 app/
  copy(ELECTRON_DIST, APP);

  // 2. 删除默认示例应用，放入我们的应用
  fs.rmSync(path.join(APP, 'resources', 'default_app.asar'), { force: true });
  for (const name of APP_FILES) {
    const src = path.join(ROOT, name);
    if (!fs.existsSync(src)) {
      console.error(`缺少打包文件：${name}`);
      process.exit(1);
    }
    copy(src, path.join(APP_DATA, name));
  }

  // 3. 复制生产依赖到 app/resources/app/node_modules/@esotericsoftware/
  const destScope = path.join(APP_DATA, 'node_modules', '@esotericsoftware');
  fs.mkdirSync(destScope, { recursive: true });
  for (const dep of PROD_DEPS) {
    copy(path.join(ROOT, 'node_modules', '@esotericsoftware', dep), path.join(destScope, dep));
  }

  // 4. 裁剪 locales，只保留中英文
  const localesDir = path.join(APP, 'locales');
  if (fs.existsSync(localesDir)) {
    for (const file of fs.readdirSync(localesDir)) {
      if (!KEEP_LOCALES.has(file)) {
        fs.rmSync(path.join(localesDir, file), { force: true });
      }
    }
  }

  // 5. 内层 exe 改名
  fs.renameSync(path.join(APP, 'electron.exe'), path.join(APP, INNER_EXE));

  // 6. 生成姆明图标并编译表层启动器
  const trayPng = fs.readFileSync(path.join(ROOT, 'assets', 'tray.png'));
  const ico = pngToIco(trayPng, 64);
  const icoPath = path.join(os.tmpdir(), `moomin-icon-${process.pid}.ico`);
  fs.writeFileSync(icoPath, ico);
  try {
    buildLauncher(icoPath, path.join(DIST, LAUNCHER_NAME));
  } finally {
    fs.rmSync(icoPath, { force: true });
  }

  // 7. 中文说明文件
  fs.writeFileSync(path.join(DIST, '使用说明.txt'), README_TEXT, 'utf8');

  console.log(`打包完成：dist/${LAUNCHER_NAME}（双击即可运行）`);
}

main();
