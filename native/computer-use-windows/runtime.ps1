param(
    [Parameter(Position = 0)]
    [string]$OperationPath = "",
    [switch]$Worker
)

$ErrorActionPreference = "Stop"
$utf8NoBom = New-Object System.Text.UTF8Encoding $false
[Console]::InputEncoding = $utf8NoBom
[Console]::OutputEncoding = $utf8NoBom
$OutputEncoding = $utf8NoBom

Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName WindowsBase
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms

$script:TerminalXWin32TypeSource = @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Automation;

public static class TerminalXDesktopWin32 {
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct POINT {
        public int X;
        public int Y;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT {
        public uint type;
        public INPUTUNION data;
    }

    [StructLayout(LayoutKind.Explicit)]
    public struct INPUTUNION {
        [FieldOffset(0)]
        public MOUSEINPUT mouse;
        [FieldOffset(0)]
        public KEYBDINPUT keyboard;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct MOUSEINPUT {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint flags;
        public uint time;
        public UIntPtr extraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT {
        public ushort virtualKey;
        public ushort scanCode;
        public uint flags;
        public uint time;
        public UIntPtr extraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_BASIC_INFORMATION {
        public IntPtr ExitStatus;
        public IntPtr PebBaseAddress;
        public UIntPtr AffinityMask;
        public IntPtr BasePriority;
        public UIntPtr UniqueProcessId;
        public UIntPtr InheritedFromUniqueProcessId;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct PROCESSENTRY32W {
        public uint dwSize;
        public uint cntUsage;
        public uint th32ProcessID;
        public IntPtr th32DefaultHeapID;
        public uint th32ModuleID;
        public uint cntThreads;
        public uint th32ParentProcessID;
        public int pcPriClassBase;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string szExeFile;
    }

    private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    private const uint TH32CS_SNAPPROCESS = 0x00000002;
    private static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, int dwProcessId);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);

    [DllImport("ntdll.dll")]
    private static extern int NtQueryInformationProcess(
        IntPtr processHandle,
        int processInformationClass,
        ref PROCESS_BASIC_INFORMATION processInformation,
        int processInformationLength,
        out int returnLength
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateToolhelp32Snapshot(uint dwFlags, uint th32ProcessID);

    [DllImport("kernel32.dll", EntryPoint = "Process32FirstW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool Process32FirstW(IntPtr hSnapshot, ref PROCESSENTRY32W lppe);

    [DllImport("kernel32.dll", EntryPoint = "Process32NextW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool Process32NextW(IntPtr hSnapshot, ref PROCESSENTRY32W lppe);

    public static int GetParentProcessId(int processId) {
        if (processId <= 0) return 0;
        IntPtr handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, processId);
        if (handle != IntPtr.Zero) {
            try {
                PROCESS_BASIC_INFORMATION pbi = new PROCESS_BASIC_INFORMATION();
                int returnLength = 0;
                int status = NtQueryInformationProcess(
                    handle,
                    0,
                    ref pbi,
                    Marshal.SizeOf(typeof(PROCESS_BASIC_INFORMATION)),
                    out returnLength
                );
                if (status == 0) {
                    ulong parent = pbi.InheritedFromUniqueProcessId.ToUInt64();
                    if (parent > 0 && parent <= int.MaxValue) {
                        return (int)parent;
                    }
                }
            } finally {
                CloseHandle(handle);
            }
        }
        IntPtr snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snapshot == IntPtr.Zero || snapshot == INVALID_HANDLE_VALUE) {
            return 0;
        }
        try {
            PROCESSENTRY32W entry = new PROCESSENTRY32W();
            entry.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W));
            if (Process32FirstW(snapshot, ref entry)) {
                do {
                    if ((int)entry.th32ProcessID == processId) {
                        return (int)entry.th32ParentProcessID;
                    }
                } while (Process32NextW(snapshot, ref entry));
            }
        } finally {
            CloseHandle(snapshot);
        }
        return 0;
    }

    [DllImport("user32.dll")]
    public static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);

    [DllImport("user32.dll")]
    public static extern bool ScreenToClient(IntPtr hwnd, ref POINT point);

    [DllImport("user32.dll")]
    public static extern bool PostMessage(IntPtr hwnd, uint message, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll")]
    public static extern bool ShowWindow(IntPtr hwnd, int nCmdShow);

    [DllImport("user32.dll")]
    public static extern bool SetForegroundWindow(IntPtr hwnd);

    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();

    public const uint GA_ROOT = 2;

    [DllImport("user32.dll")]
    public static extern IntPtr WindowFromPoint(POINT point);

    [DllImport("user32.dll")]
    public static extern IntPtr GetAncestor(IntPtr hwnd, uint gaFlags);

    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint processId);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetClassName(IntPtr hwnd, System.Text.StringBuilder className, int maxCount);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetWindowText(IntPtr hwnd, System.Text.StringBuilder text, int maxCount);

    public static IntPtr GetTopLevelWindowAtPoint(int x, int y) {
        var hwnd = WindowFromPoint(new POINT { X = x, Y = y });
        if (hwnd == IntPtr.Zero) return IntPtr.Zero;
        var root = GetAncestor(hwnd, GA_ROOT);
        return root != IntPtr.Zero ? root : hwnd;
    }

    public static uint GetWindowProcessId(IntPtr hwnd) {
        if (hwnd == IntPtr.Zero) return 0;
        uint pid = 0;
        GetWindowThreadProcessId(hwnd, out pid);
        return pid;
    }

    public static string GetWindowClassName(IntPtr hwnd) {
        if (hwnd == IntPtr.Zero) return "";
        var sb = new System.Text.StringBuilder(256);
        int len = GetClassName(hwnd, sb, sb.Capacity);
        return len > 0 ? sb.ToString(0, len) : "";
    }

    public static string GetWindowTitleText(IntPtr hwnd) {
        if (hwnd == IntPtr.Zero) return "";
        var sb = new System.Text.StringBuilder(512);
        int len = GetWindowText(hwnd, sb, sb.Capacity);
        return len > 0 ? sb.ToString(0, len) : "";
    }

    [DllImport("user32.dll")]
    public static extern bool SetCursorPos(int x, int y);

    [DllImport("user32.dll")]
    public static extern void mouse_event(uint dwFlags, uint dx, uint dy, int dwData, UIntPtr dwExtraInfo);

    [DllImport("user32.dll")]
    public static extern uint SendInput(uint count, INPUT[] inputs, int size);

    public static void SendModifiedClick(byte[] modifiers, uint mouseDown, uint mouseUp) {
        const uint keyboardInput = 1;
        const uint mouseInput = 0;
        const uint keyUp = 0x0002;
        var inputs = new List<INPUT>();
        foreach (var modifier in modifiers) {
            inputs.Add(KeyboardInput(keyboardInput, modifier, 0));
        }
        inputs.Add(MouseInput(mouseInput, mouseDown));
        inputs.Add(MouseInput(mouseInput, mouseUp));
        for (var index = modifiers.Length - 1; index >= 0; index--) {
            inputs.Add(KeyboardInput(keyboardInput, modifiers[index], keyUp));
        }
        var values = inputs.ToArray();
        var sent = SendInput((uint)values.Length, values, Marshal.SizeOf(typeof(INPUT)));
        if (sent != (uint)values.Length) {
            var releases = new List<INPUT>();
            releases.Add(MouseInput(mouseInput, mouseUp));
            for (var index = modifiers.Length - 1; index >= 0; index--) {
                releases.Add(KeyboardInput(keyboardInput, modifiers[index], keyUp));
            }
            var releaseValues = releases.ToArray();
            SendInput((uint)releaseValues.Length, releaseValues, Marshal.SizeOf(typeof(INPUT)));
            throw new InvalidOperationException("SendInput did not complete the modified click");
        }
    }

    private static INPUT KeyboardInput(uint type, byte virtualKey, uint flags) {
        return new INPUT {
            type = type,
            data = new INPUTUNION {
                keyboard = new KEYBDINPUT { virtualKey = virtualKey, flags = flags }
            }
        };
    }

    private static INPUT MouseInput(uint type, uint flags) {
        return new INPUT {
            type = type,
            data = new INPUTUNION {
                mouse = new MOUSEINPUT { flags = flags }
            }
        };
    }

    public static void SendUnicodeText(string text) {
        if (string.IsNullOrEmpty(text)) return;
        const uint keyboardInput = 1;
        const uint keyUp = 0x0002;
        const uint keyUnicode = 0x0004;
        const ushort vkReturn = 0x0D;
        var inputs = new List<INPUT>(text.Length * 2);
        for (int i = 0; i < text.Length; i++) {
            char ch = text[i];
            if (ch == '\r') continue;
            if (ch == '\n') {
                inputs.Add(new INPUT {
                    type = keyboardInput,
                    data = new INPUTUNION {
                        keyboard = new KEYBDINPUT { virtualKey = vkReturn, flags = 0 }
                    }
                });
                inputs.Add(new INPUT {
                    type = keyboardInput,
                    data = new INPUTUNION {
                        keyboard = new KEYBDINPUT { virtualKey = vkReturn, flags = keyUp }
                    }
                });
                continue;
            }
            inputs.Add(new INPUT {
                type = keyboardInput,
                data = new INPUTUNION {
                    keyboard = new KEYBDINPUT { virtualKey = 0, scanCode = (ushort)ch, flags = keyUnicode }
                }
            });
            inputs.Add(new INPUT {
                type = keyboardInput,
                data = new INPUTUNION {
                    keyboard = new KEYBDINPUT { virtualKey = 0, scanCode = (ushort)ch, flags = keyUnicode | keyUp }
                }
            });
        }
        if (inputs.Count == 0) return;
        int inputSize = Marshal.SizeOf(typeof(INPUT));
        const int chunkSize = 512;
        for (int offset = 0; offset < inputs.Count; offset += chunkSize) {
            int count = Math.Min(chunkSize, inputs.Count - offset);
            INPUT[] batch = inputs.GetRange(offset, count).ToArray();
            uint sent = SendInput((uint)count, batch, inputSize);
            if (sent != (uint)count) {
                throw new InvalidOperationException("SendInput did not deliver all Unicode text events");
            }
        }
    }
}

public sealed class TerminalXCachedElementData {
    public int[] RuntimeId;
    public string AutomationId;
    public string Name;
    public string ControlType;
    public string LocalizedControlType;
    public string ClassName;
    public string Value;
    public bool IsPassword;
    public bool IsSelected;
    public long NativeWindowHandle;
    public bool HasBounds;
    public double BoundsX;
    public double BoundsY;
    public double BoundsWidth;
    public double BoundsHeight;
    public string[] Actions;
}

public static class TerminalXUiaHelper {
    private static readonly CacheRequest ElementChildrenRequest = BuildCacheRequest();

    private static CacheRequest BuildCacheRequest() {
        CacheRequest req = new CacheRequest();
        req.TreeScope = TreeScope.Element | TreeScope.Children;
        req.AutomationElementMode = AutomationElementMode.Full;
        req.TreeFilter = Automation.RawViewCondition;
        req.Add(AutomationElement.ControlTypeProperty);
        req.Add(AutomationElement.LocalizedControlTypeProperty);
        req.Add(AutomationElement.AutomationIdProperty);
        req.Add(AutomationElement.NameProperty);
        req.Add(AutomationElement.ClassNameProperty);
        req.Add(AutomationElement.NativeWindowHandleProperty);
        req.Add(AutomationElement.IsPasswordProperty);
        req.Add(AutomationElement.BoundingRectangleProperty);
        req.Add(AutomationElement.RuntimeIdProperty);
        req.Add(AutomationElement.IsInvokePatternAvailableProperty);
        req.Add(AutomationElement.IsTogglePatternAvailableProperty);
        req.Add(AutomationElement.IsSelectionItemPatternAvailableProperty);
        req.Add(AutomationElement.IsScrollPatternAvailableProperty);
        req.Add(AutomationElement.IsValuePatternAvailableProperty);
        req.Add(ValuePattern.ValueProperty);
        req.Add(SelectionItemPattern.IsSelectedProperty);
        return req;
    }

    public static AutomationElement GetUpdatedWithChildren(AutomationElement element) {
        if (element == null) return null;
        try {
            return element.GetUpdatedCache(ElementChildrenRequest);
        } catch {
            return null;
        }
    }

    public static AutomationElement[] GetCachedChildrenArray(AutomationElement cachedElement) {
        if (cachedElement == null) return new AutomationElement[0];
        try {
            AutomationElementCollection col = cachedElement.CachedChildren;
            if (col == null || col.Count == 0) return new AutomationElement[0];
            AutomationElement[] items = new AutomationElement[col.Count];
            for (int i = 0; i < col.Count; i++) {
                items[i] = col[i];
            }
            return items;
        } catch {
            return new AutomationElement[0];
        }
    }

    private static bool GetCachedBool(AutomationElement element, AutomationProperty property) {
        try {
            object val = element.GetCachedPropertyValue(property, true);
            if (val != null && val != AutomationElement.NotSupported && val is bool) {
                return (bool)val;
            }
        } catch {}
        return false;
    }

    public static TerminalXCachedElementData ReadCachedData(AutomationElement element, int textLimit) {
        TerminalXCachedElementData data = new TerminalXCachedElementData();
        data.RuntimeId = new int[0];
        data.AutomationId = "";
        data.Name = "";
        data.ControlType = "";
        data.LocalizedControlType = "";
        data.ClassName = "";
        data.Value = "";
        data.Actions = new string[0];
        if (element == null) return data;

        try {
            object rid = element.GetCachedPropertyValue(AutomationElement.RuntimeIdProperty, true);
            if (rid != null && rid != AutomationElement.NotSupported && rid is int[]) {
                data.RuntimeId = (int[])rid;
            } else {
                int[] liveRid = element.GetRuntimeId();
                if (liveRid != null) data.RuntimeId = liveRid;
            }
        } catch {}

        try {
            ControlType ct = element.Cached.ControlType;
            if (ct != null && ct.ProgrammaticName != null) data.ControlType = ct.ProgrammaticName;
        } catch {}
        try { data.LocalizedControlType = element.Cached.LocalizedControlType ?? ""; } catch {}
        try { data.AutomationId = element.Cached.AutomationId ?? ""; } catch {}
        try { data.Name = element.Cached.Name ?? ""; } catch {}
        try { data.ClassName = element.Cached.ClassName ?? ""; } catch {}
        try { data.NativeWindowHandle = (long)element.Cached.NativeWindowHandle; } catch {}
        try { data.IsPassword = element.Cached.IsPassword; } catch {}

        try {
            Rect bounds = element.Cached.BoundingRectangle;
            if (!bounds.IsEmpty && bounds.Width > 0 && bounds.Height > 0) {
                data.HasBounds = true;
                data.BoundsX = bounds.X;
                data.BoundsY = bounds.Y;
                data.BoundsWidth = bounds.Width;
                data.BoundsHeight = bounds.Height;
            }
        } catch {}

        if (data.IsPassword) {
            data.Value = "[redacted]";
        } else {
            try {
                object rawVal = element.GetCachedPropertyValue(ValuePattern.ValueProperty, true);
                if (rawVal != null && rawVal != AutomationElement.NotSupported) {
                    string text = rawVal.ToString();
                    if (text.Length > textLimit) {
                        data.Value = text.Substring(0, textLimit) + "...";
                    } else {
                        data.Value = text;
                    }
                }
            } catch {}
        }

        data.IsSelected = GetCachedBool(element, SelectionItemPattern.IsSelectedProperty);

        var actions = new List<string>(5);
        if (GetCachedBool(element, AutomationElement.IsInvokePatternAvailableProperty)) actions.Add("Invoke");
        if (GetCachedBool(element, AutomationElement.IsTogglePatternAvailableProperty)) actions.Add("Toggle");
        if (GetCachedBool(element, AutomationElement.IsSelectionItemPatternAvailableProperty)) actions.Add("Select");
        if (GetCachedBool(element, AutomationElement.IsScrollPatternAvailableProperty)) actions.Add("Scroll");
        if (GetCachedBool(element, AutomationElement.IsValuePatternAvailableProperty)) actions.Add("SetValue");
        data.Actions = actions.ToArray();
        return data;
    }

    public static bool TryGetValueText(AutomationElement element, int textLimit, out string value) {
        value = "";
        if (element == null) return false;
        object patternObj = null;
        try {
            if (element.TryGetCurrentPattern(ValuePattern.Pattern, out patternObj) && patternObj is ValuePattern) {
                string raw = ((ValuePattern)patternObj).Current.Value;
                if (raw == null) raw = "";
                value = raw.Length > textLimit ? raw.Substring(0, textLimit) + "..." : raw;
                return true;
            }
        } catch {}
        return false;
    }

    public static bool TryGetIsSelected(AutomationElement element) {
        if (element == null) return false;
        object patternObj = null;
        try {
            if (element.TryGetCurrentPattern(SelectionItemPattern.Pattern, out patternObj) && patternObj is SelectionItemPattern) {
                return ((SelectionItemPattern)patternObj).Current.IsSelected;
            }
        } catch {}
        return false;
    }
}
"@

function Get-TerminalXWin32CacheKey([string]$Source = $script:TerminalXWin32TypeSource) {
    $framework = try {
        [System.Runtime.InteropServices.RuntimeInformation]::FrameworkDescription
    } catch {
        [System.Environment]::Version.ToString()
    }
    $editionName = if ($null -ne $PSVersionTable.PSEdition) { [string]$PSVersionTable.PSEdition } else { "Desktop" }
    $psVersion = [string]$PSVersionTable.PSVersion
    $bitness = [string][IntPtr]::Size
    $material = "$framework|$editionName|$psVersion|$bitness|$Source"
    $sha256 = [System.Security.Cryptography.SHA256]::Create()
    try {
        $hashBytes = $sha256.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($material))
        return (([BitConverter]::ToString($hashBytes) -replace "-", "").ToLowerInvariant().Substring(0, 32))
    } finally {
        $sha256.Dispose()
    }
}

function Get-TerminalXWin32CacheDirectory {
    if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
        return (Join-Path (Join-Path $env:LOCALAPPDATA "TerminalX") "computer-use-cache")
    }
    # Never fall back to a shared %TEMP% directory for executable DLL caches.
    return ""
}

function Get-TerminalXFileSha256([string]$Path) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $bytes = [System.IO.File]::ReadAllBytes($Path)
        return ([System.BitConverter]::ToString($sha.ComputeHash($bytes))).Replace("-", "").ToLowerInvariant()
    } finally {
        $sha.Dispose()
    }
}

