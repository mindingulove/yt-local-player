using System.Collections.Concurrent;
using System.Diagnostics;
using System.Globalization;
using System.IO.Pipes;
using Grayjay.Engine.Models;
using System.Xml.Linq;
using Grayjay.Engine;
using Grayjay.Engine.Models.Detail;
using Grayjay.Engine.Models.Video;
using Grayjay.Engine.Models.Video.Additions;
using Grayjay.Engine.Models.Video.Sources;
using Grayjay.Engine.Packages;

// stdout is reserved for muxed media. Never forward plugin logs or exception
// text, which can include authenticated requests.
Console.SetOut(TextWriter.Null);
Logger.LogCallback = (_, _, _, _) => { };
Logger.WillLog = _ => false;
var stage = "startup";
try
{
    var (id, cap, language, start, ffmpeg, durationPath) =
        (args[0], int.Parse(args[1]), args[2], int.Parse(args[3]), args[4], args[5]);
    var resources = File.Exists(Path.Combine(AppContext.BaseDirectory, "YoutubeConfig.json"))
        ? AppContext.BaseDirectory : Path.Combine(AppContext.BaseDirectory, "..", "Resources");
    var config = PluginConfig.FromJson(File.ReadAllText(Path.Combine(resources, "YoutubeConfig.json")));
    var script = File.ReadAllText(Path.Combine(resources, "YoutubeScript.js"));
    var cookies = new Dictionary<string, Dictionary<string, string>>();
    string? authorization = null;
    while (Console.ReadLine() is { } line)
    {
        if (line.StartsWith("# Authorization\t", StringComparison.Ordinal))
        {
            authorization = line.Split('\t')[1];
            continue;
        }
        var fields = line.Split('\t');
        // Grayjay's cookie map supports domains. Only import site-wide cookies
        // into it so path-specific browser cookies retain their original scope.
        if (fields.Length != 7 || fields[2] != "/" ||
            fields[0].TrimStart('.') is not ("youtube.com" or "www.youtube.com")) continue;
        if (!cookies.TryGetValue(fields[0], out var domain)) cookies[fields[0]] = domain = new();
        domain[fields[5]] = fields[6];
    }
    var auth = new SourceAuth { CookieMap = cookies, Headers = new() };
    PluginDescriptor.Encryption = new ProcessSecrets();
    var descriptor = new PluginDescriptor(config);
    var names = cookies.Values.SelectMany(d => d.Keys).ToHashSet();
    if (names.Contains("LOGIN_INFO") && names.Overlaps(["SAPISID", "__Secure-1PAPISID", "__Secure-3PAPISID"]))
    {
        if (authorization != null)
            auth.Headers["www.youtube.com"] = new() { ["Authorization"] = authorization };
        descriptor.SetAuth(auth);
        descriptor.Settings["authDetails"] = "true";
    }
    PackageBridge.SupportsUMP = () => false;
    using var plugin = new GrayjayPlugin(descriptor, script, clientAuth: new PluginHttpClient(null!, auth));
    plugin.Initialize();
    plugin.Enable();
    stage = "lookup";
    var details = (PlatformVideoDetails)plugin.GetContentDetails($"https://www.youtube.com/watch?v={id}");
    stage = "selection";
    var video = details.Video.VideoSources.OfType<DashManifestRawSource>()
        .Where(v => v.HasRequestExecutor && v.Height <= cap && v.Codec.StartsWith("avc", StringComparison.OrdinalIgnoreCase))
        .Where(v => details.Video is UnMuxedVideoDescriptor || language == "" || v.Language == language)
        .OrderByDescending(v => v.Height).ThenByDescending(v => v.Original).ThenByDescending(v => v.Bitrate).FirstOrDefault();
    if (video == null)
    {
        var urls = DirectTrack.Select(details.Video, cap, language);
        File.WriteAllText(durationPath, details.Duration.ToString(CultureInfo.InvariantCulture));
        stage = "media";
        return await MediaMux.Run(ffmpeg, start, urls.Count, ["-f", "mov", "-probesize", "32", "-analyzeduration", "1"],
            pipes => Task.WhenAll(urls.Select((track, index) => track.CopyTo(pipes[index]))));
    }
    stage = "manifest";
    var tracks = new List<Track>();
    var manifest = await video.GenerateAsync(out _);
    var executor = video.GetRequestExecutor();
    tracks.Add(Track.Read(manifest, "video/mp4", executor));
    if (details.Video is UnMuxedVideoDescriptor split)
    {
        var audio = split.AudioSources.OfType<DashManifestRawAudioSource>()
            .Where(a => a.HasRequestExecutor && a.Codec.StartsWith("mp4a") && (language == "" || a.Language == language))
            .OrderByDescending(a => a.Original).ThenByDescending(a => a.Bitrate).First();
        var audioManifest = await audio.GenerateAsync(out _);
        tracks.Add(Track.Read(audioManifest, "audio/mp4", audio.GetRequestExecutor()));
    }
    else
        tracks.Add(Track.Read(manifest, "audio/mp4", executor));

    File.WriteAllText(durationPath, details.Duration.ToString(CultureInfo.InvariantCulture));
    stage = "media";
    return await MediaMux.Run(ffmpeg, start, tracks.Count, ["-f", "mov", "-probesize", "32", "-analyzeduration", "1"],
        pipes => Track.Feed(tracks, pipes, start));
}
catch (Exception e)
{
    // Inspect exception messages locally. Stack frames may name unrelated
    // checks, and raw plugin errors can contain private request data.
    var reason = $"ERROR: Grayjay {stage} failed";
    for (Exception? cause = e; cause != null; cause = cause.InnerException)
    {
        var message = cause.Message.ToLowerInvariant();
        if (cause.GetType().Name.Contains("CaptchaRequired") || message.Contains("not a bot"))
        {
            reason = "ERROR: Grayjay: captcha challenge";
            break;
        }
        if (cause.GetType().Name.Contains("LoginRequired") || message.Contains("login required") ||
            message.Contains("sign in") || message.Contains("signed out") ||
            message.Contains("cookies expired") || message.Contains("authentication expired"))
            reason = "ERROR: Grayjay: sign in required";
    }
    Console.Error.WriteLine(reason);
    return 1;
}

