# personal — 我们的 herdr-app 定制（不进上游）

这个分支存放 herdr-app 的个性化定制资产。**规则：`fix-*` 分支只放要进上游的
bugfix（走 PR）；这个分支只放个人定制，两者永不混。**

## 结构

```
personal/
├── mods/markdown/       自写 mod 成品（无上游基，直接放源码）
├── patches/             克隆 mod 的增量（出厂文件 + patch = 克隆）
│   ├── tabs-fixed.patch       tabs + #1701 修复（PR 合并发版后删除此 patch）
│   ├── sheet-tabs-fixed.patch sheet-tabs + 同上
│   └── files-md.patch         files + markdown 预览联动
├── layouts/main-md.json  布局（引用上面的 mod 名）
└── scripts/
    ├── extract-patches.sh  改了正本克隆后，固化回 patch
    ├── adapt.sh            上游更新后重造克隆（checkout 上游文件 + apply patch + check）
    └── deploy.sh           部署到 ~/.config/herdr-app 正本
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
- app 升级时机自己控：上游发版 → adapt（验证 patch 还能打上）→ 升 app →
  deploy。0.1.21+ 可在 Settings 里把更新模式设为 notify-only。
