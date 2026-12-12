// Device Manager panel: the machine's device tree, as Windows Device Manager
// shows it. tree.ps1 (beside this file) walks the live devnode tree from the
// root via cfgmgr32 and prints a flat depth-first device list plus a map of
// class GUID → localized class description (the labels Device Manager groups
// by, via SetupDiGetClassDescription); this view nests the list and shows it
// in either of Device Manager's two arrangements:
//   Conn — "Devices by connection": the hierarchy under the computer name
//   Type — "Devices by type": devices grouped under their localized class
// Problem devices (CM_PROB code != 0) are red with the code; a row's tooltip
// shows class and instance ID. A filter input lists matching devices flat.
// Windows only (the panel shows the script's error elsewhere); data is local
// and refreshed on demand with the ↻ button.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { props, exec, appHome, checking, theme } from "herdr";

// The CM_PROB codes people actually hit; anything else shows as its number.
const PROBLEM = {
  1: "not configured", 10: "cannot start", 12: "resource conflict", 14: "needs a restart",
  18: "reinstall the drivers", 21: "being removed", 22: "disabled", 24: "not present",
  28: "no driver installed", 31: "cannot load the drivers", 37: "driver failed",
  38: "driver error", 39: "driver error", 43: "stopped after reporting problems",
  45: "not connected", 52: "unsigned driver",
};
const MAX_ROWS = 1000;

export default class Devices extends View {
  init(_props, cx) {
    this.attempt = 0;
    this.list = null;        // flat [{d,n,c,g,i,p,f}] straight from the script
    this.map = {};           // class GUID -> localized class description
    this.nodes = [];         // same entries, keyed, with children (conn view)
    this.roots = [];         // top of the connection tree (the machine)
    this.groups = [];        // [{key,n,children}] class groups (type view)
    this.loading = false; this.error = null;
    this.view = localStorage.getItem("devices.view") === "type" ? "type" : "conn";
    this.open = new Set();   // expanded node keys (conn view)
    this.openType = new Set();  // expanded class keys (type view)
    this.input = InputState.new({ placeholder: "Filter devices…" });
    this.input.on("change", (_e, cx) => cx.notify());
    if (!checking()) this.refresh(cx);
  }

