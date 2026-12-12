# Device Manager tree for the herdr `devices` panel.
# Walks the live devnode tree from the root (the same walk Device Manager's
# "Devices by connection" view does) via cfgmgr32 and prints one JSON object:
#   {"map":{"{guid}":"localized class description",...},
#    "devices":[{"d":depth,"n":name,"c":class registry name,"g":class guid,
#                "i":instance id,"p":problem code,"f":status flags}, ...]}
# in depth-first order. The map carries the same localized class descriptions
# Device Manager groups by (the class key's default value under
# HKLM\SYSTEM\CurrentControlSet\Control\Class). Output is pure ASCII
# (non-ASCII escaped as \uXXXX), so no console-encoding surprises.
# Errors print "ERR: <message>".

$ErrorActionPreference = 'Stop'
try {
  if (-not ('DevTree' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class DevTree {
  [DllImport("cfgmgr32.dll", CharSet=CharSet.Unicode)]
  static extern int CM_Locate_DevNodeW(out uint node, string deviceId, uint flags);
  [DllImport("cfgmgr32.dll")]
  static extern int CM_Get_Child(out uint child, uint node, uint flags);
  [DllImport("cfgmgr32.dll")]
  static extern int CM_Get_Sibling(out uint sibling, uint node, uint flags);
  [DllImport("cfgmgr32.dll", EntryPoint = "CM_Get_DevNode_Status")]
  static extern int CM_Get_DevNode_StatusW(out uint status, out uint problem, uint node, uint flags);
  [DllImport("cfgmgr32.dll", CharSet=CharSet.Unicode)]
  static extern int CM_Get_Device_IDW(uint node, StringBuilder id, int size, uint flags);
  [DllImport("cfgmgr32.dll", CharSet=CharSet.Unicode)]
  static extern int CM_Get_DevNode_Registry_PropertyW(uint node, uint prop, out uint type, byte[] buffer, ref uint size, uint flags);

  const uint CM_DRP_DEVICEDESC = 1;
  const uint CM_DRP_CLASS = 8;
  const uint CM_DRP_CLASSGUID = 9;
  const uint CM_DRP_FRIENDLYNAME = 13;
  const uint DN_NO_SHOW_IN_DM = 0x40000000;

  static string Prop(uint node, uint prop) {
    uint type; uint size = 1024; var buf = new byte[1024];
    if (CM_Get_DevNode_Registry_PropertyW(node, prop, out type, buf, ref size, 0) != 0 || size < 2) return null;
    return Encoding.Unicode.GetString(buf, 0, (int)size - 2);
  }

  static string Id(uint node) {
    var sb = new StringBuilder(260);  // MAX_DEVICE_ID_LEN is 200
    return CM_Get_Device_IDW(node, sb, sb.Capacity, 0) == 0 ? sb.ToString() : "";
  }

  static void J(StringBuilder b, string s) {
    b.Append('"');
    foreach (char c in s ?? "") {
      if (c == '"' || c == '\\') { b.Append('\\').Append(c); }
      else if (c < 0x20 || c > 0x7e) { b.Append("\\u").Append(((int)c).ToString("x4")); }
      else b.Append(c);
    }
    b.Append('"');
  }

  [DllImport("setupapi.dll", CharSet=CharSet.Unicode)]
  static extern bool SetupDiGetClassDescriptionW(ref Guid classGuid, StringBuilder desc, int size, out uint needed);

  // Device Manager's group label for a class: the localized description
  // (resolved from the class key's ClassDesc indirect string via setupapi —
  // "Display adapters"/显示适配器 etc.), falling back to the registry name.
  static readonly System.Collections.Generic.Dictionary<string, string> classDesc =
    new System.Collections.Generic.Dictionary<string, string>();
  static string ClassDesc(string guid, string name) {
    if (guid == null) return name;
    string cached;
    if (classDesc.TryGetValue(guid, out cached)) return cached;
    string desc = null;
    try {
      var sb = new StringBuilder(512); uint need;
      var g = new Guid(guid);
      if (SetupDiGetClassDescriptionW(ref g, sb, sb.Capacity, out need)) desc = sb.ToString();
    } catch {}
    if (string.IsNullOrWhiteSpace(desc)) desc = name;
    classDesc[guid] = desc;
    return desc;
  }

  static uint count = 0;

  static void Walk(uint node, int depth, StringBuilder b) {
    uint status, problem;
    CM_Get_DevNode_StatusW(out status, out problem, node, 0);
    // The root devnode (HTREE\ROOT\0) itself carries NO_SHOW but is what
    // Device Manager shows as the computer name: always emit depth 0.
    if (depth == 0 || (status & DN_NO_SHOW_IN_DM) == 0) {
      string name = depth == 0 ? Environment.MachineName
        : Prop(node, CM_DRP_FRIENDLYNAME) ?? Prop(node, CM_DRP_DEVICEDESC) ?? Id(node);
      string cls = Prop(node, CM_DRP_CLASS) ?? "";
      if (count > 0) b.Append(',');
      count++;
      string guid = Prop(node, CM_DRP_CLASSGUID);
      b.Append("{\"d\":").Append(depth).Append(",\"n\":"); J(b, name);
      b.Append(",\"c\":"); J(b, cls);
      b.Append(",\"g\":"); J(b, guid);
      b.Append(",\"i\":"); J(b, Id(node));
      b.Append(",\"p\":").Append(problem).Append(",\"f\":").Append(status).Append('}');
      ClassDesc(guid, cls);
    }
    uint child;
    if (CM_Get_Child(out child, node, 0) == 0) {
      Walk(child, depth + 1, b);
      uint sib;
      while (CM_Get_Sibling(out sib, child, 0) == 0) { child = sib; Walk(child, depth + 1, b); }
    }
  }

  public static string Tree() {
    uint root;
    if (CM_Locate_DevNodeW(out root, null, 0) != 0) return "ERR: cannot open the device tree root";
    var b = new StringBuilder(64 * 1024);
    b.Append("{\"map\":{");
    bool firstMap = true;
    // (filled below, after the walk visited every class)
    var walk = new StringBuilder(32 * 1024);
    Walk(root, 0, walk);
    foreach (var kv in classDesc) {
      if (!firstMap) b.Append(',');
      firstMap = false;
      J(b, kv.Key); b.Append(':'); J(b, kv.Value);
    }
    b.Append("},\"devices\":[");
    b.Append(walk);
    b.Append("]}");
    return b.ToString();
  }
}
'@
  }
  [DevTree]::Tree()
} catch {
  Write-Output ("ERR: " + $_.Exception.Message)
}