function Test-TerminalXWin32CacheIntegrity([string]$DllPath) {
    $hashPath = "$DllPath.sha256"
    if (-not ([System.IO.File]::Exists($DllPath) -and [System.IO.File]::Exists($hashPath))) {
        return $false
    }
    try {
        $expected = ([System.IO.File]::ReadAllText($hashPath)).Trim().ToLowerInvariant()
        if ($expected.Length -ne 64) { return $false }
        return (Get-TerminalXFileSha256 $DllPath) -eq $expected
    } catch {
        return $false
    }
}

function Get-TerminalXWin32CachePath([string]$CacheDirectory = "", [string]$Source = $script:TerminalXWin32TypeSource) {
    $directory = if ([string]::IsNullOrWhiteSpace($CacheDirectory)) { Get-TerminalXWin32CacheDirectory } else { $CacheDirectory }
    if ([string]::IsNullOrWhiteSpace($directory)) { return "" }
    $key = Get-TerminalXWin32CacheKey $Source
    Join-Path $directory "TerminalXDesktopWin32-$key.dll"
}

function Get-TerminalXWin32ReferencedAssemblies([string]$Source) {
    if ($Source -match "Windows\.Automation") {
        $assemblies = @(
            [Windows.Automation.AutomationElement].Assembly.Location,
            [Windows.Automation.ControlType].Assembly.Location,
            [System.Windows.Rect].Assembly.Location
        )
        # PowerShell 7 finds List<> only when its assembly is named.
        if ($PSVersionTable.PSEdition -eq "Core") { $assemblies += "System.Collections" }
        return $assemblies
    }
    return @()
}

function Initialize-TerminalXWin32Type([string]$CacheDirectory = "", [string]$Source = $script:TerminalXWin32TypeSource) {
    if ($null -ne ("TerminalXDesktopWin32" -as [type])) { return }

    $key = Get-TerminalXWin32CacheKey $Source
    $dllPath = Get-TerminalXWin32CachePath $CacheDirectory $Source
    $refAssemblies = @(Get-TerminalXWin32ReferencedAssemblies $Source)
    if ([string]::IsNullOrWhiteSpace($dllPath)) {
        if ($refAssemblies.Count -gt 0) {
            Add-Type -TypeDefinition $Source -ReferencedAssemblies $refAssemblies
        } else {
            Add-Type -TypeDefinition $Source
        }
        return
    }
    $cacheDir = [System.IO.Path]::GetDirectoryName($dllPath)
    $hashPath = "$dllPath.sha256"

    if (Test-TerminalXWin32CacheIntegrity $dllPath) {
        try {
            Add-Type -Path $dllPath
            if ($null -ne ("TerminalXDesktopWin32" -as [type])) { return }
        } catch {
            # Rebuild below if the cached assembly cannot be loaded by this runtime.
        }
    }

    $mutex = $null
    $hasLock = $false
    $tempDllPath = $null
    try {
        [void][System.IO.Directory]::CreateDirectory($cacheDir)
        try {
            $mutex = New-Object System.Threading.Mutex($false, "Local\TerminalXDesktopWin32-$key")
            try {
                $hasLock = $mutex.WaitOne(15000)
            } catch [System.Threading.AbandonedMutexException] {
                $hasLock = $true
            }
        } catch {
            $mutex = $null
            $hasLock = $false
        }

        if (Test-TerminalXWin32CacheIntegrity $dllPath) {
            try {
                Add-Type -Path $dllPath
                if ($null -ne ("TerminalXDesktopWin32" -as [type])) { return }
            } catch {
                try { [System.IO.File]::Delete($dllPath) } catch {}
                try { [System.IO.File]::Delete($hashPath) } catch {}
            }
        } elseif ([System.IO.File]::Exists($dllPath)) {
            # Refuse and discard any unverified/tampered DLL before rebuilding.
            try { [System.IO.File]::Delete($dllPath) } catch {}
            try { [System.IO.File]::Delete($hashPath) } catch {}
        }

        $tempDllPath = Join-Path $cacheDir ("TerminalXDesktopWin32-$key-" + [Guid]::NewGuid().ToString("N") + ".tmp.dll")
        if ($refAssemblies.Count -gt 0) {
            Add-Type -TypeDefinition $Source -ReferencedAssemblies $refAssemblies -OutputAssembly $tempDllPath -OutputType Library
        } else {
            Add-Type -TypeDefinition $Source -OutputAssembly $tempDllPath -OutputType Library
        }
        $compiledHash = Get-TerminalXFileSha256 $tempDllPath
        if (-not [System.IO.File]::Exists($dllPath)) {
            try {
                [System.IO.File]::Move($tempDllPath, $dllPath)
                [System.IO.File]::WriteAllText($hashPath, $compiledHash)
            } catch {
                if (-not (Test-TerminalXWin32CacheIntegrity $dllPath)) { throw }
            }
        }
        if (Test-TerminalXWin32CacheIntegrity $dllPath) {
            Add-Type -Path $dllPath
            if ($null -ne ("TerminalXDesktopWin32" -as [type])) { return }
        }
    } catch {
        # Fall back to in-memory compilation if the disk cache is unavailable or tampered.
    } finally {
        if ($null -ne $tempDllPath -and [System.IO.File]::Exists($tempDllPath)) {
            try { [System.IO.File]::Delete($tempDllPath) } catch {}
        }
        if ($hasLock -and $null -ne $mutex) {
            try { $mutex.ReleaseMutex() } catch {}
        }
        if ($null -ne $mutex) {
            try { $mutex.Dispose() } catch {}
        }
    }

    if ($null -eq ("TerminalXDesktopWin32" -as [type])) {
        if ($refAssemblies.Count -gt 0) {
            Add-Type -TypeDefinition $Source -ReferencedAssemblies $refAssemblies
        } else {
            Add-Type -TypeDefinition $Source
        }
    }
}

Initialize-TerminalXWin32Type

$script:TerminalXElementCache = @{}
$script:TerminalXElementCacheWindowHandle = [IntPtr]::Zero

$MaxNodes = 1200
$MaxDepth = 64
$TextLimit = 500
$MaxScreenshotPngBytes = 900000
$MaxScreenshotEdge = 1280
$MinScreenshotScale = 0.25
$ScreenshotScaleStep = 0.85
$BlockedAppFragments = @(
    "1password",
    "bitwarden",
    "dashlane",
    "lastpass",
    "nordpass",
    "proton pass"
)
$OwnAppReleaseBundleId = "com.terminalx.next"
$OwnAppFragments = @(
    "terminalx",
    "terminal-x",
    "terminal x",
    "com.terminalx",
    "raccoon"
)
$GenericInterpreterNames = @(
    "powershell",
    "pwsh",
    "cmd",
    "conhost",
    "python",
    "python3",
    "node"
)

$WindowsMessages = @{
    Char = 0x0102
    KeyDown = 0x0100
    KeyUp = 0x0101
    MouseMove = 0x0200
    LeftDown = 0x0201
    LeftUp = 0x0202
    RightDown = 0x0204
    RightUp = 0x0205
    MiddleDown = 0x0207
    MiddleUp = 0x0208
    Wheel = 0x020A
}

$MouseEvents = @{
    LeftDown = 0x0002
    LeftUp = 0x0004
    RightDown = 0x0008
    RightUp = 0x0010
    MiddleDown = 0x0020
    MiddleUp = 0x0040
    Wheel = 0x0800
    HorizontalWheel = 0x01000
}

function Write-TerminalXJson($Payload) {
    $Payload | ConvertTo-Json -Depth 100 -Compress
}

function New-TerminalXFrame([double]$X, [double]$Y, [double]$Width, [double]$Height) {
    if ($Width -le 0 -or $Height -le 0) { return $null }
    [pscustomobject]@{ x = $X; y = $Y; width = $Width; height = $Height }
}

function Read-TerminalXOperation([string]$Path) {
    Get-Content -Raw -Encoding UTF8 -Path $Path | ConvertFrom-Json
}

function ConvertTo-TerminalXLParam([int]$X, [int]$Y) {
    [IntPtr]((($Y -band 0xffff) -shl 16) -bor ($X -band 0xffff))
}

function ConvertTo-TerminalXWheelParam([int]$Delta) {
    [IntPtr](($Delta -band 0xffff) -shl 16)
}

function Get-TerminalXWindowProcesses {
    @(Get-Process | Where-Object { $_.MainWindowHandle -ne 0 } | Sort-Object ProcessName, Id)
}

function Get-TerminalXProcessParentId([int]$ProcessId) {
    if ($ProcessId -le 0) { return 0 }
    try {
        return [TerminalXDesktopWin32]::GetParentProcessId($ProcessId)
    } catch {}
    0
}

