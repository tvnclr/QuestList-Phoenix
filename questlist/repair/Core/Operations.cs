/*
 * QuestList Phoenix Repair
 * Copyright (c) 2026 tvnclr
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading.Tasks;

namespace QuestListRepair.Core;

enum StepState
{
    Pending,
    Running,
    Done,
    Skipped,
    Failed,
}

sealed class Step
{
    public Step(string title, Func<Step, Task> work)
    {
        Title = title;
        Work = work;
    }

    public string Title { get; }
    public Func<Step, Task> Work { get; }
    public StepState State { get; set; }
    public string? Detail { get; set; }
    public Operation? Owner { get; set; }
}

sealed class Operation
{
    public Operation(string title, string activity, List<Step> steps)
    {
        Title = title;
        ActivityTitle = activity;
        Steps = steps;
        foreach (var step in steps) step.Owner = this;
    }

    public string Title { get; }
    public string ActivityTitle { get; }
    public List<Step> Steps { get; }
    public double Progress { get; private set; }
    public string? Error { get; private set; }
    // Everything went through, but Discord still opens the older client.
    public bool NeedsSwitch { get; set; }
    public event Action? Changed;

    public void Report(double stepFraction, Step step)
    {
        var index = Steps.IndexOf(step);
        Progress = (index + Math.Max(0, Math.Min(1, stepFraction))) / Steps.Count;
        Changed?.Invoke();
    }

    public async Task<bool> RunAsync()
    {
        Log.Write($"== {Title} ==");
        foreach (var step in Steps)
        {
            step.State = StepState.Running;
            Report(0, step);
            try
            {
                await step.Work(step).ConfigureAwait(false);
                if (step.State == StepState.Running) step.State = StepState.Done;
                Log.Write($"{step.Title}: {step.State}{(step.Detail == null ? "" : " (" + step.Detail + ")")}");
            }
            catch (Exception e)
            {
                step.State = StepState.Failed;
                Error = e.Message;
                Log.Write($"{step.Title}: failed: {e}");
                Activity.Add(ActivityTitle, Strings.T("activity_failed", e.Message));
                Changed?.Invoke();
                return false;
            }
            Report(1, step);
        }
        Activity.Add(ActivityTitle, Steps.FirstOrDefault(s => s.Detail != null && s.State == StepState.Done)?.Detail ?? Strings.T("activity_ok"));
        Log.Write($"== {Title}: done ==");
        return true;
    }
}

static class Operations
{
    static PhoenixInstall RequirePhoenix() => Phoenix.Find() ?? throw new IOException(Strings.T("err_no_discord"));

    static Step CloseStep(Action<bool> wasRunning) => new(Strings.T("step_close"), s =>
    {
        var p = RequirePhoenix();
        wasRunning(Phoenix.IsRunning(p));
        Phoenix.Close(p);
        return Task.CompletedTask;
    });

    static Step BackupStep(string reason) => new(Strings.T("step_backup"), s =>
    {
        if (Backups.Create(reason) == null) s.State = StepState.Skipped;
        return Task.CompletedTask;
    });

    // The first step of an install, so one that cannot go through has changed nothing yet.
    static Step DownloadStep(string? tag = null) => new(Strings.T("step_download"), async s =>
    {
        RequirePhoenix();
        // Settings that cannot be read stop it here too.
        EquicordSettings.IsEnabled("QuestList");
        var release = await Releases.LatestAsync(tag).ConfigureAwait(false);
        if (!await Releases.DownloadAsync(release, f => s.Owner?.Report(f, s)).ConfigureAwait(false)) s.State = StepState.Skipped;
        s.Detail = release.Tag;
    });

    static Step InjectStep() => new(Strings.T("step_inject"), _ =>
    {
        RequirePhoenix();
        Injector.Install();
        return Task.CompletedTask;
    });

    static Step PluginsStep(string title, Dictionary<string, bool> changes) => new(title, _ =>
    {
        EquicordSettings.SetEnabled(changes);
        return Task.CompletedTask;
    });

    // While the older client is the chosen one and runs, Phoenix hands every launch over to it and closes. The older client
    // is never closed from here: "Switch to Phoenix" inside it does that and opens Phoenix.
    static Step StartStep(Func<bool> shouldStart, Func<bool> wasRunning) => new(Strings.T("step_start"), async s =>
    {
        if (!shouldStart())
        {
            s.State = StepState.Skipped;
            return;
        }
        var p = RequirePhoenix();
        if (!Phoenix.OlderIsChosen(p) || (wasRunning() && !Phoenix.OlderIsRunning(p)))
        {
            Phoenix.Start(p);
            if (await Phoenix.StaysOpenAsync(p).ConfigureAwait(false)) return;
            Log.Write("Discord Phoenix closed by itself");
            if (!Phoenix.OlderIsChosen(p)) throw new IOException(Strings.T("err_closed"));
        }
        Log.Write("Discord still opens the older client");
        s.State = StepState.Skipped;
        s.Owner!.NeedsSwitch = true;
    });

    public static Operation Repair(bool install, bool? questify, bool start)
    {
        var changes = new Dictionary<string, bool> { ["QuestList"] = true };
        if (questify != null) changes["Questify"] = questify.Value;
        var wasRunning = false;
        return new Operation(
            Strings.T(install ? "op_install" : "op_repair"),
            Strings.T(install ? "activity_installed" : "activity_repaired"),
            new List<Step>
            {
                DownloadStep(),
                CloseStep(r => wasRunning = r),
                BackupStep(install ? "install" : "repair"),
                InjectStep(),
                PluginsStep(Strings.T("step_plugins"), changes),
                StartStep(() => start, () => wasRunning),
            });
    }

    public static Operation Install(bool questify, string? tag, bool start)
    {
        var wasRunning = false;
        var steps = new List<Step>
        {
            DownloadStep(tag),
            CloseStep(r => wasRunning = r),
            BackupStep("install"),
            InjectStep(),
            PluginsStep(Strings.T("step_plugins"), new Dictionary<string, bool> { ["QuestList"] = true, ["Questify"] = questify }),
            new(Strings.T("step_copy"), _ =>
            {
                Setup.CopyFiles();
                return Task.CompletedTask;
            }),
        };
        if (start) steps.Add(StartStep(() => true, () => wasRunning));
        return new Operation(Strings.T("op_install"), Strings.T("activity_installed"), steps);
    }

    public static Operation Uninstall(bool start)
    {
        // Without Phoenix there is nothing to take out, and QuestList Phoenix Repair can still leave.
        if (Phoenix.Find() == null)
            return new Operation(Strings.T("op_uninstall"), Strings.T("activity_uninstalled"), new List<Step> { BackupStep("uninstall") });
        var wasRunning = false;
        var steps = new List<Step>
        {
            CloseStep(r => wasRunning = r),
            BackupStep("uninstall"),
            new(Strings.T("step_unpatch"), s =>
            {
                var p = RequirePhoenix();
                if (Injector.Inspect(p) == InjectionState.None) s.State = StepState.Skipped;
                else Injector.Uninstall(p);
                return Task.CompletedTask;
            }),
            StartStep(() => start, () => wasRunning),
        };
        if (!File.Exists(Paths.InjectorExe)) steps.Insert(0, DownloadStep());
        return new Operation(Strings.T("op_uninstall"), Strings.T("activity_uninstalled"), steps);
    }

    public static Operation SetQuestify(bool enabled)
    {
        var wasRunning = false;
        return new Operation(Strings.T(enabled ? "op_questify_on" : "op_questify_off"), Strings.T(enabled ? "activity_questify_on" : "activity_questify_off"), new List<Step>
        {
            CloseStep(r => wasRunning = r),
            PluginsStep(Strings.T("step_questify"), new Dictionary<string, bool> { ["Questify"] = enabled }),
            StartStep(() => wasRunning, () => wasRunning),
        });
    }

    public static Operation Restore(Backup backup)
    {
        var wasRunning = false;
        return new Operation(Strings.T("op_restore"), Strings.T("activity_restored"), new List<Step>
        {
            CloseStep(r => wasRunning = r),
            BackupStep("restore"),
            new(Strings.T("step_restore"), s =>
            {
                Backups.Restore(backup);
                s.Detail = backup.When.ToString("dd/MM/yyyy HH:mm");
                return Task.CompletedTask;
            }),
            StartStep(() => wasRunning, () => wasRunning),
        });
    }
}
