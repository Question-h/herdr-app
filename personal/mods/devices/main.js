// Device Manager panel: the machine's device tree, as Windows Device Manager
// shows it. tree.ps1 (beside this file) walks the live devnode tree from the
// root via cfgmgr32 and prints a flat depth-first device list plus a map of
// class GUID → localized class description (the labels Device Manager groups
// by, via SetupDiGetClassDescription); this view nests the list and shows it
// in either of Device Manager's two arrangements:
//   Type — "Devices by type": devices grouped under their localized class
//   (Conn — "Devices by connection", the hierarchy under the computer name,
//   is hidden for now: rows()/roots wiring kept below, no pill shows it)
// Problem devices (CM_PROB code != 0) are red with the code; a row's tooltip
// shows class and instance ID. A filter input lists matching devices flat.
// The gear (⚙) opens Settings: pick which types (classes) are visible — the
// choice filters both views, the filter input and the device-tree part of the
// event log — and switch the hotplug monitor on. The monitor diffs the device
// tree every 3s; every other pass watch.ps1 also covers NIC IP changes, adb
// devices (when adb is on PATH) and paired BLE devices' connection state
// (their IsConnected property — no radio scanning), each source separately
// toggleable. Events land in the Events view; each batch also posts a toast
// and plays a sound like the app's agent notifications ("done" when
// something arrived, "blocked" for removals); the toast's click shows this
// panel, and Notifications can turn it off.
// New arrivals announce themselves in the tree too: their rows glow red for
// three minutes (problem-red's own color, "just arrived" in the tooltip) and
// the class groups holding them expand — so a fresh plug shows itself even
// in a panel nobody is watching, until the glow fades on its own.
// Windows only (the panel shows the script's error elsewhere); data is local
// and refreshed on demand with the ↻ button.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { props, exec, appHome, checking, theme, notify, playSound, hc, terminals } from "herdr";

// The CM_PROB codes people actually hit; anything else shows as its number.
const PROBLEM = {
  1: "not configured", 10: "cannot start", 12: "resource conflict", 14: "needs a restart",
  18: "reinstall the drivers", 21: "being removed", 22: "disabled", 24: "not present",
  28: "no driver installed", 31: "cannot load the drivers", 37: "driver failed",
  38: "driver error", 39: "driver error", 43: "stopped after reporting problems",
  45: "not connected", 52: "unsigned driver",
};
const MAX_ROWS = 1000;
// How long a freshly plugged device's row stays red. Rendered rows re-read
// the stamp, so the glow ends at the next re-render; the timer in markFresh
// guarantees one happens even with the monitor off (it re-renders every 3s).
const FRESH_MS = 3 * 60 * 1000;

export default class Devices extends View {
  init(_props, cx) {
    this.attempt = 0;
    this.list = null;        // flat [{d,n,c,g,i,p,f}] straight from the script
    this.map = {};           // class GUID -> localized class description
    this.nodes = [];         // same entries, keyed, with children (conn view)
    this.roots = [];         // top of the connection tree (the machine)
    this.groups = [];        // [{key,n,children}] class groups (type view)
    this.loading = false; this.error = null;
    // Conn is hidden (its wiring is kept, unreached); a stored "conn" lands on type.
    this.view = localStorage.getItem("devices.view") === "events" ? "events" : "type";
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
    this.aiTab = localStorage.getItem("devices.aiTab") !== "0";  // default on
    this.src = { dev: true, net: true, adb: true, ble: true };  // watch sources
    try {
      const s = JSON.parse(localStorage.getItem("devices.src") ?? "{}");
      if (s && typeof s === "object") for (const k of ["dev", "net", "adb", "ble"])
        if (typeof s[k] === "boolean") this.src[k] = s[k];
    } catch { /* defaults */ }
    this.scan = null;        // last device list — the diff baseline for hotplug
    this.netScan = null; this.adbScan = null; this.bleScan = null;  // watch baselines
    this.adbOk = null;       // null until the first watch pass saw adb
    this.tick = 0;           // watch.ps1 runs every other tree scan
    this.pollBusy = false;   // a slow scan must not stack on the next tick
    this.events = [];        // [{ t, k: "in"|"out", cat, n, c }] newest first
    this.fresh = new Map(); // instance id -> first-seen ms: red for 3 minutes
    this.freshTask = null;   // wakes once, to fade the glow when nothing polls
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
        const list = Array.isArray(data) ? data : data.devices ?? null;
        // A manual refresh diffs too: a device plugged while the monitor
        // was off still gets its red glow and its expanded group.
        const added = this.newSince(list);
        this.list = list;
        this.map = Array.isArray(data) ? {} : data.map ?? {};
        this.build();
        this.scan = list;   // baseline for the hotplug diff
        this.markFresh(cx, added, list);   // after build: groups and parents are fresh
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
    // tree.ps1 every 3s, and every other tick also watch.ps1 (NIC IPs, adb,
    // BLE connections) — two cadences, one timer.
    this.monitorTask = cx.timer.every(3000, c => { this.poll(c); });
  }

