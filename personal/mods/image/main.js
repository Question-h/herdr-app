// An image viewer pane: props { file } is the picture to show (forward slashes
// on Windows). image() only loads paths inside the app home, so the file is
// first copied to data/image-view/ under a fresh per-open name (a reopened
// file is always current, and GPUI's image cache is keyed by path), and stale
// copies older than a day are swept. Rendered with GPUI's default
// ObjectFit::Contain: scaled to fit the pane, aspect ratio kept.
//
// Zoom: the wheel scales around the fit size (a percentage of the pane, so
// Contain keeps the ratio); a trackpad pinch works too, and a double click
// resets. Above 100% the body turns into a scroll region so the oversized
// picture can be panned.
import { View, div, image } from "gpui-kit";
import { v_flex } from "gpui-base";
import { props, exec, appHome, theme } from "herdr";

const EXT = ["png", "jpg", "jpeg", "gif", "bmp", "webp", "svg", "ico", "tif", "tiff", "avif"];
const ZOOM_MIN = 0.2, ZOOM_MAX = 20, WHEEL_STEP = 1.1;

export default class Viewer extends View {
  init(_props, cx) {
    this.src = null; this.rel = null; this.ready = false; this.error = null; this.zoom = 1;
    const { file } = props() || {};
    if (!file) { this.error = "No file given (props: { file })"; return; }
    this.src = file.replace(/\\/g, "/");

    const ext = (this.src.split("/").pop().split(".").pop() || "").toLowerCase();
    if (!EXT.includes(ext)) { this.error = "Not an image: " + this.src; return; }

    // One copy per open keeps the shown bytes current (GPUI caches by path).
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
          `Copy-Item -LiteralPath ${q(this.src)} -Destination ${q(dst)}`]);
        if (r.code !== 0) throw new Error(r.stderr || "copy failed");
        this.ready = true;
      } catch {
        this.error = "Cannot show image: " + this.src;
      }
      cx.notify();
    });

    // Fire and forget: sweep copies older than a day.
    const q2 = "'" + (home + "/data/image-view").replace(/'/g, "''") + "'";
    exec("powershell", ["-NoProfile", "-Command",
      `Get-ChildItem -LiteralPath ${q2} -File -ErrorAction SilentlyContinue | Where-Object LastWriteTime -lt (Get-Date).AddDays(-1) | Remove-Item -Force -ErrorAction SilentlyContinue`]);
  }

  setZoom(z, cx) {
    const next = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z));
    if (next === this.zoom) return;
    this.zoom = next;
    cx.notify();
  }

  // The gestures live on the body itself: wheel/pinch zoom, double click reset.
  gestures(el) {
    return el
      .on_scroll_wheel((e, cx) => {
        if (e.delta.y < 0) this.setZoom(this.zoom * WHEEL_STEP, cx);
        else if (e.delta.y > 0) this.setZoom(this.zoom / WHEEL_STEP, cx);
      })
      .on_pinch((e, cx) => { if (e.delta) this.setZoom(this.zoom * (1 + e.delta), cx); })
      .on_click((e, cx) => { if (e.click_count === 2) this.setZoom(1, cx); });
  }

  render(_cx) {
    const t = theme();
    const name = this.src ? this.src.split("/").pop() : "Image";
    const pct = Math.round(this.zoom * 100);
    const title = this.ready && pct !== 100 ? `${name} · ${pct}%` : name;
    return v_flex().id("image").size_full().min_h(0).bg(t.background).text_color(t.foreground)
      .child(div().id("image-title").flex_none().px(12).py(8).text_size(12).text_color(t.muted).truncate().child(title))
      .when(this.error !== null, el => el.child(div().p(12).text_size(12).text_color(t.dim).child(this.error)))
      .when(this.error === null, el => el.child(this.body(t)));
  }

  body(t) {
    if (!this.ready) return this.gestures(div().id("image-body").flex_1().min_h(0).flex().items_center().justify_center())
      .child(div().text_size(12).text_color(t.dim).child("Loading…"));
    const size = `${Math.round(this.zoom * 100)}%`;
    const img = this.zoom === 1 ? image(this.rel).size_full() : image(this.rel).w(size).h(size);
    if (this.zoom > 1) return this.gestures(div().id("image-body").flex_1().min_h(0).overflow_scroll())
      .child(img);
    return this.gestures(div().id("image-body").flex_1().min_h(0).flex().items_center().justify_center())
      .child(img);
  }
}