function Test-TerminalXDescendantProcess([int]$TargetPid, [int]$AncestorPid, [int]$MaxDepth = 32) {
    if ($TargetPid -le 0 -or $AncestorPid -le 0) { return $false }
    if ($TargetPid -eq $AncestorPid) { return $true }
    $seen = New-Object System.Collections.Generic.HashSet[int]
    [void]$seen.Add($TargetPid)
    $current = $TargetPid
    for ($depth = 0; $depth -lt $MaxDepth; $depth++) {
        $parent = Get-TerminalXProcessParentId $current
        if ($parent -le 0 -or -not $seen.Add($parent)) { return $false }
        if ($parent -eq $AncestorPid) { return $true }
        $current = $parent
    }
    $false
}

function Get-TerminalXProcessExecutablePath($Process) {
    if ($null -eq $Process) { return "" }
    try {
        if (-not [string]::IsNullOrWhiteSpace($Process.Path)) { return [string]$Process.Path }
    } catch {}
    try {
        if ($null -ne $Process.MainModule -and -not [string]::IsNullOrWhiteSpace($Process.MainModule.FileName)) {
            return [string]$Process.MainModule.FileName
        }
    } catch {}
    ""
}

function Test-TerminalXOwnAppIdentity([int]$TargetPid = 0, [string[]]$Names = @(), [string]$ExecutablePath = "", $OwnApp = $null) {
    if ($null -ne $OwnApp -and [bool]$OwnApp.allowOwnApp) {
        return $false
    }

    $normalizedNames = New-Object System.Collections.Generic.List[string]
    foreach ($entry in @($Names)) {
        if (-not [string]::IsNullOrWhiteSpace([string]$entry)) {
            $normalizedNames.Add(([string]$entry).Trim().ToLowerInvariant())
        }
    }
    if (-not [string]::IsNullOrWhiteSpace($ExecutablePath)) {
        $normalizedNames.Add([System.IO.Path]::GetFileNameWithoutExtension($ExecutablePath).ToLowerInvariant())
        $normalizedNames.Add([System.IO.Path]::GetFileName($ExecutablePath).ToLowerInvariant())
    }

    $releaseId = $OwnAppReleaseBundleId
    if ($null -ne $OwnApp -and -not [string]::IsNullOrWhiteSpace([string]$OwnApp.releaseBundleId)) {
        $releaseId = ([string]$OwnApp.releaseBundleId).Trim().ToLowerInvariant()
    }
    foreach ($value in $normalizedNames) {
        if ($value.Contains($releaseId)) { return $true }
    }

    if ($null -ne $OwnApp -and [bool]$OwnApp.allowOwnWindowsForTests) {
        return $false
    }

    foreach ($fragment in $OwnAppFragments) {
        foreach ($value in $normalizedNames) {
            if ($value.Contains($fragment)) { return $true }
        }
    }

    if ($null -ne $OwnApp) {
        $ownerPid = 0
        try { if ($null -ne $OwnApp.pid) { $ownerPid = [int]$OwnApp.pid } } catch {}
        if ($ownerPid -gt 0 -and $TargetPid -gt 0) {
            if ($TargetPid -eq $ownerPid -or (Test-TerminalXDescendantProcess $TargetPid $ownerPid)) {
                return $true
            }
        }
        $ownerExe = if ($null -ne $OwnApp.executablePath) { ([string]$OwnApp.executablePath).Trim() } else { "" }
        if (-not [string]::IsNullOrWhiteSpace($ownerExe) -and -not [string]::IsNullOrWhiteSpace($ExecutablePath)) {
            try {
                if ([System.IO.Path]::GetFullPath($ExecutablePath).Equals([System.IO.Path]::GetFullPath($ownerExe), [System.StringComparison]::OrdinalIgnoreCase)) {
                    return $true
                }
            } catch {}
        }
        $ownerExeName = if ($null -ne $OwnApp.executableName) { ([string]$OwnApp.executableName).Trim().ToLowerInvariant() } else { "" }
        if (-not [string]::IsNullOrWhiteSpace($ownerExeName) -and ($GenericInterpreterNames -notcontains $ownerExeName)) {
            foreach ($value in $normalizedNames) {
                if ($value -eq $ownerExeName) { return $true }
            }
        }
        $appId = if ($null -ne $OwnApp.appIdentifier) { ([string]$OwnApp.appIdentifier).Trim().ToLowerInvariant() } else { "" }
        if (-not [string]::IsNullOrWhiteSpace($appId)) {
            foreach ($value in $normalizedNames) {
                if ($value.Contains($appId)) { return $true }
            }
        }
        foreach ($extra in @($OwnApp.appNames) + @($OwnApp.windowClasses)) {
            $token = ([string]$extra).Trim().ToLowerInvariant()
            if ([string]::IsNullOrWhiteSpace($token)) { continue }
            foreach ($value in $normalizedNames) {
                if ($value.Contains($token)) { return $true }
            }
        }
    }
    $false
}

function Test-TerminalXBlockedAppIdentity([string[]]$Names = @()) {
    foreach ($entry in @($Names)) {
        if ([string]::IsNullOrWhiteSpace([string]$entry)) { continue }
        $value = ([string]$entry).ToLowerInvariant()
        foreach ($fragment in $BlockedAppFragments) {
            if ($value.Contains($fragment)) { return $true }
        }
    }
    $false
}

function Assert-TerminalXQueryAllowed([string]$Query, $OwnApp = $null) {
    if ([string]::IsNullOrWhiteSpace($Query)) { return }
    $trimmed = $Query.Trim()
    $queryPid = 0
    $pidText = if ($trimmed.StartsWith("pid:", [System.StringComparison]::OrdinalIgnoreCase)) { $trimmed.Substring(4).Trim() } else { $trimmed }
    [void][int]::TryParse($pidText, [ref]$queryPid)
    if (Test-TerminalXOwnAppIdentity -TargetPid $queryPid -Names @($trimmed) -OwnApp $OwnApp) {
        throw "own_app_protected: computer use cannot observe or operate TerminalX ($trimmed)"
    }
    if (Test-TerminalXBlockedAppIdentity -Names @($trimmed)) {
        throw "appBlocked(`"$trimmed`")"
    }
}

function Find-TerminalXProcess([string]$Query, $OwnApp = $null) {
    $needle = ""
    if ($null -ne $Query) { $needle = $Query.Trim() }
    if ([string]::IsNullOrWhiteSpace($needle)) { throw 'appNotFound("")' }
    Assert-TerminalXQueryAllowed $needle $OwnApp
    $isExplicitPid = $needle.StartsWith("pid:", [System.StringComparison]::OrdinalIgnoreCase)
    if ($isExplicitPid) {
        $needle = $needle.Substring(4).Trim()
    }

    $parsedProcessId = 0
    if ([int]::TryParse($needle, [ref]$parsedProcessId) -and $parsedProcessId -gt 0) {
        $direct = Get-Process -Id $parsedProcessId -ErrorAction SilentlyContinue
        if ($null -ne $direct -and $direct.MainWindowHandle -ne 0) {
            Assert-TerminalXProcessAllowed $direct $OwnApp
            return $direct
        }
        if ($isExplicitPid) {
            throw "appNotFound(`"$Query`")"
        }
    }

    $processNeedle = $needle
    if ($processNeedle.EndsWith(".exe", [System.StringComparison]::OrdinalIgnoreCase)) {
        $processNeedle = $processNeedle.Substring(0, $processNeedle.Length - 4)
    }

    $processes = Get-TerminalXWindowProcesses
    foreach ($proc in $processes) {
        if (
            $proc.ProcessName -ieq $processNeedle -or
            "$($proc.ProcessName).exe" -ieq $needle -or
            $proc.MainWindowTitle -ieq $needle -or
            $proc.MainWindowTitle -ilike "*$needle*"
        ) {
            Assert-TerminalXProcessAllowed $proc $OwnApp
            return $proc
        }
    }

    throw "appNotFound(`"$Query`")"
}

function Assert-TerminalXProcessAllowed($Process, $OwnApp = $null) {
    $windowClass = ""
    try {
        if ($Process.MainWindowHandle -ne 0) {
            $windowClass = [TerminalXDesktopWin32]::GetWindowClassName([IntPtr]$Process.MainWindowHandle)
        }
    } catch {}
    $exePath = Get-TerminalXProcessExecutablePath $Process
    $names = @([string]$Process.ProcessName, [string]$Process.MainWindowTitle, $windowClass)
    if (Test-TerminalXOwnAppIdentity -TargetPid ([int]$Process.Id) -Names $names -ExecutablePath $exePath -OwnApp $OwnApp) {
        throw "own_app_protected: computer use cannot observe or operate $($Process.ProcessName)"
    }
    if (Test-TerminalXBlockedAppIdentity -Names $names) {
        throw "appBlocked(`"$($Process.ProcessName)`")"
    }
}

