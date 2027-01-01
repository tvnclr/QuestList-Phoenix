/*
 * QuestList Phoenix Repair
 * Copyright (c) 2026 tvnclr
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

namespace QuestListRepair.Core;

sealed record PhoenixInstall(string Root, string AppDir, string Exe, bool Standalone)
{
    public string FolderName => Standalone ? "DiscordPhoenix" : Path.GetFileName(AppDir);
}

// Finds Phoenix where equicord-inject looks for it (app_dir and phoenix_exe in crates/equicord-inject/src/main.rs), so
// both always mean the same copy. The older Discord is a Discord.exe too, so a process counts by its full path only.
static class Phoenix
{
    static readonly string[] Folders = { "Discord", "DiscordPTB", "DiscordCanary", "DiscordDevelopment" };
    const string Prefix = "phoenix-";
    const string Packaging = "discord-packaging.json";

    public static PhoenixInstall? Find()
    {
        var standalone = Path.Combine(Paths.LocalAppData, "DiscordPhoenix");
        var app = Path.Combine(standalone, "app");
        if (Directory.Exists(app))
            return RuntimeExe(app) is { } exe && File.Exists(exe) ? new(standalone, app, exe, true) : null;

        foreach (var folder in Folders)
        {
            var root = Path.Combine(Paths.LocalAppData, folder);
            var newest = Builds(root).OrderBy(b => b.Version, VersionOrder.Instance).LastOrDefault();
            if (newest.Dir != null) return new(root, newest.Dir, newest.Exe, false);
        }
        return null;
    }

    static IEnumerable<(string Dir, string Exe, uint[] Version)> Builds(string root)
    {
        if (!Directory.Exists(root)) yield break;
        foreach (var dir in Directory.GetDirectories(root, Prefix + "*"))
        {
            var parts = Path.GetFileName(dir).Substring(Prefix.Length).Split('.');
            var version = new uint[parts.Length];
            if (!parts.Select((part, i) => uint.TryParse(part, out version[i])).ToArray().All(ok => ok)) continue;
            if (RuntimeExe(dir) is { } exe && File.Exists(exe)) yield return (dir, exe, version);
        }
    }

    static string? RuntimeExe(string app)
    {
        try
        {
            var packaging = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(File.ReadAllText(Path.Combine(app, Packaging), Encoding.UTF8));
            if (packaging == null || !packaging.TryGetValue("runtime_executable", out var raw) || raw is not string name || name.Length == 0) return null;
            var inside = !Path.IsPathRooted(name) && name.Split('/', '\\').All(part => part.Length > 0 && part != "." && part != "..");
            return inside ? Path.Combine(app, name) : null;
        }
        catch (IOException) { return null; }
        catch (UnauthorizedAccessException) { return null; }
        catch (ArgumentException) { return null; }
        catch (InvalidOperationException) { return null; }
    }

    // An update waits in a newer folder while the old one still runs, so every Phoenix folder of this Discord counts.
    static List<string> Folder(PhoenixInstall p) =>
        p.Standalone ? new() { p.AppDir } : Builds(p.Root).Select(b => b.Dir).ToList();

    // The older Discord lives next to Phoenix in app-* folders, and the Discord.exe above both opens the one that was
    // chosen: the older one, until "Switch to Phoenix" writes the other name down.
    static List<string> OlderFolders(PhoenixInstall p) =>
        p.Standalone ? new() : Directory.GetDirectories(p.Root, "app-*").Where(dir => File.Exists(Path.Combine(dir, Path.GetFileName(p.Exe)))).ToList();

    static string Launcher(PhoenixInstall p) => Path.Combine(p.Root, Path.GetFileName(p.Exe));

    public static bool OlderIsChosen(PhoenixInstall p)
    {
        if (OlderFolders(p).Count == 0 || !File.Exists(Launcher(p))) return false;
        try { return !ChoosesPhoenix(File.ReadAllText(Path.Combine(p.Root, "launcher_settings.toml"))); }
        catch (FileNotFoundException) { return true; }
    }

    static bool ChoosesPhoenix(string settings) =>
        settings.Split('\n').TakeWhile(line => !line.TrimStart().StartsWith("[")).Any(line => Regex.IsMatch(line, "^\\s*distribution\\s*=\\s*\"phoenix\"\\s*(#.*)?$"));

    public static bool OlderIsRunning(PhoenixInstall p) => RunningIn(OlderFolders(p)).Count > 0;

    static List<Process> Running(PhoenixInstall p) => RunningIn(Folder(p));

    static List<Process> RunningIn(List<string> dirs)
    {
        var folders = dirs.Select(dir => dir.TrimEnd('\\') + "\\").ToList();
        return Process.GetProcesses().Where(process =>
        {
            var path = PathOf(process.Id);
            return path != null && folders.Any(folder => path.StartsWith(folder, StringComparison.OrdinalIgnoreCase));
        }).ToList();
    }

    static List<Process> Clients(PhoenixInstall p)
    {
        var name = Path.GetFileName(p.Exe);
        return Running(p).Where(process => string.Equals(Path.GetFileName(PathOf(process.Id) ?? ""), name, StringComparison.OrdinalIgnoreCase)).ToList();
    }

    public static bool IsRunning(PhoenixInstall p) => Clients(p).Count > 0;

    public static void Close(PhoenixInstall p)
    {
        if (Running(p).Count == 0) return;
        // Its helpers go with it, they keep files in the same folder open.
        foreach (var process in Clients(p).Concat(Running(p)))
        {
            try { process.Kill(); }
            catch (InvalidOperationException) { }
            catch (System.ComponentModel.Win32Exception) { }
        }
        var deadline = DateTime.Now.AddSeconds(15);
        while (DateTime.Now < deadline && IsRunning(p)) Thread.Sleep(250);
        if (IsRunning(p)) throw new IOException(Strings.T("err_discord_close"));
        Thread.Sleep(500);
        Log.Write($"Closed {p.Exe}");
    }

    public static void Start(PhoenixInstall p)
    {
        Process.Start(new ProcessStartInfo(p.Exe) { UseShellExecute = false, WorkingDirectory = p.AppDir });
        Log.Write($"Started {p.Exe}");
    }

    // Opens the client Discord itself would open, or brings it to the front.
    public static void StartChosen(PhoenixInstall p)
    {
        var exe = OlderIsChosen(p) ? Launcher(p) : p.Exe;
        Process.Start(new ProcessStartInfo(exe) { UseShellExecute = false, WorkingDirectory = Path.GetDirectoryName(exe) });
        Log.Write($"Started {exe}");
    }

    // Phoenix can leave again before it shows a window, and an update can start it once more, so it counts as open once a
    // window has been there for a while.
    public static async Task<bool> StaysOpenAsync(PhoenixInstall p)
    {
        var deadline = DateTime.UtcNow.AddSeconds(60);
        DateTime? gone = null, shown = null;
        while (true)
        {
            await Task.Delay(500).ConfigureAwait(false);
            var clients = Clients(p);
            var now = DateTime.UtcNow;
            gone = clients.Count == 0 ? gone ?? now : null;
            shown = clients.Any(HasWindow) ? shown ?? now : null;
            if (now - gone > TimeSpan.FromSeconds(3)) return false;
            if (now - shown > TimeSpan.FromSeconds(5) || (clients.Count > 0 && now > deadline)) return true;
        }
    }

    static bool HasWindow(Process process)
    {
        try { return process.MainWindowHandle != IntPtr.Zero; }
        catch (InvalidOperationException) { return false; }
    }

    static string? PathOf(int id)
    {
        const uint QueryLimitedInformation = 0x1000;
        var handle = OpenProcess(QueryLimitedInformation, false, id);
        if (handle == IntPtr.Zero) return null;
        try
        {
            var path = new StringBuilder(1024);
            var length = path.Capacity;
            return QueryFullProcessImageName(handle, 0, path, ref length) ? path.ToString() : null;
        }
        finally { CloseHandle(handle); }
    }

    [DllImport("kernel32.dll")]
    static extern IntPtr OpenProcess(uint access, bool inherit, int id);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern bool QueryFullProcessImageName(IntPtr process, int flags, StringBuilder path, ref int length);

    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr handle);

    sealed class VersionOrder : IComparer<uint[]>
    {
        public static readonly VersionOrder Instance = new();

        public int Compare(uint[]? a, uint[]? b)
        {
            for (var i = 0; i < Math.Min(a!.Length, b!.Length); i++)
                if (a[i] != b[i]) return a[i].CompareTo(b[i]);
            return a.Length.CompareTo(b.Length);
        }
    }
}
