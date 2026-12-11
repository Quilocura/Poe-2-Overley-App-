param(
  [int]$HttpPort = 8767,
  [int]$ParentPid = 0,
  [string]$LogFile = '',
  [string]$AutoHoverFlag = '',
  [switch]$SelfTest
)

$ErrorActionPreference = 'Stop'

function Write-Log([string]$message) {
  if (-not $LogFile) { return }
  try {
    $line = '{0} {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $message
    Add-Content -LiteralPath $LogFile -Value $line -Encoding UTF8
  } catch {}
}

# Ponte de atalhos do PoE2 Companion.
# Substitui o AutoHotkey: escuta Ctrl+E e F8 somente quando o jogo esta em foco,
# copia o tooltip com Ctrl+C e envia o texto para o pc-agent (127.0.0.1:8767).
$source = @'
using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class Poe2Hotkeys
{
    private const int WH_KEYBOARD_LL = 13;
    private const int WM_KEYDOWN = 0x0100;
    private const int WM_SYSKEYDOWN = 0x0104;
    private const int VK_CONTROL = 0x11;
    private const int VK_E = 0x45;
    private const int VK_C = 0x43;
    private const int VK_F8 = 0x77;
    private const int VK_LBUTTON = 0x01;
    private const int VK_RBUTTON = 0x02;
    private const uint KEYEVENTF_KEYUP = 0x0002;
    private const uint CF_UNICODETEXT = 13;

    private delegate IntPtr LowLevelKeyboardProc(int nCode, IntPtr wParam, IntPtr lParam);

    private static LowLevelKeyboardProc proc = HookCallback;
    private static IntPtr hook = IntPtr.Zero;
    private static int httpPort = 8767;
    private static long lastItem = 0;
    private static long lastMap = 0;
    private static long lastAuto = 0;
    private static int captureBusy = 0;
    private static string autoHoverFlag = "";
    private static string lastItemText = "";
    private static readonly object lastItemLock = new object();

    [StructLayout(LayoutKind.Sequential)]
    private struct MSG
    {
        public IntPtr hwnd;
        public uint message;
        public IntPtr wParam;
        public IntPtr lParam;
        public uint time;
        public int ptX;
        public int ptY;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct POINT
    {
        public int X;
        public int Y;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct INPUT
    {
        public uint type;
        public InputUnion u;
    }

    [StructLayout(LayoutKind.Explicit)]
    private struct InputUnion
    {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
        [FieldOffset(0)] public HARDWAREINPUT hi;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MOUSEINPUT
    {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct KEYBDINPUT
    {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct HARDWAREINPUT
    {
        public uint uMsg;
        public ushort wParamL;
        public ushort wParamH;
    }

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr SetWindowsHookEx(int idHook, LowLevelKeyboardProc lpfn, IntPtr hMod, uint dwThreadId);
    [DllImport("user32.dll")]
    private static extern bool UnhookWindowsHookEx(IntPtr hhk);
    [DllImport("user32.dll")]
    private static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);
    [DllImport("kernel32.dll", CharSet = CharSet.Auto)]
    private static extern IntPtr GetModuleHandle(string lpModuleName);
    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
    [DllImport("user32.dll")]
    private static extern short GetAsyncKeyState(int vKey);
    [DllImport("user32.dll")]
    private static extern bool GetCursorPos(out POINT lpPoint);
    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
    [DllImport("user32.dll")]
    private static extern uint GetClipboardSequenceNumber();
    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool OpenClipboard(IntPtr hWndNewOwner);
    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool CloseClipboard();
    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr GetClipboardData(uint uFormat);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GlobalLock(IntPtr hMem);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GlobalUnlock(IntPtr hMem);
    [DllImport("user32.dll")]
    private static extern int GetMessage(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax);
    [DllImport("user32.dll")]
    private static extern bool TranslateMessage(ref MSG lpMsg);
    [DllImport("user32.dll")]
    private static extern IntPtr DispatchMessage(ref MSG lpMsg);

    public static void Init(int port, string flagPath)
    {
        httpPort = port;
        autoHoverFlag = flagPath ?? "";
    }

    public static void WatchParent(int pid)
    {
        if (pid <= 0) return;
        Thread thread = new Thread(delegate()
        {
            while (true)
            {
                Thread.Sleep(5000);
                try { Process.GetProcessById(pid); }
                catch { Environment.Exit(0); }
            }
        });
        thread.IsBackground = true;
        thread.Start();
    }

    public static void Run()
    {
        StartAutoHover();
        hook = SetWindowsHookEx(WH_KEYBOARD_LL, proc, GetModuleHandle(null), 0);
        if (hook == IntPtr.Zero)
            throw new InvalidOperationException("Nao foi possivel registrar o atalho global.");
        NotifyReady();
        MSG msg;
        while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0)
        {
            TranslateMessage(ref msg);
            DispatchMessage(ref msg);
        }
        UnhookWindowsHookEx(hook);
    }

    // Quando o mouse para com o jogo em foco, dispara UM Ctrl+C e le o tooltip.
    // So envia para o painel se o texto for de um item unico. Um novo disparo
    // acontece quando o mouse se move e para de novo, sem ficar repetindo.
    public static void StartAutoHover()
    {
        Thread thread = new Thread(delegate()
        {
            POINT last;
            if (!GetCursorPos(out last)) { last.X = -100000; last.Y = -100000; }
            long stillSince = Now();
            bool armed = true;
            while (true)
            {
                Thread.Sleep(120);
                try
                {
                    if (autoHoverFlag.Length > 0 && !File.Exists(autoHoverFlag))
                    {
                        last.X = -100000;
                        last.Y = -100000;
                        continue;
                    }
                    POINT p;
                    if (!GetCursorPos(out p)) continue;
                    if (p.X != last.X || p.Y != last.Y)
                    {
                        last = p;
                        stillSince = Now();
                        armed = true;
                        continue;
                    }
                    if (!armed) continue;
                    if (Now() - stillSince < 650) continue;
                    if (!IsGameFocused()) continue;
                    if ((GetAsyncKeyState(VK_LBUTTON) & 0x8000) != 0) continue;
                    if ((GetAsyncKeyState(VK_RBUTTON) & 0x8000) != 0) continue;
                    if (Now() - Interlocked.Read(ref lastAuto) < 800) continue;
                    Interlocked.Exchange(ref lastAuto, Now());
                    armed = false;
                    QueueCapture(true, true);
                }
                catch { }
            }
        });
        thread.IsBackground = true;
        thread.Start();
    }

    private static IntPtr HookCallback(int nCode, IntPtr wParam, IntPtr lParam)
    {
        try
        {
            if (nCode >= 0 && ((int)wParam == WM_KEYDOWN || (int)wParam == WM_SYSKEYDOWN))
            {
                int vk = Marshal.ReadInt32(lParam);
                bool ctrl = (GetAsyncKeyState(VK_CONTROL) & 0x8000) != 0;
                if (vk == VK_F8)
                {
                    long now = DateTime.UtcNow.Ticks / TimeSpan.TicksPerMillisecond;
                    if (now - Interlocked.Read(ref lastMap) > 700)
                    {
                        Interlocked.Exchange(ref lastMap, now);
                        QueueCapture(false);
                    }
                }
                else if (vk == VK_E && ctrl)
                {
                    long now = DateTime.UtcNow.Ticks / TimeSpan.TicksPerMillisecond;
                    if (now - Interlocked.Read(ref lastItem) > 700)
                    {
                        Interlocked.Exchange(ref lastItem, now);
                        QueueCapture(true);
                    }
                }
            }
        }
        catch { }
        return CallNextHookEx(hook, nCode, wParam, lParam);
    }

    private static void QueueCapture(bool item)
    {
        QueueCapture(item, false);
    }

    private static void QueueCapture(bool item, bool uniqueOnly)
    {
        if (!IsGameFocused()) return;
        if (Interlocked.CompareExchange(ref captureBusy, 1, 0) != 0) return;
        ThreadPool.QueueUserWorkItem(delegate
        {
            try { Capture(item, uniqueOnly); }
            finally { Interlocked.Exchange(ref captureBusy, 0); }
        });
    }

    private static bool IsGameFocused()
    {
        try
        {
            IntPtr hwnd = GetForegroundWindow();
            uint pid;
            GetWindowThreadProcessId(hwnd, out pid);
            if (pid == 0) return false;
            string name = Process.GetProcessById((int)pid).ProcessName;
            return name.StartsWith("PathOfExile", StringComparison.OrdinalIgnoreCase);
        }
        catch { return false; }
    }

    private static void Capture(bool item, bool uniqueOnly)
    {
        try
        {
            uint before = GetClipboardSequenceNumber();
            SendCopy();
            string text = WaitForClipboard(before, uniqueOnly ? 700 : 1800);
            if (string.IsNullOrEmpty(text)) return;
            if (item)
            {
                if (!LooksLikeItem(text)) return;
                if (uniqueOnly && !IsUniqueItem(text)) return;
                lock (lastItemLock)
                {
                    if (text == lastItemText) return;
                    lastItemText = text;
                }
            }
            string url = "http://127.0.0.1:" + httpPort + (item ? "/item" : "/scan");
            // ?auto=1 diz ao agente que a captura veio do mouse parado (preco
            // automatico), para aplicar o limite de valor antes de mostrar.
            if (item && uniqueOnly) url += "?auto=1";
            PostText(url, text);
        }
        catch { }
    }

    private static bool LooksLikeItem(string text)
    {
        foreach (string raw in text.Split('\n'))
        {
            string line = raw.Trim();
            if (line.StartsWith("Rarity:", StringComparison.OrdinalIgnoreCase)) return true;
            if (line.StartsWith("Raridade:", StringComparison.OrdinalIgnoreCase)) return true;
            if (line.StartsWith("Item Class:", StringComparison.OrdinalIgnoreCase)) return true;
            if (line.StartsWith("Classe do Item:", StringComparison.OrdinalIgnoreCase)) return true;
        }
        return false;
    }

    private static bool IsUniqueItem(string text)
    {
        foreach (string raw in text.Split('\n'))
        {
            string line = raw.Trim();
            string value = null;
            if (line.StartsWith("Rarity:", StringComparison.OrdinalIgnoreCase)) value = line.Substring(7).Trim();
            else if (line.StartsWith("Raridade:", StringComparison.OrdinalIgnoreCase)) value = line.Substring(9).Trim();
            if (value == null) continue;
            return value.Equals("Unique", StringComparison.OrdinalIgnoreCase)
                || value.Equals("Unico", StringComparison.OrdinalIgnoreCase)
                || value.Equals("\u00danico", StringComparison.OrdinalIgnoreCase);
        }
        return false;
    }

    private static long Now()
    {
        return DateTime.UtcNow.Ticks / TimeSpan.TicksPerMillisecond;
    }

    private static void SendKey(ushort vk, bool up)
    {
        INPUT input = new INPUT();
        input.type = 1; // INPUT_KEYBOARD
        input.u.ki.wVk = vk;
        input.u.ki.wScan = 0;
        input.u.ki.dwFlags = up ? KEYEVENTF_KEYUP : 0;
        input.u.ki.time = 0;
        input.u.ki.dwExtraInfo = IntPtr.Zero;
        SendInput(1, new INPUT[] { input }, Marshal.SizeOf(typeof(INPUT)));
    }

    private static void SendCopy()
    {
        bool ctrlDown = (GetAsyncKeyState(VK_CONTROL) & 0x8000) != 0;
        if (!ctrlDown) SendKey((ushort)VK_CONTROL, false);
        SendKey((ushort)VK_C, false);
        Thread.Sleep(35);
        SendKey((ushort)VK_C, true);
        if (!ctrlDown)
        {
            Thread.Sleep(20);
            SendKey((ushort)VK_CONTROL, true);
        }
    }

    private static string WaitForClipboard(uint before, int timeoutMs)
    {
        int waited = 0;
        while (waited < timeoutMs)
        {
            Thread.Sleep(50);
            waited += 50;
            if (GetClipboardSequenceNumber() == before) continue;
            string text = ReadClipboardText();
            if (!string.IsNullOrEmpty(text)) return text;
        }
        return null;
    }

    private static string ReadClipboardText()
    {
        for (int attempt = 0; attempt < 10; attempt++)
        {
            try
            {
                if (!OpenClipboard(IntPtr.Zero)) { Thread.Sleep(30); continue; }
                try
                {
                    IntPtr handle = GetClipboardData(CF_UNICODETEXT);
                    if (handle == IntPtr.Zero) { Thread.Sleep(30); continue; }
                    IntPtr pointer = GlobalLock(handle);
                    if (pointer == IntPtr.Zero) { Thread.Sleep(30); continue; }
                    try { return Marshal.PtrToStringUni(pointer) ?? ""; }
                    finally { GlobalUnlock(handle); }
                }
                finally { CloseClipboard(); }
            }
            catch { Thread.Sleep(30); }
        }
        return null;
    }

    public static void NotifyReady()
    {
        try { PostText("http://127.0.0.1:" + httpPort + "/hotkeys-ready", "ready"); }
        catch { }
    }

    private static void PostText(string url, string text)
    {
        byte[] data = Encoding.UTF8.GetBytes(text);
        HttpWebRequest request = (HttpWebRequest)WebRequest.Create(url);
        request.Method = "POST";
        request.ContentType = "text/plain; charset=utf-8";
        request.Timeout = 30000;
        request.ReadWriteTimeout = 30000;
        request.ContentLength = data.Length;
        using (Stream stream = request.GetRequestStream())
        {
            stream.Write(data, 0, data.Length);
        }
        using (HttpWebResponse response = (HttpWebResponse)request.GetResponse())
        {
            using (Stream stream = response.GetResponseStream())
            {
                if (stream != null) { using (StreamReader reader = new StreamReader(stream)) { reader.ReadToEnd(); } }
            }
        }
    }

    public static string ForegroundProcessName()
    {
        IntPtr hwnd = GetForegroundWindow();
        uint pid;
        GetWindowThreadProcessId(hwnd, out pid);
        if (pid == 0) return "";
        try { return Process.GetProcessById((int)pid).ProcessName; } catch { return ""; }
    }

    public static bool SelfTest()
    {
        ReadClipboardText();
        bool parser = LooksLikeItem("Rarity: Unique\r\nItem Class: Rings")
            && LooksLikeItem("Raridade: Raro\r\nClasse do Item: Anéis")
            && IsUniqueItem("Rarity: Unique\r\nNome do Item")
            && IsUniqueItem("Raridade: \u00danico\r\nNome do Item")
            && !IsUniqueItem("Rarity: Rare\r\nNome do Item")
            && !LooksLikeItem("texto qualquer do chat");
        return parser && GetClipboardSequenceNumber() >= 0 && ForegroundProcessName() != null;
    }
}
'@

Add-Type -TypeDefinition $source

if ($SelfTest) {
  if ([Poe2Hotkeys]::SelfTest()) { Write-Output "OK"; exit 0 }
  Write-Output "FAIL"; exit 1
}

# Garante uma unica instancia da ponte de atalhos.
$mutex = New-Object System.Threading.Mutex($false, 'Local\Poe2CompanionHotkeys')
if (-not $mutex.WaitOne(0)) {
  Write-Log 'Outra instancia da ponte de atalhos ja esta ativa.'
  exit 0
}

try {
  [Poe2Hotkeys]::Init($HttpPort, $AutoHoverFlag)
  [Poe2Hotkeys]::WatchParent($ParentPid)
  [Poe2Hotkeys]::Run()
} catch {
  Write-Log ('Falha na ponte de atalhos: ' + $_.Exception.Message)
  exit 1
}