  stopMonitor() {
    if (this.monitorTask) { this.monitorTask.cancel(); this.monitorTask = null; }
  }

  poll(cx) {
    if (this.pollBusy) return;   // a slow scan must not stack on the next tick
    this.pollBusy = true;
    this.tick++;
    const wantWatch = this.src.net || this.src.adb || this.src.ble;
    cx.spawn(async cx => {
      try {
        const jobs = [];
        // Both scans run side by side; each swallows its own errors.
        if (this.src.dev) jobs.push(this.scanTree(cx));
        if (wantWatch && this.tick % 2 === 1) jobs.push(this.scanWatch());
        const batch = (await Promise.all(jobs)).flat();
        if (batch.length) {
          this.events.unshift(...batch);
          if (this.events.length > 200) this.events.length = 200;
          this.announce(batch);
        }
        cx.notify();
      } finally {
        this.pollBusy = false;
      }
    });
  }

  // New entries vs the diff baseline ([] until the first scan, or when
  // tree.ps1 failed): the hotplug "in" events and the fresh glow share this
  // diff, factored out so a manual refresh picks new devices up too.
  newSince(list) {
    if (!this.scan || !Array.isArray(list)) return [];
    const old = new Set(this.scan.map(e => e.i));
    return list.filter(e => !old.has(e.i));
  }

  // The device-tree scan: one tree.ps1 run, diffed by instance id. Also
  // refreshes the tree itself, so a monitor pass doubles as a refresh.
  async scanTree(cx) {
    try {
      const script = appHome().replace(/\\/g, "/") + "/mods/devices/tree.ps1";
      const r = await exec("powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script],
        { timeout: 20000 });
      const out = (r.stdout ?? "").trim();
      if (r.code !== 0 || out.startsWith("ERR:")) return [];
      const data = JSON.parse(out);
      const list = Array.isArray(data) ? data : (data.devices ?? null);
      if (!list) return [];
      const batch = [];
      const added = this.newSince(list);   // before this.scan moves
      if (this.scan) {
        const cur = new Map(list.map(e => [e.i, e]));
        // Log before this.map moves to the new scan, so removed devices
        // still resolve their class description from the old map.
        for (const e of added) if (this.visible(e))
          batch.push({ t: Date.now(), k: "in", cat: "dev", n: e.n, c: this.classOf(e) });
        for (const e of this.scan) if (!cur.has(e.i) && this.visible(e))
          batch.push({ t: Date.now(), k: "out", cat: "dev", n: e.n, c: this.classOf(e) });
      }
      this.scan = list;
      if (this.list) {
        this.list = list;
        this.map = Array.isArray(data) ? {} : (data.map ?? {});
        this.build();
      }
      if (added.length) this.markFresh(cx, added, list);   // after build
      return batch;
    } catch { return []; }
  }

  // New arrivals announce themselves: their rows glow red for FRESH_MS and
  // the class groups holding them expand (in the Type view; also the chain
  // down to them in the connection view, best-effort over the last build's
  // nodes), so a fresh plug shows itself even in a panel nobody watches.
  // Rows re-read the stamp at render time, so the glow simply ends at the
  // next render; the timer makes sure one happens — the monitor itself
  // re-renders every 3s, this covers a monitor that is off.
  markFresh(cx, added, list) {
    const now = Date.now();
    for (const e of added) {
      // The group key the Type view knows it by; invisible classes have no
      // group to expand, and no row to glow either.
      if (this.visible(e)) this.openType.add("c:" + this.classOf(e));
      this.fresh.set(e.i, now);
    }
    for (const n of this.nodes)
      if (this.fresh.has(n.i) && n.keep !== false)
        for (let p = n.parent; p; p = p.parent) this.open.add(p.key);
    // Prune what the glow no longer needs: stamps past their three minutes,
    // and devices that left the tree again (their rows are gone anyway).
    const ids = list ? new Set(list.map(e => e.i)) : new Set();
    const cut = now - FRESH_MS;
    for (const [id, t] of this.fresh) if (t < cut || !ids.has(id)) this.fresh.delete(id);
    this.freshTask?.cancel();
    this.freshTask = cx.timer.after(FRESH_MS + 100, c => c.notify());
  }