  refresh(cx, retry = true) {
    const attempt = ++this.attempt;
    this.loading = true; this.error = null;
    cx.spawn(async cx => {
      try {
        const script = appHome().replace(/\\/g, "/") + "/mods/devices/tree.ps1";
        const r = await exec("powershell.exe",
          ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script],
          { timeout: 60000 });
        if (attempt !== this.attempt) return;
        const out = (r.stdout ?? "").trim();
        if (r.code !== 0 || out.startsWith("ERR:")) {
          const why = out.startsWith("ERR:") ? out.slice(4) : (r.stderr ?? "");
          throw new Error(why.trim() || `powershell exited ${r.code}`);
        }
        const data = JSON.parse(out);
        this.list = Array.isArray(data) ? data : data.devices ?? null;
        this.map = Array.isArray(data) ? {} : data.map ?? {};
        this.build();
        this.loading = false;
      } catch (e) {
        if (attempt !== this.attempt) return;
        // One retry after 2s: a cold powershell/csc start (or a half-reloaded
        // app after its mods folder was replaced under it) can time out once.
        if (retry) { cx.timer.after(2000, c => this.refresh(c, false)); cx.notify(); return; }
        this.error = String(e?.message ?? e); this.list = null; this.loading = false;
      }
      cx.notify();
    });
  }

  // Device Manager's label for a node's class: the localized description
  // (class GUID → map), falling back to the registry class name.
  classOf(n) {
    // `||`: an empty registry class name is as good as none (some devices
    // have "" for both friendly and registry class) — show "Unknown".
    return this.map[n.g] || n.c || "Unknown";
  }

  // Nest the depth-first flat list: pop the stack until the parent depth.
  build() {
    this.nodes = this.list.map((e, i) => ({ ...e, key: "n" + i, children: [] }));
    const stack = [], roots = [];
    for (const n of this.nodes) {
      while (stack.length && stack[stack.length - 1].d >= n.d) stack.pop();
      (stack.length ? stack[stack.length - 1].children : roots).push(n);
      stack.push(n);
    }
    this.roots = roots;
    if (!this.open.size) this.open = new Set(roots.map(r => r.key));
    const groups = new Map();
    for (const n of this.nodes) {
      if (n.d === 0) continue;  // the machine itself is not a device
      const key = n.g || "n:" + (n.c || "Unknown");
      if (!groups.has(key)) groups.set(key, { label: this.classOf(n), items: [] });
      groups.get(key).items.push(n);
    }
    this.groups = [...groups.values()]
      .sort((a, b) => a.label.localeCompare(b.label))
      .map(g => ({
        // `n`, not `name`: row() reads node.n for every row, and a class
        // group with no `n` makes .child(undefined) throw on render.
        key: "c:" + g.label, n: g.label,
        children: g.items.sort((a, b) => (a.n ?? "").localeCompare(b.n ?? "")),
      }));
  }

  setView(view, cx) {
    this.view = view;
    localStorage.setItem("devices.view", view);
    cx.notify();
  }

  toggle(set, key, cx) {
    if (set.has(key)) set.delete(key); else set.add(key);
    cx.notify();
  }

  // One device/class row. Group rows (a name with children but no device
  // data) render medium; device rows show the problem code in red.
  row(node, depth, t, isOpen, onToggle, showClass = false) {
    const group = !node.i;                    // class groups carry no instance id
    const bad = node.p > 0;
    const cls = group ? "" : this.classOf(node);
    const tip = group ? `${node.children.length} devices`
      : `${cls ? cls + " · " : ""}${node.i}${bad ? ` · code ${node.p}: ${PROBLEM[node.p] ?? ""}` : ""}`;
    return h_flex().id(`dev-${node.key}`).h(26).flex_none().pl(6 + depth * 14).pr(8).gap(6).items_center()
      .rounded(6).cursor_pointer().hover(s => s.bg(t.hover)).tooltip(tip)
      .on_click((_e, cx) => onToggle(cx))
      .child(node.children.length
        ? svg(`mods/devices/chevron-${isOpen ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim)
        : div().w(12).flex_none())
      .child(div().flex_1().min_w(0).truncate()
        .when(group, el => el.font_medium())
        .text_color(bad ? t.blocked : t.foreground).child(node.n))
      .when(showClass && !group, el => el
        .child(div().flex_none().max_w(110).truncate().text_size(11).text_color(t.dim).child(cls)))
      .when(bad, el => el.child(div().flex_none().text_size(11).text_color(t.blocked).child("⚠ " + node.p)));
  }

  rows(nodes, depth, out, openSet, t) {
    for (const n of nodes) {
      if (out.length >= MAX_ROWS) break;
      const isOpen = openSet.has(n.key);
      out.push(this.row(n, depth, t, isOpen, cx => this.toggle(openSet, n.key, cx)));
      if (isOpen && n.children.length) this.rows(n.children, depth + 1, out, openSet, t);
    }
    return out;
  }

  filterRows(t) {
    const q = (this.input.value() ?? "").trim().toLowerCase();
    if (!q) return null;
    const matches = this.nodes.filter(n => n.d > 0 &&
      ((n.n ?? "").toLowerCase().includes(q) || this.classOf(n).toLowerCase().includes(q) ||
       (n.i ?? "").toLowerCase().includes(q))).slice(0, MAX_ROWS);
    return matches.map(n => this.row(n, 0, t, false, () => {}, true));
  }

  render(_cx) {
    const t = theme();
    const bare = props()?.bare === true;
    const count = this.list ? this.nodes.length - 1 : 0;
    const pill = (id, label, on, action, tip) => h_flex().id(id).h(20).px(8).flex_none().items_center().rounded(9)
      .text_size(11).cursor_pointer().tooltip(tip)
      .bg(on ? t.selected : "#00000000").text_color(on ? t.foreground : t.muted)
      .hover(s => s.bg(t.hover).text_color(t.foreground)).on_click(action).child(label);
    return v_flex().id("devices").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(12.5)
      .when(!bare, el => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .child(h_flex().h(bare ? 32 : 42).flex_none().px(14).gap(8).items_center()
        .when(bare, el => el.text_size(12.5))
        .when(!bare, el => el.border_b(1).border_color(t.border))
        .child((bare ? div().font_medium() : div().font_semibold()).child("Devices"))
        .child(div().flex_1().min_w(0))
        .child(div().text_size(bare ? 12.5 : 12).text_color(t.dim).child(count ? `${count}` : ""))
        .child(pill("devices-conn", "Conn", this.view === "conn", (_e, cx) => this.setView("conn", cx), "Devices by connection"))
        .child(pill("devices-type", "Type", this.view === "type", (_e, cx) => this.setView("type", cx), "Devices by type"))
        .child(div().id("devices-refresh").size(20).flex_none().flex().items_center().justify_center().rounded(5)
          .cursor_pointer().text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
          .accessibility_label("Refresh").tooltip("Refresh")
          .on_click((_e, cx) => this.refresh(cx)).child(svg("mods/devices/refresh.svg").size(13).when(this.loading, el => el.spin(900)))))
      .child(h_flex().flex_none().px(8).pb(6)
        .child(div().id("devices-filter").flex_1().min_w(0).h(26).px(9).flex().items_center().rounded(7)
          .border_1().border_color(t.input).bg(t.background).cursor_text()
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(Input.new(this.input).h_full().text_size(12).text_color(t.foreground))))
      .child(v_flex().id("devices-tree").flex_1().min_h(0).overflow_y_scrollbar().p(6)
        .when(this.loading && !this.list, el => el.child(div().p(8).text_size(12).text_color(t.dim).child("Loading devices…")))
        .when(this.error !== null, el => el.child(div().p(8).text_size(12).text_color(t.dim)
          .child("Cannot read the device tree: " + this.error)))
        .when(this.error === null && this.list !== null, el => {
          const filtered = this.filterRows(t);
          if (filtered) return el.children(filtered.length ? filtered
            : [div().p(8).text_size(12).text_color(t.dim).child("No matching devices")]);
          return el.children(this.view === "type"
            ? this.rows(this.groups, 0, [], this.openType, t)
            : this.rows(this.roots, 0, [], this.open, t));
        }));
  }
}
