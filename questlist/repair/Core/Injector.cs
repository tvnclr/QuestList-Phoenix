/*
 * QuestList Phoenix Repair
 * Copyright (c) 2026 tvnclr
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;

namespace QuestListRepair.Core;

enum InjectionState
{
    None,
    Equicord,
    /// Equicord's DLL is there, but Phoenix's exe was replaced and no longer loads it.
    Ignored,
}

sealed record BuildInfo(bool Exists, string? Hash, bool IsQuestList)
{
    public string ShortHash => Hash == null ? "" : Hash.Substring(0, Math.Min(7, Hash.Length));

    public static BuildInfo Read(string file)
    {
        if (!File.Exists(file)) return new(false, null, false);
        using var stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        using var reader = new StreamReader(stream, Encoding.GetEncoding(28591));
        var text = reader.ReadToEnd();
        var hash = Regex.Match(text, "/commit/([0-9a-f]{40})");
        return new(true, hash.Success ? hash.Groups[1].Value : null, text.IndexOf(Paths.RepoUrl, StringComparison.Ordinal) >= 0);
    }
}

// equicord-inject does the work, this only runs it and reads what it left behind.
static class Injector
{
    public const string InstalledDll = "version.dll";

    public static InjectionState Inspect(PhoenixInstall p)
    {
        if (!File.Exists(Path.Combine(p.AppDir, InstalledDll))) return InjectionState.None;
        return LoadsAppDir(p.Exe) ? InjectionState.Equicord : InjectionState.Ignored;
    }

    public static void Install() => Run("--install");

    public static void Uninstall(PhoenixInstall p)
    {
        Run("--uninstall");
        // What Equicord's updater set aside goes away when Discord starts with Equicord, which it will not do again.
        foreach (var left in Directory.GetFiles(p.AppDir, InstalledDll + ".*"))
        {
            try { File.Delete(left); }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }
    }

    static void Run(string argument)
    {
        var start = new ProcessStartInfo(Paths.InjectorExe, argument)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            WorkingDirectory = Paths.BuildDir,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8,
        };
        Process process;
        try { process = Process.Start(start); }
        catch (Win32Exception e) { throw new IOException(Strings.T("err_inject", e.Message), e); }

        using (process)
        {
            var errors = process.StandardError.ReadToEndAsync();
            // It asks whether to apply Equicord's branding.
            try
            {
                process.StandardInput.WriteLine("n");
                process.StandardInput.Close();
            }
            catch (IOException) { }
            var output = process.StandardOutput.ReadToEnd();
            process.WaitForExit();
            var said = (output + Environment.NewLine + errors.Result).Trim();
            Log.Write($"equicord-inject {argument}: exit {process.ExitCode}: {said}");
            if (process.ExitCode == 0) return;
            var last = said.Split('\n').Select(line => line.Trim()).LastOrDefault(line => line.Length > 0) ?? $"exit {process.ExitCode}";
            throw new IOException(Strings.T("err_inject", last.Replace("equicord-inject: ", "")));
        }
    }

    // DependentLoadFlags in the exe's load configuration, as load_config.rs reads it.
    static bool LoadsAppDir(string exe)
    {
        const ushort AppDir = 0x0200;
        try
        {
            using var file = new FileStream(exe, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            using var reader = new BinaryReader(file);
            uint UInt32At(long at) { file.Position = at; return reader.ReadUInt32(); }
            ushort UInt16At(long at) { file.Position = at; return reader.ReadUInt16(); }

            var pe = UInt32At(0x3C);
            var sections = UInt16At(pe + 6);
            var optional = pe + 24;
            var firstSection = optional + UInt16At(pe + 20);
            if (UInt16At(optional) != 0x20B) return false;
            var config = UInt32At(optional + 112 + 10 * 8);
            for (var i = 0; i < sections; i++)
            {
                var section = firstSection + i * 40;
                var address = UInt32At(section + 12);
                if (config < address || config >= address + UInt32At(section + 16)) continue;
                return (UInt16At(UInt32At(section + 20) + (config - address) + 0x4E) & AppDir) != 0;
            }
            return false;
        }
        catch (IOException) { return false; }
        catch (UnauthorizedAccessException) { return false; }
    }
}