  // The extra watch sources, one watch.ps1 run: NIC IP addresses, adb
  // devices, paired BLE devices' connection state. Each source diffs against
  // its own baseline and only reports transitions.
  async scanWatch() {
    const batch = [];
    try {
      const script = appHome().replace(/\\/g, "/") + "/mods/devices/watch.ps1";
      const r = await exec("powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script],
        { timeout: 20000 });
      const out = (r.stdout ?? "").trim();
      if (r.code !== 0 || !out || out.startsWith("ERR:")) return batch;
      const data = JSON.parse(out);

      // NIC addresses: diff by interface + address.
      const net = Array.isArray(data.net) ? data.net : [];
      if (this.netScan && this.src.net) {
        const key = e => e.if + "|" + e.a;
        const prev = new Map(this.netScan.map(e => [key(e), e]));
        const cur = new Map(net.map(e => [key(e), e]));
        for (const e of net) if (!prev.has(key(e)))
          batch.push({ t: Date.now(), k: "in", cat: "net", n: e.a, c: e.if });
        for (const e of this.netScan) if (!cur.has(key(e)))
          batch.push({ t: Date.now(), k: "out", cat: "net", n: e.a, c: e.if });
      }
      this.netScan = net;

      // adb: presence by serial; the state rides along as context.
      const adb = data.adb ?? {};
      const alist = Array.isArray(adb.list) ? adb.list : [];
      this.adbOk = adb.ok === true;
      if (this.adbScan && this.src.adb && adb.ok) {
        const prev = new Map(this.adbScan.map(e => [e.s, e]));
        const cur = new Map(alist.map(e => [e.s, e]));
        for (const e of alist) if (!prev.has(e.s))
          batch.push({ t: Date.now(), k: "in", cat: "adb", n: e.m || e.s,
            c: "ADB" + (e.st && e.st !== "device" ? " · " + e.st : "") });
        for (const e of this.adbScan) if (!cur.has(e.s))
          batch.push({ t: Date.now(), k: "out", cat: "adb", n: e.m || e.s, c: "ADB" });
      }
      this.adbScan = alist;

      // BLE: paired devices (one entry per MAC), connected = 1. Transitions
      // only — pairing without connecting never reports.
      const ble = Array.isArray(data.ble) ? data.ble : [];
      if (this.bleScan && this.src.ble) {
        const prev = new Map(this.bleScan.map(e => [e.i, e]));
        const cur = new Map(ble.map(e => [e.i, e]));
        for (const e of ble) if ((prev.get(e.i)?.c ?? 0) !== 1 && e.c === 1)
          batch.push({ t: Date.now(), k: "in", cat: "ble", n: e.n, c: "Bluetooth LE" });
        for (const e of this.bleScan) if (e.c === 1 && (cur.get(e.i)?.c ?? 0) !== 1)
          batch.push({ t: Date.now(), k: "out", cat: "ble", n: e.n, c: "Bluetooth LE" });
      }
      this.bleScan = ble;
    } catch { /* quiet — a bad watch pass keeps the old baselines */ }
    return batch;
  }

