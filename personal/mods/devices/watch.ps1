# Extra watch sources for the devices panel's hotplug monitor: NIC IP
# addresses, adb devices, and Bluetooth LE connection state. The monitor runs
# this beside tree.ps1; it prints one ASCII-only JSON object (non-ASCII
# escaped as \uXXXX, like tree.ps1 — no console-encoding surprises):
#   {"net":[{"if":"以太网","a":"192.168.1.5"}, ...],
#    "adb":{"ok":true,"list":[{"s":"serial","st":"device","m":"Pixel 7"}]},
#    "ble":[{"i":"d201d1c5523f","n":"Mouse","c":1}, ...]}   (c: 1 = connected)
# BLE covers PAIRED devices only (BTHLE\DEV_* devnodes) and never scans the
# radio: their connection state is the DEVPKEY_Bluetooth_IsConnected property
# read via setupapi — the per-device PowerShell cmdlet costs ~0.5s each, so
# the whole block is one native walk instead. One physical device spans
# several devnodes (HID/battery service elements): folded together by the
# DEV_ MAC in the instance id, connected when any of its nodes says so.
# A section that fails is left empty; adb.ok says whether adb.exe is on PATH.
# Windows PowerShell 5.1 compatible (no ?? / ?. operators).

$ErrorActionPreference = 'Stop'