function Assert-TerminalXForegroundAllowed($OwnApp = $null) {
    $fgHwnd = [TerminalXDesktopWin32]::GetForegroundWindow()
    if ($fgHwnd -eq [IntPtr]::Zero) { return }
    $fgPid = [int][TerminalXDesktopWin32]::GetWindowProcessId($fgHwnd)
    $fgClass = [TerminalXDesktopWin32]::GetWindowClassName($fgHwnd)
    $fgTitle = [TerminalXDesktopWin32]::GetWindowTitleText($fgHwnd)
    $fgProc = if ($fgPid -gt 0) { Get-Process -Id $fgPid -ErrorAction SilentlyContinue } else { $null }
    $fgExe = Get-TerminalXProcessExecutablePath $fgProc
    $fgNames = @($(if ($null -ne $fgProc) { [string]$fgProc.ProcessName } else { "" }), $fgTitle, $fgClass)
    if (Test-TerminalXOwnAppIdentity -TargetPid $fgPid -Names $fgNames -ExecutablePath $fgExe -OwnApp $OwnApp) {
        throw "own_app_protected: keyboard input was stopped because a TerminalX window has the keyboard focus"
    }
    if (Test-TerminalXBlockedAppIdentity -Names $fgNames) {
        throw "appBlocked(`"$(if ($null -ne $fgProc) { $fgProc.ProcessName } else { $fgTitle })`")"
    }
}

function Test-TerminalXBrowserProcess($Process) {
    $name = ([string]$Process.ProcessName).ToLowerInvariant()
    $browserProcesses = @(
        "arc",
        "brave",
        "chrome",
        "chromium",
        "firefox",
        "librewolf",
        "msedge",
        "opera",
        "vivaldi",
        "zen"
    )
    $browserProcesses -contains $name
}

function Get-TerminalXRootElement($Process) {
    if ($Process.MainWindowHandle -eq 0) {
        throw "No top-level UI Automation window is available for $($Process.ProcessName)."
    }
    [Windows.Automation.AutomationElement]::FromHandle([IntPtr]$Process.MainWindowHandle)
}

function Get-TerminalXWindowFrame($Process, $RootElement) {
    $rect = New-Object TerminalXDesktopWin32+RECT
    if ([TerminalXDesktopWin32]::GetWindowRect([IntPtr]$Process.MainWindowHandle, [ref]$rect)) {
        return New-TerminalXFrame $rect.Left $rect.Top ($rect.Right - $rect.Left) ($rect.Bottom - $rect.Top)
    }

    try {
        $bounds = $RootElement.Current.BoundingRectangle
        if (-not $bounds.IsEmpty) {
            return New-TerminalXFrame $bounds.X $bounds.Y $bounds.Width $bounds.Height
        }
    } catch {}
    $null
}

function Get-TerminalXWindowId($Process) {
    [int64]$Process.MainWindowHandle
}

function Get-TerminalXAppName($Process) {
    if ($Process.ProcessName -eq "ApplicationFrameHost" -and -not [string]::IsNullOrWhiteSpace($Process.MainWindowTitle)) {
        return [string]$Process.MainWindowTitle
    }
    [string]$Process.ProcessName
}

function New-TerminalXAppRecord($Process) {
    [pscustomobject]@{
        name = Get-TerminalXAppName $Process
        bundleIdentifier = $Process.ProcessName
        bundleId = $Process.ProcessName
        pid = [int]$Process.Id
    }
}

function Assert-TerminalXWindowTarget($Process, $WindowId, $WindowIndex) {
    if ($null -ne $WindowIndex -and [int]$WindowIndex -ne 0) {
        throw "windowNotFound(`"$WindowIndex`")"
    }
    if ($null -ne $WindowId -and [int64]$WindowId -ne (Get-TerminalXWindowId $Process)) {
        throw "windowNotFound(`"$WindowId`")"
    }
}

function Restore-TerminalXWindow($Process) {
    if ($Process.MainWindowHandle -eq 0) { return }
    [void][TerminalXDesktopWin32]::ShowWindow([IntPtr]$Process.MainWindowHandle, 9)
    [void][TerminalXDesktopWin32]::SetForegroundWindow([IntPtr]$Process.MainWindowHandle)
}

function Test-TerminalXWindowFocused([IntPtr]$WindowHandle) {
    [TerminalXDesktopWin32]::GetForegroundWindow() -eq $WindowHandle
}

function Wait-TerminalXWindowFocused([IntPtr]$WindowHandle, [int]$TimeoutMilliseconds) {
    $stopwatch = [Diagnostics.Stopwatch]::StartNew()
    while ($stopwatch.ElapsedMilliseconds -lt $TimeoutMilliseconds) {
        if (Test-TerminalXWindowFocused $WindowHandle) { return $true }
        Start-Sleep -Milliseconds 50
    }
    Test-TerminalXWindowFocused $WindowHandle
}

function Assert-TerminalXKeyboardFocus([IntPtr]$WindowHandle, $Operation, $OwnApp = $null) {
    Assert-TerminalXForegroundAllowed $OwnApp
    if (Test-TerminalXWindowFocused $WindowHandle) { return }
    if ([bool]$Operation.restoreWindow) {
        if (Wait-TerminalXWindowFocused $WindowHandle 500) {
            Assert-TerminalXForegroundAllowed $OwnApp
            return
        }
        Assert-TerminalXForegroundAllowed $OwnApp
        throw "window_not_focused: keyboard input requires the target window to be focused; restoreWindow was requested but the target window is still not focused; bring it forward manually or check desktop permissions"
    }
    throw "window_not_focused: keyboard input requires the target window to be focused; retry with --restore-window"
}

function Get-TerminalXElementFrame($Element, $WindowFrame) {
    try {
        $bounds = $Element.Current.BoundingRectangle
        if ($bounds.IsEmpty) { return $null }
        if ($null -eq $WindowFrame) {
            return New-TerminalXFrame $bounds.X $bounds.Y $bounds.Width $bounds.Height
        }
        New-TerminalXFrame ($bounds.X - $WindowFrame.x) ($bounds.Y - $WindowFrame.y) $bounds.Width $bounds.Height
    } catch {
        $null
    }
}

function Get-TerminalXProperty($Element, [string]$Name) {
    try { [string]$Element.Current.$Name } catch { "" }
}

function Get-TerminalXRuntimeId($Element) {
    try { @($Element.GetRuntimeId()) } catch { @() }
}

function Test-TerminalXSensitiveElement(
    $Element,
    $LocalizedControlType = $null,
    $ControlType = $null,
    $Name = $null,
    $AutomationId = $null,
    $ClassName = $null
) {
    try {
        if ($Element.Current.IsPassword) { return $true }
    } catch {}
    $resolvedControlType = if ($null -ne $ControlType) {
        [string]$ControlType
    } else {
        try { [string]$Element.Current.ControlType.ProgrammaticName } catch { "" }
    }
    $parts = @(
        $(if ($null -ne $LocalizedControlType) { [string]$LocalizedControlType } else { Get-TerminalXProperty $Element "LocalizedControlType" }),
        $resolvedControlType,
        $(if ($null -ne $Name) { [string]$Name } else { Get-TerminalXProperty $Element "Name" }),
        $(if ($null -ne $AutomationId) { [string]$AutomationId } else { Get-TerminalXProperty $Element "AutomationId" }),
        $(if ($null -ne $ClassName) { [string]$ClassName } else { Get-TerminalXProperty $Element "ClassName" })
    )
    $haystack = (($parts -join " ") -replace "\s+", " ").ToLowerInvariant()
    foreach ($term in @("password", "passcode", "secret", "one-time code", "verification code")) {
        if ($haystack.Contains($term)) { return $true }
    }
    $haystack -match "(^|[^a-z0-9])pin([^a-z0-9]|$)"
}

function Get-TerminalXValueText(
    $Element,
    $LocalizedControlType = $null,
    $ControlType = $null,
    $Name = $null,
    $AutomationId = $null,
    $ClassName = $null
) {
    try {
        if (Test-TerminalXSensitiveElement $Element $LocalizedControlType $ControlType $Name $AutomationId $ClassName) { return "[redacted]" }
        if ($Element -is [Windows.Automation.AutomationElement]) {
            $valText = ""
            if ([TerminalXUiaHelper]::TryGetValueText($Element, $TextLimit, [ref]$valText)) {
                return $valText
            }
            return ""
        }
        $pattern = $Element.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
        $rawValue = $pattern.Current.Value
        $text = if ($null -eq $rawValue) { "" } else { [string]$rawValue }
        if ($text.Length -gt $TextLimit) { return $text.Substring(0, $TextLimit) + "..." }
        $text
    } catch {
        ""
    }
}

function Get-TerminalXActions($Element) {
    $actions = New-Object System.Collections.Generic.List[string]
    $seen = New-Object System.Collections.Generic.HashSet[string]
    foreach ($pattern in $Element.GetSupportedPatterns()) {
        $name = [string]$pattern.ProgrammaticName
        $label = $null
        if ($name -eq "InvokePatternIdentifiers.Pattern") { $label = "Invoke" }
        elseif ($name -eq "TogglePatternIdentifiers.Pattern") { $label = "Toggle" }
        elseif ($name -eq "SelectionItemPatternIdentifiers.Pattern") { $label = "Select" }
        elseif ($name -eq "ScrollPatternIdentifiers.Pattern") { $label = "Scroll" }
        elseif ($name -eq "ValuePatternIdentifiers.Pattern") { $label = "SetValue" }
        if ($null -ne $label -and $seen.Add($label)) {
            $actions.Add($label)
        }
    }
    return ,$actions.ToArray()
}

function Get-TerminalXMeaningfulActions($Actions) {
    $result = New-Object System.Collections.Generic.List[string]
    if ($null -ne $Actions) {
        foreach ($action in $Actions) {
            if ($action -ne "Invoke" -and $action -ne "ScrollToVisible" -and $action -ne "ShowMenu") {
                $result.Add([string]$action)
            }
        }
    }
    return ,$result.ToArray()
}

function Format-TerminalXSnapshotText([string]$Text) {
    if ([string]::IsNullOrWhiteSpace($Text)) { return "" }
    (($Text -replace "\s+", " ").Trim())
}

function Format-TerminalXValueSegment([string]$RoleKey, [string]$Title, [string]$Value) {
    $clean = Format-TerminalXSnapshotText $Value
    if ([string]::IsNullOrWhiteSpace($clean) -or $clean -eq $Title) { return "" }
    if ($RoleKey -eq "heading" -and $clean -match "^\d+$") { return "" }
    if ($RoleKey -in @("text", "edit", "document", "scroll bar", "progress bar")) {
        return " $clean"
    }
    ", Value: $clean"
}

function Test-TerminalXSuppressChildren([string]$RoleKey, [string]$Title, [string]$Value, [string]$Summary) {
    $hasCompactLabel = -not [string]::IsNullOrWhiteSpace($Title) -or -not [string]::IsNullOrWhiteSpace((Format-TerminalXSnapshotText $Value)) -or -not [string]::IsNullOrWhiteSpace((Format-TerminalXSnapshotText $Summary))
    $hasCompactLabel -and $RoleKey -in @(
        "button",
        "check box",
        "combo box",
        "heading",
        "hyperlink",
        "link",
        "menu item",
        "radio button",
        "tab item"
    )
}

function Get-TerminalXDirectChildren($Node, $Walker = $null, [int]$Limit = 0) {
    $result = New-Object System.Collections.Generic.List[object]
    if ($null -eq $Node) { return ,$result.ToArray() }

    $activeWalker = $Walker
    if ($null -eq $activeWalker -and ($Node -is [Windows.Automation.AutomationElement])) {
        $activeWalker = [Windows.Automation.TreeWalker]::RawViewWalker
    }
    if ($null -ne $activeWalker) {
        try {
            $child = $activeWalker.GetFirstChild($Node)
            while ($null -ne $child) {
                $result.Add($child)
                if ($Limit -gt 0 -and $result.Count -ge $Limit) { break }
                $child = $activeWalker.GetNextSibling($child)
            }
        } catch {}
        return ,$result.ToArray()
    }

    try {
        $collection = $Node.FindAll([Windows.Automation.TreeScope]::Children, [Windows.Automation.Condition]::TrueCondition)
        $count = $collection.Count
        if ($Limit -gt 0 -and $count -gt $Limit) { $count = $Limit }
        for ($i = 0; $i -lt $count; $i++) {
            $result.Add($collection.Item($i))
        }
    } catch {}
    return ,$result.ToArray()
}

function New-TerminalXElementRecordFromCached($CachedData, [int]$Index, $WindowFrame) {
    $frame = $null
    if ($CachedData.HasBounds) {
        if ($null -eq $WindowFrame) {
            $frame = New-TerminalXFrame $CachedData.BoundsX $CachedData.BoundsY $CachedData.BoundsWidth $CachedData.BoundsHeight
        } else {
            $frame = New-TerminalXFrame ($CachedData.BoundsX - $WindowFrame.x) ($CachedData.BoundsY - $WindowFrame.y) $CachedData.BoundsWidth $CachedData.BoundsHeight
        }
    }
    $value = [string]$CachedData.Value
    if ($value -ne "[redacted]") {
        $haystack = (("$($CachedData.LocalizedControlType) $($CachedData.ControlType) $($CachedData.Name) $($CachedData.AutomationId) $($CachedData.ClassName)") -replace "\s+", " ").ToLowerInvariant()
        $sensitive = $false
        foreach ($term in @("password", "passcode", "secret", "one-time code", "verification code")) {
            if ($haystack.Contains($term)) { $sensitive = $true; break }
        }
        if ($sensitive -or ($haystack -match "(^|[^a-z0-9])pin([^a-z0-9]|$)")) {
            $value = "[redacted]"
        }
    }
    [pscustomobject]@{
        index = $Index
        runtimeId = @($CachedData.RuntimeId)
        automationId = [string]$CachedData.AutomationId
        name = [string]$CachedData.Name
        controlType = [string]$CachedData.ControlType
        localizedControlType = [string]$CachedData.LocalizedControlType
        className = [string]$CachedData.ClassName
        value = $value
        isSelected = [bool]$CachedData.IsSelected
        nativeWindowHandle = [int64]$CachedData.NativeWindowHandle
        frame = $frame
        actions = @($CachedData.Actions)
    }
}

function New-TerminalXElementRecord($Element, [int]$Index, $WindowFrame) {
    $controlType = try { [string]$Element.Current.ControlType.ProgrammaticName } catch { "" }
    $localizedControlType = Get-TerminalXProperty $Element "LocalizedControlType"
    $automationId = Get-TerminalXProperty $Element "AutomationId"
    $name = Get-TerminalXProperty $Element "Name"
    $className = Get-TerminalXProperty $Element "ClassName"
    $nativeWindowHandle = try { [int64]$Element.Current.NativeWindowHandle } catch { 0 }
    [pscustomobject]@{
        index = $Index
        runtimeId = @(Get-TerminalXRuntimeId $Element)
        automationId = $automationId
        name = $name
        controlType = $controlType
        localizedControlType = $localizedControlType
        className = $className
        value = Get-TerminalXValueText $Element $localizedControlType $controlType $name $automationId $className
        isSelected = Test-TerminalXElementSelected $Element
        nativeWindowHandle = $nativeWindowHandle
        frame = Get-TerminalXElementFrame $Element $WindowFrame
        actions = Get-TerminalXActions $Element
    }
}

function Test-TerminalXElementSelected($Element) {
    if ($Element -is [Windows.Automation.AutomationElement]) {
        return [TerminalXUiaHelper]::TryGetIsSelected($Element)
    }
    try {
        $pattern = $Element.GetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern)
        return [bool]$pattern.Current.IsSelected
    } catch {
        return $false
    }
}

function Render-TerminalXTree($RootElement, $WindowFrame, [bool]$CompactBrowserTabs = $false, $Walker = $null) {
    $records = New-Object System.Collections.Generic.List[object]
    $lines = New-Object System.Collections.Generic.List[string]
    $seen = New-Object System.Collections.Generic.HashSet[string]
    $nodeCache = @{}
    $plainTextRejected = New-Object System.Collections.Generic.HashSet[string]
    $useUiaCache = ($RootElement -is [Windows.Automation.AutomationElement]) -and ($null -eq $Walker)
    $liveElementCache = if ($useUiaCache) { @{} } else { $null }
    $truncation = [pscustomobject]@{
        truncated = $false
        maxNodes = $MaxNodes
        maxDepth = $MaxDepth
        maxDepthReached = $false
    }

    function Get-TerminalXNodeCacheKey($Node, $CachedData = $null) {
        $runtimeId = if ($null -ne $CachedData) { $CachedData.RuntimeId } else { @(Get-TerminalXRuntimeId $Node) }
        if ($null -ne $runtimeId -and $runtimeId.Count -gt 0) {
            return ($runtimeId -join ".")
        }
        "obj:" + [System.Runtime.CompilerServices.RuntimeHelpers]::GetHashCode($Node)
    }

    function Get-TerminalXCachedNode($Node, [bool]$HasCachedProps = $false) {
        $cachedData = $null
        if ($HasCachedProps -and $useUiaCache) {
            $cachedData = [TerminalXUiaHelper]::ReadCachedData($Node, $TextLimit)
        }
        $key = Get-TerminalXNodeCacheKey $Node $cachedData
        if ($nodeCache.ContainsKey($key)) {
            $existing = $nodeCache[$key]
            if ($null -ne $cachedData -and $null -eq $existing.cachedData) {
                $existing.cachedData = $cachedData
            }
            return $existing
        }
        $entry = [pscustomobject]@{
            key = $key
            node = $Node
            cachedData = $cachedData
            record = $null
            meaningfulActions = $null
            children = $null
            childrenLoaded = $false
            childrenHaveCachedProps = $false
        }
        $nodeCache[$key] = $entry
        $entry
    }

    function Get-TerminalXCachedRecord($Entry) {
        if ($null -eq $Entry.record) {
            if ($null -ne $Entry.cachedData) {
                $Entry.record = New-TerminalXElementRecordFromCached $Entry.cachedData 0 $WindowFrame
            } else {
                $Entry.record = New-TerminalXElementRecord $Entry.node 0 $WindowFrame
            }
            $Entry.meaningfulActions = Get-TerminalXMeaningfulActions $Entry.record.actions
        }
        $Entry.record
    }

    function Get-TerminalXCachedChildren($Entry) {
        if (-not $Entry.childrenLoaded) {
            $Entry.childrenLoaded = $true
            if ($useUiaCache) {
                $updated = [TerminalXUiaHelper]::GetUpdatedWithChildren($Entry.node)
                if ($null -ne $updated) {
                    $Entry.node = $updated
                    if ($null -eq $Entry.cachedData) {
                        $Entry.cachedData = [TerminalXUiaHelper]::ReadCachedData($updated, $TextLimit)
                    }
                    $Entry.children = [TerminalXUiaHelper]::GetCachedChildrenArray($updated)
                    $Entry.childrenHaveCachedProps = $true
                } else {
                    $Entry.children = Get-TerminalXDirectChildren $Entry.node $Walker
                    $Entry.childrenHaveCachedProps = $false
                }
            } else {
                $Entry.children = Get-TerminalXDirectChildren $Entry.node $Walker
                $Entry.childrenHaveCachedProps = $false
            }
        }
        return ,$Entry.children
    }

    function Get-TerminalXCachedTextSnippets($Entry, [int]$Limit = 6, [int]$MaxDepth = 3) {
        $values = New-Object System.Collections.Generic.List[string]
        $seenText = New-Object System.Collections.Generic.HashSet[string]

        function Collect-TerminalXCachedText($CandidateEntry, [int]$Depth) {
            if ($values.Count -ge $Limit -or $Depth -gt $MaxDepth) { return }
            $rec = Get-TerminalXCachedRecord $CandidateEntry
            $role = [string]$rec.localizedControlType
            if ($role -match "text|link|label") {
                foreach ($raw in @($rec.name, $rec.value)) {
                    $value = (($raw -replace "\s+", " ").Trim())
                    if (-not [string]::IsNullOrWhiteSpace($value) -and $seenText.Add($value)) {
                        if ($value.Length -gt 80) { $value = $value.Substring(0, 80) + "..." }
                        $values.Add($value)
                        if ($values.Count -ge $Limit) { return }
                    }
                }
            }
            $childNodes = Get-TerminalXCachedChildren $CandidateEntry
            for ($i = 0; $i -lt $childNodes.Count; $i++) {
                $childEntry = Get-TerminalXCachedNode $childNodes[$i] ([bool]$CandidateEntry.childrenHaveCachedProps)
                Collect-TerminalXCachedText $childEntry ($Depth + 1)
                if ($values.Count -ge $Limit) { return }
            }
        }

        Collect-TerminalXCachedText $Entry 0
        @($values.ToArray())
    }

    function Get-TerminalXCachedPlainTextSummary($Entry, [int]$Limit = 8, [int]$MaxDepth = 4) {
        if ($plainTextRejected.Contains($Entry.key)) { return $null }
        $allowed = @("pane", "group", "custom", "unknown", "text", "link", "image")
        $values = New-Object System.Collections.Generic.List[string]
        $seenText = New-Object System.Collections.Generic.HashSet[string]
        $state = [pscustomobject]@{ sawText = $false }

        function Visit-TerminalXCachedPlainText($CandidateEntry, [int]$Depth) {
            if ($plainTextRejected.Contains($CandidateEntry.key)) { return -1 }
            if ($Depth -gt $MaxDepth) { return 0 }
            $rec = Get-TerminalXCachedRecord $CandidateEntry
            $roleKey = ([string]$rec.localizedControlType).ToLowerInvariant()
            if ($allowed -notcontains $roleKey) {
                [void]$plainTextRejected.Add($CandidateEntry.key)
                return -1
            }
            if ($CandidateEntry.meaningfulActions.Count -gt 0) {
                [void]$plainTextRejected.Add($CandidateEntry.key)
                return -1
            }
            if ($roleKey -match "text|link") {
                $state.sawText = $true
            }
            if ($roleKey -match "text|link|label" -and $values.Count -lt $Limit) {
                foreach ($raw in @($rec.name, $rec.value)) {
                    $value = (($raw -replace "\s+", " ").Trim())
                    if (-not [string]::IsNullOrWhiteSpace($value) -and $seenText.Add($value)) {
                        if ($value.Length -gt 80) { $value = $value.Substring(0, 80) + "..." }
                        $values.Add($value)
                        if ($values.Count -ge $Limit) { break }
                    }
                }
            }
            $childNodes = Get-TerminalXCachedChildren $CandidateEntry
            for ($i = 0; $i -lt $childNodes.Count; $i++) {
                $childEntry = Get-TerminalXCachedNode $childNodes[$i] ([bool]$CandidateEntry.childrenHaveCachedProps)
                $status = Visit-TerminalXCachedPlainText $childEntry ($Depth + 1)
                if ($status -eq -1) {
                    [void]$plainTextRejected.Add($CandidateEntry.key)
                    return -1
                }
                if ($status -eq 0) {
                    return 0
                }
            }
            return 1
        }

        if ((Visit-TerminalXCachedPlainText $Entry 0) -ne 1 -or -not $state.sawText -or $values.Count -lt 2) {
            return $null
        }
        ($values.ToArray() -join " ")
    }

    function Visit-TerminalXNode($Node, [int]$Depth, [bool]$HasCachedProps = $false, $ParentTabLines = $null) {
        if ($records.Count -ge $MaxNodes -or $Depth -gt $MaxDepth) {
            $truncation.truncated = $true
            if ($Depth -gt $MaxDepth) { $truncation.maxDepthReached = $true }
            return
        }
        $entry = Get-TerminalXCachedNode $Node $HasCachedProps
        if (-not $seen.Add($entry.key)) { return }

        $record = Get-TerminalXCachedRecord $entry
        $meaningfulActions = $entry.meaningfulActions
        $title = if ([string]::IsNullOrWhiteSpace($record.name)) { $record.automationId } else { $record.name }
        $role = if ([string]::IsNullOrWhiteSpace($record.localizedControlType)) { $record.controlType } else { $record.localizedControlType }
        $roleKey = $role.ToLowerInvariant()
        $genericSummary = $null
        $children = $null
        if (($roleKey -in @("pane", "group", "custom", "unknown")) -and [string]::IsNullOrWhiteSpace($title) -and [string]::IsNullOrWhiteSpace($record.value)) {
            if ($meaningfulActions.Count -eq 0) {
                $genericSummary = Get-TerminalXCachedPlainTextSummary $entry 8 4
                if ($null -eq $genericSummary) {
                    $children = Get-TerminalXCachedChildren $entry
                    if ($children.Count -le 1) {
                        for ($i = 0; $i -lt $children.Count; $i++) {
                            Visit-TerminalXNode $children[$i] $Depth ([bool]$entry.childrenHaveCachedProps) $ParentTabLines
                        }
                        return
                    }
                }
            }
        }

        $record.index = $records.Count
        $records.Add($record)
        if ($null -ne $liveElementCache -and -not $entry.key.StartsWith("obj:")) {
            $liveElementCache[$entry.key] = $entry.node
        }

        $line = "$($record.index) $role $(Format-TerminalXSnapshotText $title)".TrimEnd()
        $line += Format-TerminalXValueSegment $roleKey $title $record.value
        if (-not [string]::IsNullOrWhiteSpace($genericSummary) -and $genericSummary -ne $title) {
            $line += ", Text: " + (Format-TerminalXSnapshotText $genericSummary)
        } elseif ($roleKey -in @("row", "data item", "list item")) {
            $rowSummary = @((Get-TerminalXCachedTextSnippets $entry 6 3)) -join " "
            if (-not [string]::IsNullOrWhiteSpace($rowSummary) -and $rowSummary -ne $title) {
                $line += ", Text: " + (Format-TerminalXSnapshotText $rowSummary)
            }
        }
        if ($meaningfulActions.Count -gt 0) {
            $line += ", Secondary Actions: " + ($meaningfulActions -join ", ")
        }
        $renderedLine = ("`t" * $Depth) + $line
        $lineIndex = $lines.Count
        $lines.Add($renderedLine)
        if ($null -ne $ParentTabLines -and (Test-TerminalXDirectRenderedBrowserTabLine $renderedLine $Depth)) {
            $ParentTabLines.Add($lineIndex)
        }

        if (-not [string]::IsNullOrWhiteSpace($genericSummary) -or (Test-TerminalXSuppressChildren $roleKey $title $record.value $genericSummary)) { return }
        if ($null -eq $children) {
            $children = Get-TerminalXCachedChildren $entry
        }
        $childLineStart = $lines.Count
        $childTabLines = if ($CompactBrowserTabs) { New-Object System.Collections.Generic.List[int] } else { $null }
        for ($i = 0; $i -lt $children.Count; $i++) {
            Visit-TerminalXNode $children[$i] ($Depth + 1) ([bool]$entry.childrenHaveCachedProps) $childTabLines
        }
        if ($CompactBrowserTabs -and $null -ne $childTabLines -and $childTabLines.Count -ge 10) {
            Compress-TerminalXRenderedBrowserTabs $records $lines $childLineStart ($Depth + 1) $childTabLines
        }
    }

    $walkRoot = $RootElement
    $rootHasCache = $false
    if ($useUiaCache) {
        $updatedRoot = [TerminalXUiaHelper]::GetUpdatedWithChildren($RootElement)
        if ($null -ne $updatedRoot) {
            $walkRoot = $updatedRoot
            $rootHasCache = $true
        }
    }
    Visit-TerminalXNode $walkRoot 0 $rootHasCache $null
    if ($null -ne $liveElementCache) {
        $script:TerminalXElementCache = $liveElementCache
        $script:TerminalXElementCacheWindowHandle = try { [IntPtr]$RootElement.Current.NativeWindowHandle } catch { [IntPtr]::Zero }
    }
    [pscustomobject]@{ elements = @($records.ToArray()); lines = @($lines.ToArray()); truncation = $truncation }
}

