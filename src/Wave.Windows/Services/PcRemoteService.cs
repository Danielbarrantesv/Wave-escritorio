using System.Net.Http;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Windows;
using Wave.Windows.Models;

namespace Wave.Windows.Services;

public sealed class PcRemoteService : IDisposable
{
    public const int DefaultPort = 45456;
    public const int DiscoveryPort = 45457;

    private readonly PlaybackController _playback;
    private readonly AudioEngine _engine;
    private readonly ILibraryService _library;
    private readonly PhoneLinkService _phoneLink;
    private readonly HttpClient _http = new() { Timeout = TimeSpan.FromSeconds(5) };

    private TcpListener? _listener;
    private UdpClient? _udpClient;
    private CancellationTokenSource? _cts;
    private CancellationTokenSource? _syncCts;
    private string _code = "";
    private string _connectedControllerName = "";
    private bool _disposed;

    public bool IsEnabled { get; private set; }
    public string Code => _code;
    public string ConnectedControllerName => _connectedControllerName;

    public event EventHandler? StatusChanged;

    public PcRemoteService(PlaybackController playback, AudioEngine engine, ILibraryService library, PhoneLinkService phoneLink)
    {
        _playback = playback;
        _engine = engine;
        _library = library;
        _phoneLink = phoneLink;
        RegenerateCode();
        IsEnabled = true;
        StartServer();
        _phoneLink.StateChanged += (_, _) => OnPhoneLinkChanged();
    }

    public void RegenerateCode()
    {
        _code = RandomNumberGenerator.GetInt32(100000, 1000000).ToString();
        StatusChanged?.Invoke(this, EventArgs.Empty);
    }

    public void SetEnabled(bool enabled)
    {
        if (IsEnabled == enabled) return;
        IsEnabled = enabled;
        if (IsEnabled) StartServer();
        else StopServer();
        _ = NotifyConnectedPhoneAsync(enabled && _phoneLink.IsConnected);
        StatusChanged?.Invoke(this, EventArgs.Empty);
    }

    private void StartServer()
    {
        StopServer();
        _cts = new CancellationTokenSource();
        try
        {
            _listener = new TcpListener(IPAddress.Any, DefaultPort);
            _listener.Start();
            Task.Run(() => ListenTcpLoop(_cts.Token));
        }
        catch (Exception ex)
        {
            WaveLogger.Error("Failed to start PcRemoteService TCP listener", ex);
        }

        try
        {
            _udpClient = new UdpClient(new IPEndPoint(IPAddress.Any, DiscoveryPort));
            Task.Run(() => ListenUdpLoop(_cts.Token));
        }
        catch (Exception ex)
        {
            WaveLogger.Error("Failed to start PcRemoteService UDP listener", ex);
        }
    }

    private void StopServer()
    {
        try { _cts?.Cancel(); } catch { }
        try { _listener?.Stop(); } catch { }
        try { _udpClient?.Close(); } catch { }
        _listener = null;
        _udpClient = null;
        _cts = null;
    }

