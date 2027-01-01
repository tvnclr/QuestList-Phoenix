/*
 * QuestList Phoenix Repair
 * Copyright (c) 2026 tvnclr
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

using System;
using System.IO;

namespace QuestListRepair.Core;

// QuestList for the older Discord has a Repair of its own. Every name and folder here differs from it, so both can be
// installed on the same PC.
static class Paths
{
    public const string AppName = "QuestList Phoenix";

    public static readonly string AppData = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
    public static readonly string LocalAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);

    public static readonly string SettingsDir = Path.Combine(LocalAppData, "Equicord", "settings");
    public static readonly string SettingsJson = Path.Combine(SettingsDir, "settings.json");

    public static readonly string QuestListDir = Path.Combine(AppData, AppName);
    public static readonly string BackupDir = Path.Combine(QuestListDir, "backups");
    public static readonly string ActivityFile = Path.Combine(QuestListDir, "activity.log");
    public static readonly string LogDir = Path.Combine(LocalAppData, AppName, "logs");

    // The injector installs the DLL next to it.
    public static readonly string BuildDir = Path.Combine(LocalAppData, AppName, "build");
    public static readonly string BuildDll = Path.Combine(BuildDir, Dll);
    public static readonly string InjectorExe = Path.Combine(BuildDir, Injector);

    public const string Dll = "equicord.dll";
    public const string Injector = "equicord-inject.exe";
    public const string Repo = "tvnclr/QuestList-Phoenix";
    public const string RepoUrl = "https://github.com/" + Repo;
}
