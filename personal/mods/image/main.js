// An image viewer pane: props { file } is the picture to show (forward slashes
// on Windows). image() only loads paths inside the app home, so the file is
// first copied to data/image-view/ under a fresh per-open name (a reopened
// file is always current, and GPUI's image cache is keyed by path); the same
// PowerShell pass reads the picture's pixel size, and stale copies older than
// a day are swept.
//
// The pane is a manual viewport: the picture sits absolutely positioned and
// the mod owns zoom (this.zoom) and origin (this.ox/oy — null means
// centered). The wheel and trackpad pinch zoom anchored on the pointer
// (the point under the cursor stays under it), the left button drags the
// picture around (grab cursors), and a double click resets. Axes where the
// drawing is smaller than the pane stay centered; larger ones clamp so an
// edge never leaves a gap. Event positions are window px, layout lengths are
// not: they are divided by settings().zoom before use.
// Without a pixel size (svg/ico decode failures) the pane falls back to
// Contain-style size_full with no zoom gestures.
import { View, div, image } from "gpui-kit";
import { v_flex } from "gpui-base";
import { props, exec, appHome, theme, settings } from "herdr";

const EXT = ["png", "jpg", "jpeg", "gif", "bmp", "webp", "svg", "ico", "tif", "tiff", "avif"];
const ZOOM_MIN = 0.2, ZOOM_MAX = 20, WHEEL_STEP = 1.1;

