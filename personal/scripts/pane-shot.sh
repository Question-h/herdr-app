#!/usr/bin/env bash
# pane-shot.sh — 把一个 herdr-app pane 截成 PNG。
#
# 原理（零二进制改动，纯命令组合）：
#   记住当前视图 → 切到目标 pane 所在 tab → pane.zoom 单 pane →
#   切到极简布局 shot（只有 pane 区，无侧栏/tab 栏）→ herdr-app shot 整窗截图 →
#   逐项还原旧视图。
#
# 用法: pane-shot.sh <pane-id | terminal 地址> [out.png]
#   out.png 默认 pane-YYYYmmdd-HHMMSS.png（当前目录）
#
# 依赖: herdr-app 在 PATH；python（解析 ls/status 的 JSON）；git-bash 的 cygpath
# 前提: ~/.config/herdr-app/layouts/shot.json 已就位（personal/layouts/shot.json 部署）
#
# 已知限制:
#   - 截图瞬间窗口视图会切换再还原（约 0.5~1s，肉眼可见闪一下）
#   - pane.zoom 会 focus 目标 pane → 该 pane 被标记已读（通知角标清掉）
#   - 目标 pane 若本来就在 zoom 态，脚本无法感知（CLI 不暴露 zoomed），
#     zoom 开关会把它取消，截图会带出同 tab 的其他 pane
#   - 截图时若开着弹窗/palette（overlay/float），会拍进去
#   - 只支持 terminal pane（mod pane 不在 herdr-app ls 里，无法定位）
set -euo pipefail

PANE="${1:?usage: pane-shot.sh <pane-id | terminal> [out.png]}"
OUT="${2:-pane-$(date +%Y%m%d-%H%M%S).png}"
SHOT_LAYOUT="shot"

command -v herdr-app >/dev/null 2>&1 || { echo "pane-shot: herdr-app not in PATH" >&2; exit 1; }
command -v python >/dev/null 2>&1 || { echo "pane-shot: python not in PATH" >&2; exit 1; }

# 输出路径转成 Windows 绝对路径（herdr-app 是原生程序，不认 /d/... 的 MSYS 路径）
mkdir -p "$(dirname "$OUT")"
if command -v cygpath >/dev/null 2>&1; then
  OUT_ABS=$(cygpath -m --absolute "$OUT")
else
  OUT_ABS=$(python -c 'import os,sys;print(os.path.abspath(sys.argv[1]))' "$OUT")
fi

# ---- 1. 定位 pane：找 space/tab/同 tab pane 数 --------------------------------
LOC=$(python - "$PANE" <<'EOF'
import json, subprocess, sys
want = sys.argv[1]
d = json.loads(subprocess.run(["herdr-app", "ls"], capture_output=True, text=True).stdout)
for s in d.get("spaces", []):
    for t in s.get("tabs", []):
        for term in t.get("terminals", []):
            if term.get("pane") == want or term.get("terminal") == want:
                print(term["pane"], s["id"], t["id"], len(t["terminals"]))
                sys.exit(0)
sys.exit("pane not found: " + want)
EOF
) || { echo "pane-shot: pane not found: $PANE" >&2; exit 1; }
read -r PANE_ID SPACE_ID TAB_ID N_PANES <<< "$LOC"

# ---- 2. 记住旧视图（用于还原） --------------------------------------------------
STATUS=$(herdr-app status)
OLD_SPACE=$(python -c 'import json,sys;print(json.load(sys.stdin).get("space",""))' <<<"$STATUS")
OLD_TAB=$(python -c 'import json,sys;print(json.load(sys.stdin).get("tab",""))' <<<"$STATUS")
OLD_LAYOUT=$(python -c 'import json,sys;print(json.load(sys.stdin).get("layout","main"))' <<<"$STATUS")
OLD_FOCUS=$(python -c 'import json,sys;print(json.load(sys.stdin).get("focused_pane",""))' <<<"$STATUS")

ZOOMED=0
restored=0
restore() {
  [ "$restored" = 1 ] && return
  restored=1
  # 逆序还原；任何一步失败都继续后面的步骤
  [ "$OLD_LAYOUT" != "$SHOT_LAYOUT" ] && herdr-app do layout.switch --name "$OLD_LAYOUT" >/dev/null 2>&1 || true
  [ "$ZOOMED" = 1 ] && herdr-app do pane.zoom --pane "$PANE_ID" >/dev/null 2>&1 || true
  [ -n "$OLD_TAB" ] && [ "$OLD_TAB" != "$TAB_ID" ] && herdr-app do tab.select --id "$OLD_TAB" >/dev/null 2>&1 || true
  [ -n "$OLD_SPACE" ] && [ "$OLD_SPACE" != "$SPACE_ID" ] && herdr-app do space.select --id "$OLD_SPACE" >/dev/null 2>&1 || true
  [ -n "$OLD_FOCUS" ] && [ "$OLD_FOCUS" != "$PANE_ID" ] && herdr-app do pane.focus --pane "$OLD_FOCUS" >/dev/null 2>&1 || true
}
trap restore EXIT

# ---- 3. 切过去 + zoom + 极简布局 + 截图 ----------------------------------------
[ "$OLD_SPACE" != "$SPACE_ID" ] && herdr-app do space.select --id "$SPACE_ID" >/dev/null
[ "$OLD_TAB" != "$TAB_ID" ] && herdr-app do tab.select --id "$TAB_ID" >/dev/null
if [ "$N_PANES" -gt 1 ]; then
  herdr-app do pane.zoom --pane "$PANE_ID" >/dev/null
  ZOOMED=1
fi
herdr-app do layout.switch --name "$SHOT_LAYOUT" >/dev/null
sleep 0.25   # 等一帧渲染落定

herdr-app shot "$OUT_ABS"

# ---- 4. 还原（trap 兜底） ------------------------------------------------------
restore
trap - EXIT

echo "pane-shot: $PANE_ID -> $OUT_ABS"