  // One toast and one sound per scan batch, mirroring the app's own agent
  // notifications: "An agent finished" plays "done", "An agent needs you"
  // plays "blocked". A batch with any arrival reads as the happier kind.
  announce(events) {
    if (!this.notifyOn || !events.length) return;
    const names = events.slice(0, 3).map(e => e.n).join(" · ");
    const more = events.length > 3 ? ` · +${events.length - 3} more` : "";
    const n = cat => events.filter(e => e.cat === cat).length;
    const hasIn = events.some(e => e.k === "in");
    const hasOut = events.some(e => e.k === "out");
    let title;
    const cats = ["dev", "net", "adb", "ble"].filter(c => n(c) > 0);
    if (cats.length === 1) {
      if (cats[0] === "dev")
        title = hasIn && hasOut ? "Devices plugged and unplugged"
          : hasIn ? (n("dev") > 1 ? `${n("dev")} devices plugged in` : "Device plugged in")
          : (n("dev") > 1 ? `${n("dev")} devices unplugged` : "Device unplugged");
      else if (cats[0] === "net") title = n("net") === 1 ? "IP address changed" : `${n("net")} IP addresses changed`;
      else if (cats[0] === "adb") title = hasIn ? "ADB device connected" : "ADB device disconnected";
      else title = hasIn ? (n("ble") > 1 ? `${n("ble")} BLE devices connected` : "BLE device connected")
        : (n("ble") > 1 ? `${n("ble")} BLE devices disconnected` : "BLE device disconnected");
    } else {
      const one = (c, s, p) => `${n(c)} ${n(c) === 1 ? s : p}`;
      title = "Hardware changes: " + [
        n("dev") ? one("dev", "device", "devices") : "",
        n("net") ? one("net", "IP change", "IP changes") : "",
        n("adb") ? one("adb", "ADB device", "ADB devices") : "",
        n("ble") ? one("ble", "BLE device", "BLE devices") : "",
      ].filter(Boolean).join(", ");
    }
    notify({
      title,
      body: names + more,
      level: hasIn ? "success" : "warning",
      icon: "mods/devices/device.svg",
      action: { name: "layout.select", args: { stack: "panel-body", child: "devices" } },
    });
    playSound(hasIn ? "done" : "blocked");
    this.tellAI(events);
  }

  // Tab-to-tab messaging by subscription: whoever wants hardware events
  // labels its own terminal (`hc label "$HC_TERMINAL_ID" hardware-watch=1`,
  // the env var herdr sets in every pane), and each batch is hc-send-ed to
  // every live subscribed terminal — no guessing which agent cares, no
  // broadcast to rooms nobody is listening in. hc() is the mod's own core
  // channel — no exec, so nothing here can strand.
  tellAI(events) {
    if (!this.aiTab) return;
    const subs = terminals().filter(t =>
      t.labels?.["hardware-watch"] === "1" && t.state !== "finished");
    if (!subs.length) return;
    const P = { dev: "", net: "IP ", adb: "adb ", ble: "BLE " };
    const line = events.slice(0, 5).map(e =>
      `${e.k === "in" ? "+" : "-"}${P[e.cat] ?? ""}${e.n}${e.c ? " (" + e.c + ")" : ""}`).join("; ");
    for (const t of subs) hc(["send", t.address, `[hardware] ${line}`]).catch(() => {});
  }

  setAiTab(on, cx) {
    this.aiTab = on;
    localStorage.setItem("devices.aiTab", on ? "1" : "0");
    cx.notify();
  }

  setNotify(on, cx) {
    this.notifyOn = on;
    localStorage.setItem("devices.notify", on ? "1" : "0");
    cx.notify();
  }

  setSrc(key, on, cx) {
    this.src[key] = on;
    localStorage.setItem("devices.src", JSON.stringify(this.src));
    cx.notify();
  }