function Esc([string]$s) {
  $o = New-Object System.Text.StringBuilder
  [void]$o.Append('"')
  if ($null -ne $s) {
    foreach ($ch in $s.ToCharArray()) {
      $code = [int]$ch
      if ($ch -eq '"' -or $ch -eq '\') { [void]$o.Append('\').Append($ch) }
      elseif ($code -lt 0x20 -or $code -gt 0x7e) { [void]$o.Append('\u').Append($code.ToString('x4')) }
      else { [void]$o.Append($ch) }
    }
  }
  [void]$o.Append('"')
  return $o.ToString()
}

# BLE connection state via setupapi (Add-Type compiles once per process,
# ~0.15s): enumerates the Bluetooth class (phantoms included, so paired but
# disconnected devices count too), keeps BTHLE\DEV_* and reports each MAC
# once with IsConnected (true) or absent property (= not connected).
if (-not ('Ble' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Collections.Generic;

public static class Ble {
  [StructLayout(LayoutKind.Sequential)]
  struct SP_DEVINFO_DATA { public int cbSize; public Guid ClassGuid; public uint DevInst; public UIntPtr Reserved; }

  [StructLayout(LayoutKind.Sequential)]
  struct DEVPROPKEY { public Guid FmtId; public uint Pid; }

  [DllImport("setupapi.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern IntPtr SetupDiGetClassDevs(ref Guid classGuid, IntPtr enumerator, IntPtr parent, uint flags);
  [DllImport("setupapi.dll", SetLastError=true)]
  static extern bool SetupDiEnumDeviceInfo(IntPtr set, uint index, ref SP_DEVINFO_DATA data);
  [DllImport("setupapi.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool SetupDiGetDeviceInstanceIdW(IntPtr set, ref SP_DEVINFO_DATA data, StringBuilder id, int size, out uint needed);
  [DllImport("setupapi.dll", SetLastError=true)]
  static extern bool SetupDiGetDevicePropertyW(IntPtr set, ref SP_DEVINFO_DATA data, ref DEVPROPKEY key, out uint type, byte[] buf, uint size, out uint needed, uint flags);
  [DllImport("setupapi.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool SetupDiGetDeviceRegistryPropertyW(IntPtr set, ref SP_DEVINFO_DATA data, uint prop, out uint regType, byte[] buf, uint size, out uint needed);
  [DllImport("setupapi.dll", SetLastError=true)]
  static extern bool SetupDiDestroyDeviceInfoList(IntPtr set);

  const uint SPDRP_FRIENDLYNAME = 0xC;

  static string Str(byte[] buf, uint len) {
    if (len < 2 || len > buf.Length) return "";
    return Encoding.Unicode.GetString(buf, 0, (int)len - 2);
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

  public static string List() {
    Guid bt = new Guid("e0cbf06c-cd8b-4640-9dc6-c5663b0e5c6d");  // GUID_DEVCLASS_BLUETOOTH
    // DIGCF_DEVICECLASS (filter by the class GUID), no DIGCF_PRESENT:
    // paired-but-disconnected (phantom) devices are listed too.
    IntPtr set = SetupDiGetClassDevs(ref bt, IntPtr.Zero, IntPtr.Zero, 0x4);
    if (set == new IntPtr(-1)) return "";
    var byMac = new Dictionary<string, KeyValuePair<string, int>>();
    var data = new SP_DEVINFO_DATA(); data.cbSize = Marshal.SizeOf(typeof(SP_DEVINFO_DATA));
    uint i = 0;
    while (SetupDiEnumDeviceInfo(set, i++, ref data)) {
      var id = new StringBuilder(260); uint need;
      if (!SetupDiGetDeviceInstanceIdW(set, ref data, id, id.Capacity, out need)) continue;
      string inst = id.ToString();
      if (!inst.StartsWith("BTHLE\\DEV_", StringComparison.OrdinalIgnoreCase)) continue;
      string mac = inst.Length >= 17 ? inst.Substring(10, 12) : inst;
      int conn = 0;
      uint type, got; var buf = new byte[16];
      var key = new DEVPROPKEY();
      key.FmtId = new Guid("{83DA6326-97A6-4088-9453-A1923F573B29}"); key.Pid = 15;  // DEVPKEY_Bluetooth_IsConnected
      if (SetupDiGetDevicePropertyW(set, ref data, ref key, out type, buf, (uint)buf.Length, out got, 0)
          && type == 0x11 /*DEVPROP_TYPE_BOOLEAN*/ && got >= 4 && BitConverter.ToInt32(buf, 0) != 0) conn = 1;
      var nbuf = new byte[512];
      string name = SetupDiGetDeviceRegistryPropertyW(set, ref data, SPDRP_FRIENDLYNAME, out type, nbuf, (uint)nbuf.Length, out need)
        ? Str(nbuf, need) : "";
      if (name == "") name = mac;
      var cur = byMac.ContainsKey(mac) ? byMac[mac] : new KeyValuePair<string, int>(name, 0);
      if (conn == 1) conn = 1; else conn = cur.Value;
      if (cur.Value == 0 && conn == 1) byMac[mac] = new KeyValuePair<string, int>(cur.Key, 1);
      else if (name.Length < cur.Key.Length && name != mac) byMac[mac] = new KeyValuePair<string, int>(name, cur.Value);
      else if (!byMac.ContainsKey(mac)) byMac[mac] = new KeyValuePair<string, int>(name, conn);
      if (byMac.ContainsKey(mac) && byMac[mac].Value == 0 && conn == 1) byMac[mac] = new KeyValuePair<string, int>(byMac[mac].Key, 1);
    }
    SetupDiDestroyDeviceInfoList(set);
    var b = new StringBuilder();
    bool first = true;
    foreach (var kv in byMac) {
      if (!first) b.Append(',');
      first = false;
      b.Append("{\"i\":"); J(b, kv.Key);
      b.Append(",\"n\":"); J(b, kv.Value.Key);
      b.Append(",\"c\":").Append(kv.Value.Value).Append('}');
    }
    return b.ToString();
  }
}
'@
}

$b = New-Object System.Text.StringBuilder
[void]$b.Append('{')

# --- NIC addresses: every IPv4/IPv6 except loopback, IPv6 link-local and
# --- unspecified. An adapter going down loses its addresses -> a change.
[void]$b.Append('"net":[')
$first = $true
try {
  $ips = Get-NetIPAddress -AddressFamily IPv4, IPv6 -ErrorAction Stop | Where-Object {
    $_.IPAddress -ne '127.0.0.1' -and $_.IPAddress -ne '::1' -and
    $_.IPAddress -ne '0.0.0.0' -and -not $_.IPAddress.StartsWith('fe80')
  } | Sort-Object InterfaceAlias, IPAddress
  foreach ($ip in $ips) {
    if (-not $first) { [void]$b.Append(',') }
    $first = $false
    [void]$b.Append('{"if":').Append((Esc $ip.InterfaceAlias)).Append(',"a":').Append((Esc $ip.IPAddress)).Append('}')
  }
} catch {}
[void]$b.Append(']')

# --- adb devices: presence by serial (state goes in `st`; unauthorized etc.
# --- stays visible as an event's context). adb.exe may start its server on
# --- first run, which costs a few seconds once.
[void]$b.Append(',"adb":{"ok":')
$adb = Get-Command adb.exe -ErrorAction SilentlyContinue
if ($null -eq $adb) {
  [void]$b.Append('false,"list":[]}')
} else {
  [void]$b.Append('true,"list":[')
  $first = $true
  try {
    $lines = & adb.exe devices -l 2>$null | Select-Object -Skip 1
    foreach ($line in $lines) {
      if ([string]::IsNullOrWhiteSpace([string]$line)) { continue }
      $tok = $line.Trim() -split '\s+'
      if ($tok.Count -lt 2) { continue }
      $model = ''
      foreach ($k in $tok) {
        if ($k.StartsWith('model:')) { $model = $k.Substring(6).Replace('_', ' ') }
      }
      if (-not $first) { [void]$b.Append(',') }
      $first = $false
      [void]$b.Append('{"s":').Append((Esc $tok[0])).Append(',"st":').Append((Esc $tok[1])).Append(',"m":').Append((Esc $model)).Append('}')
    }
  } catch {}
  [void]$b.Append(']}')
}

# --- Bluetooth LE: paired devices' connection state, one entry per MAC.
[void]$b.Append(',"ble":[')
try {
  [void]$b.Append([Ble]::List())
} catch {}
[void]$b.Append(']}')

Write-Output $b.ToString()