export default class Viewer extends View {
  init(_props, cx) {
    this.src = null; this.rel = null; this.ready = false; this.error = null;
    this.zoom = 1; this.ox = null; this.oy = null;   // origin, null = centered
    this.iw = 0; this.ih = 0;   // the picture's pixels (0 = unknown)
    this.bw = 0; this.bh = 0;   // the body's layout px
    this.drag = null;           // { mx, my, ox, oy } while the left button pans
    const { file } = props() || {};
    if (!file) { this.error = "No file given (props: { file })"; return; }
    this.src = file.replace(/\\/g, "/");

    const ext = (this.src.split("/").pop().split(".").pop() || "").toLowerCase();
    if (!EXT.includes(ext)) { this.error = "Not an image: " + this.src; return; }

    // One copy per open keeps the shown bytes current (GPUI caches by path);
    // the same pass reads the picture's size for the viewport math. Copy-Item
    // keeps the source's LastWriteTime, so the copy is touched to now — an old
    // source would otherwise make its fresh copy look a day stale to the sweep
    // below and get deleted out from under this very exec (FromFile misses).
    const stamp = Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
    this.rel = `data/image-view/i-${stamp}.${ext}`;
    const home = appHome().replace(/\\/g, "/");
    const dst = `${home}/${this.rel}`;

    cx.spawn(async cx => {
      try {
        // PowerShell reads curly single quotes as quotes too, so they're doubled like '.
        const q = s => "'" + s.replace(/['‘’‚‛]/g, "$&$&") + "'";
        const r = await exec("powershell", ["-NoProfile", "-Command",
          `New-Item -ItemType Directory -Force -Path ${q(home + "/data/image-view")} | Out-Null; ` +
          `Copy-Item -LiteralPath ${q(this.src)} -Destination ${q(dst)}; ` +
          `(Get-Item -LiteralPath ${q(dst)}).LastWriteTime = Get-Date; ` +
          `Add-Type -AssemblyName System.Drawing; ` +
          `$i = [System.Drawing.Image]::FromFile(${q(dst)}); ` +
          `Write-Output ($i.Width.ToString() + 'x' + $i.Height.ToString()); $i.Dispose()`]);
        if (r.code !== 0) throw new Error(r.stderr || "copy failed");
        const m = (r.stdout ?? "").match(/(\d+)\s*x\s*(\d+)/i);
        if (m) { this.iw = +m[1]; this.ih = +m[2]; }
        this.ready = true;
      } catch {
        this.error = "Cannot show image: " + this.src;
      }
      cx.notify();
    });

    // Fire and forget: sweep copies older than a day — by CreationTime, never
    // LastWriteTime: a copy briefly exists with the source's old mtime before
    // the touch above lands, and a concurrent sweep from another open could
    // delete it in that window (a fresh file's creation time is always now).
    const q2 = "'" + (home + "/data/image-view").replace(/'/g, "''") + "'";
    exec("powershell", ["-NoProfile", "-Command",
      `Get-ChildItem -LiteralPath ${q2} -File -ErrorAction SilentlyContinue | Where-Object CreationTime -lt (Get-Date).AddDays(-1) | Remove-Item -Force -ErrorAction SilentlyContinue`]);
  }

  // Window px (event positions, on_size_change sizes) -> layout px.
  lp(win) {
    const z = settings()?.zoom;
    return z ? win / z : win;
  }

  // Contain fit scale for the known picture size.
  fit() {
    return this.iw && this.bw ? Math.min(this.bw / this.iw, this.bh / this.ih) : 1;
  }

  drawSize() {
    const s = this.fit();
    return { dw: this.iw * s * this.zoom, dh: this.ih * s * this.zoom };
  }

  // The settled origin: centered where null or where the drawing is smaller
  // than the pane on that axis, clamped to [pane - drawing, 0] otherwise.
  origin(dw, dh) {
    if (this.ox === null || this.oy === null) {
      this.ox = (this.bw - dw) / 2; this.oy = (this.bh - dh) / 2;
    } else {
      this.ox = dw >= this.bw ? Math.min(0, Math.max(this.bw - dw, this.ox)) : (this.bw - dw) / 2;
      this.oy = dh >= this.bh ? Math.min(0, Math.max(this.bh - dh, this.oy)) : (this.bh - dh) / 2;
    }
    return { ox: this.ox, oy: this.oy };
  }

  reset(cx) {
    this.zoom = 1; this.ox = null; this.oy = null; this.drag = null;
    cx.notify();
  }

  // Zoom by `factor`, keeping the pane point (mx, my) on the same picture
  // point: origin' = m - (m - origin) * ratio.
  zoomAt(mx, my, factor, cx) {
    const { dw, dh } = this.drawSize();
    const { ox, oy } = this.origin(dw, dh);
    const next = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, this.zoom * factor));
    if (next === this.zoom) return;
    const r = next / this.zoom;
    this.zoom = next;
    this.ox = mx - (mx - ox) * r;
    this.oy = my - (my - oy) * r;
    cx.notify();
  }

  // The gestures live on the body: wheel/pinch zoom anchored on the pointer,
  // left-button drag to pan, double click reset.
  gestures(el) {
    return el
      .on_size_change((s, cx) => {
        const bw = this.lp(s.width), bh = this.lp(s.height);
        if (bw !== this.bw || bh !== this.bh) { this.bw = bw; this.bh = bh; cx.notify(); }
      })
      .on_scroll_wheel((e, cx) => {
        if (!e.local_position) return;
        const { x, y } = e.local_position;
        this.zoomAt(this.lp(x), this.lp(y), e.delta.y < 0 ? WHEEL_STEP : 1 / WHEEL_STEP, cx);
      })
      .on_pinch((e, cx) => {
        if (!e.delta || !e.local_position) return;
        const { x, y } = e.local_position;
        this.zoomAt(this.lp(x), this.lp(y), 1 + e.delta, cx);
      })
      .on_click((e, cx) => { if (e.click_count === 2) this.reset(cx); })
      .on_mouse_down("left", (e, cx) => {
        cx.stop_propagation();
        this.drag = { mx: this.lp(e.position.x), my: this.lp(e.position.y),
          ox: this.curOx ?? this.ox, oy: this.curOy ?? this.oy };
      })
      .on_mouse_move((e, cx) => {
        if (e.pressed_button !== "left") { this.drag = null; return; }
        if (!this.drag) return;
        const x = this.lp(e.position.x), y = this.lp(e.position.y);
        this.ox = this.drag.ox + (x - this.drag.mx);
        this.oy = this.drag.oy + (y - this.drag.my);
        cx.notify();
      })
      .on_mouse_up("left", (_e, cx) => { if (this.drag) { this.drag = null; cx.notify(); } });
  }

  render(_cx) {
    const t = theme();
    const name = this.src ? this.src.split("/").pop() : "Image";
    const pct = Math.round(this.zoom * 100);
    const title = this.ready && this.iw && pct !== 100 ? `${name} · ${pct}%` : name;
    return v_flex().id("image").size_full().min_h(0).bg(t.background).text_color(t.foreground)
      .child(div().id("image-title").flex_none().px(12).py(8).text_size(12).text_color(t.muted).truncate().child(title))
      .when(this.error !== null, el => el.child(div().p(12).text_size(12).text_color(t.dim).child(this.error)))
      .when(this.error === null, el => el.child(this.body(t)));
  }

  body(t) {
    if (!this.ready) return this.gestures(div().id("image-body").flex_1().min_h(0).flex().items_center().justify_center())
      .child(div().text_size(12).text_color(t.dim).child("Loading…"));
    // Unknown size (svg/ico that System.Drawing cannot open): plain Contain.
    if (!this.iw) return this.gestures(div().id("image-body").flex_1().min_h(0).flex().items_center().justify_center())
      .child(image(this.rel).size_full());
    const { dw, dh } = this.drawSize();
    const { ox, oy } = this.origin(dw, dh);
    this.curOx = ox; this.curOy = oy;   // what a drag starts from
    const img = image(this.rel).w(dw).h(dh).absolute().left(ox).top(oy);
    return this.gestures(div().id("image-body").flex_1().min_h(0).relative().overflow_hidden()
      .when(this.drag, el => el.cursor_grabbing()).when(!this.drag, el => el.cursor_grab()))
      .child(img);
  }
}