function Compress-TerminalXRenderedBrowserTabs($Records, $Lines, [int]$StartLine, [int]$Depth, $TabLineIndexes = $null) {
    if ($null -eq $TabLineIndexes) {
        $TabLineIndexes = New-Object System.Collections.Generic.List[int]
        for ($lineIndex = $StartLine; $lineIndex -lt $Lines.Count; $lineIndex++) {
            if (Test-TerminalXDirectRenderedBrowserTabLine ([string]$Lines[$lineIndex]) $Depth) {
                $TabLineIndexes.Add($lineIndex)
            }
        }
    }
    if ($TabLineIndexes.Count -lt 10) { return }

    $recordsByIndex = @{}
    foreach ($record in @($Records.ToArray())) {
        $recordsByIndex[[int]$record.index] = $record
    }
    $activeLineIndexes = New-Object System.Collections.Generic.HashSet[int]
    foreach ($lineIndex in $TabLineIndexes) {
        if (Test-TerminalXActiveRenderedBrowserTabLine ([string]$Lines[$lineIndex]) $Depth $recordsByIndex) {
            [void]$activeLineIndexes.Add($lineIndex)
        }
    }
    if ($activeLineIndexes.Count -eq 0) { return }

    $omittedRecordIndexes = New-Object System.Collections.Generic.HashSet[int]
    $omittedCount = 0
    $insertionIndex = $TabLineIndexes[0]
    for ($i = $TabLineIndexes.Count - 1; $i -ge 0; $i--) {
        $lineIndex = $TabLineIndexes[$i]
        if ($activeLineIndexes.Contains($lineIndex)) { continue }
        $recordIndex = Get-TerminalXRenderedElementIndex ([string]$Lines[$lineIndex]) $Depth
        if ($null -ne $recordIndex) {
            [void]$omittedRecordIndexes.Add([int]$recordIndex)
        }
        $Lines.RemoveAt($lineIndex)
        $omittedCount++
    }
    if ($omittedCount -le 0) { return }
    for ($recordIndex = $Records.Count - 1; $recordIndex -ge 0; $recordIndex--) {
        if ($omittedRecordIndexes.Contains([int]$Records[$recordIndex].index)) {
            $Records.RemoveAt($recordIndex)
        }
    }
    $Lines.Insert($insertionIndex, (("`t" * $Depth) + "... $omittedCount inactive browser tabs omitted"))
}

function Test-TerminalXDirectRenderedBrowserTabLine([string]$Line, [int]$Depth) {
    $indent = "`t" * $Depth
    if (-not $Line.StartsWith($indent)) { return $false }
    $text = $Line.Substring($indent.Length)
    if ($text.StartsWith("`t")) { return $false }
    $text -match "^\d+ (page tab|tab item|tab)($|[ \(,])"
}

function Test-TerminalXActiveRenderedBrowserTabLine([string]$Line, [int]$Depth, $RecordsByIndex) {
    if ($Line.Contains("(selected")) { return $true }
    $recordIndex = Get-TerminalXRenderedElementIndex $Line $Depth
    if ($null -eq $recordIndex -or -not $RecordsByIndex.ContainsKey([int]$recordIndex)) { return $false }
    $record = $RecordsByIndex[[int]$recordIndex]
    [bool]$record.isSelected -or (Format-TerminalXSnapshotText $record.value) -eq "1"
}

function Get-TerminalXRenderedElementIndex([string]$Line, [int]$Depth) {
    $text = $Line.Substring(("`t" * $Depth).Length)
    if ($text -match "^(\d+)") { return [int]$Matches[1] }
    $null
}

function ConvertTo-TerminalXPngBytes([System.Drawing.Image]$Image) {
    $stream = $null
    try {
        $stream = New-Object System.IO.MemoryStream
        $Image.Save($stream, [System.Drawing.Imaging.ImageFormat]::Png)
        return ,$stream.ToArray()
    } finally {
        if ($null -ne $stream) { $stream.Dispose() }
    }
}

function New-TerminalXScreenshotPayload([byte[]]$Bytes, [int]$Width, [int]$Height, [double]$Scale) {
    [pscustomobject]@{
        base64 = [Convert]::ToBase64String($Bytes)
        width = $Width
        height = $Height
        scale = $Scale
    }
}