    private async Task ListenTcpLoop(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested && _listener != null)
        {
            try
            {
                var client = await _listener.AcceptSocketAsync(ct);
                _ = Task.Run(() => HandleClient(client, ct));
            }
            catch
            {
                if (ct.IsCancellationRequested) break;
            }
        }
    }

    private async Task ListenUdpLoop(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested && _udpClient != null)
        {
            try
            {
                var res = await _udpClient.ReceiveAsync(ct);
                var msg = Encoding.UTF8.GetString(res.Buffer).Trim();
                if (msg.StartsWith("WAVE_PC_DISCOVER_V1|", StringComparison.Ordinal))
                {
                    var idx = msg.IndexOf('|'); var candidate = idx >= 0 ? msg.Substring(idx + 1).Trim() : "";
                    if (IsEnabled && CryptographicOperations.FixedTimeEquals(Encoding.UTF8.GetBytes(candidate), Encoding.UTF8.GetBytes(_code)))
                    {
                        var replyStr = $"WAVE_PC_HERE_V1|{DefaultPort}|{Environment.MachineName}";
                        var replyBytes = Encoding.UTF8.GetBytes(replyStr);
                        await _udpClient.SendAsync(replyBytes, replyBytes.Length, res.RemoteEndPoint);
                    }
                }
            }
            catch
            {
                if (ct.IsCancellationRequested) break;
            }
        }
    }

    private async Task HandleClient(Socket socket, CancellationToken ct)
    {
        using (socket)
        {
            try
            {
                socket.ReceiveTimeout = 10000;
                socket.SendTimeout = 10000;
                var rawIn = new NetworkStream(socket, false);
                var reqLine = ReadLineAscii(rawIn);
                if (string.IsNullOrEmpty(reqLine)) return;

                var parts = reqLine.Split(' ');
                if (parts.Length < 2) return;
                var method = parts[0].ToUpperInvariant();
                var target = parts[1];

                var headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                string? line;
                while (!string.IsNullOrEmpty(line = ReadLineAscii(rawIn)))
                {
                    var idx = line.IndexOf(':');
                    if (idx > 0) headers[line.Substring(0, idx).Trim()] = line.Substring(idx + 1).Trim();
                }

                int contentLength = 0;
                if (headers.TryGetValue("Content-Length", out var clStr)) int.TryParse(clStr, out contentLength);

                var qIdx = target.IndexOf('?');
                var path = (qIdx >= 0 ? target.Substring(0, qIdx) : target).ToLowerInvariant();
                var query = qIdx >= 0 ? System.Web.HttpUtility.ParseQueryString(target.Substring(qIdx + 1)) : System.Web.HttpUtility.ParseQueryString(string.Empty);

                var remoteIp = ((IPEndPoint?)socket.RemoteEndPoint)?.Address.ToString() ?? "";
                if (remoteIp.StartsWith("::ffff:")) remoteIp = remoteIp.Substring(7);

                var writer = new StreamWriter(rawIn, new UTF8Encoding(false)) { AutoFlush = true };

                if (path == "/ping")
                {
                    SendHttpJson(writer, 200, new { service = "wave-pc-remote", version = 1, device = Environment.MachineName, enabled = IsEnabled });
                    return;
                }

                var providedCode = headers.TryGetValue("X-Wave-Code", out var c1) ? c1 : query["code"];
                if (!IsEnabled || string.IsNullOrEmpty(providedCode) || !CryptographicOperations.FixedTimeEquals(Encoding.UTF8.GetBytes(providedCode), Encoding.UTF8.GetBytes(_code)))
                {
                    SendHttpJson(writer, 401, new { error = "unauthorized" });
                    return;
                }

                if (path == "/remote/pair")
                {
                    _connectedControllerName = query["device"] ?? "Android";
                    StatusChanged?.Invoke(this, EventArgs.Empty);
                    SendHttpJson(writer, 200, new { ok = true, device = Environment.MachineName });
                    return;
                }
                if (path == "/remote/state")
                {
                    SendHttpJson(writer, 200, RunOnUi(() => new
                    {
                        isPlaying = _playback.IsPlaying,
                        positionMs = _playback.PositionMs,
                        durationMs = _playback.DurationMs,
                        isShuffle = _playback.IsShuffle,
                        repeatOne = _playback.RepeatOne,
                        volume = _engine.Volume,
                        queueCount = _playback.Queue.Count,
                        currentIndex = _playback.CurrentIndex,
                        pcName = Environment.MachineName,
                        song = _playback.CurrentSong
                    }));
                    return;
                }
                if (path == "/remote/songs")
                {
                    SendHttpJson(writer, 200, _library.GetAllSongs());
                    return;
                }
                if (path.StartsWith("/remote/art/"))
                {
                    var idStr = path.Replace("/remote/art/", "").Split('/')[0];
                    if (long.TryParse(idStr, out var songId))
                    {
                        var song = _library.GetAllSongs().FirstOrDefault(s => s.Id == songId);
                        if (song != null && !string.IsNullOrEmpty(song.ArtUri) && File.Exists(song.ArtUri))
                        {
                            var bytes = File.ReadAllBytes(song.ArtUri);
                            await writer.WriteAsync($"HTTP/1.1 200 OK\r\nContent-Type: image/jpeg\r\nContent-Length: {bytes.Length}\r\nConnection: close\r\n\r\n");
                            await writer.FlushAsync();
                            await rawIn.WriteAsync(bytes, 0, bytes.Length);
                            await rawIn.FlushAsync();
                            return;
                        }
                    }
                    if (path == "/remote/playphonequeue" && method == "POST")
                {
                    string bodyText = "";
                    if (contentLength > 0 && contentLength < 8 * 1024 * 1024)
                    {
                        var buf = new byte[contentLength];
                        int readTotal = 0;
                        while (readTotal < contentLength)
                        {
                            int n = await rawIn.ReadAsync(buf, readTotal, contentLength - readTotal, ct);
                            if (n <= 0) break;
                            readTotal += n;
                        }
                        bodyText = Encoding.UTF8.GetString(buf, 0, readTotal);
                    }
                    if (!string.IsNullOrWhiteSpace(bodyText))
                    {
                        using var doc = JsonDocument.Parse(bodyText);
                        var root = doc.RootElement;
                        int startIdx = root.TryGetProperty("startIndex", out var siEl) && siEl.TryGetInt32(out var si) ? si : 0;
                        string pHost = root.TryGetProperty("phoneHost", out var phEl) ? (phEl.GetString() ?? "") : "";
                        int pPort = root.TryGetProperty("phonePort", out var ppEl) && ppEl.TryGetInt32(out var pp) ? pp : 45454;
                        string pCode = root.TryGetProperty("phoneCode", out var pcEl) ? (pcEl.GetString() ?? "") : "";
                        if (string.IsNullOrEmpty(pHost)) pHost = remoteIp;
                        var mapped = new List<Song>();
                        if (root.TryGetProperty("songs", out var songsEl) && songsEl.ValueKind == JsonValueKind.Array)
                        {
                            foreach (var item in songsEl.EnumerateArray())
                            {
                                long sid = item.TryGetProperty("id", out var idEl) && idEl.TryGetInt64(out var idv) ? idv : 0;
                                if (sid == 0) continue;
                                string fn = item.TryGetProperty("fileName", out var fnEl) ? (fnEl.GetString() ?? $"track_{sid}.mp3") : $"track_{sid}.mp3";
                                var ext = Path.GetExtension(fn);
                                if (string.IsNullOrEmpty(ext)) ext = ".mp3";
                                string? art = item.TryGetProperty("artUri", out var aEl) ? aEl.GetString() : null;
                                mapped.Add(new Song
                                {
                                    Id = -Math.Abs(sid),
                                    FilePath = $"http://{pHost}:{pPort}/stream/{Math.Abs(sid)}{ext}?code={Uri.EscapeDataString(pCode)}",
                                    FileName = fn,
                                    FileSize = item.TryGetProperty("fileSize", out var fsEl) && fsEl.TryGetInt64(out var fsv) ? fsv : 0,
                                    Title = item.TryGetProperty("title", out var tEl) ? tEl.GetString() : null,
                                    Artist = item.TryGetProperty("artist", out var arEl) ? arEl.GetString() : null,
                                    Album = item.TryGetProperty("album", out var alEl) ? alEl.GetString() : null,
                                    DurationMs = item.TryGetProperty("durationMs", out var dEl) && dEl.TryGetInt64(out var dv) ? dv : 0,
                                    TrackNo = item.TryGetProperty("trackNo", out var tnEl) && tnEl.ValueKind == JsonValueKind.Number ? tnEl.GetInt32() : null,
                                    Year = item.TryGetProperty("year", out var yEl) && yEl.ValueKind == JsonValueKind.Number ? yEl.GetInt32() : null,
                                    MimeType = item.TryGetProperty("mimeType", out var mEl) ? mEl.GetString() : null,
                                    DateAddedSec = item.TryGetProperty("dateAddedSec", out var daEl) && daEl.TryGetInt64(out var dav) ? dav : 0,
                                    ArtUri = !string.IsNullOrEmpty(art) ? $"http://{pHost}:{pPort}/art/{Math.Abs(sid)}?code={Uri.EscapeDataString(pCode)}" : null,
                                    IsFavorite = item.TryGetProperty("isFavorite", out var favEl) && favEl.ValueKind == JsonValueKind.True,
                                    Genre = item.TryGetProperty("genre", out var gEl) ? gEl.GetString() : null
                                });
                            }
                        }
                        if (mapped.Count > 0)
                        {
                            int safeIdx = Math.Clamp(startIdx, 0, mapped.Count - 1);
                            if (string.IsNullOrEmpty(_connectedControllerName))
                                _connectedControllerName = _phoneLink.IsConnected && !string.IsNullOrWhiteSpace(_phoneLink.DeviceName) ? _phoneLink.DeviceName : "Android";
                            RunOnUi(() => _playback.SetQueue(mapped, safeIdx, autoPlay: true));
                            StatusChanged?.Invoke(this, EventArgs.Empty);
                        }
                    }
                    SendHttpJson(writer, 200, new { ok = true });
                    return;
                }
                SendHttpJson(writer, 404, new { error = "not_found" });
                    return;
                }

                // Commands
                if (path == "/remote/play") { RunOnUi(() => _playback.Play()); SendHttpJson(writer, 200, new { ok = true }); return; }
                if (path == "/remote/pause") { RunOnUi(() => _playback.Pause()); SendHttpJson(writer, 200, new { ok = true }); return; }
                if (path == "/remote/toggle") { RunOnUi(() => { if (_playback.IsPlaying) _playback.Pause(); else _playback.Play(); }); SendHttpJson(writer, 200, new { ok = true }); return; }
                if (path == "/remote/next") { RunOnUi(() => _playback.SkipToNext()); SendHttpJson(writer, 200, new { ok = true }); return; }
                if (path == "/remote/prev") { RunOnUi(() => _playback.SkipToPrevious()); SendHttpJson(writer, 200, new { ok = true }); return; }
                if (path == "/remote/shuffle") { RunOnUi(() => _playback.ToggleShuffle()); SendHttpJson(writer, 200, new { ok = true }); return; }
                if (path == "/remote/repeat") { RunOnUi(() => _playback.ToggleRepeatOne()); SendHttpJson(writer, 200, new { ok = true }); return; }
                if (path == "/remote/seek")
                {
                    if (long.TryParse(query["positionMs"], out var pos)) RunOnUi(() => _playback.Seek(pos));
                    SendHttpJson(writer, 200, new { ok = true });
                    return;
                }
                if (path == "/remote/volume")
                {
                    if (float.TryParse(query["volume"], System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out var vol))
                        RunOnUi(() => _engine.Volume = vol);
                    SendHttpJson(writer, 200, new { ok = true });
                    return;
                }
                if (path == "/remote/playsong")
                {
                    long songId = long.TryParse(query["songId"], out var sId) ? sId : 0;
                    if (songId != 0)
                    {
                        RunOnUi(() =>
                        {
                            var all = _library.GetAllSongs().ToList();
                            var idx = all.FindIndex(s => s.Id == songId);
                            if (idx >= 0) _playback.SetQueue(all, idx, autoPlay: true);
                        });
                    }
                    SendHttpJson(writer, 200, new { ok = true });
                    return;
                }

                SendHttpJson(writer, 404, new { error = "not_found" });
            }
            catch (Exception ex)
            {
                WaveLogger.Error("Error handling remote client socket", ex);
            }
        }
    }

    private static void SendHttpJson(StreamWriter writer, int status, object data)
    {
        try
        {
            var json = JsonSerializer.Serialize(data, new JsonSerializerOptions { PropertyNamingPolicy = JsonNamingPolicy.CamelCase });
            var bytes = Encoding.UTF8.GetBytes(json);
            writer.Write($"HTTP/1.1 {status} OK\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {bytes.Length}\r\nConnection: close\r\n\r\n");
            writer.Write(json);
            writer.Flush();
        }
        catch { }
    }

    private static T RunOnUi<T>(Func<T> action) => Application.Current.Dispatcher.Invoke(action);
    private static void RunOnUi(Action action) => Application.Current.Dispatcher.Invoke(action);

    private static string? ReadLineAscii(Stream stream)
    {
        var bytes = new List<byte>(128);
        while (true)
        {
            int b = stream.ReadByte();
            if (b == -1) return bytes.Count == 0 ? null : Encoding.ASCII.GetString(bytes.ToArray());
            if (b == '\n') break;
            if (b != '\r') bytes.Add((byte)b);
        }
        return Encoding.ASCII.GetString(bytes.ToArray());
    }

    private void OnPhoneLinkChanged()
    {
        if (_phoneLink.IsConnected) StartPhoneSyncLoop();
        else { StopPhoneSyncLoop(); _ = NotifyConnectedPhoneAsync(false); }
    }

    private void StartPhoneSyncLoop()
    {
        StopPhoneSyncLoop();
        var cts = new CancellationTokenSource();
        _syncCts = cts;
        _ = Task.Run(() => SyncWithPhoneLoopAsync(cts.Token));
    }

    private void StopPhoneSyncLoop()
    {
        try { _syncCts?.Cancel(); } catch { }
        _syncCts = null;
    }

    private async Task SyncWithPhoneLoopAsync(CancellationToken ct)
    {
        await NotifyConnectedPhoneAsync(true);
        int failCount = 0;
        long lastLibRev = -1;
        long lastArtSongId = 0;
        string? lastArtUri = null;
        long requestedArtSongId = 0;
        while (!ct.IsCancellationRequested && _phoneLink.IsConnected && !_disposed)
        {
            bool executedAny = false;
            try
            {
                if (!IsEnabled || string.IsNullOrEmpty(_phoneLink.Host))
                {
                    await Task.Delay(500, ct);
                    continue;
                }
                var uiState = RunOnUi(() => new
                {
                    isPlaying = _playback.IsPlaying,
                    positionMs = _playback.PositionMs,
                    durationMs = _playback.DurationMs,
                    isShuffle = _playback.IsShuffle,
                    repeatOne = _playback.RepeatOne,
                    volume = _engine.Volume,
                    queueCount = _playback.Queue.Count,
                    currentIndex = _playback.CurrentIndex,
                    pcName = Environment.MachineName,
                    song = _playback.CurrentSong
                });
                var curSong = uiState.song;
                bool hasArt = curSong != null && (
                    curSong.Id > 0
                        ? (!string.IsNullOrEmpty(curSong.ArtUri) && File.Exists(curSong.ArtUri))
                        : !string.IsNullOrEmpty(curSong.ArtUri)
                );
                string? artBase64 = null;
                if (curSong != null && curSong.Id > 0 && hasArt)
                {
                    if (curSong.Id != lastArtSongId || curSong.ArtUri != lastArtUri || requestedArtSongId == curSong.Id)
                    {
                        artBase64 = EncodeScaledArtBase64(curSong.ArtUri);
                        lastArtSongId = curSong.Id;
                        lastArtUri = curSong.ArtUri;
                        requestedArtSongId = 0;
                    }
                }
                else if (curSong == null || curSong.Id <= 0)
                {
                    lastArtSongId = 0;
                    lastArtUri = null;
                }
                var snapshot = new
                {
                    uiState.isPlaying,
                    uiState.positionMs,
                    uiState.durationMs,
                    uiState.isShuffle,
                    uiState.repeatOne,
                    uiState.volume,
                    uiState.queueCount,
                    uiState.currentIndex,
                    uiState.pcName,
                    uiState.song,
                    hasArt,
                    artBase64
                };
                var payloadJson = JsonSerializer.Serialize(snapshot, new JsonSerializerOptions { PropertyNamingPolicy = JsonNamingPolicy.CamelCase });
                var url = $"http://{_phoneLink.Host}:{_phoneLink.Port}/remote-sync?code={Uri.EscapeDataString(_phoneLink.CurrentCode)}";
                using var req = new HttpRequestMessage(HttpMethod.Post, url)
                {
                    Content = new StringContent(payloadJson, Encoding.UTF8, "application/json")
                };
                using var syncHttpCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
                syncHttpCts.CancelAfter(TimeSpan.FromSeconds(4));
                using var resp = await _http.SendAsync(req, syncHttpCts.Token);
                if (resp.IsSuccessStatusCode)
                {
                    failCount = 0;
                    var respBody = await resp.Content.ReadAsStringAsync(syncHttpCts.Token);
                    using var doc = JsonDocument.Parse(respBody);
                    if (doc.RootElement.TryGetProperty("disconnect", out var discEl) && discEl.ValueKind == JsonValueKind.True)
                    {
                        RunOnUi(() => { _playback.ClearRemoteQueueIfActive(); _phoneLink.Disconnect(); });
                        break;
                    }
                    if (doc.RootElement.TryGetProperty("commands", out var cmdsEl) && cmdsEl.ValueKind == JsonValueKind.Array)
                    {
                        foreach (var cmdEl in cmdsEl.EnumerateArray())
                        {
                            executedAny = true;
                            ExecuteSyncedCommand(cmdEl);
                        }
                    }
                    if (doc.RootElement.TryGetProperty("libraryRevision", out var revEl) && revEl.TryGetInt64(out var rev))
                    {
                        if (lastLibRev < 0)
                        {
                            lastLibRev = rev;
                        }
                        else if (rev != lastLibRev)
                        {
                            lastLibRev = rev;
                            try
                            {
                                await _phoneLink.RefreshAsync(ct);
                                RunOnUi(() =>
                                {
                                    var byId = _phoneLink.Songs.ToDictionary(s => s.Id);
                                    if (_playback.CurrentSong != null && _playback.CurrentSong.Id < 0 && byId.TryGetValue(_playback.CurrentSong.Id, out var curUpd))
                                    {
                                        _playback.CurrentSong.IsFavorite = curUpd.IsFavorite;
                                    }
                                    foreach (var qSong in _playback.Queue)
                                    {
                                        if (qSong.Id < 0 && byId.TryGetValue(qSong.Id, out var qUpd))
                                        {
                                            qSong.IsFavorite = qUpd.IsFavorite;
                                        }
                                    }
                                });
                            }
                            catch { }
                        }
                    }
                    if (doc.RootElement.TryGetProperty("needArtSongId", out var naEl) && naEl.TryGetInt64(out var naId) && naId > 0)
                    {
                        requestedArtSongId = naId;
                        executedAny = true;
                    }
                }
                else
                {
                    failCount++;
                }
            }
            catch (OperationCanceledException) { if (ct.IsCancellationRequested) break; }
            catch
            {
                failCount++;
                if (failCount >= 8 && _phoneLink.IsConnected)
                {
                    RunOnUi(() => { _playback.ClearRemoteQueueIfActive(); _phoneLink.Disconnect(); });
                    break;
                }
                try { await Task.Delay(400, ct); } catch { break; }
            }
            if (!executedAny) { try { await Task.Delay(60, ct); } catch { break; } }
        }
    }

    private void ExecuteSyncedCommand(JsonElement cmdEl)
    {
        var cmd = cmdEl.TryGetProperty("cmd", out var cEl) ? (cEl.GetString() ?? "").ToLowerInvariant() : "";
        switch (cmd)
        {
            case "play":
                RunOnUi(() =>
                {
                    if (_playback.Queue.Count == 0)
                    {
                        var all = _library.GetAllSongs().ToList();
                        if (all.Count > 0) _playback.SetQueue(all, 0, autoPlay: true);
                    }
                    else _playback.Play();
                });
                break;
            case "pause": RunOnUi(() => _playback.Pause()); break;
            case "toggle": RunOnUi(() => { if (_playback.IsPlaying) _playback.Pause(); else _playback.Play(); }); break;
            case "next": RunOnUi(() => _playback.SkipToNext()); break;
            case "prev": RunOnUi(() => _playback.SkipToPrevious()); break;
            case "shuffle": RunOnUi(() => _playback.ToggleShuffle()); break;
            case "repeat": RunOnUi(() => _playback.ToggleRepeatOne()); break;
            case "seek":
                if (cmdEl.TryGetProperty("positionMs", out var posEl) && posEl.TryGetInt64(out var pos))
                    RunOnUi(() => _playback.Seek(pos));
                break;
            case "volume":
                if (cmdEl.TryGetProperty("volume", out var volEl) && volEl.TryGetSingle(out var vol))
                    RunOnUi(() => _engine.Volume = vol);
                break;
            case "playsong":
                if (cmdEl.TryGetProperty("songId", out var sidEl) && sidEl.TryGetInt64(out var songId) && songId != 0)
                    RunOnUi(() => { var all = _library.GetAllSongs().ToList(); var idx = all.FindIndex(s => s.Id == songId); if (idx >= 0) _playback.SetQueue(all, idx, autoPlay: true); });
                break;
            case "playphonequeue":
                ApplyPhoneQueueRoot(cmdEl, _phoneLink.Host);
                break;
        }
    }

    private void ApplyPhoneQueueRoot(JsonElement root, string fallbackHost)
    {
        int startIdx = root.TryGetProperty("startIndex", out var siEl) && siEl.TryGetInt32(out var si) ? si : 0;
        string pHost = root.TryGetProperty("phoneHost", out var phEl) ? (phEl.GetString() ?? "") : "";
        int pPort = root.TryGetProperty("phonePort", out var ppEl) && ppEl.TryGetInt32(out var pp) ? pp : 45454;
        string pCode = root.TryGetProperty("phoneCode", out var pcEl) ? (pcEl.GetString() ?? "") : "";
        if (string.IsNullOrEmpty(pHost)) pHost = !string.IsNullOrEmpty(_phoneLink.Host) ? _phoneLink.Host : fallbackHost;
        if (pPort <= 0) pPort = _phoneLink.Port > 0 ? _phoneLink.Port : 45454;
        if (string.IsNullOrEmpty(pCode)) pCode = _phoneLink.CurrentCode;
        var mapped = new List<Song>();
        if (root.TryGetProperty("songs", out var songsEl) && songsEl.ValueKind == JsonValueKind.Array)
        {
            foreach (var item in songsEl.EnumerateArray())
            {
                long sid = item.TryGetProperty("id", out var idEl) && idEl.TryGetInt64(out var idv) ? idv : 0;
                if (sid == 0) continue;
                string fn = item.TryGetProperty("fileName", out var fnEl) ? (fnEl.GetString() ?? $"track_{sid}.mp3") : $"track_{sid}.mp3";
                var ext = Path.GetExtension(fn);
                if (string.IsNullOrEmpty(ext)) ext = ".mp3";
                string? art = item.TryGetProperty("artUri", out var aEl) ? aEl.GetString() : null;
                mapped.Add(new Song
                {
                    Id = -Math.Abs(sid),
                    FilePath = $"http://{pHost}:{pPort}/stream/{Math.Abs(sid)}{ext}?code={Uri.EscapeDataString(pCode)}",
                    FileName = fn,
                    FileSize = item.TryGetProperty("fileSize", out var fsEl) && fsEl.TryGetInt64(out var fsv) ? fsv : 0,
                    Title = item.TryGetProperty("title", out var tEl) ? tEl.GetString() : null,
                    Artist = item.TryGetProperty("artist", out var arEl) ? arEl.GetString() : null,
                    Album = item.TryGetProperty("album", out var alEl) ? alEl.GetString() : null,
                    DurationMs = item.TryGetProperty("durationMs", out var dEl) && dEl.TryGetInt64(out var dv) ? dv : 0,
                    TrackNo = item.TryGetProperty("trackNo", out var tnEl) && tnEl.ValueKind == JsonValueKind.Number ? tnEl.GetInt32() : null,
                    Year = item.TryGetProperty("year", out var yEl) && yEl.ValueKind == JsonValueKind.Number ? yEl.GetInt32() : null,
                    MimeType = item.TryGetProperty("mimeType", out var mEl) ? mEl.GetString() : null,
                    DateAddedSec = item.TryGetProperty("dateAddedSec", out var daEl) && daEl.TryGetInt64(out var dav) ? dav : 0,
                    ArtUri = !string.IsNullOrEmpty(art) ? $"http://{pHost}:{pPort}/art/{Math.Abs(sid)}?code={Uri.EscapeDataString(pCode)}" : null,
                    IsFavorite = item.TryGetProperty("isFavorite", out var favEl) && favEl.ValueKind == JsonValueKind.True,
                    Genre = item.TryGetProperty("genre", out var gEl) ? gEl.GetString() : null
                });
            }
        }
        if (mapped.Count > 0)
        {
            int safeIdx = Math.Clamp(startIdx, 0, mapped.Count - 1);
            if (string.IsNullOrEmpty(_connectedControllerName))
                _connectedControllerName = _phoneLink.IsConnected && !string.IsNullOrWhiteSpace(_phoneLink.DeviceName) ? _phoneLink.DeviceName : "Android";
            RunOnUi(() => _playback.SetQueue(mapped, safeIdx, autoPlay: true));
            StatusChanged?.Invoke(this, EventArgs.Empty);
        }
    }

    public async Task NotifyConnectedPhoneAsync(bool attach)
    {
        if (!attach) _connectedControllerName = "";
        if (!_phoneLink.IsConnected || string.IsNullOrEmpty(_phoneLink.Host)) return;
        try
        {
            var url = (attach && IsEnabled)
                ? $"http://{_phoneLink.Host}:{_phoneLink.Port}/remote-attach?code={_phoneLink.CurrentCode}&pcPort={DefaultPort}&remoteCode={_code}&pcName={Uri.EscapeDataString(Environment.MachineName)}"
                : $"http://{_phoneLink.Host}:{_phoneLink.Port}/remote-detach?code={_phoneLink.CurrentCode}";
            using var req = new HttpRequestMessage(HttpMethod.Get, url);
            using var resp = await _http.SendAsync(req);
            if (attach && IsEnabled && resp.IsSuccessStatusCode)
            {
                _connectedControllerName = string.IsNullOrWhiteSpace(_phoneLink.DeviceName) ? "Android" : _phoneLink.DeviceName;
                StatusChanged?.Invoke(this, EventArgs.Empty);
            }
        }
        catch { }
    }

    private static string? EncodeScaledArtBase64(string? artUri)
    {
        if (string.IsNullOrWhiteSpace(artUri) || !File.Exists(artUri)) return null;
        try
        {
            var rawBytes = File.ReadAllBytes(artUri);
            if (rawBytes.Length == 0) return null;

            using var inStream = new MemoryStream(rawBytes);
            var bi = new System.Windows.Media.Imaging.BitmapImage();
            bi.BeginInit();
            bi.CacheOption = System.Windows.Media.Imaging.BitmapCacheOption.OnLoad;
            bi.CreateOptions = System.Windows.Media.Imaging.BitmapCreateOptions.IgnoreColorProfile;
            bi.DecodePixelWidth = 512;
            bi.StreamSource = inStream;
            bi.EndInit();
            bi.Freeze();

            var encoder = new System.Windows.Media.Imaging.JpegBitmapEncoder { QualityLevel = 80 };
            encoder.Frames.Add(System.Windows.Media.Imaging.BitmapFrame.Create(bi));
            using var outStream = new MemoryStream();
            encoder.Save(outStream);
            var scaled = outStream.ToArray();
            if (scaled.Length > 0 && scaled.Length < 1024 * 1024)
                return Convert.ToBase64String(scaled);
        }
        catch
        {
            try
            {
                var raw = File.ReadAllBytes(artUri);
                if (raw.Length > 0 && raw.Length <= 700 * 1024)
                    return Convert.ToBase64String(raw);
            }
            catch { }
        }
        return null;
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        StopPhoneSyncLoop();
        StopServer();
    }
}