// Auth exists only for the lifetime of this single request. The descriptor
// holds an opaque handle. No browser or application profile is opened.
sealed class ProcessSecrets : IPluginEncryptionProvider
{
    readonly ConcurrentDictionary<string, string> secrets = new();
    public string Encrypt(string value)
    {
        var handle = Guid.NewGuid().ToString();
        secrets[handle] = value;
        return handle;
    }
    public string Decrypt(string handle) => secrets[handle];
}

sealed record Track(RequestExecutor Executor, string Init, string Media, long StartNumber,
                    double Scale, XElement Timeline)
{
    public static Track Read(string manifest, string mime, RequestExecutor executor)
    {
        var doc = XDocument.Parse(manifest);
        var ns = doc.Root!.Name.Namespace;
        var rep = doc.Descendants(ns + "Representation").First(r =>
            (string?)(r.Attribute("mimeType") ?? r.Parent?.Attribute("mimeType")) == mime);
        var template = rep.Element(ns + "SegmentTemplate") ?? rep.Parent!.Element(ns + "SegmentTemplate")!;
        return new(executor, (string)template.Attribute("initialization")!, (string)template.Attribute("media")!,
            (long?)template.Attribute("startNumber") ?? 1, (long?)template.Attribute("timescale") ?? 1,
            template.Element(ns + "SegmentTimeline")!);
    }

    IEnumerable<(double Time, string Url)> Segments(int start)
    {
        yield return (-1, Init);
        long number = StartNumber, time = 0;
        foreach (var segment in Timeline.Elements(Timeline.Name.Namespace + "S"))
        {
            time = (long?)segment.Attribute("t") ?? time;
            var duration = (long)segment.Attribute("d")!;
            var repeat = (int?)segment.Attribute("r") ?? 0;
            if (duration <= 0 || repeat < 0 || Scale <= 0) throw new InvalidDataException();
            for (int i = 0; i <= repeat; i++, number++, time += duration)
            {
                if ((time + duration) / Scale <= start) continue;
                var url = Media.Replace("$Number$", number.ToString(CultureInfo.InvariantCulture))
                               .Replace("$Time$", time.ToString(CultureInfo.InvariantCulture));
                yield return (time / Scale, url);
            }
        }
    }

    public static async Task Feed(List<Track> tracks, List<AnonymousPipeServerStream> pipes, int start)
    {
        // A combined Grayjay executor owns one playback cursor. Read in
        // timeline order so one track cannot evict the other’s next segment.
        var writes = tracks.Select(_ => Task.CompletedTask).ToArray();
        var segments = tracks.SelectMany((track, i) =>
            track.Segments(start).Select(s => (s.Time, s.Url, Index: i))).OrderBy(s => s.Time);
        foreach (var segment in segments)
        {
            var i = segment.Index;
            await writes[i];
            var bytes = tracks[i].Executor.ExecuteRequest(segment.Url, new());
            writes[i] = pipes[i].WriteAsync(bytes).AsTask();
        }
        await Task.WhenAll(writes);
    }
}

sealed record DirectTrack(string Url, IRequestModifier? Modifier)
{
    static readonly HttpClient MediaClient = new(new HttpClientHandler { UseCookies = false });
    const int ChunkSize = 512 * 1024;