function Resize-TerminalXBitmap([System.Drawing.Bitmap]$Source, [int]$Width, [int]$Height) {
    $resized = $null
    $graphics = $null
    try {
        $resized = New-Object System.Drawing.Bitmap $Width, $Height
        $graphics = [System.Drawing.Graphics]::FromImage($resized)
        $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::Bilinear
        $graphics.DrawImage($Source, 0, 0, $Width, $Height)
        $result = $resized
        $resized = $null
        return $result
    } finally {
        if ($null -ne $graphics) { $graphics.Dispose() }
        if ($null -ne $resized) { $resized.Dispose() }
    }
}

function Get-TerminalXNextScreenshotScale([double]$CurrentScale, [int]$CurrentBytes, [int]$MaxBytes = $MaxScreenshotPngBytes, [double]$MinScale = $MinScreenshotScale) {
    if ($CurrentBytes -le $MaxBytes -or $CurrentScale -le $MinScale) {
        return $null
    }
    $analytical = [Math]::Sqrt($MaxBytes / [double][Math]::Max(1, $CurrentBytes)) * 0.95
    $factor = [Math]::Min(0.95, [Math]::Max(0.1, $analytical))
    $candidate = $CurrentScale * $factor
    if ($candidate -lt $MinScale) {
        return $MinScale
    }
    return $candidate
}

function Get-TerminalXBoundedScreenshotPayload([System.Drawing.Bitmap]$Bitmap) {
    $originalWidth = [int][Math]::Max(1, $Bitmap.Width)
    $originalHeight = [int][Math]::Max(1, $Bitmap.Height)
    $maxEdge = [double][Math]::Max($originalWidth, $originalHeight)

    # Why: screenshots cross process boundaries as PNG base64 in JSON; downscale to
    # MaxScreenshotEdge before the first PNG encode and step down analytically so
    # high-DPI / 4K windows avoid repeated multi-MB PNG compressions.
    $scale = [Math]::Min(1.0, $MaxScreenshotEdge / $maxEdge)
    $floorScale = if ($scale -ge $MinScreenshotScale) { $MinScreenshotScale } else { [Math]::Min($scale, 320.0 / $maxEdge) }
    $prevWidth = -1
    $prevHeight = -1

    for ($attempt = 0; $attempt -lt 8; $attempt++) {
        $width = [int][Math]::Max(1, [Math]::Round($originalWidth * $scale))
        $height = [int][Math]::Max(1, [Math]::Round($originalHeight * $scale))
        if ($width -eq $prevWidth -and $height -eq $prevHeight) {
            break
        }
        $prevWidth = $width
        $prevHeight = $height

        $resized = $null
        try {
            if ($width -eq $originalWidth -and $height -eq $originalHeight) {
                $candidateBytes = ConvertTo-TerminalXPngBytes $Bitmap
            } else {
                $resized = Resize-TerminalXBitmap $Bitmap $width $height
                $candidateBytes = ConvertTo-TerminalXPngBytes $resized
            }
            if ($candidateBytes.Length -le $MaxScreenshotPngBytes) {
                return New-TerminalXScreenshotPayload $candidateBytes $width $height ($width / [double]$originalWidth)
            }
            $nextScale = Get-TerminalXNextScreenshotScale $scale $candidateBytes.Length $MaxScreenshotPngBytes $floorScale
            if ($null -eq $nextScale) {
                break
            }
            $scale = [double]$nextScale
        } finally {
            if ($null -ne $resized) { $resized.Dispose() }
        }
    }

    [pscustomobject]@{
        error = [pscustomobject]@{
            code = "screenshot_failed"
            message = "screenshot exceeded the computer-use payload cap after downscaling; retry with --no-screenshot or target a smaller window"
        }
    }
}

function Get-TerminalXScreenshot([bool]$IncludeScreenshot, $WindowFrame) {
    if (-not $IncludeScreenshot -or $null -eq $WindowFrame) { return $null }
    $bitmap = $null
    $graphics = $null
    try {
        $width = [int][Math]::Max(1, [Math]::Round($WindowFrame.width))
        $height = [int][Math]::Max(1, [Math]::Round($WindowFrame.height))
        $bitmap = New-Object System.Drawing.Bitmap $width, $height
        $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
        $graphics.CopyFromScreen([int][Math]::Round($WindowFrame.x), [int][Math]::Round($WindowFrame.y), 0, 0, $bitmap.Size)
        Get-TerminalXBoundedScreenshotPayload $bitmap
    } catch {
        $null
    } finally {
        if ($null -ne $graphics) { $graphics.Dispose() }
        if ($null -ne $bitmap) { $bitmap.Dispose() }
    }
}

function New-TerminalXSnapshot([string]$Query, [bool]$IncludeScreenshot, $WindowId = $null, $WindowIndex = $null, [bool]$RestoreWindow = $false, $OwnApp = $null) {
    $process = Find-TerminalXProcess $Query $OwnApp
    if ($RestoreWindow) { Restore-TerminalXWindow $process }
    Assert-TerminalXWindowTarget $process $WindowId $WindowIndex
    $root = Get-TerminalXRootElement $process
    $windowFrame = Get-TerminalXWindowFrame $process $root
    $tree = Render-TerminalXTree $root $windowFrame (Test-TerminalXBrowserProcess $process)
    $screenshot = Get-TerminalXScreenshot $IncludeScreenshot $windowFrame

    [pscustomobject]@{
        snapshotId = [guid]::NewGuid().ToString()
        app = New-TerminalXAppRecord $process
        windowTitle = $process.MainWindowTitle
        windowId = Get-TerminalXWindowId $process
        windowBounds = $windowFrame
        screenshotPngBase64 = if ($null -ne $screenshot) { $screenshot.base64 } else { $null }
        screenshotWidth = if ($null -ne $screenshot) { $screenshot.width } else { $null }
        screenshotHeight = if ($null -ne $screenshot) { $screenshot.height } else { $null }
        screenshotScale = if ($null -ne $screenshot) { $screenshot.scale } else { $null }
        screenshotError = if ($null -ne $screenshot) { $screenshot.error } else { $null }
        coordinateSpace = "window"
        truncation = $tree.truncation
        treeLines = @($tree.lines)
        focusedSummary = $null
        focusedElementId = $null
        selectedText = $null
        elements = @($tree.elements)
    }
}

function Get-TerminalXAppList {
    @(Get-TerminalXWindowProcesses | ForEach-Object {
        New-TerminalXAppRecord $_
    })
}

function Get-TerminalXWindowList([string]$Query, $OwnApp = $null) {
    $process = Find-TerminalXProcess $Query $OwnApp
    $root = Get-TerminalXRootElement $process
    $windowFrame = Get-TerminalXWindowFrame $process $root
    $x = $null
    $y = $null
    $width = 0
    $height = 0
    if ($null -ne $windowFrame) {
        $x = [int][Math]::Round($windowFrame.x)
        $y = [int][Math]::Round($windowFrame.y)
        $width = [int][Math]::Max(0, [Math]::Round($windowFrame.width))
        $height = [int][Math]::Max(0, [Math]::Round($windowFrame.height))
    }
    $app = New-TerminalXAppRecord $process
    [pscustomobject]@{
        app = $app
        windows = @([pscustomobject]@{
            index = 0
            app = $app
            id = Get-TerminalXWindowId $process
            title = $process.MainWindowTitle
            x = $x
            y = $y
            width = $width
            height = $height
            isMinimized = $false
            isOffscreen = $false
            screenIndex = $null
            platform = [pscustomobject]@{ backend = "uia"; nativeWindowHandle = Get-TerminalXWindowId $process }
        })
    }
}

function Get-TerminalXHandshake {
    [pscustomobject]@{
        platform = "win32"
        provider = "terminalx-computer-use-windows"
        providerVersion = "1.0.0"
        protocolVersion = 1
        supports = [pscustomobject]@{
            apps = [pscustomobject]@{ list = $true; bundleIds = $false; pids = $true }
            windows = [pscustomobject]@{ list = $true; targetById = $true; targetByIndex = $true; focus = $false; moveResize = $false }
            observation = [pscustomobject]@{ screenshot = $true; annotatedScreenshot = $false; elementFrames = $true; ocr = $false }
            actions = [pscustomobject]@{
                click = $true
                typeText = $true
                pressKey = $true
                hotkey = $true
                pasteText = $true
                scroll = $true
                drag = $true
                setValue = $true
                performAction = $true
            }
            surfaces = [pscustomobject]@{ menus = $false; dialogs = $false; dock = $false; menubar = $false }
        }
    }
}

function Test-TerminalXSameRuntimeId($Left, $Right) {
    if ($null -eq $Left -or $null -eq $Right -or $Left.Count -ne $Right.Count) { return $false }
    for ($i = 0; $i -lt $Left.Count; $i++) {
        if ([int]$Left[$i] -ne [int]$Right[$i]) { return $false }
    }
    $true
}

function Find-TerminalXElement($RootElement, $Record, $Walker = $null) {
    if ($null -eq $RootElement -or $null -eq $Record) { return $null }
    if ($Record.index -eq 0) { return $RootElement }
    $targetRuntimeId = @($Record.runtimeId)
    if ($targetRuntimeId.Count -eq 0) { return $null }
    $targetKey = ($targetRuntimeId -join ".")

    # O(1) fast path in persistent worker mode: reuse live AutomationElement
    # cached during the previous snapshot render after verifying its RuntimeId.
    if ($null -eq $Walker -and ($RootElement -is [Windows.Automation.AutomationElement]) -and $null -ne $script:TerminalXElementCache -and $script:TerminalXElementCache.ContainsKey($targetKey)) {
        $rootHwnd = try { [IntPtr]$RootElement.Current.NativeWindowHandle } catch { [IntPtr]::Zero }
        if ($rootHwnd -eq [IntPtr]::Zero -or $script:TerminalXElementCacheWindowHandle -eq [IntPtr]::Zero -or $rootHwnd -eq $script:TerminalXElementCacheWindowHandle) {
            $cachedElement = $script:TerminalXElementCache[$targetKey]
            if ($null -ne $cachedElement) {
                $cachedRid = @(Get-TerminalXRuntimeId $cachedElement)
                if (Test-TerminalXSameRuntimeId $cachedRid $targetRuntimeId) {
                    return $cachedElement
                }
            }
            $script:TerminalXElementCache.Remove($targetKey)
        }
    }

    $rootRuntimeId = @(Get-TerminalXRuntimeId $RootElement)
    if (Test-TerminalXSameRuntimeId $rootRuntimeId $targetRuntimeId) {
        return $RootElement
    }

    $activeWalker = $Walker
    if ($null -eq $activeWalker -and ($RootElement -is [Windows.Automation.AutomationElement])) {
        $activeWalker = [Windows.Automation.TreeWalker]::RawViewWalker
    }

    $seen = New-Object System.Collections.Generic.HashSet[string]
    $rootKey = ($rootRuntimeId -join ".")
    if (-not [string]::IsNullOrEmpty($rootKey)) { [void]$seen.Add($rootKey) }

    $stack = New-Object System.Collections.Generic.Stack[object]
    $stack.Push([pscustomobject]@{ node = $RootElement; depth = 0 })
    $visited = 1

    while ($stack.Count -gt 0 -and $visited -lt $MaxNodes) {
        $entry = $stack.Pop()
        $node = $entry.node
        $depth = [int]$entry.depth
        if ($depth -ge $MaxDepth) { continue }

        $toPush = New-Object System.Collections.Generic.List[object]
        if ($null -ne $activeWalker) {
            try {
                $child = $activeWalker.GetFirstChild($node)
                while ($null -ne $child -and $visited -lt $MaxNodes) {
                    $childRuntimeId = @(Get-TerminalXRuntimeId $child)
                    $visited++
                    if (Test-TerminalXSameRuntimeId $childRuntimeId $targetRuntimeId) {
                        return $child
                    }
                    $childKey = ($childRuntimeId -join ".")
                    if ([string]::IsNullOrEmpty($childKey) -or $seen.Add($childKey)) {
                        $toPush.Add($child)
                    }
                    $child = $activeWalker.GetNextSibling($child)
                }
            } catch {}
        } else {
            $remaining = $MaxNodes - $visited
            $children = Get-TerminalXDirectChildren $node $null $remaining
            for ($i = 0; $i -lt $children.Count -and $visited -lt $MaxNodes; $i++) {
                $child = $children[$i]
                $childRuntimeId = @(Get-TerminalXRuntimeId $child)
                $visited++
                if (Test-TerminalXSameRuntimeId $childRuntimeId $targetRuntimeId) {
                    return $child
                }
                $childKey = ($childRuntimeId -join ".")
                if ([string]::IsNullOrEmpty($childKey) -or $seen.Add($childKey)) {
                    $toPush.Add($child)
                }
            }
        }

        for ($i = $toPush.Count - 1; $i -ge 0; $i--) {
            $stack.Push([pscustomobject]@{ node = $toPush[$i]; depth = ($depth + 1) })
        }
    }
    $null
}

function Invoke-TerminalXPrimaryAction($Element) {
    if ($Element -is [Windows.Automation.AutomationElement]) {
        $patternObj = $null
        if ($Element.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$patternObj)) {
            $patternObj.Invoke(); return $true
        }
        if ($Element.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern, [ref]$patternObj)) {
            $patternObj.Select(); return $true
        }
        if ($Element.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern, [ref]$patternObj)) {
            $patternObj.Toggle(); return $true
        }
        return $false
    }
    foreach ($pattern in @(
        [Windows.Automation.InvokePattern]::Pattern,
        [Windows.Automation.SelectionItemPattern]::Pattern,
        [Windows.Automation.TogglePattern]::Pattern
    )) {
        try {
            $instance = $Element.GetCurrentPattern($pattern)
            if ($pattern -eq [Windows.Automation.InvokePattern]::Pattern) { $instance.Invoke(); return $true }
            if ($pattern -eq [Windows.Automation.SelectionItemPattern]::Pattern) { $instance.Select(); return $true }
            if ($pattern -eq [Windows.Automation.TogglePattern]::Pattern) { $instance.Toggle(); return $true }
        } catch {}
    }
    $false
}

