/*
 * QuestList Phoenix Repair
 * Copyright (c) 2026 tvnclr
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;

namespace QuestListRepair.Core;

// Equicord for Phoenix keeps its settings flat: "plugins.Questify.enabled": true. Only the values that change are
// rewritten in the text, every other byte stays as Equicord wrote it.
static class EquicordSettings
{
    static readonly Regex PluginSwitch = new(@"^plugins\.[^.]+\.enabled$");

    static string Key(string plugin) => $"plugins.{plugin}.enabled";

    static Dictionary<string, object> Parse(string text)
    {
        if (string.IsNullOrWhiteSpace(text)) return new();
        try
        {
            return new JavaScriptSerializer { MaxJsonLength = int.MaxValue, RecursionLimit = 256 }.Deserialize<Dictionary<string, object>>(text) ?? new();
        }
        catch (System.Exception e) when (e is System.ArgumentException or System.InvalidOperationException)
        {
            throw new IOException(Strings.T("err_settings"), e);
        }
    }

    static string Load(string file) => File.Exists(file) ? File.ReadAllText(file, Encoding.UTF8) : "";

    /// Null when the settings do not say, which leaves the plugin at its default.
    public static bool? IsEnabled(string plugin, string? file = null) =>
        Parse(Load(file ?? Paths.SettingsJson)).TryGetValue(Key(plugin), out var value) && value is bool on ? on : null;

    public static int EnabledCount(string file) =>
        Parse(Load(file)).Count(entry => PluginSwitch.IsMatch(entry.Key) && entry.Value is true);

    public static void SetEnabled(IDictionary<string, bool> changes)
    {
        var text = Load(Paths.SettingsJson);
        var before = Parse(text);
        foreach (var change in changes) text = Set(text, Key(change.Key), change.Value);

        var after = Parse(text);
        var kept = before.Keys.All(after.ContainsKey) && changes.All(c => after[Key(c.Key)] is bool on && on == c.Value);
        if (!kept) throw new IOException(Strings.T("err_settings"));

        Directory.CreateDirectory(Paths.SettingsDir);
        var temp = Paths.SettingsJson + ".questlist";
        File.WriteAllText(temp, text, new UTF8Encoding(false));
        if (File.Exists(Paths.SettingsJson)) File.Replace(temp, Paths.SettingsJson, null);
        else File.Move(temp, Paths.SettingsJson);
        Log.Write("Plugins set: " + string.Join(", ", changes.Select(c => $"{c.Key}={c.Value}")));
    }

    /// Puts `"key": value` into the outermost object of `json`, over the value it has there or at the end.
    public static string Set(string json, string key, bool value)
    {
        var text = value ? "true" : "false";
        if (string.IsNullOrWhiteSpace(json)) return $"{{\"{key}\":{text}}}";
        var depth = 0;
        var last = -1;
        for (var i = 0; i < json.Length; i++)
        {
            var c = json[i];
            if (c == '"')
            {
                var end = StringEnd(json, i);
                var next = end + 1;
                while (next < json.Length && char.IsWhiteSpace(json[next])) next++;
                if (depth == 1 && next < json.Length && json[next] == ':' && json.Substring(i + 1, end - i - 1) == key)
                {
                    var from = next + 1;
                    while (char.IsWhiteSpace(json[from])) from++;
                    var to = ValueEnd(json, from);
                    return json.Substring(0, from) + text + json.Substring(to);
                }
                i = end;
                last = end;
                continue;
            }
            if (c is '{' or '[') depth++;
            if (c is '}' or ']') depth--;
            if (depth == 0 && c == '}')
            {
                var comma = json[last] == '{' ? "" : ",";
                return json.Substring(0, last + 1) + $"{comma}\"{key}\":{text}" + json.Substring(last + 1);
            }
            if (!char.IsWhiteSpace(c)) last = i;
        }
        throw new IOException(Strings.T("err_settings"));
    }

    static int StringEnd(string json, int start)
    {
        for (var i = start + 1; i < json.Length; i++)
        {
            if (json[i] == '\\') i++;
            else if (json[i] == '"') return i;
        }
        throw new IOException(Strings.T("err_settings"));
    }

    static int ValueEnd(string json, int start)
    {
        var depth = 0;
        for (var i = start; i < json.Length; i++)
        {
            var c = json[i];
            if (c == '"') i = StringEnd(json, i);
            else if (c is '{' or '[') depth++;
            else if (depth == 0 && c is ',' or '}' or ']' && depth == 0) return i;
            else if (c is '}' or ']') depth--;
        }
        throw new IOException(Strings.T("err_settings"));
    }
}
