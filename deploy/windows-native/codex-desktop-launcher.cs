// Codex Desktop runs the executable named by CODEX_CLI_PATH in place of its bundled codex.exe.
// This trampoline is that executable: it starts the Agent Bridge launcher
// (apps/bridge/dist/codex-desktop-launcher.js) under Node with the Desktop's own stdio handles,
// so the Desktop keeps a direct pipe to its App Server. If Node or the launcher is missing it runs
// the Desktop's bundled codex.exe instead, so the Desktop never loses its App Server.
// install-codex-desktop-launcher.ps1 compiles it with the .NET Framework compiler (C# 5).
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

public static class CodexDesktopLauncher
{
    const uint CREATE_SUSPENDED = 0x00000004;
    const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
    const uint CREATE_NO_WINDOW = 0x08000000;
    const int STARTF_USESTDHANDLES = 0x00000100;
    const uint INFINITE = 0xFFFFFFFF;
    const int JobObjectExtendedLimitInformation = 9;
    const uint JOB_OBJECT_LIMIT_BREAKAWAY_OK = 0x00000800;
    const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
    const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO
    {
        public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
        public int dwX; public int dwY; public int dwXSize; public int dwYSize;
        public int dwXCountChars; public int dwYCountChars; public int dwFillAttribute;
        public int dwFlags; public short wShowWindow; public short cbReserved2; public IntPtr lpReserved2;
        public IntPtr hStdInput; public IntPtr hStdOutput; public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION { public IntPtr hProcess; public IntPtr hThread; public int dwProcessId; public int dwThreadId; }

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit; public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize; public uint ActiveProcessLimit;
        public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct IO_COUNTERS
    {
        public ulong ReadOperationCount; public ulong WriteOperationCount; public ulong OtherOperationCount;
        public ulong ReadTransferCount; public ulong WriteTransferCount; public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation; public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed; public UIntPtr PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_BASIC_INFORMATION
    {
        public IntPtr Reserved1; public IntPtr PebBaseAddress; public IntPtr Reserved2_0; public IntPtr Reserved2_1;
        public IntPtr UniqueProcessId; public IntPtr InheritedFromUniqueProcessId;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcess(string lpApplicationName, StringBuilder lpCommandLine, IntPtr lpProcessAttributes,
        IntPtr lpThreadAttributes, bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment,
        string lpCurrentDirectory, ref STARTUPINFO lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr GetStdHandle(int nStdHandle);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint ResumeThread(IntPtr hThread);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr hObject);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, int cbInfo);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool QueryFullProcessImageName(IntPtr hProcess, int flags, StringBuilder name, ref int size);
    [DllImport("ntdll.dll")]
    static extern int NtQueryInformationProcess(IntPtr hProcess, int infoClass, ref PROCESS_BASIC_INFORMATION info, int size, out int returned);

    public static int Main()
    {
        string self = Process.GetCurrentProcess().MainModule.FileName;
        string caller = ParentImage();
        Environment.SetEnvironmentVariable("AGENT_BRIDGE_CODEX_LAUNCHER", self);
        if (caller != null) Environment.SetEnvironmentVariable("AGENT_BRIDGE_CODEX_CALLER", caller);
        string arguments = ArgumentsOf(Environment.CommandLine);

        string node = null, script = null;
        string config = Path.Combine(Path.GetDirectoryName(self), "codex-desktop-launcher.cfg");
        if (File.Exists(config))
        {
            foreach (string raw in File.ReadAllLines(config))
            {
                string line = raw.Trim();
                int index = line.IndexOf('=');
                if (index <= 0 || line.StartsWith("#")) continue;
                string name = line.Substring(0, index).Trim(), value = line.Substring(index + 1).Trim();
                if (name == "node") node = value;
                else if (name == "script") script = value;
            }
        }
        if (node != null && script != null && File.Exists(node) && File.Exists(script))
            return Run(node, Quote(node) + " " + Quote(script) + (arguments.Length > 0 ? " " + arguments : ""));

        // The Bridge release is unavailable: give the Desktop its bundled CLI directly.
        string native = caller == null ? null : Path.Combine(Path.Combine(Path.GetDirectoryName(caller), "resources"), "codex.exe");
        if (native == null || !File.Exists(native) || string.Equals(native, self, StringComparison.OrdinalIgnoreCase))
        {
            Console.Error.WriteLine("Agent Bridge Codex launcher: Node, the launcher script and the Desktop CLI are all unavailable");
            return 127;
        }
        Environment.SetEnvironmentVariable("CODEX_CLI_PATH", native);
        Environment.SetEnvironmentVariable("CODEX_APP_RUNTIME_CLI_PATH", native);
        return Run(native, Quote(native) + (arguments.Length > 0 ? " " + arguments : ""));
    }

    static int Run(string application, string commandLine)
    {
        STARTUPINFO startup = new STARTUPINFO();
        startup.cb = Marshal.SizeOf(typeof(STARTUPINFO));
        startup.dwFlags = STARTF_USESTDHANDLES;
        startup.hStdInput = GetStdHandle(-10);
        startup.hStdOutput = GetStdHandle(-11);
        startup.hStdError = GetStdHandle(-12);
        PROCESS_INFORMATION process;
        if (!CreateProcess(application, new StringBuilder(commandLine), IntPtr.Zero, IntPtr.Zero, true,
            CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT, IntPtr.Zero, null, ref startup, out process))
        {
            Console.Error.WriteLine("Agent Bridge Codex launcher: " + new Win32Exception(Marshal.GetLastWin32Error()).Message);
            return 127;
        }
        // Closing this process (or the Desktop killing it) ends the whole App Server tree.
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        if (job != IntPtr.Zero)
        {
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK;
            SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref limits, Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION)));
            AssignProcessToJobObject(job, process.hProcess);
        }
        ResumeThread(process.hThread);
        CloseHandle(process.hThread);
        WaitForSingleObject(process.hProcess, INFINITE);
        uint code;
        if (!GetExitCodeProcess(process.hProcess, out code)) code = 1;
        CloseHandle(process.hProcess);
        return unchecked((int)code);
    }

    static string ParentImage()
    {
        try
        {
            PROCESS_BASIC_INFORMATION info = new PROCESS_BASIC_INFORMATION();
            int returned;
            if (NtQueryInformationProcess(Process.GetCurrentProcess().Handle, 0, ref info, Marshal.SizeOf(info), out returned) != 0) return null;
            IntPtr parent = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, info.InheritedFromUniqueProcessId.ToInt32());
            if (parent == IntPtr.Zero) return null;
            try
            {
                StringBuilder name = new StringBuilder(32768);
                int size = name.Capacity;
                return QueryFullProcessImageName(parent, 0, name, ref size) ? name.ToString(0, size) : null;
            }
            finally { CloseHandle(parent); }
        }
        catch { return null; }
    }

    /** The command line after the program name, unchanged, so every argument keeps its original quoting. */
    static string ArgumentsOf(string commandLine)
    {
        int index = 0;
        if (commandLine.StartsWith("\""))
        {
            index = commandLine.IndexOf('"', 1);
            index = index < 0 ? commandLine.Length : index + 1;
        }
        else
        {
            while (index < commandLine.Length && commandLine[index] != ' ' && commandLine[index] != '\t') index++;
        }
        return commandLine.Substring(index).TrimStart(' ', '\t');
    }

    static string Quote(string value)
    {
        return "\"" + value + "\"";
    }
}