function Invoke-TerminalXNamedAction($Element, [string]$Action) {
    $wanted = ""
    if ($null -ne $Action) { $wanted = $Action.Trim().ToLowerInvariant() }
    if ($Element -is [Windows.Automation.AutomationElement]) {
        $patternObj = $null
        switch ($wanted) {
            "invoke" {
                if ($Element.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$patternObj)) {
                    $patternObj.Invoke(); return $true
                }
                return $false
            }
            "select" {
                if ($Element.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern, [ref]$patternObj)) {
                    $patternObj.Select(); return $true
                }
                return $false
            }
            "toggle" {
                if ($Element.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern, [ref]$patternObj)) {
                    $patternObj.Toggle(); return $true
                }
                return $false
            }
            default {
                return $false
            }
        }
    }
    switch ($wanted) {
        "invoke" {
            $pattern = $Element.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern)
            $pattern.Invoke()
            return $true
        }
        "select" {
            $pattern = $Element.GetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern)
            $pattern.Select()
            return $true
        }
        "toggle" {
            $pattern = $Element.GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern)
            $pattern.Toggle()
            return $true
        }
        default {
            return $false
        }
    }
}

function Set-TerminalXElementValue($Element, [string]$Value) {
    try {
        if ($Element -is [Windows.Automation.AutomationElement]) {
            $patternObj = $null
            if ($Element.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern, [ref]$patternObj)) {
                if (-not $patternObj.Current.IsReadOnly) {
                    $patternObj.SetValue($Value)
                    return $true
                }
            }
            return $false
        }
        $pattern = $Element.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
        if (-not $pattern.Current.IsReadOnly) {
            $pattern.SetValue($Value)
            return $true
        }
    } catch {}
    $false
}

function Get-TerminalXRequiredNumber($Value, [string]$Name) {
    if ($null -eq $Value) { throw "$Name is required" }
    $number = [double]$Value
    if ([double]::IsNaN($number) -or [double]::IsInfinity($number)) {
        throw "$Name must be a finite number"
    }
    $number
}

function Get-TerminalXPositiveInteger($Value, [string]$Name) {
    if ($null -eq $Value) { $Value = 1 }
    $number = [int]$Value
    if ($number -le 0) { throw "$Name must be a positive integer" }
    $number
}

function Get-TerminalXPositiveNumber($Value, [string]$Name) {
    if ($null -eq $Value) { $Value = 1 }
    $number = Get-TerminalXRequiredNumber $Value $Name
    if ($number -le 0) { throw "$Name must be a positive number" }
    $number
}

function Get-TerminalXRequiredString($Value, [string]$Name) {
    if ($null -eq $Value) { throw "$Name is required" }
    $text = [string]$Value
    if ($text.Length -eq 0) { throw "$Name is required" }
    $text
}

function Assert-TerminalXPointInWindowBounds($WindowFrame, [double]$LocalX, [double]$LocalY, [string]$XName = "x", [string]$YName = "y") {
    if ($null -eq $WindowFrame -or $WindowFrame.width -le 0 -or $WindowFrame.height -le 0) {
        throw "coordinate action requires a visible window and coordinates"
    }
    if ($LocalX -lt 0 -or $LocalY -lt 0 -or $LocalX -gt $WindowFrame.width -or $LocalY -gt $WindowFrame.height) {
        throw "invalid_argument: $XName and $YName ($LocalX, $LocalY) are out of window bounds [0, $($WindowFrame.width)] x [0, $($WindowFrame.height)]"
    }
}

function Assert-TerminalXScreenPointInWindow($WindowFrame, [double]$ScreenX, [double]$ScreenY) {
    if ($null -eq $WindowFrame -or $WindowFrame.width -le 0 -or $WindowFrame.height -le 0) {
        throw "coordinate action requires a visible window and coordinates"
    }
    if ($ScreenX -lt $WindowFrame.x -or $ScreenY -lt $WindowFrame.y -or $ScreenX -gt ($WindowFrame.x + $WindowFrame.width) -or $ScreenY -gt ($WindowFrame.y + $WindowFrame.height)) {
        throw "invalid_argument: target point ($ScreenX, $ScreenY) is out of window bounds"
    }
}

function Get-TerminalXTopLevelWindowAtPoint([int]$ScreenX, [int]$ScreenY) {
    $hwnd = [TerminalXDesktopWin32]::GetTopLevelWindowAtPoint($ScreenX, $ScreenY)
    if ($hwnd -eq [IntPtr]::Zero) { return $null }
    $pidValue = [int][TerminalXDesktopWin32]::GetWindowProcessId($hwnd)
    $className = [TerminalXDesktopWin32]::GetWindowClassName($hwnd)
    $title = [TerminalXDesktopWin32]::GetWindowTitleText($hwnd)
    $proc = if ($pidValue -gt 0) { Get-Process -Id $pidValue -ErrorAction SilentlyContinue } else { $null }
    [pscustomobject]@{
        hwnd = $hwnd
        pid = $pidValue
        processName = if ($null -ne $proc) { [string]$proc.ProcessName } else { "" }
        executablePath = Get-TerminalXProcessExecutablePath $proc
        className = $className
        title = $title
    }
}

function Assert-TerminalXScreenPointOwnedByTarget($TargetProcess, [IntPtr]$TargetHandle, $WindowFrame, [int]$ScreenX, [int]$ScreenY, $OwnApp = $null) {
    Assert-TerminalXScreenPointInWindow $WindowFrame $ScreenX $ScreenY
    Assert-TerminalXProcessAllowed $TargetProcess $OwnApp
    $hit = Get-TerminalXTopLevelWindowAtPoint $ScreenX $ScreenY
    if ($null -eq $hit) {
        throw "window_not_focused: no visible window owns screen coordinate ($ScreenX, $ScreenY); bring the target window forward and retry"
    }
    $hitNames = @([string]$hit.processName, [string]$hit.title, [string]$hit.className)
    if (Test-TerminalXOwnAppIdentity -TargetPid ([int]$hit.pid) -Names $hitNames -ExecutablePath ([string]$hit.executablePath) -OwnApp $OwnApp) {
        throw "own_app_protected: pointer input stopped because a TerminalX window owns screen coordinate ($ScreenX, $ScreenY)"
    }
    if (Test-TerminalXBlockedAppIdentity -Names $hitNames) {
        $label = if (-not [string]::IsNullOrWhiteSpace($hit.processName)) { $hit.processName } else { [string]$hit.pid }
        throw "appBlocked(`"$label`")"
    }
    $targetPid = [int]$TargetProcess.Id
    $hitPid = [int]$hit.pid
    $sameWindow = ($hit.hwnd -eq $TargetHandle) -or ($hitPid -eq $targetPid) -or (Test-TerminalXDescendantProcess $hitPid $targetPid) -or (Test-TerminalXDescendantProcess $targetPid $hitPid)
    if (-not $sameWindow) {
        throw "window_not_focused: screen coordinate ($ScreenX, $ScreenY) is occluded by another window (pid $hitPid, expected pid $targetPid); bring the target window forward and retry"
    }
}

function Get-TerminalXScreenPoint($Operation, $WindowFrame, [string]$XKey = "x", [string]$YKey = "y") {
    if ($XKey -eq "x" -and $null -ne $Operation.element) {
        throw "stale element frame; run get-app-state again and use a fresh element index"
    }
    $x = Get-TerminalXRequiredNumber $Operation.$XKey $XKey
    $y = Get-TerminalXRequiredNumber $Operation.$YKey $YKey
    Assert-TerminalXPointInWindowBounds $WindowFrame $x $y $XKey $YKey
    @{
        x = [int][Math]::Round($WindowFrame.x + $x)
        y = [int][Math]::Round($WindowFrame.y + $y)
    }
}

function Get-TerminalXElementScreenPoint($Element, $WindowFrame = $null) {
    if ($null -eq $Element) { return $null }
    try {
        $rect = $Element.Current.BoundingRectangle
        if ($rect.Width -gt 0 -and $rect.Height -gt 0) {
            $px = [int][Math]::Round($rect.X + ($rect.Width / 2))
            $py = [int][Math]::Round($rect.Y + ($rect.Height / 2))
            if ($null -ne $WindowFrame) {
                Assert-TerminalXScreenPointInWindow $WindowFrame $px $py
            }
            return @{
                x = $px
                y = $py
            }
        }
    } catch {
        if ($_.Exception.Message -like "invalid_argument:*") { throw }
    }
    $null
}

function Send-TerminalXMouseClick($TargetProcess, [IntPtr]$WindowHandle, $WindowFrame, [int]$ScreenX, [int]$ScreenY, [string]$Button, [int]$Count, [string]$Modifiers, $OwnApp = $null) {
    [void][TerminalXDesktopWin32]::SetForegroundWindow($WindowHandle)
    Assert-TerminalXScreenPointOwnedByTarget $TargetProcess $WindowHandle $WindowFrame $ScreenX $ScreenY $OwnApp
    [void][TerminalXDesktopWin32]::SetCursorPos($ScreenX, $ScreenY)
    $buttonName = if ([string]::IsNullOrWhiteSpace($Button)) { "left" } else { $Button.ToLowerInvariant() }
    switch ($buttonName) {
        "left" { $down = $MouseEvents.LeftDown; $up = $MouseEvents.LeftUp }
        "right" { $down = $MouseEvents.RightDown; $up = $MouseEvents.RightUp }
        "middle" { $down = $MouseEvents.MiddleDown; $up = $MouseEvents.MiddleUp }
        default { throw "unsupported mouse button: $Button" }
    }

    $modifierKeys = @(Get-TerminalXClickModifierVirtualKeys $Modifiers)
    $clickCount = Get-TerminalXPositiveInteger $Count "click_count"
    if ($modifierKeys.Count -eq 0) {
        for ($i = 0; $i -lt $clickCount; $i++) {
            [TerminalXDesktopWin32]::mouse_event($down, 0, 0, 0, [UIntPtr]::Zero)
            Start-Sleep -Milliseconds 35
            [TerminalXDesktopWin32]::mouse_event($up, 0, 0, 0, [UIntPtr]::Zero)
        }
        return
    }
    for ($i = 0; $i -lt $clickCount; $i++) {
        [TerminalXDesktopWin32]::SendModifiedClick(
            [byte[]]$modifierKeys,
            [uint32]$down,
            [uint32]$up
        )
        if ($i + 1 -lt $clickCount) { Start-Sleep -Milliseconds 35 }
    }
}

function Send-TerminalXDrag($TargetProcess, [IntPtr]$WindowHandle, $WindowFrame, $From, $To, $OwnApp = $null) {
    [void][TerminalXDesktopWin32]::SetForegroundWindow($WindowHandle)
    $startX = [int]$From.x
    $startY = [int]$From.y
    $endX = [int]$To.x
    $endY = [int]$To.y
    Assert-TerminalXScreenPointOwnedByTarget $TargetProcess $WindowHandle $WindowFrame $startX $startY $OwnApp
    Assert-TerminalXScreenPointOwnedByTarget $TargetProcess $WindowHandle $WindowFrame $endX $endY $OwnApp
    [void][TerminalXDesktopWin32]::SetCursorPos($startX, $startY)
    [TerminalXDesktopWin32]::mouse_event($MouseEvents.LeftDown, 0, 0, 0, [UIntPtr]::Zero)
    for ($step = 1; $step -le 12; $step++) {
        $x = [int][Math]::Round($startX + (($endX - $startX) * $step / 12))
        $y = [int][Math]::Round($startY + (($endY - $startY) * $step / 12))
        [void][TerminalXDesktopWin32]::SetCursorPos($x, $y)
        Start-Sleep -Milliseconds 20
    }
    [TerminalXDesktopWin32]::mouse_event($MouseEvents.LeftUp, 0, 0, 0, [UIntPtr]::Zero)
}

function Send-TerminalXText([IntPtr]$WindowHandle, [string]$Text) {
    [void][TerminalXDesktopWin32]::SetForegroundWindow($WindowHandle)
    $hasNonAscii = $false
    foreach ($character in $Text.ToCharArray()) {
        if ([int][char]$character -gt 0x7F) { $hasNonAscii = $true; break }
    }
    if ($hasNonAscii) {
        [TerminalXDesktopWin32]::SendUnicodeText($Text)
        return
    }
    [System.Windows.Forms.SendKeys]::SendWait((ConvertTo-TerminalXSendKeysText $Text))
}

function Get-TerminalXVirtualKey([string]$Key) {
    $normalized = $Key.ToLowerInvariant()
    $map = @{
        "return" = 0x0D; "enter" = 0x0D; "tab" = 0x09; "escape" = 0x1B; "esc" = 0x1B
        "backspace" = 0x08; "delete" = 0x2E; "space" = 0x20; "left" = 0x25
        "up" = 0x26; "right" = 0x27; "down" = 0x28; "home" = 0x24; "end" = 0x23
    }
    if ($map.ContainsKey($normalized)) { return $map[$normalized] }
    if ($normalized.Length -eq 1) { return [int][char]$normalized.ToUpperInvariant()[0] }
    throw "Unsupported key: $Key"
}

function Send-TerminalXKey([IntPtr]$WindowHandle, [string]$Key) {
    [void][TerminalXDesktopWin32]::SetForegroundWindow($WindowHandle)
    [System.Windows.Forms.SendKeys]::SendWait((ConvertTo-TerminalXSendKeysKey $Key))
}

function Get-TerminalXModifierVirtualKey([string]$Modifier) {
    switch ($Modifier.ToLowerInvariant()) {
        { $_ -in @("ctrl", "control", "cmdorctrl", "commandorcontrol") } { return 0x11 }
        { $_ -in @("shift") } { return 0x10 }
        { $_ -in @("alt", "option") } { return 0x12 }
        { $_ -in @("meta", "super", "win", "cmd", "command") } { return 0x5B }
        default { throw "Unsupported modifier: $Modifier" }
    }
}

function Get-TerminalXClickModifierVirtualKeys([string]$Modifiers) {
    if ([string]::IsNullOrWhiteSpace($Modifiers)) { return @() }
    $parts = @($Modifiers.Split("+") | ForEach-Object { $_.Trim() })
    $emptyParts = @($parts | Where-Object { [string]::IsNullOrWhiteSpace($_) })
    if ($parts.Count -eq 0 -or $emptyParts.Count -gt 0) {
        throw "Click modifiers require modifier keys only"
    }
    @($parts | ForEach-Object { Get-TerminalXModifierVirtualKey $_ })
}

function Send-TerminalXHotkey([IntPtr]$WindowHandle, [string]$KeySpec) {
    $parts = @($KeySpec.Split("+") | ForEach-Object { $_.Trim() } | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
    if ($parts.Count -eq 0) { throw "Unsupported key: $KeySpec" }
    $key = $parts[$parts.Count - 1]
    $prefix = ""
    if ($parts.Count -gt 1) {
        foreach ($modifier in $parts[0..($parts.Count - 2)]) {
            $prefix += ConvertTo-TerminalXSendKeysModifier $modifier
        }
    }
    [void][TerminalXDesktopWin32]::SetForegroundWindow($WindowHandle)
    [System.Windows.Forms.SendKeys]::SendWait($prefix + (ConvertTo-TerminalXSendKeysKey $key))
}

function ConvertTo-TerminalXSendKeysText([string]$Text) {
    $builder = New-Object System.Text.StringBuilder
    foreach ($character in $Text.ToCharArray()) {
        $value = [string]$character
        if ($value -eq "`r") { continue }
        if ($value -eq "`n") { [void]$builder.Append("{ENTER}"); continue }
        if ("+^%~(){}[]".Contains($value)) {
            [void]$builder.Append("{").Append($value).Append("}")
        } else {
            [void]$builder.Append($value)
        }
    }
    $builder.ToString()
}

