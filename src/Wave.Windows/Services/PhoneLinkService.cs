using System.Collections.Concurrent;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using Wave.Windows.Models;

namespace Wave.Windows.Services;

/// <summary>
/// Conecta Wave Windows con Wave Android en la red local mediante un código de 6 dígitos
/// para navegar y reproducir la música del celular sin copiarla permanentemente a la PC.
/// </summary>
public sealed class PhoneLinkService
{
    public const int DefaultHttpPort = 45454;
    public const int DiscoveryUdpPort = 45455;

    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNameCaseInsensitive = true
    };

    private readonly HttpClient _http = new()
    {
        Timeout = TimeSpan.FromSeconds(10)
    };

    private readonly HttpClient _downloadHttp = new()
    {
        Timeout = TimeSpan.FromMinutes(3)
    };

    private readonly object _gate = new();
    private List<Song> _songs = new();
    private List<Playlist> _playlists = new();
    private Dictionary<long, List<Song>> _playlistSongs = new();
    private readonly ConcurrentDictionary<string, (byte[] Bytes, string ContentType)> _remoteArtCache = new();
    private readonly ConcurrentDictionary<string, bool> _remoteArtMissing = new();
    private readonly SemaphoreSlim _artFetchGate = new(6, 6);

    public bool IsConnected { get; private set; }
    public bool IsPhoneViewActive { get; private set; }
    public string DeviceName { get; private set; } = "";
    public string Host { get; private set; } = "";
    public int Port { get; private set; } = DefaultHttpPort;
    private string _code = "";
    public string CurrentCode => _code;

    public event EventHandler? StateChanged;

    public IReadOnlyList<Song> Songs
    {
        get { lock (_gate) return _songs.ToList(); }
    }

    public IReadOnlyList<Playlist> Playlists
    {
        get { lock (_gate) return _playlists.ToList(); }
    }

    public List<Song> GetPlaylistSongs(long playlistId)
    {
        lock (_gate)
        {
            return _playlistSongs.TryGetValue(playlistId, out var list)
                ? list.ToList()
                : new List<Song>();
        }
    }

    public object GetStatus()
    {
        lock (_gate)
        {
            return new
            {
                connected = IsConnected,
                active = IsConnected && IsPhoneViewActive,
                deviceName = DeviceName,
                songCount = _songs.Count,
                playlistCount = _playlists.Count,
                host = Host,
                port = Port
            };
        }
    }

    public void SetPhoneViewActive(bool active)
    {
        if (!IsConnected) active = false;
        IsPhoneViewActive = active;
        StateChanged?.Invoke(this, EventArgs.Empty);
    }

    public void Disconnect(bool notifyPhone = true)
    {
        string prevHost;
        int prevPort;
        string prevCode;
        lock (_gate)
        {
            prevHost = Host;
            prevPort = Port;
            prevCode = _code;
            IsConnected = false;
            IsPhoneViewActive = false;
            DeviceName = "";
            Host = "";
            Port = DefaultHttpPort;
            _code = "";
            _songs.Clear();
            _playlists.Clear();
            _playlistSongs.Clear();
            _remoteArtCache.Clear();
            _remoteArtMissing.Clear();
        }
        if (notifyPhone && !string.IsNullOrEmpty(prevHost) && !string.IsNullOrEmpty(prevCode))
        {
            _ = Task.Run(async () =>
            {
                try
                {
                    using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(2));
                    await _http.GetAsync($"http://{prevHost}:{prevPort}/disconnect?code={Uri.EscapeDataString(prevCode)}", cts.Token);
                }
                catch { }
            });
        }
        RemoteAudioCache.ClearCache();
        StateChanged?.Invoke(this, EventArgs.Empty);
    }

    public async Task<object> ConnectAsync(string codeInput, string? manualHost = null, CancellationToken ct = default)
    {
        var (parsedHost, parsedPort, code) = ParseInputs(codeInput, manualHost);
        if (code.Length != 6 || !code.All(char.IsDigit))
            throw new ArgumentException("Ingresa el código de 6 dígitos que aparece en Wave de tu celular.");

        if (IsConnected)
            Disconnect(notifyPhone: false);

        string targetHost;
        int targetPort;
        string deviceName = "Android";

        if (!string.IsNullOrWhiteSpace(parsedHost))
        {
            targetHost = parsedHost;
            targetPort = parsedPort > 0 ? parsedPort : DefaultHttpPort;
            deviceName = await VerifyPairAsync(targetHost, targetPort, code, ct);
        }
        else
        {
            var udpFound = await DiscoverViaUdpAsync(code, ct);
            if (udpFound.HasValue)
            {
                targetHost = udpFound.Value.Host;
                targetPort = udpFound.Value.Port;
                deviceName = await VerifyPairAsync(targetHost, targetPort, code, ct);
            }
            else
            {
                var lanFound = await DiscoverViaLanPingAsync(code, ct);
                if (!lanFound.HasValue)
                {
                    throw new InvalidOperationException(
                        "No se encontró el celular en tu red Wi-Fi. Verifica que ambos estén en el mismo Wi-Fi, que 'Conectar con Wave PC' esté abierto en el celular y que el código sea correcto.");
                }
                targetHost = lanFound.Value.Host;
                targetPort = lanFound.Value.Port;
                deviceName = lanFound.Value.Device;
            }
        }

        await LoadLibraryFromPhoneAsync(targetHost, targetPort, code, deviceName, ct);
        IsPhoneViewActive = true;
        StateChanged?.Invoke(this, EventArgs.Empty);
        return GetStatus();
    }

    public async Task<object> RefreshAsync(CancellationToken ct = default)
    {
        string h, c, d;
        int p;
        lock (_gate)
        {
            if (!IsConnected || string.IsNullOrWhiteSpace(Host) || string.IsNullOrWhiteSpace(_code))
                throw new InvalidOperationException("No hay ningún celular conectado.");
            h = Host;
            p = Port;
            c = _code;
            d = DeviceName;
        }
        await LoadLibraryFromPhoneAsync(h, p, c, d, ct);
        StateChanged?.Invoke(this, EventArgs.Empty);
        return GetStatus();
    }

    public async Task<bool> ToggleRemoteFavoriteAsync(long virtualSongId, CancellationToken ct = default)
    {
        string h, c;
        int p;
        lock (_gate)
        {
            if (!IsConnected || string.IsNullOrWhiteSpace(Host) || string.IsNullOrWhiteSpace(_code))
                throw new InvalidOperationException("No hay ningún celular conectado.");
            h = Host;
            p = Port;
            c = _code;
        }

        long realId = Math.Abs(virtualSongId);
        using var reqCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        reqCts.CancelAfter(TimeSpan.FromSeconds(5));
        using var resp = await _http.GetAsync($"http://{h}:{p}/toggle-favorite?code={Uri.EscapeDataString(c)}&songId={realId}", reqCts.Token);
        resp.EnsureSuccessStatusCode();
        var body = await resp.Content.ReadAsStringAsync(reqCts.Token);
        using var doc = JsonDocument.Parse(body);
        bool newFav = doc.RootElement.TryGetProperty("isFavorite", out var favEl) && favEl.ValueKind == JsonValueKind.True;

        lock (_gate)
        {
            var songObj = _songs.FirstOrDefault(s => s.Id == virtualSongId);
            if (songObj != null) songObj.IsFavorite = newFav;

            foreach (var list in _playlistSongs.Values)
            {
                foreach (var s in list)
                {
                    if (s.Id == virtualSongId) s.IsFavorite = newFav;
                }
            }

            var favPl = _playlists.FirstOrDefault(pl => string.Equals(pl.Name, "Favoritos", StringComparison.OrdinalIgnoreCase));
            if (favPl != null && _playlistSongs.TryGetValue(favPl.Id, out var favList))
            {
                if (newFav)
                {
                    if (songObj != null && !favList.Any(s => s.Id == virtualSongId))
                        favList.Add(songObj);
                }
                else
                {
                    favList.RemoveAll(s => s.Id == virtualSongId);
                }
            }
        }
        return newFav;
    }

    public async Task<(bool Ok, string? Error, Song? UpdatedSong)> EditRemoteSongAsync(
        long virtualSongId,
        string? title,
        string? artist,
        string? album,
        string? genre,
        string? artPath,
        CancellationToken ct = default)
    {
        if (!IsConnected || string.IsNullOrEmpty(Host) || string.IsNullOrEmpty(_code))
            return (false, "El celular no está conectado", null);

        var origId = Math.Abs(virtualSongId);
        if (origId == 0) return (false, "Canción inválida", null);

        string? artBase64 = null;
        if (!string.IsNullOrEmpty(artPath) && File.Exists(artPath))
        {
            try
            {
                var rawBytes = await File.ReadAllBytesAsync(artPath, ct);
                if (rawBytes.Length > 0)
                {
                    using var inStream = new MemoryStream(rawBytes);
                    var bi = new System.Windows.Media.Imaging.BitmapImage();
                    bi.BeginInit();
                    bi.CacheOption = System.Windows.Media.Imaging.BitmapCacheOption.OnLoad;
                    bi.CreateOptions = System.Windows.Media.Imaging.BitmapCreateOptions.IgnoreColorProfile;
                    bi.DecodePixelWidth = 1024;
                    bi.StreamSource = inStream;
                    bi.EndInit();
                    bi.Freeze();

                    var encoder = new System.Windows.Media.Imaging.JpegBitmapEncoder { QualityLevel = 88 };
                    encoder.Frames.Add(System.Windows.Media.Imaging.BitmapFrame.Create(bi));
                    using var outStream = new MemoryStream();
                    encoder.Save(outStream);
                    var jpegBytes = outStream.ToArray();
                    if (jpegBytes.Length > 0)
                        artBase64 = Convert.ToBase64String(jpegBytes);
                }
            }
            catch
            {
                try
                {
                    var raw = await File.ReadAllBytesAsync(artPath, ct);
                    if (raw.Length > 0 && raw.Length <= 2 * 1024 * 1024)
                        artBase64 = Convert.ToBase64String(raw);
                }
                catch { }
            }
        }

        string? cleanTitle = string.IsNullOrWhiteSpace(title) ? null : title.Trim();
        string? cleanArtist = string.IsNullOrWhiteSpace(artist) ? null : artist.Trim();
        string? cleanAlbum = string.IsNullOrWhiteSpace(album) ? null : album.Trim();
        string? cleanGenre = string.IsNullOrWhiteSpace(genre) ? null : genre.Trim();

        var payload = new
        {
            songId = origId,
            title = cleanTitle,
            artist = cleanArtist,
            album = cleanAlbum,
            genre = cleanGenre,
            artBase64
        };
        var json = JsonSerializer.Serialize(payload);
        var url = $"http://{Host}:{Port}/edit-song?code={Uri.EscapeDataString(_code)}";
        using var req = new HttpRequestMessage(HttpMethod.Post, url)
        {
            Content = new StringContent(json, Encoding.UTF8, "application/json")
        };
        using var reqCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        reqCts.CancelAfter(TimeSpan.FromSeconds(20));
        using var resp = await _http.SendAsync(req, reqCts.Token);
        var body = await resp.Content.ReadAsStringAsync(reqCts.Token);
        if (!resp.IsSuccessStatusCode)
            return (false, $"Error del celular ({(int)resp.StatusCode})", null);

        bool hasArt = false;
        using (var doc = JsonDocument.Parse(body))
        {
            if (doc.RootElement.TryGetProperty("ok", out var okEl) && okEl.ValueKind != JsonValueKind.True)
            {
                var errMsg = doc.RootElement.TryGetProperty("error", out var eEl) ? eEl.GetString() : "Error al actualizar";
                return (false, errMsg, null);
            }
            if (doc.RootElement.TryGetProperty("hasArt", out var haEl))
                hasArt = haEl.ValueKind == JsonValueKind.True;
        }

        var v = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var artUrl = hasArt ? $"http://{Host}:{Port}/art/{origId}?code={Uri.EscapeDataString(_code)}&v={v}" : null;
        foreach (var k in _remoteArtCache.Keys) { if (k.Contains($"/art/{origId}", StringComparison.OrdinalIgnoreCase)) _remoteArtCache.TryRemove(k, out _); }
        foreach (var k in _remoteArtMissing.Keys) { if (k.Contains($"/art/{origId}", StringComparison.OrdinalIgnoreCase)) _remoteArtMissing.TryRemove(k, out _); }

        Song? updatedSong = null;
        lock (_gate)
        {
            foreach (var s in _songs)
            {
                if (s.Id == virtualSongId)
                {
                    s.Title = cleanTitle ?? s.Title;
                    s.Artist = cleanArtist;
                    s.Album = cleanAlbum;
                    s.Genre = cleanGenre;
                    s.ArtUri = artUrl;
                    updatedSong = s;
                }
            }
            foreach (var kv in _playlistSongs)
            {
                foreach (var s in kv.Value)
                {
                    if (s.Id == virtualSongId)
                    {
                        s.Title = cleanTitle ?? s.Title;
                        s.Artist = cleanArtist;
                        s.Album = cleanAlbum;
                        s.Genre = cleanGenre;
                        s.ArtUri = artUrl;
                    }
                }
                var plObj = _playlists.FirstOrDefault(p => p.Id == kv.Key);
                if (plObj != null)
                {
                    plObj.CoverUri = kv.Value.FirstOrDefault(x => !string.IsNullOrEmpty(x.ArtUri))?.ArtUri;
                }
            }
        }

        StateChanged?.Invoke(this, EventArgs.Empty);
        return (true, null, updatedSong);
    }

    private async Task LoadLibraryFromPhoneAsync(string host, int port, string code, string deviceName, CancellationToken ct)
    {
        var baseUrl = $"http://{host}:{port}";
        var songsJson = await _http.GetStringAsync($"{baseUrl}/songs?code={Uri.EscapeDataString(code)}", ct);
        var playlistsJson = await _http.GetStringAsync($"{baseUrl}/playlists?code={Uri.EscapeDataString(code)}", ct);

        var remoteSongs = JsonSerializer.Deserialize<List<RemoteSongDto>>(songsJson, JsonOpts) ?? new();
        var remotePlaylists = JsonSerializer.Deserialize<List<RemotePlaylistDto>>(playlistsJson, JsonOpts) ?? new();

        var mappedSongs = new List<Song>(remoteSongs.Count);
        var byOrigId = new Dictionary<long, Song>(remoteSongs.Count);

        foreach (var rs in remoteSongs)
        {
            var ext = string.IsNullOrWhiteSpace(rs.Ext) ? "mp3" : rs.Ext.TrimStart('.');
            var virtualId = -Math.Abs(rs.Id);
            if (virtualId == 0) continue;

            var song = new Song
            {
                Id = virtualId,
                FilePath = $"{baseUrl}/stream/{rs.Id}.{ext}?code={Uri.EscapeDataString(code)}",
                FileName = rs.FileName ?? $"track_{rs.Id}.{ext}",
                FileSize = rs.FileSize,
                Title = rs.Title,
                Artist = rs.Artist,
                Album = rs.Album,
                DurationMs = rs.DurationMs,
                TrackNo = rs.TrackNo,
                Year = rs.Year,
                MimeType = rs.MimeType,
                DateAddedSec = rs.DateAddedSec,
                ArtUri = rs.HasArt ? $"{baseUrl}/art/{rs.Id}?code={Uri.EscapeDataString(code)}" : null,
                IsFavorite = rs.IsFavorite,
                Genre = rs.Genre
            };
            mappedSongs.Add(song);
            byOrigId[rs.Id] = song;
        }

        var mappedPlaylists = new List<Playlist>(remotePlaylists.Count);
        var plSongsMap = new Dictionary<long, List<Song>>(remotePlaylists.Count);

        foreach (var rp in remotePlaylists)
        {
            var virtualPlId = -Math.Abs(rp.Id);
            if (virtualPlId == 0) continue;

            var list = new List<Song>();
            if (rp.SongIds != null)
            {
                foreach (var sid in rp.SongIds)
                {
                    if (byOrigId.TryGetValue(sid, out var s)) list.Add(s);
                }
            }

            mappedPlaylists.Add(new Playlist
            {
                Id = virtualPlId,
                Name = rp.Name ?? "Playlist",
                CoverUri = list.FirstOrDefault(s => !string.IsNullOrEmpty(s.ArtUri))?.ArtUri
            });
            plSongsMap[virtualPlId] = list;
        }

        lock (_gate)
        {
            IsConnected = true;
            Host = host;
            Port = port;
            _code = code;
            DeviceName = string.IsNullOrWhiteSpace(deviceName) ? "Android" : deviceName;
            _songs = mappedSongs;
            _playlists = mappedPlaylists;
            _playlistSongs = plSongsMap;
            _remoteArtCache.Clear();
            _remoteArtMissing.Clear();
        }
    }

    private async Task<string> VerifyPairAsync(string host, int port, string code, CancellationToken ct)
    {
        using var reqCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        reqCts.CancelAfter(TimeSpan.FromSeconds(5));
        using var resp = await _http.GetAsync($"http://{host}:{port}/pair?code={Uri.EscapeDataString(code)}", reqCts.Token);
        if (resp.StatusCode == HttpStatusCode.Unauthorized)
            throw new UnauthorizedAccessException("Código incorrecto. Verifica el código de 6 dígitos en tu celular.");
        if (resp.StatusCode == HttpStatusCode.TooManyRequests)
            throw new InvalidOperationException("Demasiados intentos incorrectos. Espera unos segundos e intenta otra vez.");
        resp.EnsureSuccessStatusCode();
        var body = await resp.Content.ReadAsStringAsync(reqCts.Token);
        var info = JsonSerializer.Deserialize<PairResponseDto>(body, JsonOpts);
        return info?.Device ?? "Android";
    }

    private static (string? Host, int Port, string Code) ParseInputs(string codeInput, string? manualHost)
    {
        var rawCode = (codeInput ?? "").Trim();
        var host = (manualHost ?? "").Trim();
        int port = 0;

        if (rawCode.Contains('.') && rawCode.Contains(':'))
        {
            var segs = rawCode.Split(':', StringSplitOptions.RemoveEmptyEntries);
            if (segs.Length == 2)
            {
                host = segs[0].Trim();
                rawCode = segs[1].Trim();
            }
            else if (segs.Length == 3 && int.TryParse(segs[1], out var p))
            {
                host = segs[0].Trim();
                port = p;
                rawCode = segs[2].Trim();
            }
        }

        if (!string.IsNullOrWhiteSpace(host) && host.Contains(':'))
        {
            var hParts = host.Split(':', 2);
            host = hParts[0].Trim();
            if (int.TryParse(hParts[1].Trim(), out var hp)) port = hp;
        }

        var digits = new string(rawCode.Where(char.IsDigit).ToArray());
        return (string.IsNullOrWhiteSpace(host) ? null : host, port, digits);
    }

    private async Task<(string Host, int Port, string Device)?> DiscoverViaUdpAsync(string code, CancellationToken ct)
    {
        try
        {
            using var udp = new UdpClient(new IPEndPoint(IPAddress.Any, 0));
            udp.EnableBroadcast = true;
            var payload = Encoding.UTF8.GetBytes($"WAVE_DISCOVER_V1|{code}");

            var targets = new HashSet<IPAddress> { IPAddress.Broadcast };
            foreach (var bcast in GetSubnetBroadcastAddresses()) targets.Add(bcast);

            foreach (var addr in targets)
            {
                try { await udp.SendAsync(payload, payload.Length, new IPEndPoint(addr, DiscoveryUdpPort)); }
                catch { }
            }

            _ = Task.Run(async () =>
            {
                try
                {
                    await Task.Delay(300, ct);
                    foreach (var addr in targets)
                    {
                        try { await udp.SendAsync(payload, payload.Length, new IPEndPoint(addr, DiscoveryUdpPort)); }
                        catch { }
                    }
                }
                catch { }
            }, ct);

            using var waitCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            waitCts.CancelAfter(TimeSpan.FromMilliseconds(1300));

            while (!waitCts.IsCancellationRequested)
            {
                var res = await udp.ReceiveAsync(waitCts.Token);
                var text = Encoding.UTF8.GetString(res.Buffer).Trim();
                if (text.StartsWith("WAVE_HERE_V1|", StringComparison.Ordinal))
                {
                    var parts = text.Split('|', 3);
                    if (parts.Length >= 2 && int.TryParse(parts[1], out var port))
                    {
                        var dev = parts.Length >= 3 ? parts[2] : "Android";
                        return (res.RemoteEndPoint.Address.ToString(), port, dev);
                    }
                }
            }
        }
        catch
        {
        }
        return null;
    }

    private async Task<(string Host, int Port, string Device)?> DiscoverViaLanPingAsync(string code, CancellationToken ct)
    {
        var candidateIps = GetLocalSubnetCandidateIps();
        if (candidateIps.Count == 0) return null;

        using var pingClient = new HttpClient { Timeout = TimeSpan.FromMilliseconds(450) };
        using var sem = new SemaphoreSlim(64, 64);
        using var sweepCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        sweepCts.CancelAfter(TimeSpan.FromSeconds(5));

        (string Host, int Port, string Device)? found = null;
        string? unauthorizedError = null;

        var tasks = candidateIps.Select(async ip =>
        {
            try
            {
                await sem.WaitAsync(sweepCts.Token);
            }
            catch { return; }

            try
            {
                if (found != null || sweepCts.IsCancellationRequested) return;
                using var resp = await pingClient.GetAsync($"http://{ip}:{DefaultHttpPort}/ping", sweepCts.Token);
                if (!resp.IsSuccessStatusCode) return;
                var json = await resp.Content.ReadAsStringAsync(sweepCts.Token);
                if (!json.Contains("wave-phone", StringComparison.OrdinalIgnoreCase)) return;

                try
                {
                    var device = await VerifyPairAsync(ip, DefaultHttpPort, code, sweepCts.Token);
                    found = (ip, DefaultHttpPort, device);
                    sweepCts.Cancel();
                }
                catch (UnauthorizedAccessException ex)
                {
                    unauthorizedError = ex.Message;
                }
            }
            catch
            {
            }
            finally
            {
                sem.Release();
            }
        }).ToList();

        try { await Task.WhenAll(tasks); } catch { }

        if (found != null) return found;
        if (!string.IsNullOrEmpty(unauthorizedError))
            throw new UnauthorizedAccessException(unauthorizedError);
        return null;
    }

    private static List<IPAddress> GetSubnetBroadcastAddresses()
    {
        var list = new List<IPAddress>();
        try
        {
            foreach (var ni in NetworkInterface.GetAllNetworkInterfaces())
            {
                if (ni.OperationalStatus != OperationalStatus.Up || ni.NetworkInterfaceType == NetworkInterfaceType.Loopback)
                    continue;
                foreach (var ua in ni.GetIPProperties().UnicastAddresses)
                {
                    if (ua.Address.AddressFamily != AddressFamily.InterNetwork || ua.IPv4Mask == null) continue;
                    var ipBytes = ua.Address.GetAddressBytes();
                    var maskBytes = ua.IPv4Mask.GetAddressBytes();
                    var bcast = new byte[4];
                    for (int i = 0; i < 4; i++) bcast[i] = (byte)(ipBytes[i] | ~maskBytes[i]);
                    list.Add(new IPAddress(bcast));
                }
            }
        }
        catch { }
        return list;
    }

    private static List<string> GetLocalSubnetCandidateIps()
    {
        var result = new List<string>();
        var seen = new HashSet<string>();
        try
        {
            foreach (var ni in NetworkInterface.GetAllNetworkInterfaces())
            {
                if (ni.OperationalStatus != OperationalStatus.Up || ni.NetworkInterfaceType == NetworkInterfaceType.Loopback)
                    continue;
                var desc = (ni.Description + " " + ni.Name).ToLowerInvariant();
                if (desc.Contains("virtual") || desc.Contains("vmware") || desc.Contains("vbox") || desc.Contains("hyper-v") || desc.Contains("wsl"))
                    continue;

                foreach (var ua in ni.GetIPProperties().UnicastAddresses)
                {
                    if (ua.Address.AddressFamily != AddressFamily.InterNetwork) continue;
                    var bytes = ua.Address.GetAddressBytes();
                    if (bytes[0] == 127 || (bytes[0] == 169 && bytes[1] == 254)) continue;
                    var own = ua.Address.ToString();
                    var prefix = $"{bytes[0]}.{bytes[1]}.{bytes[2]}.";
                    for (int host = 1; host <= 254; host++)
                    {
                        var candidate = prefix + host;
                        if (candidate != own && seen.Add(candidate))
                            result.Add(candidate);
                    }
                }
            }
        }
        catch { }
        return result;
    }

    private sealed class PairResponseDto
    {
        public bool Ok { get; set; }
        public string? Device { get; set; }
    }

    private sealed class RemoteSongDto
    {
        public long Id { get; set; }
        public string? FileName { get; set; }
        public long FileSize { get; set; }
        public string? Title { get; set; }
        public string? Artist { get; set; }
        public string? Album { get; set; }
        public long DurationMs { get; set; }
        public int? TrackNo { get; set; }
        public int? Year { get; set; }
        public string? MimeType { get; set; }
        public long DateAddedSec { get; set; }
        public bool IsFavorite { get; set; }
        public string? Genre { get; set; }
        public bool HasArt { get; set; }
        public string? Ext { get; set; }
    }

    private sealed class RemotePlaylistDto
    {
        public long Id { get; set; }
        public string? Name { get; set; }
        public List<long>? SongIds { get; set; }
    }

    public async Task<int> CopySongsToPcAsync(List<long> songIds, string targetFolder, ILibraryService library, Action<int, int>? onProgress = null)
    {
        if (!IsConnected || string.IsNullOrWhiteSpace(targetFolder)) return 0;
        Directory.CreateDirectory(targetFolder);
        int copied = 0;
        int processed = 0;
        int total = songIds.Count;
        List<Song> songsToImport = new();

        foreach (var id in songIds)
        {
            var song = Songs.FirstOrDefault(s => s.Id == id);
            if (song == null)
            {
                processed++;
                onProgress?.Invoke(processed, total);
                continue;
            }

            try
            {
                var ext = Path.GetExtension(song.FileName);
                if (string.IsNullOrEmpty(ext)) ext = ".mp3";
                var safeName = $"{song.DisplayArtist} - {song.DisplayTitle}{ext}";
                foreach (var c in Path.GetInvalidFileNameChars()) safeName = safeName.Replace(c, '_');
                var destPath = Path.Combine(targetFolder, safeName);

                int counter = 1;
                while (File.Exists(destPath))
                {
                    var nameWithoutExt = Path.GetFileNameWithoutExtension(safeName);
                    destPath = Path.Combine(targetFolder, $"{nameWithoutExt}_{counter}{ext}");
                    counter++;
                }

                var realId = Math.Abs(song.Id);
                var streamUrl = $"http://{Host}:{Port}/stream/{realId}";
                var req = new HttpRequestMessage(HttpMethod.Get, streamUrl);
                req.Headers.Add("X-Wave-Code", _code);
                using var resp = await _downloadHttp.SendAsync(req);
                if (resp.IsSuccessStatusCode)
                {
                    var bytes = await resp.Content.ReadAsByteArrayAsync();
                    await File.WriteAllBytesAsync(destPath, bytes);

                    string? localArtPath = null;
                    if (!string.IsNullOrEmpty(song.ArtUri))
                    {
                        try
                        {
                            var artUrl = $"http://{Host}:{Port}/art/{realId}";
                            var artReq = new HttpRequestMessage(HttpMethod.Get, artUrl);
                            artReq.Headers.Add("X-Wave-Code", _code);
                            using var artResp = await _downloadHttp.SendAsync(artReq);
                            if (artResp.IsSuccessStatusCode)
                            {
                                var artBytes = await artResp.Content.ReadAsByteArrayAsync();
                                var artDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Wave", "art");
                                Directory.CreateDirectory(artDir);
                                localArtPath = Path.Combine(artDir, $"art_phone_{song.Id}_{Guid.NewGuid():N}.jpg");
                                await File.WriteAllBytesAsync(localArtPath, artBytes);
                            }
                        }
                        catch { }
                    }

                    // Escribir metadatos y portada dentro del archivo copiado en PC
                    long finalSize = bytes.Length;
                    try
                    {
                        TagLib.Id3v2.Tag.DefaultVersion = 3;
                        TagLib.Id3v2.Tag.ForceDefaultVersion = true;
                        TagLib.Id3v2.Tag.DefaultEncoding = TagLib.StringType.UTF16;
                        TagLib.Id3v2.Tag.ForceDefaultEncoding = true;
                        using var tf = TagLib.File.Create(destPath);
                        if (tf.GetTag(TagLib.TagTypes.Id3v2, true) is TagLib.Id3v2.Tag id3v2)
                        {
                            id3v2.Version = 3;
                            id3v2.Flags = (TagLib.Id3v2.HeaderFlags)0;
                        }
                        if (!string.IsNullOrWhiteSpace(song.Title)) tf.Tag.Title = song.Title.Trim();
                        if (!string.IsNullOrWhiteSpace(song.Artist))
                        {
                            tf.Tag.Performers = new[] { song.Artist.Trim() };
                            if (tf.Tag.AlbumArtists == null || tf.Tag.AlbumArtists.Length == 0)
                                tf.Tag.AlbumArtists = new[] { song.Artist.Trim() };
                        }
                        if (!string.IsNullOrWhiteSpace(song.Album)) tf.Tag.Album = song.Album.Trim();
                        if (!string.IsNullOrWhiteSpace(song.Genre)) tf.Tag.Genres = new[] { song.Genre.Trim() };
                        if (!string.IsNullOrEmpty(localArtPath) && File.Exists(localArtPath))
                        {
                            var artBytes = await File.ReadAllBytesAsync(localArtPath);
                            if (artBytes.Length > 0)
                            {
                                var mime = (artBytes.Length >= 4 && artBytes[0] == 0x89 && artBytes[1] == 0x50) ? "image/png" : "image/jpeg";
                                var pic = new TagLib.Picture(new TagLib.ByteVector(artBytes))
                                {
                                    Type = TagLib.PictureType.FrontCover,
                                    MimeType = mime,
                                    Description = "Cover"
                                };
                                tf.Tag.Pictures = new TagLib.IPicture[] { pic };
                            }
                        }
                        tf.Save();
                        finalSize = new FileInfo(destPath).Length;
                    }
                    catch { }

                    var localSong = new Song
                    {
                        FilePath = destPath,
                        FileName = Path.GetFileName(destPath),
                        FileSize = finalSize,
                        Title = song.Title ?? song.FileName,
                        Artist = song.Artist,
                        Album = song.Album,
                        DurationMs = song.DurationMs,
                        TrackNo = song.TrackNo,
                        Year = song.Year,
                        MimeType = song.MimeType,
                        DateAddedSec = DateTimeOffset.UtcNow.ToUnixTimeSeconds(),
                        ArtUri = localArtPath,
                        Genre = song.Genre
                    };
                    songsToImport.Add(localSong);
                    copied++;
                }
            }
            catch (Exception ex)
            {
                WaveLogger.Error($"Failed to copy phone song {id} to PC", ex);
            }
            finally
            {
                processed++;
                onProgress?.Invoke(processed, total);
            }
        }

        if (songsToImport.Count > 0)
        {
            await library.ImportFilesAsync(songsToImport.Select(s => s.FilePath).ToList());
        }

        return copied;
    }

    public bool IsPhoneArtUri(string? uri)
    {
        if (string.IsNullOrEmpty(uri)) return false;
        string h;
        int p;
        lock (_gate)
        {
            if (!IsConnected || string.IsNullOrEmpty(Host)) return false;
            h = Host;
            p = Port;
        }
        if (!Uri.TryCreate(uri, UriKind.Absolute, out var u)) return false;
        return string.Equals(u.Scheme, Uri.UriSchemeHttp, StringComparison.OrdinalIgnoreCase)
            && string.Equals(u.Host, h, StringComparison.OrdinalIgnoreCase)
            && u.Port == p
            && u.AbsolutePath.StartsWith("/art/", StringComparison.OrdinalIgnoreCase);
    }

    public async Task<(byte[] Bytes, string ContentType)?> FetchRemoteArtForWebViewAsync(string uri, CancellationToken ct = default)
    {
        if (_remoteArtCache.TryGetValue(uri, out var cached)) return cached;
        if (_remoteArtMissing.ContainsKey(uri)) return null;

        string code;
        lock (_gate)
        {
            if (!IsConnected || string.IsNullOrEmpty(_code)) return null;
            code = _code;
        }

        await _artFetchGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (_remoteArtCache.TryGetValue(uri, out cached)) return cached;
            if (_remoteArtMissing.ContainsKey(uri)) return null;

            using var reqCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            reqCts.CancelAfter(TimeSpan.FromSeconds(8));
            using var req = new HttpRequestMessage(HttpMethod.Get, uri);
            req.Headers.TryAddWithoutValidation("X-Wave-Code", code);
            using var resp = await _http.SendAsync(req, reqCts.Token).ConfigureAwait(false);
            if (!resp.IsSuccessStatusCode)
            {
                if (resp.StatusCode == HttpStatusCode.NotFound)
                    _remoteArtMissing[uri] = true;
                return null;
            }
            var bytes = await resp.Content.ReadAsByteArrayAsync(reqCts.Token).ConfigureAwait(false);
            if (bytes == null || bytes.Length == 0)
            {
                _remoteArtMissing[uri] = true;
                return null;
            }
            string ctHeader = resp.Content.Headers.ContentType?.MediaType ?? "";
            if (string.IsNullOrEmpty(ctHeader))
            {
                ctHeader = (bytes.Length >= 4 && bytes[0] == 0x89 && bytes[1] == 0x50)
                    ? "image/png"
                    : (bytes.Length >= 12 && bytes[0] == 0x52 && bytes[1] == 0x49 && bytes[8] == 0x57 && bytes[9] == 0x45)
                        ? "image/webp"
                        : "image/jpeg";
            }
            var entry = (bytes, ctHeader);
            if (_remoteArtCache.Count > 1500) _remoteArtCache.Clear();
            _remoteArtCache[uri] = entry;
            return entry;
        }
        catch
        {
            return null;
        }
        finally
        {
            _artFetchGate.Release();
        }
    }
}