    public static List<DirectTrack> Select(VideoDescriptor descriptor, int cap, string language)
    {
        var video = descriptor.VideoSources.OfType<VideoUrlSource>()
            .Where(v => v is not IWidevineSource && !v.HasRequestExecutor && v.Height <= cap && v.Codec.StartsWith("avc"))
            .OrderByDescending(v => v.Height).ThenByDescending(v => v.Bitrate).First();
        var inputs = new List<DirectTrack> { new(video.Url, video.GetRequestModifier()) };
        if (descriptor is UnMuxedVideoDescriptor split)
        {
            var audio = split.AudioSources.OfType<AudioUrlSource>()
                .Where(a => a is not IWidevineSource && !a.HasRequestExecutor && a.Codec.StartsWith("mp4a") &&
                            (language == "" || a.Language == language))
                .OrderByDescending(a => a.Original).ThenByDescending(a => a.Bitrate).First();
            inputs.Add(new(audio.Url, audio.GetRequestModifier()));
        }
        return inputs;
    }

    // Grayjay applies its media headers and URL updates separately to each
    // bounded range. FFmpeg only sees bytes from this process.
    public async Task CopyTo(Stream pipe)
    {
        using (pipe)
        {
            long offset = 0;
            var lengthValue = System.Web.HttpUtility.ParseQueryString(new Uri(Url).Query)["clen"];
            long? length = long.TryParse(lengthValue, out var n) && n > 0 ? n : null;
            while (length == null || offset < length)
            {
                var count = (int)Math.Min(ChunkSize, length == null ? ChunkSize : length.Value - offset);
                var headers = new HttpHeaders { ["Range"] = $"bytes={offset}-{offset + count - 1}" };
                var modified = Modifier?.ModifyRequest(Url, headers);
                var uri = new Uri(modified?.Url ?? Url);
                if (uri.Scheme != "https" || !uri.IsDefaultPort || uri.UserInfo.Length != 0 ||
                    !uri.Host.EndsWith(".googlevideo.com", StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException();
                using var request = new HttpRequestMessage(HttpMethod.Get, uri);
                foreach (var (key, value) in modified?.Headers ?? headers)
                    if (key is "User-Agent" or "Range" or "Origin" or "Referer")
                        request.Headers.TryAddWithoutValidation(key, value);
                using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(30));
                using var response = await MediaClient.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
                response.EnsureSuccessStatusCode();
                length ??= response.Content.Headers.ContentRange?.Length;
                var data = new byte[count + 1];
                using var stream = await response.Content.ReadAsStreamAsync(timeout.Token);
                var received = await stream.ReadAtLeastAsync(data, data.Length, throwOnEndOfStream: false, timeout.Token);
                if (received == 0 || received > count || (length != null && received != count)) throw new InvalidDataException();
                await pipe.WriteAsync(data.AsMemory(0, received));
                offset += received;
                if (received < count) break;
            }
        }
    }

}

static class MediaMux
{
    public static async Task<int> Run(string ffmpeg, int start, int inputCount, string[] inputOptions,
                                     Func<List<AnonymousPipeServerStream>, Task> feed)
    {
        var command = new ProcessStartInfo(ffmpeg) { UseShellExecute = false, RedirectStandardError = true };
        var pipes = new List<AnonymousPipeServerStream>();
        try
        {
            foreach (var arg in new[] { "-nostdin", "-loglevel", "error", "-copyts" }) command.ArgumentList.Add(arg);
            for (int i = 0; i < inputCount; i++)
            {
                var pipe = new AnonymousPipeServerStream(PipeDirection.Out, HandleInheritability.Inheritable);
                pipes.Add(pipe);
                foreach (var arg in inputOptions) command.ArgumentList.Add(arg);
                command.ArgumentList.Add("-i");
                command.ArgumentList.Add("pipe:" + pipe.GetClientHandleAsString());
            }
            foreach (var arg in new[] { "-map", "0:v:0", "-map", inputCount == 2 ? "1:a:0" : "0:a:0?", "-ss", start.ToString(),
                    "-c", "copy", "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "pipe:1" })
                command.ArgumentList.Add(arg);
            using var mux = Process.Start(command)!;
            foreach (var pipe in pipes) pipe.DisposeLocalCopyOfClientHandle();
            var errors = mux.StandardError.BaseStream.CopyToAsync(Stream.Null);
            try
            {
                await feed(pipes);
                foreach (var pipe in pipes) pipe.Dispose();
                await mux.WaitForExitAsync();
                await errors;
                return mux.ExitCode;
            }
            finally
            {
                if (!mux.HasExited) mux.Kill();
            }
        }
        finally
        {
            foreach (var pipe in pipes) pipe.Dispose();
        }
    }
}
