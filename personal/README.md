# personal — 我们的 herdr-app 定制（不进上游）

这个分支存放 herdr-app 的个性化定制资产。**规则：`fix-*` 分支只放要进上游的
bugfix（走 PR）；这个分支只放个人定制，两者永不混。**

## 结构

```
personal/
├── mods/markdown/       自写 mod 成品（无上游基，直接放源码）
├── mods/image/          图片查看器（同上；files 点图片路由到这里）
├── mods/devices/        设备管理器面板（tree.ps1 走 cfgmgr32；标签栏 Devices 按钮打开）
├── patches/             克隆 mod 的增量（出厂文件 + patch = 克隆）
│   ├── tabs-fixed.patch       tabs + #1701 修复（PR 合并发版后删除此 patch）
│   ├── sheet-tabs-fixed.patch sheet-tabs + 同上 + Devices 按钮（Files 左边）
│   └── files-md.patch         files + markdown 预览联动
├── layouts/main-md.json  布局（引用上面的 mod 名）
├── layouts/shot.json     截图用极简布局（只有 pane 区，无侧栏/tab 栏）
└── scripts/
    ├── extract-patches.sh  改了正本克隆后，固化回 patch
    ├── adapt.sh            上游更新后重造克隆（checkout 上游文件 + apply patch + check）
    ├── deploy.sh           部署到 ~/.config/herdr-app 正本（layouts/*.json 一并部署）
    └── pane-shot.sh        pane 截图（切 shot 布局+zoom+整窗截图+还原；副本在 D:\herdr\pane-shot.sh）
```

## 工作流

```sh
git fetch origin && git rebase origin/master   # 跟上游：本目录是纯新增，永不冲突
sh personal/scripts/adapt.sh                   # 重造克隆 + herdr-app check
sh personal/scripts/deploy.sh                  # 部署正本，重启 app 生效
git push fork personal                         # 备份
```

## 各命令细节

- **adapt** 默认基于 `origin/master`，可传 ref（如 `v0.1.21`）打指定版本。
  patch 冲突时：报错的克隆名 + 手工改 `patches/<clone>.patch`（上游动了 patch
  锚点附近的代码，需要把 hunks 挪到新位置）。
- **deploy** 会先打印 build 基线。**基线不能新于本机 app 版本**（克隆引用的
  API 可能 app 还没有）。`--force` 跳过确认。
- **extract-patches** 默认基线 `v0.1.19`（现有克隆的原始基）。给正本克隆手改
  了功能后跑它，把改动固化成 patch 再 commit。

## 注意

- patch 只覆盖 `main.js`（三个克隆的 mod.json 与上游相同；svg 等资源上游自带）。
- `gpui-kit.d.ts`（830KB）和 `jsconfig.json` 是编辑器智能提示文件，不进 git、
  不进 build；正本里已有的留着即可，新机器想要就从 `~/.config/herdr-app/` 根
  目录拷。
- 出厂同名 mod 的正本改动会被 app 启动 sync 挪去 `<name>-edited`——所以一切
  对出厂文件的定制都必须走这里的 patch + 克隆改名路线（老坑 #10）。
- `pane-shot.sh` 是纯命令组合（不碰二进制）：限制见脚本头注释——截图瞬间视图
  会闪、目标 pane 被标记已读（zoom 会 focus）、已在 zoom 态的 pane 无法感知、
  mod pane 不支持（不在 `herdr-app ls` 里）。
- `mods/image/`：`image()` 只认 app home 相对路径，所以 mod 用 `exec` powershell
  把图拷进 `appHome()/data/image-view/`（每次打开独立命名，永远新鲜；>1 天的旧
  拷贝自动清）再渲染，默认 `ObjectFit::Contain` 等比。**坑：全新 mod 首次被
  tab.new 引用时可能渲染成空 pane**——app 的 mod watcher 还没装载它，touch 一下
  文件或重开 tab 即好（仅每个新 mod 一次）。
- **新 mod 部署后记得 `herdr-app check`**：mod.json 声明了 `link_handlers` 就必须
  有 `link.js`，否则 check 直接失败。
- **files-md 漂移防护（2026-12-11）**：pane cwd 的真相是 core 从 PEB 读的
  **前台进程** cwd（`hc get` 的 `foreground.cwd`，app 的 pane cwd 首选它）——
  py 脚本一 `os.chdir` 整个 Files 面板就跟着漂走。防护：cwd 移出当前根且
  `foreground.pid !== 终端根 pid`（程序在前台，非 shell）→ 面板钉住原根；
  shell 空闲 / agent pane（app/status）/ 换机器 / 移动在根内 → 照常跟随。
  判定走 mod 的 `hc(["get", addr])`，结果缓存 30s（防"用户后来真 cd 过去"被
  误冻，过期自动复查）。fail-open：hc 失败一律视为 deliberate 跟随。
  **查看器 pane 钉住**：焦点落到 mod pane（markdown/image 查看器，无终端无
  cwd）时不再回落 space.folder（用户目录），树保持原位。
- app 升级时机自己控：上游发版 → adapt（验证 patch 还能打上）→ 升 app →
  deploy。0.1.21+ 可在 Settings 里把更新模式设为 notify-only。
