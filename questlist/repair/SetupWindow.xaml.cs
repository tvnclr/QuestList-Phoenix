/*
 * QuestList Phoenix Repair
 * Copyright (c) 2026 tvnclr
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

using System;
using System.Diagnostics;
using System.IO;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Navigation;
using System.Windows.Threading;
using QuestListRepair.Core;

namespace QuestListRepair;

public partial class SetupWindow : Window
{
    bool busy;
    bool succeeded;
    bool switching;
    readonly DispatcherTimer watch = new() { Interval = TimeSpan.FromSeconds(1) };

    public SetupWindow()
    {
        InitializeComponent();
        Title = Strings.T("setup_title");
        TitleText.Text = Title;
        Tagline.Text = Strings.T("setup_tagline");
        QuestifyIcon.Content = Icons.Make(Icons.Zap, Ui.Res("Text"));
        QuestifyTitle.Text = Strings.T("questify_title");
        QuestifySub.Text = Strings.T("questify_sub");
        QuestifySwitch.IsChecked = EquicordSettings.IsEnabled("Questify") == true;
        LicensePre.Text = Strings.T("setup_license_pre");
        LicenseLink.Text = Strings.T("setup_license_link");
        InstallButton.Content = Strings.T("btn_install");
        ProgressTitle.Text = Strings.T("setup_installing");
        ProgressSub.Text = Strings.T("setup_installing_sub");

        Loaded += (_, _) => Ui.AnimateOrbs(Orb1Move, Orb1Scale, Orb2Move, Orb2Scale);
        Closing += (_, e) => e.Cancel = busy;
        watch.Tick += Watch_Tick;
    }

    void ShowPage(FrameworkElement page) => Ui.ShowPage(Pages, page);

    async void Install_Click(object sender, RoutedEventArgs e)
    {
        busy = true;
        CloseButton.IsEnabled = false;
        ShowPage(ProgressPage);
        var operation = Operations.Install(QuestifySwitch.IsChecked == true, null, true);
        void OnChanged() => Dispatcher.BeginInvoke(new Action(() => Render(operation)));
        operation.Changed += OnChanged;
        Render(operation);
        bool ok;
        try
        {
            ok = await Task.Run(operation.RunAsync);
        }
        finally
        {
            operation.Changed -= OnChanged;
            busy = false;
            CloseButton.IsEnabled = true;
        }
        Render(operation);

        succeeded = ok;
        switching = ok && operation.NeedsSwitch;
        ShowResult(operation.Error);
        if (switching) watch.Start();
    }

    // The steps to switch stay on screen while someone follows them, and it is ready once Phoenix is the one that is open.
    async void Watch_Tick(object? sender, EventArgs e)
    {
        watch.Stop();
        var ready = await Task.Run(async () => Phoenix.Find() is { } p && !Phoenix.OlderIsChosen(p) && Phoenix.IsRunning(p) && await Phoenix.StaysOpenAsync(p));
        if (!ready)
        {
            watch.Start();
            return;
        }
        switching = false;
        ShowResult(null);
    }

    void ShowResult(string? error)
    {
        var ok = succeeded;
        ResultBadge.Background = Ui.Res(ok ? "SuccessSoft" : "AccentSoft");
        ResultIcon.Content = Icons.Make(ok ? Icons.Check : Icons.Alert, Ui.Res(ok ? "Success" : "AccentFg"), 36, 2.2);
        ResultTitle.Text = Strings.T(switching ? "setup_switch" : ok ? "setup_done" : "progress_failed");
        ResultBody.Text = switching ? Strings.T("switch_body") : ok ? Strings.T("setup_done_body") : error ?? "";
        SecondaryButton.Content = Strings.T(ok ? "btn_open_repair" : "btn_view_log");
        PrimaryButton.Content = Strings.T(switching ? "btn_open_discord" : ok ? "btn_finish" : "btn_retry");
        ShowPage(ResultPage);
    }

    void Render(Operation operation)
    {
        ProgressFill.Width = Math.Max(0, ProgressTrack.ActualWidth * operation.Progress);
        Ui.RenderSteps(StepsList, operation);
    }

    void Primary_Click(object sender, RoutedEventArgs e)
    {
        if (!succeeded)
        {
            Install_Click(sender, e);
            return;
        }
        if (!switching) Close();
        else if (Phoenix.Find() is { } phoenix) Phoenix.StartChosen(phoenix);
    }

    void Secondary_Click(object sender, RoutedEventArgs e)
    {
        if (succeeded)
        {
            Process.Start(new ProcessStartInfo(Setup.InstalledExe) { UseShellExecute = true });
            Close();
            return;
        }
        Directory.CreateDirectory(Paths.LogDir);
        Process.Start(new ProcessStartInfo("explorer.exe", "\"" + Paths.LogDir + "\"") { UseShellExecute = true });
    }

    void Link_RequestNavigate(object sender, RequestNavigateEventArgs e)
    {
        Process.Start(new ProcessStartInfo(e.Uri.AbsoluteUri) { UseShellExecute = true });
        e.Handled = true;
    }

    void Min_Click(object sender, RoutedEventArgs e) => WindowState = WindowState.Minimized;

    void Close_Click(object sender, RoutedEventArgs e) => Close();
}
