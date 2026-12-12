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
// The gear (⚙) opens Settings: pick which types (classes) are visible — the
// choice filters both views, the filter input and the event log — and switch
// the hotplug monitor on: a rescan every 3s diffs the device list and logs
// inserted/removed devices to the Events view (new classes are visible by
// default; the hidden-types list is what persists). Each batch also posts a
// toast and plays a sound like the app's agent notifications ("done" when
// something was inserted, "blocked" for removals); the toast's click shows
// this panel, and Notifications can turn it off.
// Windows only (the panel shows the script's error elsewhere); data is local
// and refreshed on demand with the ↻ button.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { props, exec, appHome, checking, theme, notify, playSound } from "herdr";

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
    this.view = localStorage.getItem("devices.view") === "type" ? "type"
      : localStorage.getItem("devices.view") === "events" ? "events" : "conn";
    this.open = new Set();   // expanded node keys (conn view)
    this.openType = new Set();  // expanded class keys (type view)
    this.settings = false;   // the settings page is shown over the tree
    this.typeInfo = new Map();  // class key -> { label, count } (all classes)
    this.hidden = new Set();  // class keys turned off in Settings (persisted)
    try {
      const h = JSON.parse(localStorage.getItem("devices.hidden") ?? "[]");
      if (Array.isArray(h)) this.hidden = new Set(h);
    } catch { this.hidden = new Set(); }
    this.monitor = localStorage.getItem("devices.monitor") === "1";
    this.notifyOn = localStorage.getItem("devices.notify") !== "0";  // default on
    this.scan = null;        // last device list — the diff baseline for hotplug
    this.events = [];        // [{ t, k: "in"|"out", n, c }] newest first
    this.monitorTask = null;
    this.input = InputState.new({ placeholder: "Filter devices…" });
    this.input.on("change", (_e, cx) => cx.notify());
    if (!checking()) { this.refresh(cx); if (this.monitor) this.startMonitor(cx); }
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
        this.scan = this.list;   // baseline for the hotplug diff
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

  // The key a device's class is known by in Settings and the hidden set:
  // its GUID, or the registry name when the device carries no GUID.
  classKey(n) {
    return n.g || "n:" + (n.c || "Unknown");
  }

  visible(n) {
    return !this.hidden.has(this.classKey(n));
  }

  // A small header/settings pill.
  pill(id, label, on, action, tip) {
    const t = theme();
    return h_flex().id(id).h(20).px(8).flex_none().items_center().rounded(9)
      .text_size(11).cursor_pointer().tooltip(tip)
      .bg(on ? t.selected : "#00000000").text_color(on ? t.foreground : t.muted)
      .hover(s => s.bg(t.hover).text_color(t.foreground)).on_click(action).child(label);
  }

  toggleType(key, cx) {
    if (this.hidden.has(key)) this.hidden.delete(key); else this.hidden.add(key);
    this.saveTypes(cx);
  }

  allTypes(on, cx) {
    this.hidden = on ? new Set() : new Set(this.typeInfo.keys());
    this.saveTypes(cx);
  }

  saveTypes(cx) {
    localStorage.setItem("devices.hidden", JSON.stringify([...this.hidden]));
    this.build();
    cx.notify();
  }

  setMonitor(on, cx) {
    this.monitor = on;
    localStorage.setItem("devices.monitor", on ? "1" : "0");
    if (on) this.startMonitor(cx); else this.stopMonitor();
    cx.notify();
  }

  startMonitor(cx) {
    this.stopMonitor();
    // The mod runtime has no device-notification API, so the monitor polls:
    // one tree.ps1 scan every 3s, diffed against the previous list.
    this.monitorTask = cx.timer.every(3000, c => { this.poll(c); });
  }

  stopMonitor() {
    if (this.monitorTask) { this.monitorTask.cancel(); this.monitorTask = null; }
  }

  poll(cx) {
    cx.spawn(async cx => {
      try {
        const script = appHome().replace(/\\/g, "/") + "/mods/devices/tree.ps1";
        const r = await exec("powershell.exe",
          ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script],
          { timeout: 20000 });
        const out = (r.stdout ?? "").trim();
        if (r.code !== 0 || out.startsWith("ERR:")) return;
        const data = JSON.parse(out);
        const list = Array.isArray(data) ? data : (data.devices ?? null);
        if (!list) return;
        if (this.scan) {
          const prev = new Map(this.scan.map(e => [e.i, e]));
          const cur = new Map(list.map(e => [e.i, e]));
          // Log before this.map moves to the new scan, so removed devices
          // still resolve their class description from the old map.
          const ins = list.filter(e => !prev.has(e.i) && this.visible(e));
          const rem = this.scan.filter(e => !cur.has(e.i) && this.visible(e));
          for (const e of ins) this.events.unshift({ t: Date.now(), k: "in", n: e.n, c: this.classOf(e) });
          for (const e of rem) this.events.unshift({ t: Date.now(), k: "out", n: e.n, c: this.classOf(e) });
          if (this.events.length > 200) this.events.length = 200;
          if (ins.length || rem.length) this.announce(ins, rem);
        }
        this.scan = list;
        // A monitor pass doubles as a tree refresh.
        if (this.list) {
          this.list = list;
          this.map = Array.isArray(data) ? {} : (data.map ?? {});
          this.build();
        }
        cx.notify();
      } catch { /* quiet — the ↻ button is where scan errors surface */ }
    });
  }

  // One toast and one sound per scan batch, mirroring the app's own agent
  // notifications: "An agent finished" plays "done", "An agent needs you"
  // plays "blocked". A batch with any insertion reads as the happier kind.
  announce(ins, rem) {
    if (!this.notifyOn) return;
    const both = [...ins, ...rem];
    const names = both.slice(0, 3).map(e => e.n).join(" · ");
    const more = both.length > 3 ? ` · +${both.length - 3} more` : "";
    const title = ins.length && rem.length ? "Devices plugged and unplugged"
      : ins.length > 1 ? `${ins.length} devices plugged in`
      : ins.length ? "Device plugged in"
      : rem.length > 1 ? `${rem.length} devices unplugged`
      : "Device unplugged";
    notify({
      title,
      body: names + more,
      level: ins.length ? "success" : "warning",
      icon: "mods/devices/device.svg",
      action: { name: "layout.select", args: { stack: "panel-body", child: "devices" } },
    });
    playSound(ins.length ? "done" : "blocked");
  }

  setNotify(on, cx) {
    this.notifyOn = on;
    localStorage.setItem("devices.notify", on ? "1" : "0");
    cx.notify();
  }

  close() {
    this.stopMonitor();
  }

  // Nest the depth-first flat list: pop the stack until the parent depth.
  build() {
    if (!this.list) {   // Settings can flip a type before the first load
      this.nodes = []; this.roots = []; this.groups = [];
      this.typeInfo = new Map();
      return;
    }
    this.nodes = this.list.map((e, i) => ({ ...e, key: "n" + i, children: [] }));
    const stack = [], roots = [];
    for (const n of this.nodes) {
      while (stack.length && stack[stack.length - 1].d >= n.d) stack.pop();
      (stack.length ? stack[stack.length - 1].children : roots).push(n);
      stack.push(n);
    }
    this.roots = roots;
    if (!this.open.size) this.open = new Set(roots.map(r => r.key));
    // Class stats for the Settings page — every class, hidden ones too.
    const info = new Map();
    for (const n of this.nodes) {
      if (n.d === 0) continue;  // the machine itself is not a device
      const key = this.classKey(n);
      if (!info.has(key)) info.set(key, { label: this.classOf(n), count: 0 });
      info.get(key).count++;
    }
    this.typeInfo = info;
    // Connection view: a node stays when it is visible itself or still leads
    // down to a visible device — hidden parents remain as connectors rather
    // than orphaning the devices under them.
    const mark = n => { n.keep = this.visible(n) || n.children.some(mark); return n.keep; };
    roots.forEach(mark);
    const groups = new Map();
    for (const n of this.nodes) {
      if (n.d === 0 || !this.visible(n)) continue;
      const key = this.classKey(n);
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
    this.settings = false;   // picking a view leaves the settings page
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
      if (n.keep === false) continue;   // connection view: type-filtered out
      const isOpen = openSet.has(n.key);
      out.push(this.row(n, depth, t, isOpen, cx => this.toggle(openSet, n.key, cx)));
      if (isOpen && n.children.length) this.rows(n.children, depth + 1, out, openSet, t);
    }
    return out;
  }

  filterRows(t) {
    const q = (this.input.value() ?? "").trim().toLowerCase();
    if (!q) return null;
    const matches = this.nodes.filter(n => n.d > 0 && this.visible(n) &&
      ((n.n ?? "").toLowerCase().includes(q) || this.classOf(n).toLowerCase().includes(q) ||
       (n.i ?? "").toLowerCase().includes(q))).slice(0, MAX_ROWS);
    return matches.map(n => this.row(n, 0, t, false, () => {}, true));
  }

  // One Settings row: [✓] class label (device count).
  checkRow(key, info, t) {
    const on = !this.hidden.has(key);
    return h_flex().id("set-" + key).h(26).flex_none().pl(6).pr(8).gap(8).items_center()
      .rounded(6).cursor_pointer().hover(s => s.bg(t.hover))
      .on_click((_e, cx) => this.toggleType(key, cx))
      .child(div().w(14).h(14).flex_none().flex().items_center().justify_center().rounded(4)
        .border_1().border_color(on ? t.selected : t.border)
        .bg(on ? t.selected : "#00000000")
        .when(on, el => el.child(div().text_size(10).text_color(t.foreground).child("✓"))))
      .child(div().flex_1().min_w(0).truncate().child(info.label))
      .child(div().flex_none().text_size(11).text_color(t.dim).child(`${info.count}`));
  }

  settingsView(t) {
    const rows = [...this.typeInfo.entries()]
      .sort((a, b) => a[1].label.localeCompare(b[1].label))
      .map(([key, info]) => this.checkRow(key, info, t));
    return v_flex().id("devices-settings").flex_none().p(2)
      .child(h_flex().h(26).px(6).gap(6).items_center()
        .child(div().font_medium().child("Visible types"))
        .child(div().flex_1().min_w(0))
        .child(this.pill("types-all", "All", this.hidden.size === 0,
          (_e, cx) => this.allTypes(true, cx), "Show every type"))
        .child(this.pill("types-none", "None", this.hidden.size > 0 && this.hidden.size >= this.typeInfo.size,
          (_e, cx) => this.allTypes(false, cx), "Hide every type")))
      .children(rows.length ? rows
        : [div().p(8).text_size(12).text_color(t.dim).child("No devices loaded yet")])
      .child(h_flex().h(30).flex_none().mt(6).px(6).gap(8).items_center()
        .border_t(1).border_color(t.border)
        .child(div().font_medium().child("Hotplug monitor"))
        .child(div().flex_1().min_w(0))
        .child(this.pill("monitor", this.monitor ? "On" : "Off", this.monitor,
          (_e, cx) => this.setMonitor(!this.monitor, cx), "Rescan every 3s and log plug/unplug events")))
      .child(h_flex().h(30).flex_none().px(6).gap(8).items_center()
        .child(div().font_medium().child("Notifications"))
        .child(div().flex_1().min_w(0))
        .child(this.pill("hotplug-notify", this.notifyOn ? "On" : "Off", this.notifyOn,
          (_e, cx) => this.setNotify(!this.notifyOn, cx),
          "A toast and a sound for each plug/unplug batch, like agent notifications")))
      .child(div().flex_none().px(6).pb(6).text_size(11).text_color(t.dim)
        .child("Insertions and removals are logged to the Events view, filtered by the types visible above."));
  }

  eventRows(t) {
    if (!this.events.length) return [div().p(8).text_size(12).text_color(t.dim)
      .child(this.monitor ? "No plug/unplug events yet"
        : "Turn on the hotplug monitor in Settings (the gear) to record plug/unplug events")];
    const pad = n => (n < 10 ? "0" : "") + n;
    const fmt = ts => { const d = new Date(ts);
      return pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds()); };
    return this.events.slice(0, MAX_ROWS).map((e, i) =>
      h_flex().id("ev-" + i).h(24).flex_none().px(6).gap(8).items_center()
        .tooltip(`${e.c}${e.k === "in" ? " · inserted" : " · removed"}`)
        .child(div().flex_none().text_size(11).text_color(t.dim).child(fmt(e.t)))
        .child(div().flex_none().text_size(11)
          .text_color(e.k === "in" ? (t.success || t.foreground) : t.blocked)
          .child(e.k === "in" ? "+ inserted" : "− removed"))
        .child(div().flex_1().min_w(0).truncate().child(e.n))
        .child(div().flex_none().max_w(110).truncate().text_size(11).text_color(t.dim).child(e.c)));
  }

  render(_cx) {
    const t = theme();
    const bare = props()?.bare === true;
    return v_flex().id("devices").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(12.5)
      .when(!bare, el => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .child(h_flex().h(bare ? 32 : 42).flex_none().px(14).gap(8).items_center()
        .when(bare, el => el.text_size(12.5))
        .when(!bare, el => el.border_b(1).border_color(t.border))
        .child((bare ? div().font_medium() : div().font_semibold()).child("Devices"))
        .child(div().flex_1().min_w(0))
        .child(div().id("devices-settings").size(20).flex_none().flex().items_center().justify_center().rounded(5)
          .cursor_pointer().tooltip("Settings: visible types and the hotplug monitor")
          .bg(this.settings ? t.selected : "#00000000")
          .text_color(this.settings ? t.foreground : t.muted)
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { this.settings = !this.settings; cx.notify(); })
          .child(svg("mods/devices/gear.svg").size(13)))
        .child(this.pill("devices-conn", "Conn", this.view === "conn", (_e, cx) => this.setView("conn", cx), "Devices by connection"))
        .child(this.pill("devices-type", "Type", this.view === "type", (_e, cx) => this.setView("type", cx), "Devices by type"))
        .child(this.pill("devices-events", "Events", this.view === "events", (_e, cx) => this.setView("events", cx), "Hotplug events: plugged and unplugged devices"))
        .child(div().id("devices-refresh").size(20).flex_none().flex().items_center().justify_center().rounded(5)
          .cursor_pointer().text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
          .accessibility_label("Refresh").tooltip("Refresh")
          .on_click((_e, cx) => this.refresh(cx)).child(svg("mods/devices/refresh.svg").size(13).when(this.loading, el => el.spin(900)))))
      .when(!this.settings && this.view !== "events", el => el
        .child(h_flex().flex_none().px(8).pb(6)
          .child(div().id("devices-filter").flex_1().min_w(0).h(26).px(9).flex().items_center().rounded(7)
            .border_1().border_color(t.input).bg(t.background).cursor_text()
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .child(Input.new(this.input).h_full().text_size(12).text_color(t.foreground)))))
      .when(this.view === "events" && !this.settings, el => el
        .child(h_flex().flex_none().px(8).pb(6).gap(6).items_center()
          .child(div().flex_1().min_w(0))
          .child(this.pill("events-clear", "Clear", false,
            (_e, cx) => { this.events = []; cx.notify(); }, "Clear the event log"))
          .child(this.pill("events-monitor", this.monitor ? "Monitor on" : "Monitor off", this.monitor,
            (_e, cx) => this.setMonitor(!this.monitor, cx), "The hotplug monitor"))))
      .child(v_flex().id("devices-tree").flex_1().min_h(0).overflow_y_scrollbar().p(6)
        .when(this.settings, el => el.child(this.settingsView(t)))
        .when(!this.settings && this.view === "events", el => el.children(this.eventRows(t)))
        .when(!this.settings && this.view !== "events", el => el
          .when(this.loading && !this.list, el2 => el2.child(div().p(8).text_size(12).text_color(t.dim).child("Loading devices…")))
          .when(this.error !== null, el2 => el2.child(div().p(8).text_size(12).text_color(t.dim)
            .child("Cannot read the device tree: " + this.error)))
          .when(this.error === null && this.list !== null, el2 => {
            const filtered = this.filterRows(t);
            if (filtered) return el2.children(filtered.length ? filtered
              : [div().p(8).text_size(12).text_color(t.dim).child("No matching devices")]);
            return el2.children(this.view === "type"
              ? this.rows(this.groups, 0, [], this.openType, t)
              : this.rows(this.roots, 0, [], this.open, t));
          })));
  }
}
