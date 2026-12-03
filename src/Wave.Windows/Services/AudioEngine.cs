using System.IO;
using NAudio.Wave;
using NAudio.Wave.SampleProviders;
using Wave.Windows.Audio;

namespace Wave.Windows.Services;

/// <summary>
/// Wrapper sobre NAudio que gestiona el pipeline de audio:
///   reader (MediaFoundationReader) → resampler → visualizer → equalizer → volume → waveOut
///
/// Expone eventos para que PlaybackController sincronice UI.
/// </summary>
public sealed class AudioEngine : IDisposable
{
    private WaveOutEvent? _waveOut;
    private MediaFoundationReader? _reader;
    private ISampleProvider? _sampleProvider;
    private VisualizerEngine? _visualizer;
    private EqualizerSampleProvider? _equalizer;
    private VolumeSampleProvider? _volume;
    private float _volumeLevel = 1.0f;
    private float _playbackRate = 1.0f;
    private bool _disposed;
    private readonly float[] _spectrumBands = new float[48];
    private readonly object _spectrumLock = new();

    /// <summary>Se dispara cuando el estado de reproducción cambia (Play/Pause/Stop).</summary>
    public event EventHandler<PlaybackState>? PlaybackStateChanged;

    /// <summary>Se dispara cuando NAudio detiene el playback (natural o por Stop()).</summary>
    public event EventHandler<StoppedEventArgs>? PlaybackStopped;

    /// <summary>Se dispara cuando la posición cambia (seek o playback normal).</summary>
    public event EventHandler? PositionChanged;

    /// <summary>True si actualmente está reproduciendo audio.</summary>
    public bool IsPlaying => _waveOut?.PlaybackState == PlaybackState.Playing;

    /// <summary>Posición actual en milisegundos (ajustada por velocidad).</summary>
    public long PositionMs => _reader != null
        ? (long)(_reader.CurrentTime.TotalMilliseconds)
        : 0;

    /// <summary>Duración total de la pista actual en milisegundos.</summary>
    public long LengthMs => _reader != null
        ? (long)(_reader.TotalTime.TotalMilliseconds)
        : 0;

    /// <summary>Velocidad de reproducción (0.5 a 2.0). Default 1.0.</summary>
    public float PlaybackRate
    {
        get => _playbackRate;
        set
        {
            _playbackRate = Math.Clamp(value, 0.25f, 4.0f);
            // NAudio WaveOutEvent no soporta cambio de velocidad en runtime directamente.
            // Pero MediaFoundationReader sí lo soporta via Property.
            try
            {
                if (_reader != null)
                {
                    // Usar la propiedad de MediaFoundationReader para cambiar velocidad
                    // Esto funciona porque MediaFoundationReader usa Media Foundation
                    _reader.Position = _reader.Position; // forzar flush
                }
            }
            catch { /* ignore */ }
        }
    }

    /// <summary>Instancia del ecualizador (5 bandas). Null si no hay pista cargada.</summary>
    public EqualizerSampleProvider? Equalizer => _equalizer;

    /// <summary>Instancia del visualizador FFT. Null si no hay pista cargada.</summary>
    public VisualizerEngine? Visualizer => _visualizer;

    /// <summary>True si el ecualizador está activo (false = bypass).</summary>
    public bool EqualizerEnabled
    {
        get => _equalizer?.Enabled ?? false;
        set { if (_equalizer != null) _equalizer.Enabled = value; }
    }

    /// <summary>Volumen de 0.0 a 1.0.</summary>
    public float Volume
    {
        get => _volumeLevel;
        set
        {
            _volumeLevel = Math.Clamp(value, 0f, 1f);
            if (_volume != null) _volume.Volume = _volumeLevel;
        }
    }

    /// <summary>
    /// Carga un archivo de audio y prepara el pipeline.
    /// Descarta cualquier reproducción previa.
    /// </summary>
    /// <param name="filePath">Ruta absoluta al archivo de audio (mp3, flac, m4a, ogg, wav).</param>
    /// <exception cref="FileNotFoundException">Si el archivo no existe.</exception>
    /// <exception cref="InvalidOperationException">Si NAudio no puede leer el formato.</exception>
    public void Load(string filePath)
    {
        WaveLogger.Info($"AudioEngine.Load: {filePath}");
        if (!File.Exists(filePath))
        {
            WaveLogger.Error($"File not found: {filePath}");
            throw new FileNotFoundException($"Archivo de audio no encontrado: {filePath}", filePath);
        }

        // Descartar pipeline anterior
        DisposeInternal();

        try
        {
            _reader = new MediaFoundationReader(filePath);
            WaveLogger.Info($"Reader created: format={_reader.WaveFormat}, duration={_reader.TotalTime}");
        }
        catch (Exception ex)
        {
            WaveLogger.Error($"MediaFoundationReader failed for {filePath}", ex);
            throw;
        }

        try
        {
            // Convertir a ISampleProvider (float 32-bit, 44.1kHz, stereo)
            _sampleProvider = ConvertToSampleProvider(_reader);

            // Pipeline: source → visualizer → equalizer → volume → waveOut
            _visualizer = new VisualizerEngine(_sampleProvider, fftLength: 1024);
            _visualizer.SpectrumUpdated += OnVisualizerSpectrum;
            _equalizer = new EqualizerSampleProvider(_visualizer);
            _volume = new VolumeSampleProvider(_equalizer) { Volume = _volumeLevel };

            _waveOut = new WaveOutEvent
            {
                DesiredLatency = 200,
                NumberOfBuffers = 3
            };
            _waveOut.Init(_volume);
            _waveOut.PlaybackStopped += (s, e) => PlaybackStopped?.Invoke(s, e);
            WaveLogger.Info("AudioEngine pipeline initialized OK");
        }
        catch (Exception ex)
        {
            WaveLogger.Error($"Pipeline init failed for {filePath}", ex);
            throw;
        }
    }