function ConvertTo-TerminalXSendKeysKey([string]$Key) {
    switch ($Key.ToLowerInvariant()) {
        { $_ -in @("return", "enter") } { return "{ENTER}" }
        "tab" { return "{TAB}" }
        { $_ -in @("escape", "esc") } { return "{ESC}" }
        "backspace" { return "{BACKSPACE}" }
        "delete" { return "{DELETE}" }
        "space" { return " " }
        "left" { return "{LEFT}" }
        "up" { return "{UP}" }
        "right" { return "{RIGHT}" }
        "down" { return "{DOWN}" }
        "home" { return "{HOME}" }
        "end" { return "{END}" }
        { $_ -in @("pageup", "page_up") } { return "{PGUP}" }
        { $_ -in @("pagedown", "page_down") } { return "{PGDN}" }
        "insert" { return "{INSERT}" }
        default {
            if ($Key.Length -eq 1) { return (ConvertTo-TerminalXSendKeysText $Key) }
            throw "Unsupported key: $Key"
        }
    }
}

function ConvertTo-TerminalXSendKeysModifier([string]$Modifier) {
    switch ($Modifier.ToLowerInvariant()) {
        { $_ -in @("ctrl", "control", "cmdorctrl", "commandorcontrol") } { return "^" }
        "shift" { return "+" }
        { $_ -in @("alt", "option") } { return "%" }
        default { throw "Unsupported modifier: $Modifier" }
    }
}

function Send-TerminalXPasteText([IntPtr]$WindowHandle, [string]$Text) {
    $previous = $null
    $hadPrevious = $false
    try { $previous = [System.Windows.Forms.Clipboard]::GetDataObject() } catch {}
    $hadPrevious = $null -ne $previous
    try {
        Set-Clipboard -Value $Text
        Send-TerminalXHotkey $WindowHandle "Ctrl+v"
        # Allow async target apps to consume the pasted text before restoring prior clipboard.
        Start-Sleep -Milliseconds 150
    } finally {
        if ($hadPrevious) {
            try { [System.Windows.Forms.Clipboard]::SetDataObject($previous, $true) } catch {}
        } else {
            try { [System.Windows.Forms.Clipboard]::Clear() } catch {}
        }
    }
}

function Invoke-TerminalXOperation($Operation) {
    $ownApp = $Operation.ownApp
    $includeScreenshot = -not [bool]$Operation.noScreenshot
    if ($Operation.tool -eq "handshake") {
        return [pscustomobject]@{ ok = $true; capabilities = Get-TerminalXHandshake }
    }
    if ($Operation.tool -eq "list_apps") {
        return [pscustomobject]@{ ok = $true; apps = @(Get-TerminalXAppList) }
    }
    if ($Operation.tool -eq "list_windows") {
        $list = Get-TerminalXWindowList $Operation.app $ownApp
        return [pscustomobject]@{ ok = $true; app = $list.app; windows = @($list.windows) }
    }
    if ($Operation.tool -eq "get_app_state") {
        return [pscustomobject]@{ ok = $true; snapshot = New-TerminalXSnapshot $Operation.app $includeScreenshot $Operation.windowId $Operation.windowIndex ([bool]$Operation.restoreWindow) $ownApp }
    }

    $process = Find-TerminalXProcess $Operation.app $ownApp
    if ([bool]$Operation.restoreWindow) { Restore-TerminalXWindow $process }
    Assert-TerminalXWindowTarget $process $Operation.windowId $Operation.windowIndex
    $root = Get-TerminalXRootElement $process
    $windowFrame = Get-TerminalXWindowFrame $process $root
    $element = Find-TerminalXElement $root $Operation.element
    $fromElement = Find-TerminalXElement $root $Operation.fromElement
    $toElement = Find-TerminalXElement $root $Operation.toElement
    $handle = [IntPtr]$process.MainWindowHandle
    if ($Operation.tool -in @("type_text", "press_key", "hotkey", "paste_text")) {
        Assert-TerminalXKeyboardFocus $handle $Operation $ownApp
    }
    $action = $null

    switch ($Operation.tool) {
        "click" {
            # Why: agents expect a click into a target app to make the next
            # keyboard action safe, even when UI Automation handles the click.
            Restore-TerminalXWindow $process
            $handledByPattern = $false
            $clickCount = Get-TerminalXPositiveInteger $Operation.click_count "click_count"
            $hasModifiers = -not [string]::IsNullOrWhiteSpace([string]$Operation.modifiers)
            if (-not $hasModifiers -and $null -ne $element -and $Operation.mouse_button -ne "right" -and $Operation.mouse_button -ne "middle" -and $clickCount -le 1) {
                $handledByPattern = Invoke-TerminalXPrimaryAction $element
            }
            if (-not $handledByPattern) {
                $point = Get-TerminalXElementScreenPoint $element $windowFrame
                if ($null -eq $point) { $point = Get-TerminalXScreenPoint $Operation $windowFrame }
                Send-TerminalXMouseClick $process $handle $windowFrame $point.x $point.y $Operation.mouse_button $clickCount $Operation.modifiers $ownApp
                $action = [pscustomobject]@{ path = "synthetic"; actionName = $null; fallbackReason = "actionUnsupported" }
            } else {
                $action = [pscustomobject]@{ path = "accessibility"; actionName = "primaryAction"; fallbackReason = $null }
            }
        }
        "perform_secondary_action" {
            if ($null -eq $element) { throw "unknown element_index" }
            if (-not (Invoke-TerminalXNamedAction $element $Operation.action)) {
                throw "$($Operation.action) is not a valid secondary action"
            }
            $action = [pscustomobject]@{ path = "accessibility"; actionName = $Operation.action; fallbackReason = $null }
        }
        "scroll" {
            $delta = 120 * [int][Math]::Ceiling((Get-TerminalXPositiveNumber $Operation.pages "pages"))
            $mouseEvent = $MouseEvents.Wheel
            if ($Operation.direction -eq "down") {
                $delta = -1 * $delta
            } elseif ($Operation.direction -eq "left") {
                $mouseEvent = $MouseEvents.HorizontalWheel
                $delta = -1 * $delta
            } elseif ($Operation.direction -eq "right") {
                $mouseEvent = $MouseEvents.HorizontalWheel
            } elseif ($Operation.direction -ne "up") {
                throw "unsupported scroll direction: $($Operation.direction)"
            }
            $point = Get-TerminalXElementScreenPoint $element $windowFrame
            if ($null -eq $point) { $point = Get-TerminalXScreenPoint $Operation $windowFrame }
            [void][TerminalXDesktopWin32]::SetForegroundWindow($handle)
            Assert-TerminalXScreenPointOwnedByTarget $process $handle $windowFrame ([int]$point.x) ([int]$point.y) $ownApp
            [void][TerminalXDesktopWin32]::SetCursorPos([int]$point.x, [int]$point.y)
            [TerminalXDesktopWin32]::mouse_event($mouseEvent, 0, 0, $delta, [UIntPtr]::Zero)
            $action = [pscustomobject]@{ path = "synthetic"; actionName = "scroll"; fallbackReason = $null }
        }
        "drag" {
            $from = Get-TerminalXElementScreenPoint $fromElement $windowFrame
            if ($null -eq $from -and $null -ne $Operation.fromElement) { throw "stale element frame; run get-app-state again and use a fresh element index" }
            if ($null -eq $from) {
                $from = Get-TerminalXScreenPoint $Operation $windowFrame "from_x" "from_y"
            }
            $to = Get-TerminalXElementScreenPoint $toElement $windowFrame
            if ($null -eq $to -and $null -ne $Operation.toElement) { throw "stale element frame; run get-app-state again and use a fresh element index" }
            if ($null -eq $to) {
                $to = Get-TerminalXScreenPoint $Operation $windowFrame "to_x" "to_y"
            }
            Send-TerminalXDrag $process $handle $windowFrame $from $to $ownApp
            $action = [pscustomobject]@{ path = "synthetic"; actionName = "drag"; fallbackReason = $null }
        }
        "type_text" {
            Send-TerminalXText $handle (Get-TerminalXRequiredString $Operation.text "text")
            $action = [pscustomobject]@{ path = "synthetic"; actionName = "typeText"; fallbackReason = $null; verification = [pscustomobject]@{ state = "unverified"; reason = "synthetic_input" } }
        }
        "press_key" {
            Send-TerminalXKey $handle (Get-TerminalXRequiredString $Operation.key "key")
            $action = [pscustomobject]@{ path = "synthetic"; actionName = "pressKey"; fallbackReason = $null; verification = [pscustomobject]@{ state = "unverified"; reason = "synthetic_input" } }
        }
        "hotkey" {
            Send-TerminalXHotkey $handle (Get-TerminalXRequiredString $Operation.key "key")
            $action = [pscustomobject]@{ path = "synthetic"; actionName = "hotkey"; fallbackReason = $null; verification = [pscustomobject]@{ state = "unverified"; reason = "synthetic_input" } }
        }
        "paste_text" {
            Send-TerminalXPasteText $handle (Get-TerminalXRequiredString $Operation.text "text")
            $action = [pscustomobject]@{ path = "clipboard"; actionName = "paste"; fallbackReason = $null; verification = [pscustomobject]@{ state = "unverified"; reason = "clipboard_paste" } }
        }
        "set_value" {
            if ($null -eq $element -or -not (Set-TerminalXElementValue $element ([string]$Operation.value))) {
                throw "element value is not settable"
            }
            $action = [pscustomobject]@{ path = "accessibility"; actionName = "setValue"; fallbackReason = $null }
        }
        default {
            throw "unsupported tool: $($Operation.tool)"
        }
    }

    try {
        $snapshot = New-TerminalXSnapshot $Operation.app $includeScreenshot $Operation.windowId $Operation.windowIndex $false $ownApp
    } catch {
        if ($null -eq $Operation.windowId -and $null -eq $Operation.windowIndex) { throw }
        if ($null -eq $action.verification) {
            $action | Add-Member -NotePropertyName verification -NotePropertyValue ([pscustomobject]@{ state = "unverified"; reason = "window_changed" })
        }
        $snapshot = New-TerminalXSnapshot $Operation.app $includeScreenshot $null $null $false $ownApp
    }
    [pscustomobject]@{ ok = $true; action = $action; snapshot = $snapshot }
}

if ($Worker) {
    $stdin = [Console]::In
    while ($true) {
        $line = $stdin.ReadLine()
        if ($null -eq $line) { break }
        if ([string]::IsNullOrWhiteSpace($line)) { continue }
        try {
            $operation = $line | ConvertFrom-Json
            $response = Invoke-TerminalXOperation $operation
            $json = Write-TerminalXJson $response
        } catch {
            $json = Write-TerminalXJson ([pscustomobject]@{ ok = $false; error = [string]$_.Exception.Message })
        }
        $json = ($json -replace "[\r\n]+", " ")
        [Console]::Out.WriteLine($json)
        [Console]::Out.Flush()
    }
} else {
    try {
        if ([string]::IsNullOrWhiteSpace($OperationPath)) {
            throw "OperationPath is required unless -Worker is specified"
        }
        $operation = Read-TerminalXOperation $OperationPath
        Write-TerminalXJson (Invoke-TerminalXOperation $operation)
    } catch {
        Write-TerminalXJson ([pscustomobject]@{ ok = $false; error = [string]$_.Exception.Message })
    }
}
