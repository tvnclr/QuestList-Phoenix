/*
 * QuestList Phoenix Repair
 * Copyright (c) 2026 tvnclr
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

using System.Collections.Generic;
using System.IO;
using System.Web.Script.Serialization;

namespace QuestListRepair.Core;

enum Problem
{
    None,
    NoDiscord,
    NotInstalled,
    EquicordOut,
    OfficialBuild,
    PluginOff,
    NotSwitched,
}

sealed record Snapshot(
    PhoenixInstall? Discord,
    bool DiscordRunning,
    InjectionState Injection,
    BuildInfo Build,
    bool? QuestList,
    bool? Questify,
    Problem Problem)
{
    public static Snapshot Take()
    {
        var phoenix = Phoenix.Find();
        var injection = phoenix == null ? InjectionState.None : Injector.Inspect(phoenix);
        var build = phoenix == null ? new BuildInfo(false, null, false) : BuildInfo.Read(Path.Combine(phoenix.AppDir, Injector.InstalledDll));
        // QuestList is on unless someone turned it off, Questify the other way around.
        var questList = EquicordSettings.IsEnabled("QuestList") ?? true;
        var questify = EquicordSettings.IsEnabled("Questify") ?? false;

        var problem =
            phoenix == null ? Problem.NoDiscord
            : injection == InjectionState.None && !File.Exists(Paths.BuildDll) ? Problem.NotInstalled
            : injection != InjectionState.Equicord ? Problem.EquicordOut
            : !build.IsQuestList ? Problem.OfficialBuild
            : !questList ? Problem.PluginOff
            : Phoenix.OlderIsChosen(phoenix) ? Problem.NotSwitched
            : Problem.None;

        return new Snapshot(phoenix, phoenix != null && Phoenix.IsRunning(phoenix), injection, build, questList, questify, problem);
    }

    public string ToJson() => new JavaScriptSerializer().Serialize(new Dictionary<string, object?>
    {
        ["problem"] = Problem.ToString(),
        ["discord"] = Discord?.FolderName,
        ["discordRunning"] = DiscordRunning,
        ["injection"] = Injection.ToString(),
        ["buildExists"] = Build.Exists,
        ["buildHash"] = Build.Hash,
        ["buildIsQuestList"] = Build.IsQuestList,
        ["questList"] = QuestList,
        ["questify"] = Questify,
    });
}
