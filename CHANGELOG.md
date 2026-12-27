# 更新日志 · Changelog

[简体中文](#简体中文) · [English](#english)

## 简体中文

### v0.5.0 — 多窗口与跨窗口标签页、修复深色模式文字彩边

- **多窗口支持**：
  - 起始页操作栏新增「在新窗口打开」与「新建窗口」按钮；「最近使用」文档卡片新增悬停快捷按钮与右键菜单「在新窗口打开」（同时支持 `Shift + 点击` 与中键在新窗口打开）。
  - 「文件」菜单与命令面板新增「在新窗口中打开…」（`Ctrl+Alt+O`）、「新建窗口」（`Ctrl+Shift+N`）与「关闭窗口」；「退出」（`Ctrl+Q`）会依次确认所有窗口的未保存更改后再退出。
  - 修改设置、最近文件列表、阅读位置和签名会在所有已打开窗口之间实时同步，外部打开的 PDF 自动路由到最近活跃的窗口。
- **跨窗口标签页分离与合并**：
  - 存在多个标签页时，右键标签可点击「在新窗口中打开」分离该标签页；已有多个窗口时还可通过右键「移至其他窗口」直接转入指定窗口。
  - 将标签页拖出标签栏或窗口外松手即可在新窗口继续阅读（最大化窗口向下拖离标签栏同样支持，按 `Esc` 可取消）；将标签页拖到另一个 YAPR 窗口上方时实时显示外框提示与精确插入位置竖线，松手即转入对应窗口（若原窗口仅剩该标签页则自动关闭空窗口）。
  - 跨窗口转移标签页无损保留当前页码、滚动位置、缩放比例、页面布局、旋转角度、侧边栏状态、已输入密码、未保存批注/表单/页面修改及撤销重做历史。
- **修复深色与夜间模式在低 DPI 外接显示屏上的文字彩边**：
  - 在深色（反色）、夜间（保留图像）、棕褐与自定义双色模式下，页面画布（含高倍放大图块与快照截图）自动切换为纯灰度抗锯齿渲染，彻底消除 Windows ClearType RGB 亚像素经 `invert() hue-rotate(180deg)` 反相后在文字边缘产生的橙红/青蓝彩边；普通浅色模式继续保留原生 ClearType 锐利度。
  - 监听窗口在不同 DPI 缩放显示器间移动时的 `devicePixelRatio` 变化，自动按目标屏幕原生像素密度无闪烁重绘页面。

### v0.4.3 — 修复 Windows 触控板双指捏合缩放

- 修复 [#2](https://github.com/AlexEisie/YetAnotherPDFReader/issues/2) 中 Windows 11 触控板双指捏合无法缩放 PDF 正文的问题：在 Windows 上创建主窗口时启用 WebView2 捏合手势传递（同时保持关闭 WebView2 自带的 Ctrl+滚轮与快捷键缩放），让触控板捏合手势正常缩放 PDF。
- 修正触控板捏合与 `Ctrl` + 滚轮缩放时的指针中心锚定偏移（绕过 `pdf.js` 在定位滚动容器中的 `containerTopLeft` 与连续帧 `#refreshLocation` 漂移问题），无论侧栏是否打开都能以指针指向的内容为中心稳定放大和缩小。
- 区分触控板双指捏合与物理 `Ctrl` + 滚轮：触控板捏合按 1:1 比例平滑跟手缩放（并支持「缩放步长」设置），避免极小增量被舍入丢失或在最小/最大比例边界产生滞后；即使滚轮设为「缩放（Ctrl + 滚轮滚动）」，双指捏合仍正常缩放、按住 `Ctrl` 滚动仍正常滚动。
- 在工具栏、侧栏、起始页和弹窗等非正文区域双指捏合或按下缩放快捷键时，阻止 WebView 缩放整个应用界面；普通双指滚动保持不变。

### v0.4.2 — 删页提速、书签与页面标签

- 修复 [#1](https://github.com/AlexEisie/YetAnotherPDFReader/issues/1) 中的删页问题。连续删页、撤销和重做复用已打开的 PDF。删页后显示下一页，删到文档末尾时显示最后一页。
- 指向已删页面的书签会一起删除。仍有目标的子书签提升一级，其他页面的标签和批注跟随页面。
- 普通 PDF 删页后保存会清理不再引用的资源。共享图片、字体等会保留，文件能缩小多少取决于内容。加密或带数字签名的 PDF 仍增量保存，旧内容可能留在文件中。
- 在书签栏为当前页添加书签，悬停点铅笔或按 `F2` 重命名。右键单个缩略图可编辑页面标签，留空恢复为实际页码。

- **macOS Intel 版本**：Intel 芯片的 Mac 改为在运行时加载官方 ONNX Runtime，提供 Intel 版 dmg。
- **Linux ARM64 版本**：提供 ARM64 的 deb、rpm 和 AppImage（树莓派 4/5 的 64 位系统等）。
- 所有安装包改由 GitHub Actions 自动构建和发布；文件名包含平台和架构，例如 `YetAnotherPDFReader_x.y.z_windows_x64-setup.exe`、`_macos_arm64.dmg`、`_linux_arm64.deb`。

### v0.4.1 — 新图标

- 全新的应用图标，用于程序窗口、任务栏、开始页和「关于」页面；Windows 安装程序也改用应用图标。
- **macOS 版本**（Apple 芯片，macOS 13.4 及以上）：由 GitHub Actions 构建的 dmg，暂未经过 Apple 公证。

### v0.4.0 — 使用说明、检查更新与新功能介绍

- **应用内使用说明**（`F1`，或「帮助 ▸ 使用说明」、开始页按钮）：10 个主题介绍各项功能，支持搜索；说明旁的按钮可以直接打开对应功能；快捷键列表随自定义设置实时更新。
- **检查更新**：「帮助 ▸ 检查更新」显示新版本的更新说明，并按安装方式（安装版、便携版、deb、rpm、AppImage）给出下载链接；可以跳过某个版本。
  - 可在设置或「关于」中开启每天 / 每周自动检查，发现新版本时显示通知。默认关闭，只访问 GitHub，不发送任何个人数据。
- **新功能介绍**：更新后第一次启动时，分条列出从上次使用的版本到当前版本的主要变化；也可以从「帮助 ▸ 新功能介绍」查看。
- 「关于」页面整合了版本信息、项目链接、数据和日志文件夹、开源许可。

### v0.3.0 — 离线文字识别（OCR）

- **离线文字识别（OCR）**：采用 PaddleOCR PP-OCRv6 tiny 与 ONNX Runtime，在本机运行，支持中文和英文。
  - 「框选识别文字」（`Ctrl+Alt+T`）：框选区域后查看、修改并复制识别结果。
  - 「文字识别（OCR）」：为扫描件添加不可见的文字层，使其可以搜索、选择和复制；默认跳过已有文字的页面，可随时取消。
  - 打开扫描文档时自动提示进行识别。
  - 选型与实测数据见 [docs/ocr.md](docs/ocr.md)。
- 安装包增大到约 15 MB，增加的部分是离线 OCR 引擎。

### v0.2.0 — 页面编辑、合并、水印与密码保护

**新功能**

- **页面管理**（`Ctrl+Shift+O`）：在大缩略图网格中管理页面，缩略图大小可调。
  - 单击、Ctrl / Shift+单击多选，方向键浏览，拖动排序；拖到窗口边缘时自动滚动。
  - 悬停时显示旋转、删除按钮，页面之间的「+」可在该处插入；最后一格是「添加页面」。
  - 右键菜单和快捷键：`R` 旋转、`Ctrl+D` 复制、`Delete` 删除、`Esc` 退出。
  - 可以从资源管理器把 PDF 或图片直接拖到两页之间插入。
- **合并多个 PDF 和图片**：一次插入多个文件（JPG、PNG、WebP、GIF、BMP），可调整顺序，并为每个 PDF 选择页码范围。
  - 图片可保持原始尺寸，或适应 A4、Letter、当前页尺寸，可选边距，横竖方向自动匹配。
  - JPEG 照片不重新压缩，并按 EXIF 方向自动摆正。
- **旋转与翻转**：旋转选中页面或全部页面（顺时针、逆时针、180°）；水平或垂直翻转页面，批注位置同步调整。
- **复制、替换、拆分**：复制页面（连同批注）；用其他 PDF 或图片替换页面；按每 N 页、平均分成 N 份或自定义范围拆分文档。
- **水印**：文字水印（支持中文、多行、加粗、颜色）或图片水印。
  - 可调不透明度、角度，位置可选九宫格中的一格或平铺整页，可置于内容上方或下方。
  - 实时预览，并记住上次的设置。
- **密码保护**：AES-256 加密。
  - 可设置打开密码，或用权限密码限制打印、复制、批注和修改。
  - 有密码强度提示；输入权限密码可在本次会话中解除限制；可一键移除保护。
  - 保存前都可以撤销。

**新平台**

- **Linux 版本**：提供 deb、rpm 和 AppImage（x86_64，glibc 2.35+）。

**改进**

- 加密文档在页面操作或撤销后不再重复要求输入密码。
- 剪贴板被其他程序短暂占用时，截图会自动重试复制；在 Linux 上截图会一直留在剪贴板中。
- README 新增页面管理、水印和密码保护的截图与说明。

### v0.1.0 — 首个 Windows 版本

- 多标签阅读、多种页面布局、书签和缩略图、全文搜索、夜间阅读模式。
- 完整的批注与签名，可编辑文件中原有的批注；页面整理；增量保存。
- 框选截图、9 种界面语言、命令面板、自定义快捷键。
- 安装版、MSI 和便携版。

## English

### v0.5.0 — Multi-window tabs and dark-mode text fringing fix

- **Multi-window support**:
  - Added *Open in New Window* and *New Window* actions on the Start Page, plus a hover quick action, context menu (`Open in New Window`), and `Shift+click` / middle-click support on Recent document cards.
  - Added *Open in New Window…* (`Ctrl+Alt+O`), *New Window* (`Ctrl+Shift+N`) and *Close Window* to the File menu and Command Palette; *Exit* (`Ctrl+Q`) prompts across all open windows with unsaved changes before quitting.
  - Settings, recent files, view states and saved signatures now synchronise live across all open windows, and externally opened PDFs route to the most recently focused window.
- **Cross-window tab tear-off & merging**:
  - Right-click any tab when multiple tabs are open to choose *Open in New Window*, or choose *Move to Another Window* whenever another YAPR window is open.
  - Drag a tab out of the tab bar or window bounds to continue reading it in a new window (including pulling down from a maximised window; press `Esc` to cancel), and drag a tab onto another YAPR window—with live drop overlay and exact tab-bar insertion indicator—to transfer it there (auto-closing the source window if it was its only tab).
  - Cross-window transfers losslessly preserve page, scroll position, zoom, layout, rotation, sidebar state, unlocked passwords, unsaved annotations/forms/page edits and full undo/redo history.
- **Fixed dark/night-mode text colour fringes on external displays**:
  - Automatically switch PDF page canvases (including high-zoom detail tiles and page-coloured snapshots) to pure grayscale text antialiasing in Dark, Night, Sepia and Custom colour modes, eliminating the orange/cyan fringes caused when Windows ClearType RGB subpixel AA is reversed by `invert() hue-rotate(180deg)` while keeping native ClearType sharpness in Normal mode.
  - Automatically re-render visible pages without flicker when a window moves between displays with different DPI scaling factors.

### v0.4.3 — Fix Windows touchpad pinch-to-zoom

- Fixed [#2](https://github.com/AlexEisie/YetAnotherPDFReader/issues/2) where two-finger touchpad pinch-to-zoom did not zoom PDF pages on Windows 11: enable WebView2 pinch gesture delivery when creating the Windows main window while keeping WebView2's built-in Ctrl+wheel and keyboard zoom disabled, so touchpad pinches reach and zoom the PDF.
- Fixed pointer-centred zoom anchoring for both touchpad pinch and `Ctrl` + wheel (avoiding pdf.js's `containerTopLeft` offset and consecutive-frame `#refreshLocation` drift), keeping the content under the pointer stationary whether the sidebar is open or closed.
- Distinguished browser-synthesised touchpad pinch events from physical `Ctrl` + wheel scrolling: touchpad pinch now tracks 1:1 smoothly (scaled by the Zoom step setting) with rounding-carry accumulation and clean clamping at min/max scale; when the mouse wheel is set to Zoom, touchpad pinch still zooms while physical `Ctrl` + wheel scrolls.
- Prevented pinch gestures and zoom hotkeys over the toolbar, sidebar, start page or dialogs from scaling the app chrome while leaving normal two-finger scrolling untouched.

### v0.4.2 — Faster page deletion, bookmarks and page labels

- Fixed page deletion issues reported in [#1](https://github.com/AlexEisie/YetAnotherPDFReader/issues/1). Delete, undo and redo reuse the open PDF. The viewer moves to the next page or the new last page.
- Bookmarks targeting deleted pages are removed. Surviving child bookmarks move up one level. Labels and comments stay with their pages.
- Saving after deletion reclaims unreferenced resources. The space saved depends on shared images, fonts and other content. Encrypted or digitally signed documents still use incremental updates and can retain earlier content.
- Add a bookmark for the current page in the sidebar. Click the pencil or press `F2` to rename a bookmark. Right-click a single thumbnail to edit its page label. Clear the label to restore the page number.

- **macOS Intel build**: Intel Macs load the official ONNX Runtime at run time; an Intel DMG is provided.
- **Linux ARM64 builds**: deb, rpm and AppImage for ARM64 (64-bit Raspberry Pi 4/5 systems and more).
- Every package is now built and published by GitHub Actions; file names include the platform and architecture, e.g. `YetAnotherPDFReader_x.y.z_windows_x64-setup.exe`, `_macos_arm64.dmg`, `_linux_arm64.deb`.

### v0.4.1 — New icon

- A new app icon for the window, the taskbar, the start page and the About page; the Windows installer now uses it too.
- **macOS build** (Apple silicon, macOS 13.4 or later): a DMG built by GitHub Actions; not notarized yet.

### v0.4.0 — User guide, update check and what's new

- **In-app user guide** (`F1`, *Help ▸ User Guide* or the start page): 10 topics with search; buttons next to the explanations open the features; the shortcut list follows your customisations.
- **Update check**: *Help ▸ Check for Updates* shows the release notes and the right download for how the app was installed (installer, portable, deb, rpm, AppImage); a version can be skipped.
  - Optional daily / weekly automatic check (in Settings or About) with a notification when a new version is out. Off by default; it only contacts GitHub and sends no personal data.
- **What's new**: the first start after an update lists the main changes of every version since the one you used before, one line each; also under *Help ▸ What's New*.
- The About page gathers the version, project links, data and log folders and licences.

### v0.3.0 — Offline text recognition (OCR)

- **Offline text recognition (OCR)** with PaddleOCR PP-OCRv6 tiny on ONNX Runtime, running locally, for Chinese and English.
  - *Recognize Text in Region* (`Ctrl+Alt+T`): drag over text, then check, edit and copy the result.
  - *Recognize Text (OCR)*: add an invisible text layer so scans can be searched, selected and copied; pages that already have text are skipped by default, and recognition can be cancelled.
  - Scanned documents are detected when opened.
  - Research and benchmark: [docs/ocr.md](docs/ocr.md#english).
- The installer grows to ~15 MB; the extra size is the offline OCR engine.

### v0.2.0 — Page editing, merging, watermarks and passwords

**New**

- **Page organizer** (`Ctrl+Shift+O`): manage pages in a large, resizable thumbnail grid.
  - Multi-select with Ctrl / Shift and the arrow keys; drag to reorder, with auto-scroll near the edges.
  - Hover buttons rotate or delete a page, and a "+" between pages inserts there; the last tile adds pages.
  - Context menu and shortcuts: `R` rotate, `Ctrl+D` duplicate, `Delete`, `Esc` to close.
  - Drop PDFs or pictures from Explorer between two pages to insert them.
- **Combine PDFs and pictures**: insert several files at once (JPG, PNG, WebP, GIF, BMP), reorder them and pick page ranges per PDF.
  - Pictures keep their own size or fit A4, Letter or the current page, with an optional margin and matching orientation.
  - JPEG photos are embedded unchanged and turned upright (EXIF).
- **Rotate and flip**: rotate selected or all pages (clockwise, counterclockwise, 180°); mirror pages horizontally or vertically, with comments moved along.
- **Duplicate, replace, split**: duplicate pages with their comments; replace pages by other PDFs or pictures; split a document every N pages, into N files or by custom ranges.
- **Watermarks**: text (CJK, several lines, bold, colour) or picture.
  - Opacity, angle, nine positions or tiled, above or behind the content.
  - Live preview, and the last settings are remembered.
- **Password protection**: AES-256.
  - Set an open password, or restrict printing, copying, comments and editing with a permissions password.
  - Strength meter; enter the permissions password to lift restrictions for the session; remove protection in one step.
  - Everything can be undone until you save.

**New platform**

- **Linux builds**: deb, rpm and AppImage (x86_64, glibc 2.35+).

**Improved**

- Protected documents no longer ask for their password again after page operations or undo.
- Snapshots retry when another program briefly holds the clipboard, and stay on the Linux clipboard.
- README: screenshots and descriptions of the organizer, watermarks and password protection.

### v0.1.0 — First Windows release

- Tabs, page layouts, bookmarks and thumbnails, full-text search, night reading modes.
- Full commenting and signatures, editable existing comments, page organisation, incremental saving.
- Region snapshots, 9 UI languages, command palette, customisable shortcuts.
- Installer, MSI and portable builds.