  close() {
    this.stopMonitor();
    this.freshTask?.cancel(); this.freshTask = null;  // no wake-up after the panel is gone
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
      n.parent = stack.length ? stack[stack.length - 1] : null;  // fresh chains walk it
      (n.parent ? n.parent.children : roots).push(n);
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
  // data) render medium; device rows show the problem code in red, and a
  // device that just arrived glows the same red — its tooltip says which
  // is which, and the glow fades on its own after three minutes.
  row(node, depth, t, isOpen, onToggle, showClass = false) {
    const group = !node.i;                    // class groups carry no instance id
    const bad = node.p > 0;
    const seen = this.fresh.get(node.i);     // groups: no instance id → undefined
    const fresh = seen !== undefined && Date.now() - seen < FRESH_MS;
    const cls = group ? "" : this.classOf(node);
    const tip = group ? `${node.children.length} devices`
      : `${cls ? cls + " · " : ""}${node.i}${fresh ? " · just arrived" : ""}${bad ? ` · code ${node.p}: ${PROBLEM[node.p] ?? ""}` : ""}`;
    return h_flex().id(`dev-${node.key}`).h(26).flex_none().pl(6 + depth * 14).pr(8).gap(6).items_center()
      .rounded(6).cursor_pointer().hover(s => s.bg(t.hover)).tooltip(tip)
      .on_click((_e, cx) => onToggle(cx))
      .child(node.children.length
        ? svg(`mods/devices/chevron-${isOpen ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim)
        : div().w(12).flex_none())
      .child(div().flex_1().min_w(0).truncate()
        .when(group, el => el.font_medium())
        .text_color(bad || fresh ? t.blocked : t.foreground).child(node.n))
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

  // One watch-source row under the Hotplug monitor switch: name, an
  // availability note (adb not on PATH) and an On/Off pill.
  srcRow(id, key, label, tip) {
    const t = theme();
    return h_flex().id(id).h(28).flex_none().pl(16).pr(6).gap(8).items_center()
      .child(div().flex_1().min_w(0).child(label))
      .when(key === "adb" && this.adbOk === false, el => el
        .child(div().flex_none().text_size(11).text_color(t.dim).child("not found")))
      .child(this.pill(id + "-sw", this.src[key] ? "On" : "Off", this.src[key],
        (_e, cx) => this.setSrc(key, !this.src[key], cx), tip));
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
          (_e, cx) => this.setMonitor(!this.monitor, cx), "Watch for hardware changes and log them")))
      .child(this.srcRow("src-dev", "dev", "Devices", "The device tree: plugged and unplugged devices"))
      .child(this.srcRow("src-net", "net", "Network IPs", "Address changes on the machine's adapters"))
      .child(this.srcRow("src-adb", "adb", "ADB devices", "Android devices coming and going via adb"))
      .child(this.srcRow("src-ble", "ble", "Bluetooth LE", "Paired BLE devices connecting and disconnecting (no scanning)"))
      .child(h_flex().h(30).flex_none().mt(6).px(6).gap(8).items_center()
        .border_t(1).border_color(t.border)
        .child(div().font_medium().child("Notifications"))
        .child(div().flex_1().min_w(0))
        .child(this.pill("hotplug-notify", this.notifyOn ? "On" : "Off", this.notifyOn,
          (_e, cx) => this.setNotify(!this.notifyOn, cx),
          "A toast and a sound for each plug/unplug batch, like agent notifications")))
      .child(h_flex().h(30).flex_none().px(6).gap(8).items_center()
        .child(div().font_medium().child("Send to AI tab"))
        .child(div().flex_1().min_w(0))
        .child(this.pill("hotplug-aitab", this.aiTab ? "On" : "Off", this.aiTab,
          (_e, cx) => this.setAiTab(!this.aiTab, cx),
          "Send each event batch to every terminal labeled hardware-watch=1 (register with: hc label $HC_TERMINAL_ID hardware-watch=1)")))
      .child(div().flex_none().px(6).pb(6).text_size(11).text_color(t.dim)
        .child("Changes are logged to the Events view. Device-tree events are filtered by the types visible above; the tree is rescanned every 3s, the other sources every 6s."));
  }

  eventRows(t) {
    if (!this.events.length) return [div().p(8).text_size(12).text_color(t.dim)
      .child(this.monitor ? "No plug/unplug events yet"
        : "Turn on the hotplug monitor in Settings (the gear) to record plug/unplug events")];
    const LABEL = {  // [arrived, gone] per category
      dev: ["+ inserted", "− removed"],
      net: ["IP +", "IP −"],
      adb: ["adb +", "adb −"],
      ble: ["BLE +", "BLE −"],
    };
    const lab = e => (LABEL[e.cat] ?? LABEL.dev)[e.k === "in" ? 0 : 1];
    const pad = n => (n < 10 ? "0" : "") + n;
    const fmt = ts => { const d = new Date(ts);
      return pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds()); };
    return this.events.slice(0, MAX_ROWS).map((e, i) =>
      h_flex().id("ev-" + i).h(24).flex_none().px(6).gap(8).items_center()
        .tooltip(`${e.c}${e.k === "in" ? " · arrived" : " · gone"}`)
        .child(div().flex_none().text_size(11).text_color(t.dim).child(fmt(e.t)))
        .child(div().flex_none().text_size(11)
          .text_color(e.k === "in" ? (t.success || t.foreground) : t.blocked)
          .child(lab(e)))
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
        .child(this.pill("devices-type", "Type", this.view === "type", (_e, cx) => this.setView("type", cx), "Devices by type"))
        // .child(this.pill("devices-conn", "Conn", this.view === "conn", (_e, cx) => this.setView("conn", cx), "Devices by connection"))  // hidden (kept for a possible Linux use)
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