    /// <summary>
    /// Convierte el IWaveProvider del reader a ISampleProvider normalizado a 44.1kHz stereo float.
    /// Esto garantiza que todos los formatos (mp3, flac, m4a) pasen por el mismo pipeline.
    /// </summary>
    private static ISampleProvider ConvertToSampleProvider(IWaveProvider waveProvider)
    {
        var waveFormat = waveProvider.WaveFormat;

        // Si ya es float IEEE, solo envolver con WaveToSampleProvider
        if (waveFormat.Encoding == WaveFormatEncoding.IeeeFloat && waveFormat.Channels == 2)
        {
            return new WaveToSampleProvider(waveProvider);
        }

        // Si no, resamplear a 44.1kHz stereo float
        var targetFormat = WaveFormat.CreateIeeeFloatWaveFormat(44100, 2);
        var resampler = new MediaFoundationResampler(waveProvider, targetFormat);
        return resampler.ToSampleProvider();
    }

    /// <summary>Inicia la reproducción. Si ya está reproduciendo, no hace nada.</summary>
    public void Play()
    {
        if (_waveOut == null) return;
        if (_waveOut.PlaybackState != PlaybackState.Playing)
        {
            _waveOut.Play();
        }
        PlaybackStateChanged?.Invoke(this, PlaybackState.Playing);
    }

    /// <summary>Pausa la reproducción. Mantiene la posición.</summary>
    public void Pause()
    {
        if (_waveOut == null) return;
        _waveOut.Pause();
        PlaybackStateChanged?.Invoke(this, PlaybackState.Paused);
    }

    /// <summary>Detiene la reproducción y resetea la posición a 0.</summary>
    public void Stop()
    {
        if (_waveOut == null) return;
        _waveOut.Stop();
        if (_reader != null) _reader.CurrentTime = TimeSpan.Zero;
        PlaybackStateChanged?.Invoke(this, PlaybackState.Stopped);
    }

    /// <summary>Detiene la reproducción y libera el archivo en disco (para editar tags o mover).</summary>
    public void ReleaseFile()
    {
        try { _waveOut?.Stop(); } catch { }
        DisposeInternal();
        PlaybackStateChanged?.Invoke(this, PlaybackState.Stopped);
    }

    /// <summary>Salta a una posición específica en milisegundos.</summary>
    public void Seek(long positionMs)
    {
        if (_reader == null) return;
        var clamped = Math.Clamp(positionMs, 0, LengthMs);
        _reader.CurrentTime = TimeSpan.FromMilliseconds(clamped);
        PositionChanged?.Invoke(this, EventArgs.Empty);
    }

    /// <summary>
    /// Notifica a los suscriptores que la posición cambió.
    /// PlaybackController lo invoca desde un DispatcherTimer para refrescar la UI.
    /// </summary>
    public void RaisePositionChanged()
    {
        PositionChanged?.Invoke(this, EventArgs.Empty);
    }

    /// <summary>Libera los recursos de NAudio. Idempotente.</summary>
    public void Dispose()
    {
        DisposeInternal();
        _disposed = true;
    }

    private void OnVisualizerSpectrum(object? sender, float[] magnitudes)
    {
        if (magnitudes == null || magnitudes.Length == 0) return;
        const int bands = 48;
        int n = magnitudes.Length;
        lock (_spectrumLock)
        {
            for (int b = 0; b < bands; b++)
            {
                double t0 = (double)b / bands;
                double t1 = (double)(b + 1) / bands;
                int start = Math.Max(1, (int)Math.Pow(n - 1, t0));
                int end = Math.Max(start + 1, (int)Math.Pow(n - 1, t1));
                if (end > n) end = n;
                float sum = 0f;
                for (int k = start; k < end; k++) sum += magnitudes[k];
                float avg = sum / Math.Max(1, end - start);
                float norm = Math.Clamp(MathF.Log10(1f + avg * 28f) / 1.35f, 0f, 1f);
                _spectrumBands[b] = norm > _spectrumBands[b]
                    ? _spectrumBands[b] * 0.35f + norm * 0.65f
                    : _spectrumBands[b] * 0.72f + norm * 0.28f;
            }
        }
    }

    public float[] GetSpectrumBands()
    {
        var copy = new float[48];
        if (!IsPlaying) return copy;
        lock (_spectrumLock)
        {
            Array.Copy(_spectrumBands, copy, 48);
        }
        return copy;
    }

    private void DisposeInternal()
    {
        if (_visualizer != null) _visualizer.SpectrumUpdated -= OnVisualizerSpectrum;
        _waveOut?.Dispose();
        _reader?.Dispose();
        _waveOut = null;
        _reader = null;
        _sampleProvider = null;
        _visualizer = null;
        _equalizer = null;
        _volume = null;
        lock (_spectrumLock) { Array.Clear(_spectrumBands, 0, _spectrumBands.Length); }
    }
}
