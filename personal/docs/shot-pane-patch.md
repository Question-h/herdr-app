# shot --pane 补丁（personal 分支自维护，非上游 PR）

## 功能

`herdr-app shot [file.png] [--pane <pane-id | terminal地址>]` —— 导出指定 pane 区域的渲染帧：
零干扰（不 zoom / 不切布局 / 不标记已读 / 零闪烁）、像素级渲染帧、不受遮挡影响、支持 mod pane 与开着的 overlay slot。
pane 在后台 tab 时报错 `pane ... is not visible in the shown tab`。
**无路径参数时自动命名**：`--pane` 时 `<pane名>-<本地yyyyMMdd-HHmmss>.png`（pane.rename 名 ?? id，slug 化；GetLocalTime/localtime_r），无 `--pane` 时仍是 herdr-shot.png。右键菜单的 Screenshot tab 走同一条命令（PS 跳板）。

## 改动点（commits `dc04bd6` + `cd32435`）

1. `src/control.rs`：CLI 解析 `--pane`（与路径参数顺序无关）+ usage 更新；
   默认名生成（slug + 本地时间 + `pane_name()` 一条 ls 查 pane.rename 名——**必须独立连接**，
   socket 每连接一条 JSON 行，同流连发两条 = "window hung up"）；
   `save_shot` 加 `crop: Option<(u32,u32,u32,u32)>`（图像像素 xywh，None=整窗），crop 手工行拷贝 RGBA（Cow）。
2. `src/window.rs`（shot IPC handler）：`cmd.pane` → `model.pane_of(地址)`（也接受 pane id 本身）
   → 查 `self.bounds`（**现成的**：render_node 的 canvas 每帧记录每个 Node 的逻辑像素 bounds）
   → `bounds.to_device_pixels(window.scale_factor())` 换物理像素 → crop。
   pane 字段存在但 bounds 查不到 = 不可见 → 错误回复。
3. `Cargo.toml`：windows-sys 加 `Win32_System_SystemInformation` feature（GetLocalTime）。
4. **mod 里安全调用方式**：直接 `exec("herdr-app",…)` 死锁（坑21）；**隔一层 PowerShell 子进程可行**
   （`exec("powershell", ["-NoProfile","-Command","& '<exe绝对路径>' shot --pane '<p>' '<out>'"])`，探针实测）。

## 上游同步方式

personal 分支上的普通 commit；`rebase origin/master` 时随分支走（2 文件小补丁，冲突面小）。
上游若官方实现同类功能（shot 区域参数 / pane bounds API），删本补丁对齐官方。

## 编译（Windows）

```bash
# 前提：nightly 工具链（gpui-pre 用 unstable cold_path）、Zig 0.16（D:\herdr\zig）、libclang
export ZIG=/d/herdr/zig/zig.exe
export LIBCLANG_PATH="C:/Users/question/AppData/Local/Programs/Python/Python314/Lib/site-packages/clang/native"
cargo +nightly build --release        # 首次 ~20-40 分钟（ghostty zig ReleaseFast 很重）
```

- nightly（走 rsproxy 镜像）：`RUSTUP_DIST_SERVER=https://rsproxy.cn RUSTUP_UPDATE_ROOT=https://rsproxy.cn/rustup rustup toolchain install nightly --profile minimal`
- libclang（最轻）：`pip install libclang`，LIBCLANG_PATH 指其 native 目录
- `vendor/ghostty` 是 submodule：`git submodule update --init --depth 1 vendor/ghostty`
- **坑**：后台跑 cargo 管道 `| tail` 会吞 exit code（假 0）；winget 1.30 不支持 --proxy；rustup 官方源直连超时必须镜像

## 部署到本机（覆盖官方安装版）

官方 exe：`C:\Users\question\AppData\Local\Programs\herdr-app\herdr-app.exe`

```bash
# 备份一次（当前已备份：herdr-app.exe.official-0.1.21）
cp <官方>/herdr-app.exe <官方>/herdr-app.exe.official-<版本>
cp target/release/herdr-app.exe <官方>/
herdr-app do app.restart
```

官方自动更新 / 重装会覆盖补丁版——升级后重编译重覆盖（编译缓存全后增量很快）。
