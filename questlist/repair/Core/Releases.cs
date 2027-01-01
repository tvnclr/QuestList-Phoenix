/*
 * QuestList Phoenix Repair
 * Copyright (c) 2026 tvnclr
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

using System;
using System.Collections;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Reflection;
using System.Security.Cryptography;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

namespace QuestListRepair.Core;

sealed record Asset(string Name, string Url, long Size, string Sha256);

sealed record Release(string Tag, IReadOnlyList<Asset> Assets);

static class Releases
{
    static readonly HttpClient Http = CreateClient();

    static HttpClient CreateClient()
    {
        var http = new HttpClient { Timeout = TimeSpan.FromMinutes(10) };
        var version = Assembly.GetExecutingAssembly().GetName().Version?.ToString() ?? "0";
        http.DefaultRequestHeaders.UserAgent.ParseAdd($"QuestListPhoenixRepair/{version} (+{Paths.RepoUrl})");
        return http;
    }

    /// The release published last, or the one with the tag. The first ones here are pre-releases, which GitHub leaves
    /// out of releases/latest.
    public static async Task<Release> LatestAsync(string? wanted = null)
    {
        string json;
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, $"https://api.github.com/repos/{Paths.Repo}/{Paths.Releases}");
            request.Headers.Accept.ParseAdd("application/vnd.github+json");
            using var response = await Http.SendAsync(request).ConfigureAwait(false);
            if (!response.IsSuccessStatusCode)
                throw new IOException(Strings.T("err_release", Paths.Repo, (int)response.StatusCode));
            json = await response.Content.ReadAsStringAsync().ConfigureAwait(false);
        }
        catch (Exception e) when (e is HttpRequestException or TaskCanceledException)
        {
            throw new IOException(Strings.T("err_offline"), e);
        }
        return Pick(json, wanted) ?? throw new IOException(Strings.T("err_no_asset", Paths.Repo));
    }

    public static Release? Pick(string json, string? wanted)
    {
        // One release comes without a list.
        if (json.TrimStart().StartsWith("{", StringComparison.Ordinal)) json = $"[{json}]";
        var releases = new JavaScriptSerializer { MaxJsonLength = int.MaxValue }.Deserialize<ArrayList>(json);
        return releases.Cast<Dictionary<string, object>>()
            .Where(r => r["draft"] is false && (wanted == null || (string)r["tag_name"] == wanted))
            .Select(r => (Published: r["published_at"] as string ?? "", Release: new Release((string)r["tag_name"], Assets((ArrayList)r["assets"]))))
            .Where(r => r.Release.Assets.Count == 2)
            .OrderBy(r => r.Published, StringComparer.Ordinal)
            .LastOrDefault().Release;
    }

    /// Both files, as long as GitHub says what they hash to.
    static List<Asset> Assets(ArrayList assets)
    {
        const string Sha256 = "sha256:";
        return assets.Cast<Dictionary<string, object>>()
            .Where(a => (string)a["name"] is Paths.DllAsset or Paths.InjectorAsset)
            .Where(a => a.TryGetValue("digest", out var digest) && digest is string text && text.StartsWith(Sha256, StringComparison.Ordinal))
            .Select(a => new Asset((string)a["name"] == Paths.DllAsset ? Paths.Dll : Paths.Injector, (string)a["browser_download_url"], Convert.ToInt64(a["size"]), ((string)a["digest"]).Substring(Sha256.Length)))
            .ToList();
    }

    /// Puts the release into the build folder, and only once every file matches its hash. False when it is there already.
    public static async Task<bool> DownloadAsync(Release release, Action<double> progress)
    {
        var missing = release.Assets.Where(a => !Matches(Path.Combine(Paths.BuildDir, a.Name), a)).ToList();
        if (missing.Count == 0) return false;

        var temp = Path.Combine(Path.GetTempPath(), "questlist-phoenix-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(temp);
        try
        {
            var total = missing.Sum(a => a.Size);
            long read = 0;
            foreach (var asset in missing)
            {
                var file = Path.Combine(temp, asset.Name);
                try
                {
                    using var response = await Http.GetAsync(asset.Url, HttpCompletionOption.ResponseHeadersRead).ConfigureAwait(false);
                    if (!response.IsSuccessStatusCode)
                        throw new IOException(Strings.T("err_release", Paths.Repo, (int)response.StatusCode));
                    using var input = await response.Content.ReadAsStreamAsync().ConfigureAwait(false);
                    using var output = File.Create(file);
                    var buffer = new byte[81920];
                    int n;
                    while ((n = await input.ReadAsync(buffer, 0, buffer.Length).ConfigureAwait(false)) > 0)
                    {
                        await output.WriteAsync(buffer, 0, n).ConfigureAwait(false);
                        read += n;
                        if (total > 0) progress((double)read / total);
                    }
                }
                catch (Exception e) when (e is HttpRequestException or TaskCanceledException || e is IOException && e.InnerException is System.Net.WebException or System.Net.Sockets.SocketException)
                {
                    throw new IOException(Strings.T("err_offline"), e);
                }
                if (!Matches(file, asset)) throw new IOException(Strings.T("err_hash"));
                Log.Write($"{release.Tag} {asset.Name}: {asset.Size} bytes, sha256 {asset.Sha256}");
            }
            Directory.CreateDirectory(Paths.BuildDir);
            foreach (var asset in missing) File.Copy(Path.Combine(temp, asset.Name), Path.Combine(Paths.BuildDir, asset.Name), true);
            return true;
        }
        finally
        {
            try { Directory.Delete(temp, true); }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }
    }

    static bool Matches(string file, Asset asset)
    {
        if (!File.Exists(file) || new FileInfo(file).Length != asset.Size) return false;
        using var sha = SHA256.Create();
        using var stream = File.OpenRead(file);
        return string.Equals(BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", ""), asset.Sha256, StringComparison.OrdinalIgnoreCase);
    }
}
