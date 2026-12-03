// Wave App v1.3.0
let phoneLinkState = { connected: false, active: false, deviceName: '', songCount: 0, host: '', port: 45454 };
function onCoverImgError(img) {
    if (!img || !img.parentElement) return;
    img.outerHTML = '<div class="recent-placeholder"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M3.18,19.83Q2,18.65 2,17t1.18-2.83T6,13q0.58,0 1.06,0.14T8,13.55V5L20,3V15q0,1.65-1.18,2.82T16,19t-2.82-1.18T12,15t1.18-2.83T16,11q0.57,0 1.06,0.14T18,11.55V7.43L10,9v8q0,1.65-1.17,2.82T6,21T3.18,19.83Z"/></svg></div>';
}
function onPlayerCoverError(img) {
    if (!img || !img.parentElement) return;
    img.outerHTML = '<div class="placeholder-icon"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" height="24px" width="24px" fill="currentColor"><path d="M3.18,19.83Q2,18.65 2,17t1.18-2.83T6,13q0.58,0 1.06,0.14T8,13.55V5L20,3V15q0,1.65-1.18,2.82T16,19t-2.82-1.18T12,15t1.18-2.83T16,11q0.57,0 1.06,0.14T18,11.55V7.43L10,9v8q0,1.65-1.17,2.82T6,21T3.18,19.83Z"/></svg></div>';
    updateSidePanelBackground();
}
function toImgSrc(uri) {
    if (!uri) return '';
    if (/^(https?:|data:|file:)/i.test(uri)) return uri;
    return 'file:///' + uri.replace(/\\/g, '/');
}
let allSongs = []; let filteredSongs = []; let currentPlaylist = null;
let currentSort = 'recentlyAdded'; let isSeeking = false;
let isVolumeDragging = false;
let lastVolumeChange = 0; // timestamp del último cambio de volumen del usuario
let currentLyrics = null; let currentLyricIndex = -1;
let currentLyricsSongId = null;
// Multi-selección (Ctrl+click, Shift+click)
let selectedSongIds = new Set();
let lastClickedId = null;

document.addEventListener('DOMContentLoaded', async () => {
    WaveAPI.init();
    WaveAPI.onPlaybackChanged = onPlaybackChanged;
    WaveAPI.onSpectrumUpdated = (bands) => {
        if (Array.isArray(bands) && bands.length > 0) {
            for (let i = 0; i < Math.min(48, bands.length); i++) {
                noLyricsVis.target[i] = bands[i];
            }
            noLyricsVis.lastPacketAt = performance.now();
        }
    };
    WaveAPI.onImportProgress = onImportProgress;
    WaveAPI.onPhoneCopyProgress = (state) => {
        if (!state) return;
        const pct = state.total > 0 ? Math.round((state.current / state.total) * 100) : 0;
        const fill = document.getElementById('import-progress-fill');
        if (fill) fill.style.width = pct + '%';
        const count = document.getElementById('import-count');
        if (count) count.textContent = `Copiando ${state.current} / ${state.total} (${pct}%)`;
    };
    WaveAPI.onPhoneStateChanged = async (status) => {
        const wasConnected = phoneLinkState.connected;
        const wasActive = phoneLinkState.active;
        updatePhoneUI(status);
        if (wasConnected && !status.connected) {
            selectedSongIds.clear();
            currentPlaylist = null;
            await loadSongs();
            await loadPlaylists();
            renderRecentSlider();
        } else if (status.connected && status.active && wasActive) {
            await loadPlaylists();
            if (currentPlaylist) {
                const plEl = document.querySelector(`[data-playlist-id="${currentPlaylist.id}"]`);
                if (plEl) plEl.classList.add('active');
                allSongs = await WaveAPI.call('playlists.getSongs', { playlistId: currentPlaylist.id }) || [];
                applyFilter(); applySort(); renderSongs(); updateCount();
            } else {
                await loadSongs();
            }
            if (window._lastPlaybackState && window._lastPlaybackState.currentSong && window._lastPlaybackState.currentSong.id < 0) {
                const newState = await WaveAPI.call('playback.getState');
                if (newState) {
                    onPlaybackChanged(newState);
                }
            }
        }
    };
    bindEvents();
    initWindowEdgeResize();
    // Cargar y aplicar settings guardadas al iniciar
    let settings = loadSettings();
    applySettings(settings);
    bindSettingsAutoSave();
    // Primera vez: mostrar selector de idioma
    if (settings.firstRun) {
        const lang = await showFirstRunLanguagePicker();
        settings.language = lang;
        settings.firstRun = false;
        saveSettings(settings);
        applySettings(settings);
    }
    await loadSongs();
    await loadPlaylists();
    await initVolume();
    // Render sliders al arrancar
    renderRecentSlider();
    renderArtistsSlider();
    // Consultar estado inicial de playback para sincronizar el ícono play/pausa
    try {
        const state = await WaveAPI.call('playback.getState');
        if (state && state.currentSong) {
            // Hay canción reproduciéndose/pausada: sincronizar UI
            onPlaybackChanged(state);
        } else if (allSongs.length > 0) {
            // Primera vez o no hay nada cargado: poner la primera canción en pausa
            // para que el usuario vea info al abrir la app
            const first = allSongs[0];
            try {
                const songIds = allSongs.map(s => s.id);
                // SetQueue con autoPlay=false: carga la canción sin reproducir
                await WaveAPI.call('playback.playSong', { songId: first.id, songIds, autoPlay: false });
                const newState = await WaveAPI.call('playback.getState');
                if (newState) onPlaybackChanged(newState);
            } catch (e) { /* ignore */ }
        }
    } catch (e) { /* ignore */ }

    // Auto-scan de archivos nuevos 3 segundos después de cargar
    // (en background, no bloquea la UI)
    setTimeout(() => autoScanForNewFiles(), 3000);
});

function bindEvents() {
    document.getElementById('btn-add').onclick = onAddMusic;
    const phoneBtn = document.getElementById('btn-phone');
    if (phoneBtn) phoneBtn.onclick = openPhoneConnectModal;
    document.getElementById('btn-play').onclick = onPlayPause;
    document.getElementById('btn-next').onclick = onNext;
    document.getElementById('btn-prev').onclick = onPrev;
    document.getElementById('btn-shuffle').onclick = onShuffle;
    document.getElementById('btn-repeat').onclick = onRepeat;
    document.getElementById('btn-fav').onclick = onToggleCurrentFavorite;
    document.getElementById('btn-mini').onclick = onMiniPlayer;
    document.getElementById('btn-lyrics').onclick = onLyrics;
    const lyricsEl = document.getElementById('lyrics-content');
    if (lyricsEl) {
        lyricsEl.addEventListener('click', async (e) => {
            const lineEl = e.target.closest('.lyric-line[data-ts]');
            if (!lineEl) return;
            const ts = parseInt(lineEl.dataset.ts, 10);
            if (isNaN(ts)) return;
            await WaveAPI.call('playback.seek', { positionMs: ts });
            if (!window._lastPlaybackState || !window._lastPlaybackState.isPlaying) {
                await WaveAPI.call('playback.play');
            }
            updateLyricsHighlight(ts);
        });
    }
    document.getElementById('btn-eq').onclick = onEqualizer;
    document.getElementById('btn-settings').onclick = onSettings;
    document.getElementById('search').oninput = onSearch;
    document.getElementById('seek-bar').oninput = onSeek;
    document.getElementById('seek-bar').onchange = onSeekEnd;
    document.getElementById('volume-bar').oninput = onVolumeChange;
    document.getElementById('volume-bar').onmousedown = () => { isVolumeDragging = true; };
    document.getElementById('volume-bar').onmouseup = () => { isVolumeDragging = false; };
    document.getElementById('volume-bar').onchange = () => { isVolumeDragging = false; };

    // EQ buttons
    const eqToggle = document.getElementById('eq-toggle');
    const eqReset = document.getElementById('eq-reset');
    if (eqToggle) eqToggle.onclick = onEqToggle;
    if (eqReset) eqReset.onclick = onEqReset;

    const sortChip = document.getElementById('sort-chip');
    const sortMenu = document.getElementById('sort-menu');
    sortChip.onclick = (e) => { e.stopPropagation(); sortMenu.classList.toggle('hidden'); };
    document.addEventListener('click', () => sortMenu.classList.add('hidden'));
    document.querySelectorAll('.sort-option').forEach(el => {
        el.onclick = () => {
            currentSort = el.dataset.sort;
            // Obtener solo el texto del <span> interno (ignora el SVG)
            const span = el.querySelector('span');
            document.getElementById('sort-label').textContent = span ? span.textContent : el.textContent;
            sortMenu.classList.add('hidden');
            applySort();
            renderSongs();
        };
    });

    // Close context menu on click anywhere
    document.addEventListener('click', () => {
        document.getElementById('context-menu').classList.add('hidden');
        document.getElementById('playlist-context-menu').classList.add('hidden');
    });

    // Virtual scrolling: re-render canciones al hacer scroll
    const songsContainer = document.getElementById('songs-container');
    if (songsContainer) songsContainer.addEventListener('scroll', onSongsScroll);

    // Resize: recalcular layout del grid (número de columnas cambia con el ancho)
    let resizeTimer = null;
    window.addEventListener('resize', () => {
        if (resizeTimer) clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => { renderSongs(); }, 150);
    });

    // Esc limpia la selección
    // Barra espaciadora (cuando el foco no está en un input/select/textarea) → play/pausa
    // Atajos de teclado adicionales: Ctrl+F, Ctrl+A, flechas, Enter
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && selectedSongIds.size > 0) {
            clearSelection();
            return;
        }
        // Evitar pausar/play cuando el usuario está escribiendo en un campo
        const tag = document.activeElement?.tagName?.toLowerCase();
        const isTyping = tag === 'input' || tag === 'textarea' || tag === 'select'
            || document.activeElement?.isContentEditable;
        if (e.code === 'Space' && !isTyping && !e.repeat) {
            e.preventDefault();
            onPlayPause();
            return;
        }
        // Ctrl+F → enfocar buscador
        if ((e.ctrlKey || e.metaKey) && e.key === 'f') {
            e.preventDefault();
            document.getElementById('search').focus();
            document.getElementById('search').select();
            return;
        }
        // Ctrl+A → seleccionar todas las canciones visibles
        if ((e.ctrlKey || e.metaKey) && e.key === 'a' && !isTyping) {
            e.preventDefault();
            selectAllVisible();
            return;
        }
        // Flechas arriba/abajo → navegar canciones (cuando no se está escribiendo)
        if (!isTyping && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
            e.preventDefault();
            navigateSongs(e.key === 'ArrowDown' ? 1 : -1);
            return;
        }
        // Enter → reproducir canción seleccionada (si solo hay una)
        if (e.key === 'Enter' && !isTyping && selectedSongIds.size === 1) {
            e.preventDefault();
            const id = Array.from(selectedSongIds)[0];
            playSong(id);
            return;
        }
    });
}

// === Modal dialog ===
function showModal(title, bodyHtml, actions) {
    const overlay = document.getElementById('modal-overlay');
    const dialog = document.getElementById('modal-dialog');
    document.getElementById('modal-body').innerHTML = `
        <button class="modal-close" onclick="closeModal();">
            <svg viewBox="0 0 24 24" fill="currentColor"><path d="M6.4,19L5,17.6L10.6,12L5,6.4L6.4,5L12,10.6L17.6,5L19,6.4L13.4,12L19,17.6L17.6,19L12,13.4L6.4,19Z"/></svg>
        </button>
        <div class="modal-title">${title}</div>
        ${bodyHtml}
        <div class="modal-actions">${actions}</div>`;
    overlay.classList.remove('hidden');
}
function closeModal() { document.getElementById('modal-overlay').classList.add('hidden'); }
function closeModalIfOverlay(e) { if (e.target.id === 'modal-overlay') closeModal(); }

// Promise-based prompt
function modalPrompt(title, defaultValue = '') {
    return new Promise(resolve => {
        const id = 'modal-input-' + Date.now();
        showModal(title, `<input type="text" class="modal-input" id="${id}" value="${escapeHtml(defaultValue)}" onkeydown="if(event.key==='Enter'){window._modalResolve=this.value;closeModal();}" />`,
            `<button class="modal-btn modal-btn-cancel" onclick="window._modalResolve=null;closeModal();">Cancelar</button>
             <button class="modal-btn modal-btn-primary" onclick="window._modalResolve=document.getElementById('${id}').value;closeModal();">Aceptar</button>`);
        window._modalResolve = undefined;
        const check = setInterval(() => {
            if (document.getElementById('modal-overlay').classList.contains('hidden')) {
                clearInterval(check);
                resolve(window._modalResolve);
            }
        }, 50);
        setTimeout(() => { document.getElementById(id)?.focus(); document.getElementById(id)?.select(); }, 100);
    });
}

// Promise-based confirm
function modalConfirm(title, message) {
    return new Promise(resolve => {
        showModal(title, `<div class="modal-message">${escapeHtml(message)}</div>`,
            `<button class="modal-btn modal-btn-cancel" onclick="window._modalResolve=false;closeModal();">Cancelar</button>
             <button class="modal-btn modal-btn-primary" onclick="window._modalResolve=true;closeModal();">Aceptar</button>`);
        window._modalResolve = undefined;
        const check = setInterval(() => {
            if (document.getElementById('modal-overlay').classList.contains('hidden')) {
                clearInterval(check);
                resolve(window._modalResolve || false);
            }
        }, 50);
    });
}

// Promise-based alert
function modalAlert(title, message) {
    return new Promise(resolve => {
        showModal(title, `<div class="modal-message">${escapeHtml(message)}</div>`,
            `<button class="modal-btn modal-btn-primary" onclick="closeModal();">OK</button>`);
        const check = setInterval(() => {
            if (document.getElementById('modal-overlay').classList.contains('hidden')) {
                clearInterval(check);
                resolve();
            }
        }, 50);
    });
}

function modalConfirmCustom(title, message, btn1Text, btn2Text) {
    return new Promise(resolve => {
        const id = 'modal-confirm-' + Date.now();
        showModal(title, `<div class="modal-message">${escapeHtml(message)}</div>`,
            `<button class="modal-btn modal-btn-cancel" onclick="window._modalChoice='cancel';closeModal();">Cancelar</button>
             <button class="modal-btn modal-btn-cancel" onclick="window._modalChoice='minimize';closeModal();">${escapeHtml(btn1Text)}</button>
             <button class="modal-btn modal-btn-primary" onclick="window._modalChoice='exit';closeModal();">${escapeHtml(btn2Text)}</button>`);
        window._modalChoice = 'cancel';
        const check = setInterval(() => {
            if (document.getElementById('modal-overlay').classList.contains('hidden')) {
                clearInterval(check);
                resolve(window._modalChoice);
            }
        }, 50);
    });
}

// === Window controls ===
function minimizeWindow() { WaveAPI.call('window.minimize'); }
function maximizeWindow() { WaveAPI.call('window.maximize'); }
function getWindowResizeEdge(e) {
    const EDGE = 6;
    const w = window.innerWidth;
    const h = window.innerHeight;
    const left = e.clientX <= EDGE;
    const right = e.clientX >= w - EDGE;
    const top = e.clientY <= EDGE;
    const bottom = e.clientY >= h - EDGE;
    if (top && left) return 13;
    if (top && right) return 14;
    if (bottom && left) return 16;
    if (bottom && right) return 17;
    if (left) return 10;
    if (right) return 11;
    if (top) return 12;
    if (bottom) return 15;
    return 0;
}
function edgeToCursor(edge) {
    switch (edge) {
        case 13: case 17: return 'nwse-resize';
        case 14: case 16: return 'nesw-resize';
        case 10: case 11: return 'ew-resize';
        case 12: case 15: return 'ns-resize';
        default: return '';
    }
}
function initWindowEdgeResize() {
    let currentEdge = 0;
    let isMaximized = false;
    WaveAPI.call('window.isMaximized').then(m => { isMaximized = !!m; }).catch(() => {});
    window.addEventListener('resize', () => {
        WaveAPI.call('window.isMaximized').then(m => { isMaximized = !!m; }).catch(() => {});
    });
    document.addEventListener('mousemove', (e) => {
        if (isMaximized) { if (currentEdge) { currentEdge = 0; document.documentElement.style.cursor = ''; } return; }
        if (e.target && e.target.closest && e.target.closest('.titlebar-btn')) {
            if (currentEdge) { currentEdge = 0; document.documentElement.style.cursor = ''; }
            return;
        }
        const edge = getWindowResizeEdge(e);
        if (edge !== currentEdge) {
            currentEdge = edge;
            document.documentElement.style.cursor = edgeToCursor(edge);
        }
    }, true);
    document.addEventListener('mousedown', (e) => {
        if (e.button !== 0 || isMaximized) return;
        if (e.target && e.target.closest && e.target.closest('.titlebar-btn')) return;
        const edge = getWindowResizeEdge(e);
        if (!edge) return;
        e.preventDefault();
        e.stopPropagation();
        WaveAPI.call('window.startResize', { edge });
    }, true);
}
async function closeWindow() {
    const choice = await modalConfirmCustom(t('close_wave'), t('close_wave_msg'),
        t('minimize_to_tray'), t('exit'));
    if (choice === 'minimize') {
        WaveAPI.call('window.minimize');
    } else if (choice === 'exit') {
        WaveAPI.call('window.close');
    }
}
function dragWindow() { /* handled by -webkit-app-region: drag in CSS */ }

// === Playback ===
async function onNext() { await WaveAPI.call('playback.next'); }
async function onPrev() { await WaveAPI.call('playback.prev'); }
async function onShuffle() { await WaveAPI.call('playback.toggleShuffle'); }
async function onRepeat() { await WaveAPI.call('playback.toggleRepeat'); }

async function onVolumeChange(e) {
    lastVolumeChange = Date.now();
    const vol = parseInt(e.target.value) / 100;
    await WaveAPI.call('playback.setVolume', { volume: vol });
    updateVolumeIcon(parseInt(e.target.value));
    updateVolumeBarFill();
}

function updateVolumeIcon(volPercent) {
    const container = document.getElementById('vol-icon-container');
    const icon = document.getElementById('vol-icon');
    if (volPercent === 0) {
        icon.innerHTML = '<path d="M7,15V9h4l5-5V20l-5-5H7Zm2-2h2.85L14,15.15V8.85L11.85,11H9v2Zm2.5-1Z"/>';
        container.classList.add('muted');
    } else if (volPercent <= 50) {
        icon.innerHTML = '<path d="M5,15V9H9l5-5V20L9,15H5Zm11,1V7.95q1.13,0.53 1.81,1.63T18.5,12t-0.69,2.4Q17.13,15.48 16,16ZM12,8.85L9.85,11H7v2H9.85L12,15.15V8.85ZM9.5,12Z"/>';
        container.classList.remove('muted');
    } else {
        icon.innerHTML = '<path d="M14,20.73V18.68q2.25-0.65 3.63-2.5T19,11.98t-1.38-4.2Q16.25,5.93 14,5.27V3.22q3.1,0.7 5.05,3.14T21,11.98t-1.95,5.61T14,20.73ZM3,15V9H7l5-5V20L7,15H3Zm11,1V7.95Q15.18,8.5 15.84,9.6T16.5,12q0,1.27-0.66,2.36T14,16ZM10,8.85L7.85,11H5v2H7.85L10,15.15V8.85ZM7.5,12Z"/>';
        container.classList.remove('muted');
    }
}

let lastVolume = 100;
function toggleMute() {
    lastVolumeChange = Date.now();
    const bar = document.getElementById('volume-bar');
    if (parseInt(bar.value) > 0) {
        lastVolume = parseInt(bar.value);
        bar.value = 0;
    } else {
        bar.value = lastVolume;
    }
    onVolumeChange({ target: bar });
}

async function initVolume() {
    const state = await WaveAPI.call('playback.getState');
    if (state) {
        document.getElementById('volume-bar').value = Math.round((state.volume || 1) * 100);
        updateVolumeBarFill();
        updateVolumeIcon(Math.round((state.volume || 1) * 100));
    }
}

// === Side panel (lyrics / equalizer) ===
// Panel lateral derecho que se desliza desde la derecha.
// No oculta la lista de canciones; muestra la portada actual como fondo difuminado.
function openSidePanel(mode) {
    const panel = document.getElementById('side-panel');
    const lyricsContent = document.getElementById('lyrics-content');
    const eqContent = document.getElementById('eq-content');
    const settingsContent = document.getElementById('settings-content');

    // Forzar reflow para reiniciar la animación si ya está abierto en otro modo
    const wasClosed = panel.classList.contains('closed');
    if (!wasClosed && panel.dataset.mode === mode) {
        // Click en el mismo botón: cerrar
        closeSidePanel();
        return;
    }

    if (mode === 'lyrics') {
        lyricsContent.style.display = '';
        eqContent.style.display = 'none';
        settingsContent.style.display = 'none';
        if (document.getElementById('no-lyrics-canvas')) startLyricsVisualizer();
    } else if (mode === 'eq') {
        stopLyricsVisualizer();
        lyricsContent.style.display = 'none';
        eqContent.style.display = '';
        settingsContent.style.display = 'none';
        initEqualizerBands();
    } else if (mode === 'settings') {
        stopLyricsVisualizer();
        lyricsContent.style.display = 'none';
        eqContent.style.display = 'none';
        settingsContent.style.display = '';
    }
    panel.dataset.mode = mode;
    panel.classList.remove('closed');
    panel.classList.add('open');
    // Actualizar fondo con la portada actual (solo para lyrics)
    if (mode === 'lyrics') updateSidePanelBackground();
}

function closeSidePanel() {
    stopLyricsVisualizer();
    const panel = document.getElementById('side-panel');
    panel.classList.remove('open', 'expanded');
    panel.classList.add('closed');
    // Reset expand/collapse buttons
    document.getElementById('side-panel-expand')?.classList.remove('hidden');
    document.getElementById('side-panel-collapse')?.classList.add('hidden');
    delete panel.dataset.mode;
}

// Expandir/contraer el side-panel a pantalla completa
function toggleExpandPanel() {
    const panel = document.getElementById('side-panel');
    const expandBtn = document.getElementById('side-panel-expand');
    const collapseBtn = document.getElementById('side-panel-collapse');
    const isExpanded = panel.classList.contains('expanded');

    if (isExpanded) {
        // Contraer: volver al tamaño normal
        panel.classList.remove('expanded');
        expandBtn?.classList.remove('hidden');
        collapseBtn?.classList.add('hidden');
    } else {
        // Expandir: ocupar todo el ancho (encima de la lista de canciones,
        // pero NO del playerbar que queda visible abajo)
        panel.classList.add('expanded');
        expandBtn?.classList.add('hidden');
        collapseBtn?.classList.remove('hidden');
    }
}

function updateSidePanelBackground() {
    const bg = document.getElementById('side-panel-bg');
    if (!bg) return;
    // Leer la portada del player-cover actual
    const coverImg = document.querySelector('#player-cover img');
    if (coverImg && coverImg.src) {
        bg.style.backgroundImage = `url('${coverImg.src}')`;
    } else {
        bg.style.backgroundImage = 'none';
    }
}

// === Mini player toggle ===
function onMiniPlayer() {
    WaveAPI.call('window.toggleMiniPlayer');
}

// === Equalizer inline ===
function onEqualizer() {
    openSidePanel('eq');
}

let eqBands = [];
async function initEqualizerBands() {
    if (eqBands.length > 0) return;
    const freqs = [60, 230, 910, 3600, 14000];
    const labels = ['60Hz', '230Hz', '910Hz', '3.6kHz', '14kHz'];
    const container = document.getElementById('eq-bands');
    container.innerHTML = '';
    for (let i = 0; i < freqs.length; i++) {
        const div = document.createElement('div');
        div.className = 'eq-band';
        div.innerHTML = `
            <span class="eq-value" id="eq-val-${i}">0dB</span>
            <input type="range" class="eq-slider" min="0" max="1" step="0.01" value="0.5"
                oninput="onEqChange(${i}, this.value)" />
            <span class="eq-band-label">${labels[i]}</span>`;
        container.appendChild(div);
        eqBands.push(0.5);
    }
}

function onEqChange(idx, val) {
    eqBands[idx] = parseFloat(val);
    const gainDb = (val - 0.5) * 24;
    document.getElementById(`eq-val-${idx}`).textContent = `${gainDb >= 0 ? '+' : ''}${gainDb.toFixed(0)}dB`;
    WaveAPI.call('playback.setEqBand', { index: idx, gain: gainDb });
}

let eqEnabled = true;
function onEqToggle() {
    eqEnabled = !eqEnabled;
    const btn = document.getElementById('eq-toggle');
    btn.textContent = eqEnabled ? 'ON' : 'OFF';
    btn.style.opacity = eqEnabled ? '1' : '0.5';
    WaveAPI.call('playback.setEqEnabled', { enabled: eqEnabled });
}

function onEqReset() {
    for (let i = 0; i < eqBands.length; i++) {
        eqBands[i] = 0.5;
        const slider = document.querySelectorAll('.eq-slider')[i];
        if (slider) slider.value = 0.5;
        document.getElementById(`eq-val-${i}`).textContent = '0dB';
        WaveAPI.call('playback.setEqBand', { index: i, gain: 0 });
    }
}

// === Lyrics ===
async function onLyrics() {
    const panel = document.getElementById('side-panel');
    // Si ya está abierto en modo lyrics, cerrar
    if (panel.dataset.mode === 'lyrics' && !panel.classList.contains('closed')) {
        closeSidePanel();
        return;
    }
    openSidePanel('lyrics');
    // Cargar letra de la canción actual
    const state = await WaveAPI.call('playback.getState');
    if (state && state.currentSong) {
        await reloadLyrics(state.currentSong);
    } else {
        document.getElementById('lyrics-content').innerHTML =
            '<div class="empty-state"><div class="empty-icon">♪</div><p>No hay canción reproduciéndose</p></div>';
    }
}

function showSongsView() {
    // Cerrar side panel al cambiar de vista
    closeSidePanel();
}

// === Library ===
async function loadSongs() {
    allSongs = await WaveAPI.call('library.getSongs') || [];
    applyFilter(); applySort(); renderSongs(); updateCount();
    // Actualizar slider de artistas cuando cambia la biblioteca
    renderArtistsSlider();
}

async function loadPlaylists() {
    const playlists = await WaveAPI.call('playlists.getAll') || [];
    const container = document.getElementById('playlists-list');
    container.innerHTML = '';
    for (const pl of playlists) {
        const el = document.createElement('div');
        el.className = 'playlist-item';
        el.dataset.playlistId = pl.id;
        let iconHtml;
        if (pl.name === 'Favoritos') {
            iconHtml = '<div class="fav-heart"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M12,21.35l-1.45-1.32C5.4,15.36 2,12.28 2,8.5 2,5.42 4.42,3 7.5,3c1.74,0 3.41,0.81 4.5,2.09C13.09,3.81 14.76,3 16.5,3 19.58,3 22,5.42 22,8.5c0,3.78-3.4,6.86-8.55,11.54L12,21.35z"/></svg></div>';
        } else {
            const covers = await getPlaylistCovers(pl.id);
            iconHtml = covers.length > 0
                ? `<div class="playlist-cover-grid">${covers.map(c => `<div class="empty"><img src="${toImgSrc(c)}" onerror="this.remove()" /></div>`).join('')}</div>`
                : '<div class="playlist-cover-grid"><div class="empty"></div><div class="empty"></div><div class="empty"></div><div class="empty"></div></div>';
        }
        el.innerHTML = `${iconHtml}<span>${escapeHtml(pl.name)}</span>`;
        el.onclick = () => selectPlaylist(pl);
        el.oncontextmenu = (e) => { e.preventDefault(); e.stopPropagation(); showPlaylistContextMenu(e, pl); };
        container.appendChild(el);
    }
}

function showPlaylistContextMenu(e, pl) {
    if (pl && pl.id < 0) return;
    const menu = document.getElementById('playlist-context-menu');
    // Iconos SVG (path data del usuario)
    const iconImport = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M11.25,16.62h1.5V12.17l1.86,1.86l1.05-1.05L12,9.31L8.36,12.95l1.05,1.05l1.84-1.84v4.45ZM4.31,19.5q-0.76,0-1.28-0.52T2.5,17.69V6.31q0-0.76 0.52-1.28T4.31,4.5H9.8l2,2h7.89q0.76,0 1.28,0.52T21.5,8.31v9.38q0,0.76-0.52,1.28T19.69,19.5H4.31Zm0-1.5H19.69q0.13,0 0.22-0.09T20,17.69V8.31q0-0.13-0.09-0.22T19.69,8H11.18l-2-2H4.31Q4.17,6 4.09,6.09T4,6.31V17.69q0,0.13 0.09,0.22T4.31,18ZM4,18q0,0 0-0.09t0-0.22V6.31Q4,6.17 4,6.09T4,6V8Q4,8 4,8.09T4,8.31v9.38q0,0.13 0,0.22T4,18Z"/></svg>';
    const iconEdit = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M5.31,20.5q-0.76,0-1.28-0.52T3.5,18.69V5.31q0-0.76 0.52-1.28T5.31,3.5h8.66L12.46,5H5.31Q5.19,5 5.1,5.1T5,5.31V18.69q0,0.12 0.1,0.21T5.31,19H18.69q0.12,0 0.21-0.1T19,18.69V11.47l1.5-1.5v8.72q0,0.76-0.52,1.28T18.69,20.5H5.31ZM12,12ZM9.5,14.5V11.07l9.06-9.06q0.23-0.23 0.51-0.34t0.57-0.11T20.2,1.67T20.7,2l1.26,1.25q0.22,0.23 0.33,0.51T22.4,4.33T22.3,4.89T21.97,5.4l-9.09,9.1H9.5ZM20.92,4.34L19.66,3.06l1.26,1.28ZM11,13h1.25l6.23-6.23L17.86,6.14L17.19,5.5L11,11.69V13Zm6.86-6.86L17.19,5.5l0.67,0.64l0.62,0.62L17.86,6.14Z"/></svg>';
    const iconDelete = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M14.45,21.65L13.39,20.6l2.6-2.6l-2.6-2.6l1.05-1.05l2.6,2.6l2.6-2.6L20.7,15.4L18.1,18l2.6,2.6l-1.05,1.05l-2.6-2.6l-2.6,2.6ZM3.3,15.75v-1.5h7v1.5h-7Zm0-4v-1.5h11v1.5H3.3Zm0-4V6.25h11v1.5H3.3Z"/></svg>';
    const iconLock = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M18 8h-1V6c0-2.76-2.24-5-5-5S7 3.24 7 6v2H6c-1.1 0-2 .9-2 2v10c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V10c0-1.1-.9-2-2-2zm-6 9c-1.1 0-2-.9-2-2s.9-2 2-2 2 .9 2 2-.9 2-2 2zm3.1-9H8.9V6c0-1.71 1.39-3.1 3.1-3.1 1.71 0 3.1 1.39 3.1 3.1v2z"/></svg>';
    let items = '';
    if (pl.name !== 'Favoritos') {
        items += `<div class="ctx-item" onclick="addFolderToPlaylist(${pl.id})">${iconImport}<span>${t('import_folder_to_playlist')}</span></div>`;
        items += `<div class="ctx-separator"></div>`;
        items += `<div class="ctx-item" onclick="renamePlaylist(${pl.id}, '${escapeHtml(pl.name)}')">${iconEdit}<span>${t('edit_name')}</span></div>`;
        items += `<div class="ctx-separator"></div>`;
        items += `<div class="ctx-item danger" onclick="deletePlaylist(${pl.id})">${iconDelete}<span>${t('delete_playlist')}</span></div>`;
    } else {
        items += `<div class="ctx-item" style="opacity:0.5;cursor:default">${iconLock}<span>${t('cannot_delete_favorites')}</span></div>`;
    }
    menu.innerHTML = items;
    positionMenu(menu, e.clientX, e.clientY);
}

async function addFolderToPlaylist(playlistId) {
    hideContextMenu();
    const res = await WaveAPI.call('window.selectFolder', {});
    if (!res || res.cancelled || !res.path) return;
            showImportOverlay(t('importing_to_playlist'));
    let result;
    try {
        result = await WaveAPI.call('library.importFromFolderToPlaylist', {
            folderPath: res.path,
            playlistId
        });
    } finally {
        hideImportOverlay();
    }
    if (result && !result.cancelled) {
        await loadPlaylists();
        if (currentPlaylist && currentPlaylist.id === playlistId) {
            await selectPlaylist(currentPlaylist);
        }
        await modalAlert(t('import_complete'),
            tf('import_result_long', { added: result.added, duplicates: result.duplicates }));
    } else if (result && result.error) {
        await modalAlert(t('error'), result.error);
    }
}

async function renamePlaylist(id, oldName) {
    hideContextMenu();
    const newName = await modalPrompt(t('edit_name'), oldName);
    if (newName && newName.trim() && newName !== oldName) {
        await WaveAPI.call('playlists.rename', { playlistId: id, newName: newName.trim() });
        await loadPlaylists();
    }
}

async function deletePlaylist(id) {
    hideContextMenu();
    if (await modalConfirm(t('delete_playlist'), t('delete_playlist_confirm'))) {
        await WaveAPI.call('playlists.delete', { playlistId: id });
        selectAllSongs();
        await loadPlaylists();
    }
}

async function getPlaylistCovers(playlistId) {
    try {
        const songs = await WaveAPI.call('playlists.getSongs', { playlistId }) || [];
        const withCovers = songs.filter(s => s.artUri);
        // Shuffle and take 4
        const shuffled = withCovers.sort(() => Math.random() - 0.5).slice(0, 4);
        return shuffled.map(s => s.artUri);
    } catch { return []; }
}

function selectAllSongs() {
    document.querySelectorAll('.nav-item').forEach(el => el.classList.remove('active'));
    document.querySelector('[data-view="all"]').classList.add('active');
    document.querySelectorAll('.playlist-item').forEach(el => el.classList.remove('active'));
    currentPlaylist = null;
    // Limpiar el buscador para no filtrar las canciones de la nueva vista
    document.getElementById('search').value = '';
    showSongsView();
    loadSongs();
}

async function selectPlaylist(pl) {
    document.querySelectorAll('.nav-item').forEach(el => el.classList.remove('active'));
    document.querySelectorAll('.playlist-item').forEach(el => el.classList.remove('active'));
    const plEl = document.querySelector(`[data-playlist-id="${pl.id}"]`);
    if (plEl) plEl.classList.add('active');
    currentPlaylist = pl;
    // Limpiar el buscador para no filtrar las canciones de la playlist con el artista anterior
    document.getElementById('search').value = '';
    showSongsView();
    // Cargar canciones desde la DB cada vez
    const songs = await WaveAPI.call('playlists.getSongs', { playlistId: pl.id }) || [];
    allSongs = songs;
    applyFilter(); applySort(); renderSongs(); updateCount();
}

async function createPlaylist() {
    // Modal con nombre + botón de seleccionar carpeta
    const nameId = 'pl-name-' + Date.now();
    const folderId = 'pl-folder-' + Date.now();

    showModal(t('create_playlist'),
        `<div style="display:flex;gap:8px;align-items:center;margin-bottom:12px;">
            <input type="text" class="modal-input" id="${nameId}" placeholder="${t('new_playlist_name')}" style="flex:1;margin:0;" />
            <button class="modal-btn modal-btn-cancel" onclick="window._selectFolder=true;" style="white-space:nowrap;display:flex;align-items:center;gap:6px;padding:10px 12px;">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M4,20q-0.82,0-1.41-0.59T2,18V6Q2,5.18 2.59,4.59T4,4h6l2,2h8q0.83,0 1.41,0.59Q22,7.18 22,8H11.18l-2-2H4V18l2.4-8H23.5l-2.57,8.57q-0.2,0.65-0.74,1.04T19,20H4Z"/></svg>
                <span>${t('folder')}</span>
            </button>
        </div>
        <div id="${folderId}" style="color:var(--text-dim);font-size:13px;margin-bottom:16px;"></div>`,
        `<button class="modal-btn modal-btn-cancel" onclick="window._modalChoice='cancel';closeModal();">${t('cancel')}</button>
         <button class="modal-btn modal-btn-primary" onclick="window._modalChoice='create';closeModal();">${t('create_playlist')}</button>`);

    window._modalChoice = null;
    window._selectFolder = false;
    window._selectedFolder = null;

    const checkFolder = setInterval(() => {
        if (window._selectFolder) {
            window._selectFolder = false;
            WaveAPI.call('window.selectFolder', {}).then(res => {
                // res = { cancelled: false, path: "C:\\..." }
                if (res && !res.cancelled && res.path) {
                    const folderStr = res.path;
                    window._selectedFolder = folderStr;
                    const nameInput = document.getElementById(nameId);
                    if (nameInput && !nameInput.value) {
                        const folderName = folderStr.split('\\').pop().split('/').pop();
                        nameInput.value = folderName;
                    }
                    document.getElementById(folderId).innerHTML =
                        `📁 <span style="color:var(--accent);word-break:break-all">${escapeHtml(folderStr)}</span>`;
                } else {
                    document.getElementById(folderId).textContent = t('not_selected');
                }
            }).catch(err => {
                document.getElementById(folderId).textContent = t('error_prefix') + err;
            });
        }
    }, 100);

    const check = setInterval(async () => {
        if (document.getElementById('modal-overlay').classList.contains('hidden')) {
            clearInterval(check);
            clearInterval(checkFolder);
            if (window._modalChoice === 'create') {
                const name = document.getElementById(nameId)?.value || '';
                if (name.trim()) {
                    const created = await WaveAPI.call('playlists.create', { name: name.trim() });
                    let addedMsg = '';
                    if (window._selectedFolder) {
                        // Buscar la playlist recién creada y cargar la carpeta
                        const playlists = await WaveAPI.call('playlists.getAll') || [];
                        const target = playlists.find(p => p.name === name.trim());
                        if (target) {
                            const result = await WaveAPI.call('library.importFromFolderToPlaylist', {
                                folderPath: window._selectedFolder,
                                playlistId: target.id
                            });
                            if (result && !result.cancelled) {
                                addedMsg = tf('import_result_long', { added: result.added, duplicates: result.duplicates });
                            } else {
                                addedMsg = t('import_failed');
                            }
                        } else {
                            addedMsg = t('playlist_not_found');
                        }
                    } else {
                        addedMsg = t('playlist_empty_created');
                    }
                    await loadPlaylists();
                    await modalAlert(t('playlist_created'), tf('playlist_created_short', { name: name, msg: addedMsg }));
                    // Seleccionar automáticamente la playlist recién creada
                    const playlists = await WaveAPI.call('playlists.getAll') || [];
                    const created2 = playlists.find(p => p.name === name.trim());
                    if (created2) await selectPlaylist(created2);
                }
            }
        }
    }, 50);
}

// === Search & Sort ===
function onSearch() { applyFilter(); renderSongs(); updateCount(); }
function applyFilter() {
    const q = document.getElementById('search').value.trim().toLowerCase();
    if (!q) { filteredSongs = [...allSongs]; return; }
    filteredSongs = allSongs.filter(s =>
        (s.displayTitle || s.title || '').toLowerCase().includes(q) ||
        (s.displayArtist || s.artist || '').toLowerCase().includes(q) ||
        (s.displayAlbum || s.album || '').toLowerCase().includes(q) ||
        (s.fileName || '').toLowerCase().includes(q));
}
function applySort() {
    const sorts = {
        recentlyAdded: (a,b) => (b.dateAddedSec||0)-(a.dateAddedSec||0),
        recentlyPlayed: (a,b) => (b.lastPlayedAt||0)-(a.lastPlayedAt||0),
        title: (a,b) => (a.displayTitle||a.title||'').localeCompare(b.displayTitle||b.title||''),
        artist: (a,b) => (a.displayArtist||a.artist||'').localeCompare(b.displayArtist||b.artist||''),
        duration: (a,b) => (a.durationMs||0)-(b.durationMs||0)
    };
    filteredSongs.sort(sorts[currentSort] || sorts.recentlyAdded);
}

// === Render ===
// === Virtual scrolling ===
// Solo renderiza las canciones visibles + buffer para que la lista sea rápida
// incluso con miles de canciones.
const ROW_HEIGHT = 60; // altura aproximada de cada song-row en px (modo lista)
const BUFFER = 10; // canciones extra arriba y abajo del viewport (modo lista)

// Constantes para virtual scroll en modo grid (cuadrícula)
const GRID_MIN_COL = 160; // minmax(160px, 1fr) del CSS
const GRID_GAP = 12; // gap entre cards del CSS
// Altura aproximada de cada card de grid:
// 140px (cover) + 8+8 (padding vertical) + 6 (gap) + ~30 (2 líneas texto) = ~192px
const GRID_CARD_HEIGHT = 192;
const GRID_BUFFER_ROWS = 3; // filas extra arriba/abajo del viewport

let scrollContainer = null;

function renderSongs() {
    const list = document.getElementById('songs-list');
    const empty = document.getElementById('empty-state');
    if (filteredSongs.length === 0) { list.innerHTML = ''; empty.classList.remove('hidden'); updateSelectionBar(); return; }
    empty.classList.add('hidden');

    // En modo grid: virtual scroll por filas (cada fila tiene N columnas)
    if (viewMode === 'grid') {
        const container = document.getElementById('songs-container');
        const scrollTop = container ? container.scrollTop : 0;
        const viewportH = container ? container.clientHeight : window.innerHeight;
        // Ancho usable: clientWidth menos padding horizontal (10+10 = 20)
        const usableW = container ? Math.max(160, container.clientWidth - 20) : 800;
        // Número de columnas: repeat(auto-fill, minmax(160px, 1fr))
        // auto-fill pone tantas columnas como quepan en el ancho usable
        const cols = Math.max(1, Math.floor((usableW + GRID_GAP) / (GRID_MIN_COL + GRID_GAP)));
        const totalRows = Math.ceil(filteredSongs.length / cols);
        const rowStep = GRID_CARD_HEIGHT + GRID_GAP;
        const totalH = totalRows * rowStep;

        const startRow = Math.max(0, Math.floor(scrollTop / rowStep) - GRID_BUFFER_ROWS);
        const endRow = Math.min(totalRows, Math.ceil((scrollTop + viewportH) / rowStep) + GRID_BUFFER_ROWS);
        const startIdx = startRow * cols;
        const endIdx = Math.min(filteredSongs.length, endRow * cols);
        const offsetTop = startRow * rowStep;

        // El wrapper exterior fija la altura total para que el scrollbar sea correcto.
        // El wrapper interior tiene display:grid con position:absolute para que las
        // cards se dispongan en columnas dentro del offset calculado.
        list.innerHTML = `<div style="height:${totalH}px;position:relative;">
            <div style="position:absolute;top:${offsetTop}px;left:0;right:0;display:grid;grid-template-columns:repeat(auto-fill, minmax(160px, 1fr));gap:12px;">
            ${renderSongRange(startIdx, endIdx)}
            </div>
        </div>`;

        bindSongRowClicks(list);
        updateSelectionBar();
        if (window._playingSongId) {
            const row = list.querySelector(`[data-id="${window._playingSongId}"]`);
            if (row) row.classList.add('playing');
        }
        return;
    }

    // Modo lista: virtual scroll por canción (cada canción es una fila de ROW_HEIGHT)
    const container = document.getElementById('songs-container');
    const scrollTop = container ? container.scrollTop : 0;
    const viewportH = container ? container.clientHeight : window.innerHeight;
    const startIdx = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - BUFFER);
    const endIdx = Math.min(filteredSongs.length, Math.ceil((scrollTop + viewportH) / ROW_HEIGHT) + BUFFER);

    const totalH = filteredSongs.length * ROW_HEIGHT;
    const offsetTop = startIdx * ROW_HEIGHT;

    list.innerHTML = `<div style="height:${totalH}px;position:relative;">
        <div style="position:absolute;top:${offsetTop}px;left:0;right:0;">
        ${renderSongRange(startIdx, endIdx)}
        </div>
    </div>`;

    bindSongRowClicks(list);
    updateSelectionBar();
    if (window._playingSongId) {
        const row = list.querySelector(`[data-id="${window._playingSongId}"]`);
        if (row) row.classList.add('playing');
    }
}

function bindSongRowClicks(list) {
    list.querySelectorAll('.song-row').forEach(row => {
        row.onclick = (e) => {
            const id = parseInt(row.dataset.id);
            if (e.ctrlKey || e.metaKey) {
                toggleRowSelection(id, e);
            } else if (e.shiftKey && lastClickedId !== null) {
                selectRange(lastClickedId, id);
            } else {
                clearSelection();
                playSong(id);
                lastClickedId = id;
            }
        };
    });
}

function renderSongRange(startIdx, endIdx) {
    let html = '';
    for (let i = startIdx; i < endIdx; i++) {
        const s = filteredSongs[i];
        const title = s.displayTitle || s.title || s.fileName || 'Sin título';
        const artist = s.displayArtist || s.artist || 'Artista desconocido';
        const album = s.displayAlbum || s.album || '';
        const cover = s.artUri ? `<img src="${toImgSrc(s.artUri)}" onerror="onCoverImgError(this)" />` :
            `<div class="recent-placeholder"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M3.18,19.83Q2,18.65 2,17t1.18-2.83T6,13q0.58,0 1.06,0.14T8,13.55V5L20,3V15q0,1.65-1.18,2.82T16,19t-2.82-1.18T12,15t1.18-2.83T16,11q0.57,0 1.06,0.14T18,11.55V7.43L10,9v8q0,1.65-1.17,2.82T6,21T3.18,19.83Z"/></svg></div>`;
        const isSelected = selectedSongIds.has(s.id);
        const selClass = isSelected ? ' selected' : '';
        const checkIcon = isSelected
            ? '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>'
            : '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="4" y="4" width="16" height="16" rx="2"/></svg>';
        const favSvg = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12,21.35l-1.45-1.32C5.4,15.36 2,12.28 2,8.5 2,5.42 4.42,3 7.5,3c1.74,0 3.41,0.81 4.5,2.09C13.09,3.81 14.76,3 16.5,3 19.58,3 22,5.42 22,8.5c0,3.78-3.4,6.86-8.55,11.54L12,21.35z"/></svg>';
        const favClass = s.isFavorite ? 'fav-btn active' : 'fav-btn';
        const checkHtml = `<div class="song-check" onclick="event.stopPropagation(); toggleRowSelection(${s.id}, event)">${checkIcon}</div>`;
        const favHtml = `<button class="${favClass}" onclick="event.stopPropagation(); toggleFavorite(${s.id})">${favSvg}</button>`;
        html += `<div class="song-row${selClass}" data-id="${s.id}" oncontextmenu="showContextMenu(event, ${s.id})">
            ${checkHtml}
            <div class="song-cover">${cover}</div>
            <div class="song-info"><div class="song-title">${escapeHtml(title)}</div><div class="song-artist">${escapeHtml(artist)}</div></div>
            <div class="song-album">${escapeHtml(album)}</div>
            ${favHtml}
            <div class="song-duration">${formatDuration(s.durationMs)}</div>
        </div>`;
    }
    return html;
}

// Throttled scroll handler para virtual scrolling
let scrollTimer = null;
function onSongsScroll() {
    if (scrollTimer) return;
    scrollTimer = setTimeout(() => {
        scrollTimer = null;
        renderSongs();
    }, 50); // 50ms throttle = 20fps, suficiente para scroll suave
}

function toggleRowSelection(id, e) {
    if (id == null || id === 0) return;
    if (e && e.shiftKey && lastClickedId !== null && lastClickedId !== id) {
        selectRange(lastClickedId, id);
        lastClickedId = id;
        return;
    }
    if (selectedSongIds.has(id)) selectedSongIds.delete(id);
    else selectedSongIds.add(id);
    lastClickedId = id;
    renderSongs();
}

function selectRange(fromId, toId) {
    if (fromId == null || toId == null) return;
    const fromIdx = filteredSongs.findIndex(s => s.id === fromId);
    const toIdx = filteredSongs.findIndex(s => s.id === toId);
    if (fromIdx < 0 || toIdx < 0) return;
    const lo = Math.min(fromIdx, toIdx);
    const hi = Math.max(fromIdx, toIdx);
    const isRemoteRange = fromId < 0;
    for (let i = lo; i <= hi; i++) {
        const sid = filteredSongs[i].id;
        if (sid !== 0 && (isRemoteRange ? sid < 0 : sid > 0)) selectedSongIds.add(sid);
    }
    renderSongs();
}

function clearSelection() {
    selectedSongIds.clear();
    renderSongs();
}

function selectAll() {
    filteredSongs.forEach(s => { if (s.id !== 0) selectedSongIds.add(s.id); });
    renderSongs();
}

function updateSelectionBar() {
    const bar = document.getElementById('selection-bar');
    const count = document.getElementById('selection-count');
    if (!bar || !count) return;
    const n = selectedSongIds.size;
    if (n > 0) {
        bar.classList.remove('hidden');
        count.textContent = `${n} seleccionada${n > 1 ? 's' : ''}`;
        document.body.classList.add('has-selection');
        const isPhoneSel = phoneLinkState.active || Array.from(selectedSongIds).some(id => id < 0);
        const copyBtn = document.getElementById('sel-btn-copy-pc');
        const plBtn = document.getElementById('sel-btn-playlist');
        const delBtn = document.getElementById('sel-btn-delete');
        if (copyBtn) {
            copyBtn.classList.toggle('hidden', !isPhoneSel);
            copyBtn.textContent = n > 1 ? `Copiar ${n} a la computadora` : 'Copiar a la computadora';
        }
        if (plBtn) plBtn.classList.toggle('hidden', isPhoneSel);
        if (delBtn) delBtn.classList.toggle('hidden', isPhoneSel);
    } else {
        bar.classList.add('hidden');
        document.body.classList.remove('has-selection');
    }
}

async function addSelectionToPlaylist() {
    const ids = Array.from(selectedSongIds).filter(id => id > 0);
    if (ids.length === 0) return;
    const playlists = await WaveAPI.call('playlists.getAll') || [];
    const playableLists = playlists.filter(p => p.name !== 'Favoritos');

    let bodyHtml = '<div class="playlist-picker">';
    // Opción crear nueva playlist con las canciones seleccionadas
    bodyHtml += `<button class="modal-btn modal-btn-cancel playlist-picker-create" onclick="window._modalSelect='create';closeModal();">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" style="margin-right:8px;vertical-align:middle"><path d="M19,13H13V19H11V13H5V11H11V5H13V11H19V13Z"/></svg>
        Crear nueva playlist con ${ids.length} canción${ids.length>1?'es':''}
    </button>`;
    if (playableLists.length > 0) {
        playableLists.forEach((p, i) => {
            bodyHtml += `<button class="modal-btn modal-btn-cancel" onclick="window._modalSelect=${i};closeModal();">${escapeHtml(p.name)}</button>`;
        });
    } else {
        bodyHtml += `<div style="color:var(--text-faint);font-size:13px;padding:8px;text-align:center">${t('no_playlists_hint')}</div>`;
    }
    bodyHtml += '</div>';

    showModal(tf('add_n_songs_to_playlist', { n: ids.length, plural: ids.length>1?'es':'' }), bodyHtml,
        `<button class="modal-btn modal-btn-cancel" onclick="window._modalSelect=-1;closeModal();">${t('cancel')}</button>`);

    window._modalSelect = -1;
    const check = setInterval(async () => {
        if (document.getElementById('modal-overlay').classList.contains('hidden')) {
            clearInterval(check);
            const sel = window._modalSelect;
            if (sel === 'create') {
                // Crear nueva playlist + agregar canciones
                const name = await modalPrompt(t('new_playlist_name'), '');
                if (name && name.trim()) {
                    await WaveAPI.call('playlists.create', { name: name.trim(), songIds: ids });
                    await loadPlaylists();
                    clearSelection();
                    await modalAlert(t('playlist_created'), tf('playlist_created_with_songs', { name: name, n: ids.length }));
                }
            } else if (typeof sel === 'number' && sel >= 0 && sel < playableLists.length) {
                await WaveAPI.call('playlists.addSongs', { playlistId: playableLists[sel].id, songIds: ids });
                await loadPlaylists();
                clearSelection();
                await modalAlert(t('added'), tf('added_songs_to_playlist', { n: ids.length, name: playableLists[sel].name }));
            }
        }
    }, 50);
}

async function deleteSelection() {
    const ids = Array.from(selectedSongIds).filter(id => id > 0);
    if (ids.length === 0) return;
    if (currentPlaylist) {
        if (await modalConfirm(t('remove_from_playlist'), tf('remove_from_playlist_confirm_multi', { n: ids.length, name: currentPlaylist.name }))) {
            for (const id of ids) {
                await WaveAPI.call('playlists.removeSong', { playlistId: currentPlaylist.id, songId: id });
            }
            clearSelection();
            await selectPlaylist(currentPlaylist);
        }
    } else {
        if (await modalConfirm(t('delete_song'), tf('delete_songs_confirm_multi', { n: ids.length }))) {
            for (const id of ids) await WaveAPI.call('library.deleteSong', { songId: id });
            clearSelection();
            await loadSongs();
        }
    }
}

// Borrar canciones de la biblioteca Y mover los archivos a la papelera de reciclaje
async function deleteSelectionAndFile() {
    hideContextMenu();
    const ids = Array.from(selectedSongIds).filter(id => id > 0);
    if (ids.length === 0) return;
    const n = ids.length;
    if (await modalConfirm(t('delete_files_title'),
        tf('delete_files_confirm', { n: n, files: n>1?t('files_plural'):t('files_singular') }))) {
        for (const id of ids) {
            await WaveAPI.call('library.deleteSongAndFile', { songId: id });
        }
        clearSelection();
        await loadSongs();
        await loadPlaylists();
        // Si estábamos viendo una playlist, recargarla para reflejar los cambios
        if (currentPlaylist) await selectPlaylist(currentPlaylist);
    }
}

// Mover canciones seleccionadas a otra carpeta (archivo físico)
async function moveSelectionToFolder() {
    hideContextMenu();
    const ids = Array.from(selectedSongIds).filter(id => id > 0);
    if (ids.length === 0) return;
    // Seleccionar carpeta de destino
    const res = await WaveAPI.call('window.selectFolder', {});
    if (!res || res.cancelled || !res.path) return;

    let moved = 0, errors = 0;
    for (const id of ids) {
        const result = await WaveAPI.call('library.moveSong', { songId: id, destFolder: res.path });
        if (result && result.success) moved++;
        else errors++;
    }
    clearSelection();
    await loadSongs();
    if (errors === 0) {
        showToast(t('moved'), moved === 1
            ? tf('moved_songs_to_single', { path: res.path })
            : tf('moved_songs_to_multi', { n: moved, path: res.path }),
            '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12.2,14l-1.63,1.63l1.4,1.4L16,13L11.98,8.98l-1.4,1.4L12.2,12H8v2h4.2Z"/></svg>');
    } else {
        await modalAlert(t('move_to_folder_single'), moved === 1
            ? tf('move_songs_result_single', { errors: errors })
            : tf('move_songs_result_multi', { moved: moved, errors: errors }));
    }
}

function updateCount() {
    const t = allSongs.length, v = filteredSongs.length;
    document.getElementById('song-count').textContent = v === t ? `${t} canciones` : `${v} de ${t} canciones`;
}

// === Playback ===
// El contexto (IDs visibles actualmente) se envía para que shuffle/next/prev
// se mantengan DENTRO de la playlist/vista activa y NO mezclen con toda la biblioteca.
async function playSong(songId) {
    let songIds = filteredSongs.map(s => s.id);
    if (!songIds.includes(songId)) {
        songIds = allSongs.some(s => s.id === songId) ? allSongs.map(s => s.id) : null;
    }
    await WaveAPI.call('playback.playSong', songIds ? { songId, songIds } : { songId });
}

async function onPlayPause() {
    // Usar el estado REAL del playback (window._lastPlaybackState) en vez de dataset
    // porque dataset puede desincronizarse si llegan eventos en orden inesperado
    const state = window._lastPlaybackState;
    const isPlaying = state?.isPlaying ?? false;
    const playIcon = document.getElementById('play-icon');
    // Optimistic UI: cambiar el icono inmediatamente
    if (isPlaying) {
        playIcon.innerHTML = '<path d="M8 5v14l11-7z"/>';
        playIcon.dataset.playing = 'false';
        window._lastPlaybackState = { ...state, isPlaying: false };
    } else {
        playIcon.innerHTML = '<path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/>';
        playIcon.dataset.playing = 'true';
        window._lastPlaybackState = { ...state, isPlaying: true };
    }
    await WaveAPI.call('playback.togglePlayPause');
}

async function toggleFavorite(songId) {
    const song = allSongs.find(s => s.id === songId);
    if (!song) return;
    await WaveAPI.call('playlists.toggleFavorite', song);
    // Recargar la vista actual (no salirse de la playlist/favoritos)
    if (currentPlaylist) {
        await selectPlaylist(currentPlaylist);
    } else {
        await loadSongs();
    }
    // Actualizar el corazón del playerbar si es la canción actual
    const newState = await WaveAPI.call('playback.getState');
    if (newState) {
        window._lastPlaybackState = newState;
        const favBtn = document.getElementById('btn-fav');
        if (favBtn) favBtn.classList.toggle('active', !!newState.currentSong?.isFavorite);
    }
}

// Toggle favorito de la canción ACTUAL (botón corazón en la playerbar)
async function onToggleCurrentFavorite() {
    const state = window._lastPlaybackState;
    if (!state || !state.currentSong) {
        await modalAlert(t('no_song_playing'), t('no_song_playing_msg'));
        return;
    }
    // Toggle en C# (envía una copia del song, NO actualiza _playback.CurrentSong)
    await WaveAPI.call('playlists.toggleFavorite', state.currentSong);
    // Recargar la vista actual para actualizar el corazón en la fila y listas
    if (currentPlaylist) {
        await selectPlaylist(currentPlaylist);
    } else {
        await loadSongs();
    }
    // Refrescar el estado del playback desde C# para que currentSong.IsFavorite
    // se actualice correctamente (porque _playback.CurrentSong no se modificó
    // al deserializar el JSON en el bridge)
    const newState = await WaveAPI.call('playback.getState');
    if (newState) {
        window._lastPlaybackState = newState;
        // Actualizar el botón corazón con el valor REAL
        const favBtn = document.getElementById('btn-fav');
        if (favBtn) favBtn.classList.toggle('active', !!newState.currentSong?.isFavorite);
    }
}

// === Recent songs slider (últimas 30 reproducidas, persistente) ===
const RECENT_KEY = 'recent_songs_v1';
const RECENT_MAX = 30;

function loadRecentSongs() {
    try {
        const raw = localStorage.getItem(RECENT_KEY);
        if (!raw) return [];
        const arr = JSON.parse(raw);
        return Array.isArray(arr) ? arr : [];
    } catch { return []; }
}

function saveRecentSongs(arr) {
    try { localStorage.setItem(RECENT_KEY, JSON.stringify(arr.slice(0, RECENT_MAX))); } catch {}
}

async function pushRecentSong(song) {
    if (!song || !song.id || song.id < 0) return;
    let recents = loadRecentSongs();
    // Quitar si ya existe (para moverlo al frente)
    recents = recents.filter(r => r.id !== song.id);
    recents.unshift({ id: song.id, title: song.displayTitle || song.title, artist: song.displayArtist || song.artist, artUri: song.artUri });
    recents = recents.slice(0, RECENT_MAX);
    saveRecentSongs(recents);
    renderRecentSlider();
}

function renderRecentSlider() {
    const section = document.getElementById('recent-section');
    if (phoneLinkState.active) { if (section) section.style.display = 'none'; return; }
    const slider = document.getElementById('recent-slider');
    if (!slider) return;
    const recents = loadRecentSongs();
    if (recents.length === 0) {
        section.style.display = 'none';
        return;
    }
    section.style.display = '';
    const placeholderSvg = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M3.18,19.83Q2,18.65 2,17t1.18-2.83T6,13q0.58,0 1.06,0.14T8,13.55V5L20,3V15q0,1.65-1.18,2.82T16,19t-2.82-1.18T12,15t1.18-2.83T16,11q0.57,0 1.06,0.14T18,11.55V7.43L10,9v8q0,1.65-1.17,2.82T6,21T3.18,19.83Z"/></svg>';
    slider.innerHTML = recents.map(r => {
        const cover = r.artUri
            ? `<img src="${toImgSrc(r.artUri)}" onerror="onCoverImgError(this)" />`
            : `<div class="recent-placeholder">${placeholderSvg}</div>`;
        const tooltip = `${r.title || 'Sin título'} — ${r.artist || 'Artista desconocido'}`;
        return `<div class="recent-card" data-id="${r.id}" title="${escapeHtml(tooltip)}">${cover}</div>`;
    }).join('');
    // Click en card → reproducir
    slider.querySelectorAll('.recent-card').forEach(card => {
        card.onclick = () => {
            const id = parseInt(card.dataset.id);
            if (id) playSong(id);
        };
    });
    // Resaltar la que está sonando
    const state = window._lastPlaybackState;
    if (state && state.currentSong) updateRecentPlaying(state.currentSong.id);
}

function updateRecentPlaying(songId) {
    document.querySelectorAll('.recent-card').forEach(c => {
        c.classList.toggle('playing', parseInt(c.dataset.id) === songId);
    });
}

// === Artists slider ===
// Agrupa canciones por artista, toma una portada por artista (la primera con cover),
// y muestra el total de canciones del artista.
function renderArtistsSlider() {
    const section = document.getElementById('artists-section');
    const slider = document.getElementById('artists-slider');
    if (!slider) return;
    if (allSongs.length === 0) {
        section.style.display = 'none';
        return;
    }

    // Agrupar por artista (case-insensitive, sin empty)
    const groups = {};
    for (const s of allSongs) {
        const name = (s.displayArtist || s.artist || '').trim();
        if (!name) continue;
        const key = name.toLowerCase();
        if (!groups[key]) {
            groups[key] = { name, songs: [], coverUri: null };
        }
        groups[key].songs.push(s);
        if (!groups[key].coverUri && s.artUri) groups[key].coverUri = s.artUri;
    }

    const artists = Object.values(groups).sort((a, b) => b.songs.length - a.songs.length);
    if (artists.length === 0) {
        section.style.display = 'none';
        return;
    }
    section.style.display = '';

    const placeholderSvg = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M3.18,19.83Q2,18.65 2,17t1.18-2.83T6,13q0.58,0 1.06,0.14T8,13.55V5L20,3V15q0,1.65-1.18,2.82T16,19t-2.82-1.18T12,15t1.18-2.83T16,11q0.57,0 1.06,0.14T18,11.55V7.43L10,9v8q0,1.65-1.17,2.82T6,21T3.18,19.83Z"/></svg>';

    slider.innerHTML = artists.map(a => {
        const cover = a.coverUri
            ? `<img src="${toImgSrc(a.coverUri)}" onerror="onCoverImgError(this)" />`
            : `<div class="recent-placeholder">${placeholderSvg}</div>`;
        return `<div class="artist-card" data-artist="${escapeHtml(a.name)}" title="${escapeHtml(a.name)} — ${a.songs.length} canciones">
            <div class="artist-cover">${cover}<span class="count-badge">${a.songs.length}</span></div>
            <div class="artist-name">${escapeHtml(a.name)}</div>
        </div>`;
    }).join('');

    // Click en card → filtrar la biblioteca por ese artista (usando el search)
    slider.querySelectorAll('.artist-card').forEach(card => {
        card.onclick = () => {
            const artistName = card.dataset.artist;
            if (!artistName) return;
            const search = document.getElementById('search');
            search.value = artistName;
            onSearch();
        };
    });
}

function onPlaybackChanged(state) {
    window._lastPlaybackState = state;
    if (!state) return;
    const playIcon = document.getElementById('play-icon');

    // Si la canción cambió, registrar el ID pero NO hacer debounce.
    // El problema anterior era un timer de 500ms que causaba que el primer
    // click de play/pausa se "perdiera" después de cambiar de canción.
    // Ahora simplemente actualizamos el icono según isPlaying directamente.
    // Si durante la transición llega isPlaying=false momentáneamente,
    // el siguiente evento de isPlaying=true lo corregirá.
    if (state.currentSong) {
        window._lastSongId = state.currentSong.id;
    }

    // Limpiar cualquier timer pendiente
    if (window._pendingPauseTimer) { clearTimeout(window._pendingPauseTimer); window._pendingPauseTimer = null; }

    if (state.isPlaying) {
        playIcon.innerHTML = '<path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/>';
        playIcon.dataset.playing = 'true';
    } else {
        playIcon.innerHTML = '<path d="M8 5v14l11-7z"/>';
        playIcon.dataset.playing = 'false';
    }

    updatePlayerSongInfo(state);
    updateSeekBar(state);
    updateShuffleRepeat(state);
    updateVolumeDisplay(state);
    handleLyricsAndRecents(state);
    if (currentLyrics && currentLyrics.isSynced) updateLyricsHighlight(state.positionMs);
    // Verificar A-B repeat
    checkAbRepeat(state);
}

// Helpers extraídos de onPlaybackChanged para evitar duplicación
function updatePlayerSongInfo(state) {
    if (!state.currentSong) return;
    const title = state.currentSong.displayTitle || state.currentSong.title || 'Sin título';
    const artist = state.currentSong.displayArtist || state.currentSong.artist || '—';
    const titleEl = document.getElementById('player-title');
    const artistEl = document.getElementById('player-artist');
    titleEl.textContent = title;
    artistEl.textContent = artist;
    // Marquee con JS: solo activa si el texto no cabe en el contenedor
    setupMarquee(titleEl, title);
    setupMarquee(artistEl, artist);
    const cover = document.getElementById('player-cover');
    if (state.currentSong.artUri)
        cover.innerHTML = `<img src="${toImgSrc(state.currentSong.artUri)}" onerror="onPlayerCoverError(this)" />`;
    else cover.innerHTML = `<div class="placeholder-icon"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" height="24px" width="24px" fill="currentColor"><path d="M3.18,19.83Q2,18.65 2,17t1.18-2.83T6,13q0.58,0 1.06,0.14T8,13.55V5L20,3V15q0,1.65-1.18,2.82T16,19t-2.82-1.18T12,15t1.18-2.83T16,11q0.57,0 1.06,0.14T18,11.55V7.43L10,9v8q0,1.65-1.17,2.82T6,21T3.18,19.83Z"/></svg></div>`;
    const srcBadge = document.getElementById('player-source-badge');
    if (srcBadge) {
        const isPhone = state.currentSong.id < 0;
        srcBadge.classList.remove('hidden');
        srcBadge.title = isPhone ? 'Canción del celular' : 'Canción de la PC';
        srcBadge.innerHTML = isPhone
            ? '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M16,1H8C6.34,1,5,2.34,5,4v16c0,1.66,1.34,3,3,3h8c1.66,0,3-1.34,3-3V4C19,2.34,17.66,1,16,1z M14,21h-4v-1h4V21z M17.25,18H6.75V4h10.5V18z"/></svg>'
            : '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M20,18c1.1,0,1.99-0.9,1.99-2L22,6c0-1.1-0.9-2-2-2H4C2.9,4,2,4.9,2,6v10c0,1.1,0.9,2,2,2H0v2h24v-2H20z M4,6h16v10H4V6z"/></svg>';
    }

    // Solo actualizar .playing si la canción cambió (no en cada tick de posición)
    // Esto evita que el virtual scroll pierda la decoración
    const songId = state.currentSong.id;
    if (window._playingSongId !== songId) {
        document.querySelectorAll('.song-row').forEach(el => el.classList.remove('playing'));
        window._playingSongId = songId;
    }
    // Re-aplicar .playing a la fila visible si existe
    const row = document.querySelector(`.song-row[data-id="${songId}"]`);
    if (row) row.classList.add('playing');
    updateRecentPlaying(state.currentSong.id);
    // Actualizar estado del botón corazón en la playerbar
    const favBtn = document.getElementById('btn-fav');
    if (favBtn) favBtn.classList.toggle('active', !!state.currentSong.isFavorite);
}

// Configura el efecto marquee en un elemento si el texto no cabe en su contenedor padre.
// Mide scrollWidth vs clientWidth del padre y setea un CSS variable --marquee-distance
// que usa la animación para desplazar lo justo.
function setupMarquee(el, text) {
    if (!el || !el.parentElement) return;
    // Quitar marquee primero para medir
    el.classList.remove('marquee');
    el.style.transform = '';
    // Forzar reflow para medir bien
    void el.offsetWidth;
    const parent = el.parentElement;
    const textWidth = el.scrollWidth;
    const containerWidth = parent.clientWidth;
    if (textWidth > containerWidth + 2) {
        // El texto no cabe: activar marquee con distancia dinámica
        const distance = textWidth - containerWidth + 30; // +30px de margen
        el.style.setProperty('--marquee-distance', `-${distance}px`);
        el.classList.add('marquee');
    }
}

function updateSeekBar(state) {
    const seek = document.getElementById('seek-bar');
    const dur = state.durationMs || 100, pos = state.positionMs || 0;
    if (!isSeeking) {
        seek.max = dur; seek.value = pos;
    }
    document.getElementById('time-current').textContent = formatDuration(state.positionMs);
    document.getElementById('time-total').textContent = formatDuration(state.durationMs);
    updateSeekBarFill();
}

// Relleno visual del seek-bar con gradient verde-oscuro
function updateSeekBarFill() {
    const seek = document.getElementById('seek-bar');
    if (!seek) return;
    const max = parseFloat(seek.max) || 100;
    const val = parseFloat(seek.value) || 0;
    const pct = Math.max(0, Math.min(100, (val / max) * 100));
    seek.style.backgroundImage = `linear-gradient(to right, var(--accent) 0%, var(--accent) ${pct}%, var(--border) ${pct}%, var(--border) 100%)`;
}

// Relleno visual del volume-bar con gradient verde-oscuro
function updateVolumeBarFill() {
    const bar = document.getElementById('volume-bar');
    if (!bar) return;
    const max = parseFloat(bar.max) || 100;
    const val = parseFloat(bar.value) || 0;
    const pct = Math.max(0, Math.min(100, (val / max) * 100));
    bar.style.backgroundImage = `linear-gradient(to right, var(--accent) 0%, var(--accent) ${pct}%, var(--border) ${pct}%, var(--border) 100%)`;
}

function updateShuffleRepeat(state) {
    document.getElementById('btn-shuffle').classList.toggle('active', state.isShuffle);
    document.getElementById('btn-repeat').classList.toggle('active', state.repeatOne);
}

function updateVolumeDisplay(state) {
    const now = Date.now();
    if (!isVolumeDragging && (now - lastVolumeChange > 3000)) {
        document.getElementById('volume-bar').value = Math.round((state.volume || 1) * 100);
        updateVolumeIcon(Math.round((state.volume || 1) * 100));
    }
    updateVolumeBarFill();
}

function handleLyricsAndRecents(state) {
    if (!state.currentSong) return;
    const songId = state.currentSong.id;
    const sidePanel = document.getElementById('side-panel');
    if (sidePanel && sidePanel.dataset.mode === 'lyrics' && songId !== currentLyricsSongId) {
        currentLyricsSongId = songId;
        updateSidePanelBackground();
        setTimeout(() => reloadLyrics(state.currentSong), 0);
    }
    if (songId !== window._lastRecentPushedId) {
        window._lastRecentPushedId = songId;
        pushRecentSong(state.currentSong);
    }
}

const noLyricsVis = {
    rafId: 0,
    ro: null,
    active: false,
    smoothed: new Float32Array(48),
    target: new Float32Array(48),
    lastPacketAt: 0,
    phase: 0
};

function stopLyricsVisualizer() {
    if (noLyricsVis.rafId) {
        cancelAnimationFrame(noLyricsVis.rafId);
        noLyricsVis.rafId = 0;
    }
    if (noLyricsVis.ro) {
        noLyricsVis.ro.disconnect();
        noLyricsVis.ro = null;
    }
    if (noLyricsVis.active) {
        noLyricsVis.active = false;
        WaveAPI.call('visualizer.setActive', { active: false }).catch(() => {});
    }
}

function startLyricsVisualizer() {
    stopLyricsVisualizer();
    const wrap = document.getElementById('no-lyrics-visualizer');
    const canvas = document.getElementById('no-lyrics-canvas');
    if (!wrap || !canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const resize = () => {
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const w = Math.max(100, wrap.clientWidth);
        const h = Math.max(100, wrap.clientHeight);
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();
    if (typeof ResizeObserver !== 'undefined') {
        noLyricsVis.ro = new ResizeObserver(resize);
        noLyricsVis.ro.observe(wrap);
    }

    noLyricsVis.active = true;
    WaveAPI.call('visualizer.setActive', { active: true }).catch(() => {});

    let prevNow = performance.now();
    const SAMPLES = 128;
    const BARS = 72;
    const RINGS = 7;

    const frame = (now) => {
        if (!noLyricsVis.active || !document.body.contains(canvas)) {
            noLyricsVis.rafId = 0;
            return;
        }
        const dt = Math.min(0.05, Math.max(0.001, (now - prevNow) / 1000));
        prevNow = now;
        const t = now * 0.001;

        const isPlaying = !!(window._lastPlaybackState && window._lastPlaybackState.isPlaying);
        const hasRecentAudio = isPlaying && (now - noLyricsVis.lastPacketAt < 220);
        noLyricsVis.phase += dt * (isPlaying ? 1.8 : 0.45);

        let energy = 0;
        for (let i = 0; i < 48; i++) {
            let desired;
            if (hasRecentAudio) {
                desired = noLyricsVis.target[i];
            } else if (isPlaying) {
                const waveA = 0.5 + 0.5 * Math.sin(t * 3.1 + i * 0.34);
                const waveB = 0.5 + 0.5 * Math.cos(t * 5.2 - i * 0.21);
                const pulse = 0.5 + 0.5 * Math.sin(t * 2.2);
                desired = 0.16 + 0.34 * waveA * waveB + 0.18 * pulse * Math.exp(-i * 0.06);
            } else {
                desired = 0.06 + 0.04 * Math.sin(t * 1.4 + i * 0.25);
            }
            const rate = desired > noLyricsVis.smoothed[i] ? 0.32 : 0.14;
            noLyricsVis.smoothed[i] += (desired - noLyricsVis.smoothed[i]) * rate;
            energy += noLyricsVis.smoothed[i];
        }
        energy /= 48;

        const w = wrap.clientWidth;
        const h = wrap.clientHeight;
        ctx.clearRect(0, 0, w, h);

        const cx = w * 0.5;
        const cy = h * 0.5;
        const size = Math.min(w, h);
        const baseR = Math.max(66, size * 0.255);
        const isLight = document.documentElement.getAttribute('data-theme') === 'light';
        const baseHue = (t * 28) % 360;

        // Resplandor suave de fondo
        const glowR = baseR * (1.75 + energy * 0.55);
        const glow = ctx.createRadialGradient(cx, cy, baseR * 0.45, cx, cy, glowR);
        glow.addColorStop(0, `hsla(${baseHue}, 85%, ${isLight ? 52 : 60}%, ${(0.05 + energy * 0.14).toFixed(3)})`);
        glow.addColorStop(0.55, `hsla(${(baseHue + 70) % 360}, 88%, ${isLight ? 48 : 56}%, ${(0.04 + energy * 0.09).toFixed(3)})`);
        glow.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = glow;
        ctx.beginPath();
        ctx.arc(cx, cy, glowR, 0, Math.PI * 2);
        ctx.fill();

        // Barras radiales de espectro alrededor del círculo
        ctx.save();
        ctx.lineCap = 'round';
        ctx.lineWidth = Math.max(1.6, size * 0.0065);
        for (let b = 0; b < BARS; b++) {
            const frac = b / BARS;
            const angle = frac * Math.PI * 2 - Math.PI * 0.5;
            const sym = frac <= 0.5 ? frac * 2 : (1 - frac) * 2;
            const bandIdx = Math.min(47, Math.floor(sym * 44));
            const amp = noLyricsVis.smoothed[bandIdx];
            const innerR = baseR * 0.94;
            const barLen = Math.max(4, size * (0.018 + amp * 0.115));
            const outerR = innerR + barLen;
            const hue = (baseHue + frac * 240 + amp * 40) % 360;
            ctx.strokeStyle = `hsla(${hue}, 92%, ${isLight ? 46 : 64}%, ${(0.28 + amp * 0.62).toFixed(3)})`;
            ctx.beginPath();
            ctx.moveTo(cx + Math.cos(angle) * innerR, cy + Math.sin(angle) * innerR);
            ctx.lineTo(cx + Math.cos(angle) * outerR, cy + Math.sin(angle) * outerR);
            ctx.stroke();
        }
        ctx.restore();

        // Capas de ondas circulares armónicas que cambian de color
        ctx.save();
        ctx.globalCompositeOperation = isLight ? 'source-over' : 'lighter';
        for (let r = 0; r < RINGS; r++) {
            const rf = r / (RINGS - 1);
            const ringHueA = (baseHue + r * 36) % 360;
            const ringHueB = (ringHueA + 135) % 360;
            const grad = ctx.createLinearGradient(
                cx - baseR * 1.4, cy - baseR * 1.4,
                cx + baseR * 1.4, cy + baseR * 1.4
            );
            const light = isLight ? 45 : 62;
            const alpha = (isLight ? 0.34 : 0.42) + (1 - Math.abs(rf - 0.5) * 1.4) * 0.28;
            grad.addColorStop(0, `hsla(${ringHueA}, 95%, ${light}%, ${alpha.toFixed(3)})`);
            grad.addColorStop(0.5, `hsla(${(ringHueA + 68) % 360}, 95%, ${light}%, ${(alpha * 0.95).toFixed(3)})`);
            grad.addColorStop(1, `hsla(${ringHueB}, 95%, ${light}%, ${alpha.toFixed(3)})`);

            const dir = r % 2 === 0 ? 1 : -1;
            const spin = noLyricsVis.phase * (0.45 + r * 0.11) * dir;
            const lobesA = 3 + (r % 4);
            const lobesB = 5 + ((r + 2) % 4);
            const ringBase = baseR * (0.98 + (rf - 0.5) * 0.18);
            const waveScale = size * (0.042 + energy * 0.085);

            const pts = new Array(SAMPLES);
            for (let i = 0; i < SAMPLES; i++) {
                const frac = i / SAMPLES;
                const angle = frac * Math.PI * 2;
                const sym = frac <= 0.5 ? frac * 2 : (1 - frac) * 2;
                const bIdx = Math.min(47, Math.floor((sym * 36 + r * 3) % 48));
                const spec = noLyricsVis.smoothed[bIdx];
                const h1 = Math.sin(angle * lobesA + spin + r * 0.7);
                const h2 = Math.cos(angle * lobesB - spin * 1.35 + r * 1.1);
                const disp = (h1 * 0.62 + h2 * 0.38) * waveScale * (0.45 + spec * 1.15);
                const rad = ringBase + spec * size * 0.032 + disp;
                pts[i] = [cx + Math.cos(angle) * rad, cy + Math.sin(angle) * rad];
            }

            ctx.beginPath();
            const firstMidX = (pts[SAMPLES - 1][0] + pts[0][0]) * 0.5;
            const firstMidY = (pts[SAMPLES - 1][1] + pts[0][1]) * 0.5;
            ctx.moveTo(firstMidX, firstMidY);
            for (let i = 0; i < SAMPLES; i++) {
                const next = pts[(i + 1) % SAMPLES];
                const midX = (pts[i][0] + next[0]) * 0.5;
                const midY = (pts[i][1] + next[1]) * 0.5;
                ctx.quadraticCurveTo(pts[i][0], pts[i][1], midX, midY);
            }
            ctx.closePath();
            ctx.strokeStyle = grad;
            ctx.lineWidth = 1.6 + (r === 3 ? 0.9 : 0);
            ctx.stroke();
        }
        ctx.restore();

        noLyricsVis.rafId = requestAnimationFrame(frame);
    };

    noLyricsVis.rafId = requestAnimationFrame(frame);
}

async function reloadLyrics(song) {
    try {
        stopLyricsVisualizer();
        const lyrics = await WaveAPI.call('lyrics.get', song);
        currentLyrics = lyrics;
        const content = document.getElementById('lyrics-content');
        if (lyrics && lyrics.isSynced && lyrics.lines && lyrics.lines.length > 0) {
            content.innerHTML = lyrics.lines.map((l, i) =>
                `<div class="lyric-line" data-idx="${i}" data-ts="${l.timestampMs}">${escapeHtml(l.text)}</div>`
            ).join('');
        } else if (lyrics && lyrics.plainLyrics) {
            content.innerHTML = lyrics.plainLyrics.split('\n').map(l =>
                `<div class="lyric-line">${escapeHtml(l)}</div>`).join('');
        } else {
            content.innerHTML =
                '<div class="no-lyrics-visualizer" id="no-lyrics-visualizer">' +
                '<canvas id="no-lyrics-canvas"></canvas>' +
                '<div class="no-lyrics-center">' +
                '<div class="no-lyrics-note">♪</div>' +
                '<p>Letra no disponible</p>' +
                '</div></div>';
            const panel = document.getElementById('side-panel');
            if (panel && panel.dataset.mode === 'lyrics' && !panel.classList.contains('closed')) {
                startLyricsVisualizer();
            }
        }
        currentLyricIndex = -1;
    } catch (e) { /* ignore lyrics errors */ }
}

function updateLyricsHighlight(positionMs) {
    if (!currentLyrics || !currentLyrics.lines) return;
    let newIdx = -1;
    for (let i = currentLyrics.lines.length - 1; i >= 0; i--) {
        if (currentLyrics.lines[i].timestampMs <= positionMs) { newIdx = i; break; }
    }
    if (newIdx !== currentLyricIndex && newIdx >= 0) {
        currentLyricIndex = newIdx;
        document.querySelectorAll('.lyric-line').forEach((el, i) => {
            el.classList.toggle('active', i === newIdx);
            if (i === newIdx) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        });
    }
}

function onSeek(e) {
    isSeeking = true;
    document.getElementById('time-current').textContent = formatDuration(parseInt(e.target.value));
    updateSeekBarFill();
}
function onSeekEnd(e) {
    WaveAPI.call('playback.seek', { positionMs: parseInt(e.target.value) });
    isSeeking = false;
}

// === Context menu ===
function showContextMenu(e, songId) {
    e.preventDefault();
    e.stopPropagation();
    const menu = document.getElementById('context-menu');
    const song = allSongs.find(s => s.id === songId);
    if (!song) return;
    if ((phoneLinkState.connected && phoneLinkState.active) || song.id < 0) {
        const iconPlay = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';
        const iconCopy = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/></svg>';
        const iconFav = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12,21.35l-1.45-1.32C5.4,15.36 2,12.28 2,8.5 2,5.42 4.42,3 7.5,3c1.74,0 3.41,0.81 4.5,2.09C13.09,3.81 14.76,3 16.5,3 19.58,3 22,5.42 22,8.5c0,3.78-3.4,6.86-8.55,11.54L12,21.35z"/></svg>';
        const iconClear = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M6.4,19L5,17.6L10.6,12L5,6.4L6.4,5L12,10.6L17.6,5L19,6.4L13.4,12L19,17.6L17.6,19L12,13.4L6.4,19Z"/></svg>';
        if (!selectedSongIds.has(songId)) {
            selectedSongIds.clear();
            selectedSongIds.add(songId);
            lastClickedId = songId;
            renderSongs();
        }
        const nSel = selectedSongIds.size > 0 ? selectedSongIds.size : 1;
        const copyLabel = nSel > 1 ? `Copiar ${nSel} canciones a la computadora...` : 'Copiar a la computadora...';
        let items = '';
        if (nSel === 1) {
            const iconEditPhone = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M4.5,14V12.5h7V14h-7Zm0-4V8.5h11V10H4.5Zm0-4V4.5h11V6H4.5Zm8.62,13.5V16.86l5.43-5.4q0.19-0.19 0.4-0.26t0.43-0.08q0.24,0 0.46,0.09t0.4,0.27l0.93,0.93q0.16,0.19 0.25,0.4t0.09,0.43t-0.08,0.44T21.16,14.1l-5.4,5.4H13.12Zm7.19-6.26l-0.92-0.93l0.92,0.93Zm-6,5.07h0.95l3.25-3.26l-0.46-0.47L17.58,14.1l-3.27,3.26v0.95Zm3.74-3.74L17.58,14.1l0.92,0.94l-0.46-0.47Z"/></svg>';
            items += `<div class="ctx-item" onclick="hideContextMenu();playSong(${songId})">${iconPlay}<span>Reproducir</span></div>`;
            items += `<div class="ctx-item" onclick="hideContextMenu();toggleFavorite(${songId})">${iconFav}<span>${song.isFavorite ? t('remove_from_favorites') : t('add_to_favorites')}</span></div>`;
            items += `<div class="ctx-item" onclick="hideContextMenu();editSong(${songId})">${iconEditPhone}<span>${t('edit_info')}</span></div>`;
            items += `<div class="ctx-separator"></div>`;
        }
        items += `<div class="ctx-item" onclick="hideContextMenu();copyPhoneSongsToPc(${songId})">${iconCopy}<span>${copyLabel}</span></div>`;
        if (nSel > 1) {
            items += `<div class="ctx-separator"></div>`;
            items += `<div class="ctx-item" onclick="hideContextMenu();clearSelection()">${iconClear}<span>Limpiar selección</span></div>`;
        }
        menu.innerHTML = items;
        positionMenu(menu, e.clientX, e.clientY);
        return;
    }

    // Si la canción no está seleccionada y hay otras seleccionadas, resetear selección a esta
    if (!selectedSongIds.has(songId) && selectedSongIds.size > 0) {
        clearSelection();
    }
    // Asegurar que al menos esta canción esté seleccionada
    if (selectedSongIds.size === 0) {
        selectedSongIds.add(songId);
        renderSongs();
    }

    // Iconos SVG (path data del usuario)
    const iconAddToPlaylist = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M3.25,15.75v-1.5h7v1.5h-7Zm0-4v-1.5h11v1.5h-11Zm0-4V6.25h11v1.5h-11Zm13,12v-4h-4v-1.5h4v-4h1.5v4h4v1.5h-4v4h-1.5Z"/></svg>';
    const iconRemoveFav = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M11,11.48Zm0,8.85L8.83,18.38q-2.04-1.86-3.44-3.25T3.12,12.6T1.88,10.43T1.5,8.35q0-2.13 1.44-3.56T6.5,3.37q1.31,0 2.47,0.61T11,5.73q0.86-1.14 2.03-1.76T15.5,3.37q1.94,0 3.49,1.36t1.55,3.62q0,0.4-0.07,0.83t-0.22,0.88q0,0-0.26,0t-0.55,0t-0.55,0t-0.26,0q0.17-0.5 0.26-0.94t0.09-0.83q0-1.82-1.22-2.62T15.5,4.87q-1.25,0-2.2,0.69T11.49,7.5H10.51Q9.67,6.23 8.68,5.55T6.5,4.87q-1.44,0-2.47,0.99T3,8.35q0,0.83 0.35,1.69T4.6,12.03t2.45,2.63T11,18.3q0.71-0.63 1.52-1.34t1.36-1.24q0,0 0.17,0.17t0.37,0.37t0.37,0.37t0.17,0.17q-0.57,0.53-1.36,1.22T12.1,19.33L11,20.33Zm3.87-6.58v-1.5h7.5v1.5h-7.5Z"/></svg>';
    const iconAddFav = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12,21.35l-1.45-1.32C5.4,15.36 2,12.28 2,8.5 2,5.42 4.42,3 7.5,3c1.74,0 3.41,0.81 4.5,2.09C13.09,3.81 14.76,3 16.5,3 19.58,3 22,5.42 22,8.5c0,3.78-3.4,6.86-8.55,11.54L12,21.35z"/></svg>';
    const iconEditSong = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M4.5,14V12.5h7V14h-7Zm0-4V8.5h11V10H4.5Zm0-4V4.5h11V6H4.5Zm8.62,13.5V16.86l5.43-5.4q0.19-0.19 0.4-0.26t0.43-0.08q0.24,0 0.46,0.09t0.4,0.27l0.93,0.93q0.16,0.19 0.25,0.4t0.09,0.43t-0.08,0.44T21.16,14.1l-5.4,5.4H13.12Zm7.19-6.26l-0.92-0.93l0.92,0.93Zm-6,5.07h0.95l3.25-3.26l-0.46-0.47L17.58,14.1l-3.27,3.26v0.95Zm3.74-3.74L17.58,14.1l0.92,0.94l-0.46-0.47Z"/></svg>';
    const iconDeleteSong = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M11.65,13.14l2.1-2.1l2.1,2.1l1.04-1.04L14.79,10l2.1-2.1L15.85,6.86l-2.1,2.1l-2.1-2.1L10.61,7.9l2.1,2.1l-2.1,2.1l1.04,1.04ZM8.06,17.5q-0.76,0-1.28-0.52T6.25,15.69V4.31q0-0.76 0.52-1.28T8.06,2.5H19.44q0.76,0 1.28,0.52t0.52,1.28V15.69q0,0.76-0.52,1.28T19.44,17.5H8.06Zm0-1.5H19.44q0.12,0 0.21-0.1t0.1-0.21V4.31q0-0.12-0.1-0.21T19.44,4H8.06Q7.94,4 7.85,4.1T7.75,4.31V15.69q0,0.12 0.1,0.21T8.06,16Zm-3.5,5Q3.8,21 3.28,20.47T2.75,19.19V6.31h1.5V19.19q0,0.12 0.1,0.21t0.21,0.1H17.44V21H4.56ZM7.75,4q0,0 0,0.09t0,0.22V15.69q0,0.13 0,0.22t0,0.09q0,0 0-0.09t0-0.22V4.31q0-0.13 0-0.22T7.75,4Z"/></svg>';
    const iconRemoveFromPlaylist = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M11.65,13.14l2.1-2.1l2.1,2.1l1.04-1.04L14.79,10l2.1-2.1L15.85,6.86l-2.1,2.1l-2.1-2.1L10.61,7.9l2.1,2.1l-2.1,2.1l1.04,1.04ZM8.06,17.5q-0.76,0-1.28-0.52T6.25,15.69V4.31q0-0.76 0.52-1.28T8.06,2.5H19.44q0.76,0 1.28,0.52t0.52,1.28V15.69q0,0.76-0.52,1.28T19.44,17.5H8.06Z"/></svg>';

    const n = selectedSongIds.size;
    const plural = tf('plural_songs', { n: n });
    let items = '';
    items += `<div class="ctx-item" onclick="addSelectionToPlaylist()">${iconAddToPlaylist}<span>${t('add_to_playlist')}...${plural}</span></div>`;
    if (currentPlaylist) {
        items += `<div class="ctx-item" onclick="removeSelectedFromPlaylist()">${iconRemoveFromPlaylist}<span>${tf('remove_from_playlist', { name: escapeHtml(currentPlaylist.name) })}${plural}</span></div>`;
    }
    items += `<div class="ctx-separator"></div>`;
    if (n === 1) {
        if (song.isFavorite) {
            items += `<div class="ctx-item" onclick="toggleFavorite(${songId})">${iconRemoveFav}<span>${t('remove_from_favorites')}</span></div>`;
        } else {
            items += `<div class="ctx-item" onclick="toggleFavorite(${songId})">${iconAddFav}<span>${t('add_to_favorites')}</span></div>`;
        }
        items += `<div class="ctx-separator"></div>`;
        items += `<div class="ctx-item" onclick="editSong(${songId})">${iconEditSong}<span>${t('edit_info')}</span></div>`;
        items += `<div class="ctx-separator"></div>`;
    }
    // Texto dinámico según contexto:
    // - En playlist: "Quitar de la playlist" (NO borra de biblioteca)
    // - En "Todas las canciones": "Eliminar canción" (borra de biblioteca)
    const deleteLabel = currentPlaylist
        ? tf('delete_label_playlist', { plural: plural })
        : (n > 1 ? tf('delete_label_library_multi', { n: n }) : t('delete_label_library_single'));
    const isDanger = !currentPlaylist;
    // Eliminar: color amarillo (no rojo)
    items += `<div class="ctx-item" style="color:#ffcc00" onclick="deleteSelection()">${iconDeleteSong}<span>${deleteLabel}</span></div>`;
    // Mover a carpeta (solo en "Todas las canciones")
    if (!currentPlaylist) {
        const iconMove = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12.2,14l-1.63,1.63l1.4,1.4L16,13L11.98,8.98l-1.4,1.4L12.2,12H8v2h4.2ZM4,20q-0.82,0-1.41-0.59T2,18V6Q2,5.18 2.59,4.59T4,4h6l2,2h8q0.83,0 1.41,0.59Q22,7.18 22,8V18q0,0.82-0.59,1.41T20,20H4Zm0-2H20V8H11.18l-2-2H4V18Zm0,0V6V8V18Z"/></svg>';
        const moveLabel = n > 1 ? tf('move_to_folder_multi', { n: n }) : t('move_to_folder_single');
        items += `<div class="ctx-item" onclick="moveSelectionToFolder()">${iconMove}<span>${moveLabel}</span></div>`;
    }
    // Opción de borrar archivo físico (papelera)
    // Disponible tanto en "Todas las canciones" como dentro de playlists
    {
        const iconDeleteFile = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/></svg>';
        const deleteFileLabel = n > 1 ? tf('delete_file_multi', { n: n }) : t('delete_file_single');
        items += `<div class="ctx-item danger" onclick="deleteSelectionAndFile()">${iconDeleteFile}<span>${deleteFileLabel}</span></div>`;
    }
    menu.innerHTML = items;
    positionMenu(menu, e.clientX, e.clientY);
}

async function showAddToPlaylist(songId) {
    hideContextMenu();
    const playlists = await WaveAPI.call('playlists.getAll') || [];
    const playableLists = playlists.filter(p => p.name !== 'Favoritos');

    let bodyHtml = '<div class="playlist-picker">';
    bodyHtml += `<button class="modal-btn modal-btn-cancel playlist-picker-create" onclick="window._modalSelect='create';closeModal();">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" style="margin-right:8px;vertical-align:middle"><path d="M19,13H13V19H11V13H5V11H11V5H13V11H19V13Z"/></svg>
        Crear nueva playlist
    </button>`;
    if (playableLists.length > 0) {
        playableLists.forEach((p, i) => {
            bodyHtml += `<button class="modal-btn modal-btn-cancel" onclick="window._modalSelect=${i};closeModal();">${escapeHtml(p.name)}</button>`;
        });
    }
    bodyHtml += '</div>';

    showModal(t('add_to_playlist_title'), bodyHtml, `<button class="modal-btn modal-btn-cancel" onclick="window._modalSelect=-1;closeModal();">${t('cancel')}</button>`);
    window._modalSelect = -1;
    const check = setInterval(async () => {
        if (document.getElementById('modal-overlay').classList.contains('hidden')) {
            clearInterval(check);
            const sel = window._modalSelect;
            if (sel === 'create') {
                const name = await modalPrompt(t('new_playlist_name'), '');
                if (name && name.trim()) {
                    await WaveAPI.call('playlists.create', { name: name.trim(), songIds: [songId] });
                    await loadPlaylists();
                    await modalAlert(t('playlist_created'), tf('playlist_created_with_song', { name: name }));
                }
            } else if (typeof sel === 'number' && sel >= 0 && sel < playableLists.length) {
                await WaveAPI.call('playlists.addSongs', { playlistId: playableLists[sel].id, songIds: [songId] });
                await loadPlaylists();
            }
        }
    }, 50);
}

async function deleteSong(songId) {
    hideContextMenu();
    if (currentPlaylist) {
        // En playlist: quitar SOLO de la playlist
        if (await modalConfirm(t('remove_from_playlist'), tf('remove_from_playlist_confirm_single', { name: currentPlaylist.name }))) {
            await WaveAPI.call('playlists.removeSong', { playlistId: currentPlaylist.id, songId });
            await selectPlaylist(currentPlaylist);
        }
    } else {
        // En "Todas las canciones": borrar de la biblioteca
        if (await modalConfirm(t('delete_song'), t('delete_song_confirm_single'))) {
            await WaveAPI.call('library.deleteSong', { songId });
            await loadSongs();
        }
    }
}

async function editSong(songId) {
    hideContextMenu();
    const song = allSongs.find(s => s.id === songId);
    if (!song) return;
    const isPhoneSong = song.id < 0;

    const iconTitle = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8.78,17.46v-9H5.79V7.19h7.32V8.47H10.13v9H8.78Zm8.47,0.24q-0.99,0-1.6-0.62t-0.61-1.63v-4H13.69V10.29h1.35V8.12h1.28v2.18h1.85v1.16H16.33v3.76q0,0.58 0.31,0.93t0.78,0.35q0.19,0 0.39-0.06t0.4-0.17v1.27q-0.22,0.1-0.46,0.13t-0.5,0.04Z"/></svg>';
    const iconArtist = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M18.56,9.92h3.19v1.77h-2v5.37q0,0.94-0.65,1.6t-1.6,0.65t-1.6-0.65t-0.65-1.6t0.65-1.6t1.6-0.65q0.26,0 0.52,0.07t0.54,0.23V9.92ZM3.25,19.31V17.08q0-0.75 0.4-1.37t1.07-0.95q1.5-0.74 3-1.1t3.03-0.36q0.95,0 1.86,0.13t1.8,0.41q-0.34,0.25-0.61,0.57t-0.47,0.67q-0.61-0.14-1.27-0.21t-1.31-0.07q-1.38,0-2.71,0.33T5.4,16.1q-0.3,0.15-0.48,0.42T4.75,17.08v0.72h8.19q0.05,0.38 0.18,0.76t0.36,0.74H3.25Zm5.03-8.64Q7.25,9.64 7.25,8.19T8.28,5.72t2.47-1.03t2.47,1.03t1.03,2.47t-1.03,2.47t-2.47,1.03T8.28,10.67ZM12.16,9.6q0.59-0.59 0.59-1.41T12.16,6.78T10.75,6.19T9.34,6.78T8.75,8.19T9.34,9.6t1.41,0.59T12.16,9.6ZM10.75,8.19Zm0,9.62Z"/></svg>';
    const iconAlbum = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm0 18c-4.41 0-8-3.58-8-8s3.59-8 8-8 8 3.59 8 8-3.59 8-8 8zm0-12.5c-2.49 0-4.5 2.01-4.5 4.5s2.01 4.5 4.5 4.5 4.5-2.01 4.5-4.5-2.01-4.5-4.5-4.5zm0 5.5c-.55 0-1-.45-1-1s.45-1 1-1 1 .45 1 1-.45 1-1 1z"/></svg>';
    const iconGenre = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 3v10.55c-.59-.34-1.27-.55-2-.55-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4V7h4V3h-6z"/></svg>';

    const tId = `edit-title-${Date.now()}`;
    const aId = `edit-artist-${Date.now()}`;
    const alId = `edit-album-${Date.now()}`;
    const gId = `edit-genre-${Date.now()}`;

    const initialTitle = song.title ?? song.displayTitle ?? '';
    const initialArtist = song.artist ?? '';
    const initialAlbum = song.album ?? '';
    const initialArtVal = isPhoneSong ? '' : (song.artUri || '');
    const artPlaceholder = isPhoneSong
        ? (song.artUri ? 'Portada actual del celular (opcional)' : t('placeholder_art'))
        : t('placeholder_art');

    let bodyHtml = '<div class="edit-form">';
    bodyHtml += `<div class="edit-field">${iconTitle}<input type="text" id="${tId}" class="modal-input edit-input" placeholder="${t('placeholder_title')}" value="${escapeHtml(initialTitle)}" /></div>`;
    bodyHtml += `<div class="edit-field">${iconArtist}<input type="text" id="${aId}" class="modal-input edit-input" placeholder="${t('placeholder_artist')}" value="${escapeHtml(initialArtist)}" /></div>`;
    bodyHtml += `<div class="edit-field">${iconAlbum}<input type="text" id="${alId}" class="modal-input edit-input" placeholder="${t('placeholder_album')}" value="${escapeHtml(initialAlbum)}" /></div>`;
    bodyHtml += `<div class="edit-field">${iconGenre}<input type="text" id="${gId}" class="modal-input edit-input" placeholder="${t('placeholder_genre')}" value="${escapeHtml(song.genre || '')}" /></div>`;
    // Selector de imagen de portada
    const artId = `edit-art-${Date.now()}`;
    bodyHtml += `<div class="edit-field edit-art-field">
        <svg viewBox="0 0 24 24" fill="currentColor"><path d="M21 19V5c0-1.1-.9-2-2-2H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2zM8.5 13.5l2.5 3.01L14.5 12l4.5 6H5l3.5-4.5z"/></svg>
        <input type="text" id="${artId}" class="modal-input edit-input" placeholder="${artPlaceholder}" value="${escapeHtml(initialArtVal)}" readonly />
        <button class="btn-primary small" onclick="selectArtImageForEdit('${artId}')">${t('browse')}</button>
    </div>`;
    bodyHtml += '</div>';

    showModal(t('edit_info_title'), bodyHtml,
        `<button class="modal-btn modal-btn-cancel" onclick="window._editChoice='cancel';closeModal();">${t('cancel')}</button>
         <button class="modal-btn modal-btn-primary" onclick="window._editChoice='save';closeModal();">${t('save')}</button>`);

    window._editChoice = null;
    window._editArtPath = null;
    const check = setInterval(async () => {
        if (document.getElementById('modal-overlay').classList.contains('hidden')) {
            clearInterval(check);
            if (window._editChoice !== 'save') return;
            const title = document.getElementById(tId)?.value || '';
            const artist = document.getElementById(aId)?.value || '';
            const album = document.getElementById(alId)?.value || '';
            const genre = document.getElementById(gId)?.value || '';
            const artPath = window._editArtPath || null;

            const checkSvg = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M9 16.2L4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4L9 16.2z"/></svg>';
            try {
                if (isPhoneSong) {
                    const res = await WaveAPI.call('phone.editSong', { songId, title, artist, album, genre, artPath }, 25000);
                    if (!res || !res.success) {
                        await modalAlert(t('edit_info_title'), res?.error || 'No se pudo actualizar la canción en el celular.');
                        return;
                    }
                    await loadPlaylists();
                    if (currentPlaylist) {
                        await selectPlaylist(currentPlaylist);
                    } else {
                        await loadSongs();
                    }
                    if (window._lastPlaybackState?.currentSong?.id === songId) {
                        const st = await WaveAPI.call('playback.getState');
                        if (st) onPlaybackChanged(st);
                    }
                    showToast(t('edit_info_title'), 'Información actualizada en el celular', checkSvg);
                } else {
                    const res = await WaveAPI.call('library.editSong', { songId, title, artist, album, genre, artPath }, 20000);
                    await loadPlaylists();
                    if (currentPlaylist) {
                        await selectPlaylist(currentPlaylist);
                    } else {
                        await loadSongs();
                    }
                    renderRecentSlider();
                    renderArtistsSlider();
                    if (window._lastPlaybackState?.currentSong?.id === songId) {
                        const st = await WaveAPI.call('playback.getState');
                        if (st) onPlaybackChanged(st);
                    }
                    if (res && res.tagSaved === false) {
                        await modalAlert(t('edit_info_title'), `Se guardó en Wave, pero no se pudo escribir en el archivo de audio.${res.tagError ? '\n\n' + res.tagError : ''}`);
                    } else {
                        showToast(t('edit_info_title'), 'Información y portada guardadas en el archivo', checkSvg);
                    }
                }
            } catch (err) {
                await modalAlert(t('edit_info_title'), err?.message || 'Error guardando información.');
            }
        }
    }, 50);
}

async function selectArtImageForEdit(inputId) {
    const res = await WaveAPI.call('library.selectArtImage', {});
    if (res && !res.cancelled && res.path) {
        document.getElementById(inputId).value = res.path;
        window._editArtPath = res.path;
    }
}

function hideContextMenu() {
    document.getElementById('context-menu').classList.add('hidden');
    document.getElementById('playlist-context-menu').classList.add('hidden');
}

// Posicionar un context menu sin que se salga de la ventana
function positionMenu(menu, clientX, clientY) {
    menu.classList.remove('hidden');
    const rect = menu.getBoundingClientRect();
    const winW = window.innerWidth;
    const winH = window.innerHeight;
    let x = clientX;
    let y = clientY;
    if (x + rect.width > winW) x = winW - rect.width - 4;
    if (y + rect.height > winH) y = winH - rect.height - 4;
    x = Math.max(4, x);
    y = Math.max(4, y);
    menu.style.left = x + 'px';
    menu.style.top = y + 'px';
}

async function removeFromPlaylist(songId) {
    hideContextMenu();
    if (!currentPlaylist) return;
    await WaveAPI.call('playlists.removeSong', { playlistId: currentPlaylist.id, songId });
    await selectPlaylist(currentPlaylist);
}

async function removeSelectedFromPlaylist() {
    hideContextMenu();
    if (!currentPlaylist) return;
    const ids = Array.from(selectedSongIds);
    if (ids.length === 0) return;
    for (const id of ids) {
        await WaveAPI.call('playlists.removeSong', { playlistId: currentPlaylist.id, songId: id });
    }
    clearSelection();
    await selectPlaylist(currentPlaylist);
}

// === Import ===
async function onAddMusic() {
    // Modal con 3 opciones: Carpeta, Carpeta con subplaylists, Canciones
    const iconFolder = '<svg viewBox="0 0 24 24" fill="currentColor" width="24" height="24"><path d="M4.25,19.5q-0.73,0-1.24-0.51T2.5,17.75V6.31q0-0.73 0.54-1.27T4.31,4.5H9.8l2,2h7.89q0.67,0 1.16,0.43T21.41,8H11.18l-2-2H4.31Q4.17,6 4.09,6.09T4,6.31V17.69q0,0.11 0.05,0.17t0.14,0.12l2.33-7.79H23.18l-2.42,8.07q-0.17,0.56-0.64,0.9T19.08,19.5H4.25ZM5.76,18H19.27l1.89-6.31H7.65L5.76,18Zm0,0l1.89-6.31L5.76,18ZM4,8V6.31Q4,6.17 4,6.09T4,6V8Z"/></svg>';
    const iconFolderPlaylists = '<svg viewBox="0 0 24 24" fill="currentColor" width="24" height="24"><path d="M4.25,19.5q-0.73,0-1.24-0.51T2.5,17.75V6.31q0-0.73 0.54-1.27T4.31,4.5H9.8l2,2h7.89q0.67,0 1.16,0.43T21.41,8H11.18l-2-2H4.31Q4.17,6 4.09,6.09T4,6.31V17.69q0,0.11 0.05,0.17t0.14,0.12l2.33-7.79H23.18l-2.42,8.07q-0.17,0.56-0.64,0.9T19.08,19.5H4.25ZM5.76,18H19.27l1.89-6.31H7.65L5.76,18Zm0,0l1.89-6.31L5.76,18ZM4,8V6.31Q4,6.17 4,6.09T4,6V8Z"/><circle cx="18" cy="18" r="5" fill="currentColor"/><path d="M16.5,15.5v5l4-2.5z" fill="#fff"/></svg>';
    const iconSong = '<svg viewBox="0 0 24 24" fill="currentColor" width="24" height="24"><path d="M10.75,18.85q0.88,0 1.49-0.61t0.61-1.49V12.88h2.87V11.12H11.96V15.1q-0.26-0.23-0.56-0.34t-0.65-0.11q-0.88,0-1.49,0.61T8.65,16.75t0.61,1.49t1.49,0.61ZM6.31,21.5q-0.76,0-1.28-0.52T4.5,19.69V4.31q0-0.76 0.52-1.28T6.31,2.5h7.94L19.5,7.75V19.69q0,0.76-0.52,1.28T17.69,21.5H6.31Zm7.19-13V4H6.31Q6.19,4 6.1,4.1T6,4.31V19.69q0,0.12 0.1,0.21T6.31,20H17.69q0.12,0 0.21-0.1T18,19.69V8.5H13.5ZM6,4V8.5V4V8.5V19.69q0,0.12 0,0.21T6,20q0,0 0-0.1t0-0.21V4.31Q6,4.19 6,4.1T6,4Z"/></svg>';

    let bodyHtml = '<div class="add-music-options">';
    bodyHtml += `<button class="add-music-option" onclick="window._addChoice='folder';closeModal();">${iconFolder}<div class="add-music-label"><div class="add-music-title">${t('folder')}</div><div class="add-music-desc">${t('folder_desc')}</div></div></button>`;
    bodyHtml += `<button class="add-music-option" onclick="window._addChoice='folderSubs';closeModal();">${iconFolderPlaylists}<div class="add-music-label"><div class="add-music-title">${t('folder_with_playlists')}</div><div class="add-music-desc">${t('folder_with_playlists_desc')}</div></div></button>`;
    bodyHtml += `<button class="add-music-option" onclick="window._addChoice='files';closeModal();">${iconSong}<div class="add-music-label"><div class="add-music-title">${t('songs_label')}</div><div class="add-music-desc">${t('songs_desc')}</div></div></button>`;
    bodyHtml += '</div>';

    showModal(t('add_music_title'), bodyHtml, `<button class="modal-btn modal-btn-cancel" onclick="window._addChoice='cancel';closeModal();">${t('close')}</button>`);
    window._addChoice = null;
    const check = setInterval(async () => {
        if (document.getElementById('modal-overlay').classList.contains('hidden')) {
            clearInterval(check);
            const choice = window._addChoice;
            if (choice === 'cancel' || !choice) return;
            if (choice === 'folderSubs') {
                // Importar carpeta con subcarpetas como playlists
                showImportOverlay(t('importing_music'));
                let result;
                try {
                    result = await WaveAPI.call('library.importFolderWithSubfolderPlaylists', '', 0);
                } catch (err) {
                    hideImportOverlay();
                    await modalAlert(t('error'), err?.message || String(err));
                    return;
                } finally {
                    hideImportOverlay();
                }
                if (result && !result.cancelled && result.playlists) {
                    await loadSongs(); await loadPlaylists();
                    // Mostrar resumen de playlists creadas
                    if (result.playlists.length > 0) {
                        const lines = result.playlists.map(p =>
                            `• ${p.name}: ${p.added} ${t('songs_label').toLowerCase()} (${p.duplicates} ${t('duplicates_label').toLowerCase()})`
                        ).join('\n');
                        await modalAlert(t('subfolder_playlists_created'),
                            `${t('subfolder_playlists_summary')}:\n\n${lines}`);
                    } else {
                        await modalAlert(t('import_complete'), t('no_subfolders_found'));
                    }
                }
                return;
            }
            // Importación normal (folder o files)
            let result;
            showImportOverlay(t('importing_music'));
            try {
                if (choice === 'folder') {
                    result = await WaveAPI.call('library.importFromFolder', '', 0);
                } else if (choice === 'files') {
                    result = await WaveAPI.call('library.importFiles', {}, 0);
                }
            } catch (err) {
                hideImportOverlay();
                await modalAlert(t('error'), err?.message || String(err));
                return;
            } finally {
                hideImportOverlay();
            }
            if (result && !result.cancelled) {
                await modalAlert(t('import_complete'), tf('import_result_short', { added: result.added, duplicates: result.duplicates }));
                await loadSongs(); await loadPlaylists();
            }
        }
    }, 50);
}

async function onBackup() {
    await WaveAPI.call('backup.export', { path: '' });
}

async function onSettings() {
    openSidePanel('settings');
    // Cargar valores guardados en los inputs
    loadSettingsToForm();
}

// === Drag & drop ===
async function handleDrop(e) {
    e.preventDefault();
    e.stopPropagation();
    // En WebView2, no podemos acceder a File API paths directamente.
    // Necesitamos que C# maneje el drop. Por ahora, mostrar modal.
    await modalAlert(t('import_drag_drop'), t('import_drag_drop_msg'));
}

// === Utils ===
function formatDuration(ms) {
    if (!ms || ms <= 0) return '0:00';
    const s = Math.floor(ms / 1000), m = Math.floor(s / 60), h = Math.floor(m / 60);
    return h > 0 ? `${h}:${String(m%60).padStart(2,'0')}:${String(s%60).padStart(2,'0')}` : `${m}:${String(s%60).padStart(2,'0')}`;
}
function escapeHtml(t) { if (!t) return ''; const d = document.createElement('div'); d.textContent = t; return d.innerHTML; }

// === Import progress overlay ===
function showImportOverlay(title) {
    const overlay = document.getElementById('import-overlay');
    if (!overlay) return;
    if (title) document.getElementById('import-title').textContent = title;
    document.getElementById('import-progress-fill').style.width = '0%';
    document.getElementById('import-count').textContent = 'Procesando 0 / 0';
    overlay.classList.remove('hidden');
}

function hideImportOverlay() {
    const overlay = document.getElementById('import-overlay');
    if (overlay) overlay.classList.add('hidden');
}

function onImportProgress(state) {
    if (!state) return;
    const overlay = document.getElementById('import-overlay');
    if (!overlay || overlay.classList.contains('hidden')) showImportOverlay('Importando música...');
    const pct = state.total > 0 ? Math.round((state.current / state.total) * 100) : 0;
    const fill = document.getElementById('import-progress-fill');
    if (fill) fill.style.width = pct + '%';
    const count = document.getElementById('import-count');
    if (count) count.textContent = `Procesando ${state.current} / ${state.total} (${pct}%)`;
}

// === Toast notification ===
function showToast(title, message, iconSvg) {
    const toast = document.getElementById('toast');
    if (!toast) return;
    document.getElementById('toast-title').textContent = title;
    document.getElementById('toast-message').textContent = message;
    document.getElementById('toast-icon').innerHTML = iconSvg ||
        '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>';
    toast.classList.remove('hidden', 'slide-out');
    // Auto-ocultar después de 5 segundos
    if (window._toastTimer) clearTimeout(window._toastTimer);
    window._toastTimer = setTimeout(() => {
        toast.classList.add('slide-out');
        setTimeout(() => toast.classList.add('hidden'), 300);
    }, 5000);
}

// === Auto-scan for new files on startup ===
// Se ejecuta 3 segundos después de que la app termina de cargar,
// en background. Si encuentra canciones nuevas, muestra un toast.
async function autoScanForNewFiles() {
    if (phoneLinkState.active) return;
    try {
        const result = await WaveAPI.call('library.scanForNewFiles', {});
        if (result && result.added > 0) {
            const n = result.added;
            showToast(
                t('new_music_found'),
                tf('new_music_added', { n: n }),
                '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/></svg>'
            );
            // Recargar la biblioteca para mostrar las canciones nuevas
            await loadSongs();
            await loadPlaylists();
        }
    } catch (e) {
        console.error('Auto-scan error:', e);
    }
}

// === Settings ===
// Persistencia en localStorage. Las claves son set_<name>.
const SETTINGS_KEY = 'wave_settings_v1';

function defaultSettings() {
    return {
        volumeInitial: 100,
        repeatAll: false,
        shuffleDefault: false,
        skipZero: true,
        defaultFolder: '',
        importOnOpen: false,
        confirmDelete: true,
        rescanTags: false,
        theme: 'dark',
        accent: 'green',
        language: 'es',
        animations: true,
        showSliders: true,
        firstRun: true
    };
}

function loadSettings() {
    try {
        const raw = localStorage.getItem(SETTINGS_KEY);
        if (!raw) return defaultSettings();
        const parsed = JSON.parse(raw);
        return Object.assign(defaultSettings(), parsed);
    } catch { return defaultSettings(); }
}

function saveSettings(settings) {
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch {}
}

function loadSettingsToForm() {
    const s = loadSettings();
    document.getElementById('set-volume-initial').value = s.volumeInitial;
    document.getElementById('set-repeat-all').checked = s.repeatAll;
    document.getElementById('set-shuffle-default').checked = s.shuffleDefault;
    document.getElementById('set-skip-zero').checked = s.skipZero;
    document.getElementById('set-default-folder').value = s.defaultFolder || '';
    document.getElementById('set-import-on-open').checked = s.importOnOpen;
    document.getElementById('set-confirm-delete').checked = s.confirmDelete;
    document.getElementById('set-rescan-tags').checked = s.rescanTags;
    document.getElementById('set-theme').value = s.theme;
    document.getElementById('set-language').value = s.language;
    document.getElementById('set-animations').checked = s.animations;
    document.getElementById('set-show-sliders').checked = s.showSliders;
    // Marcar el color de accent seleccionado en el color picker
    document.querySelectorAll('.color-dot').forEach(dot => {
        dot.classList.toggle('selected', dot.dataset.color === s.accent);
    });
}

function getSettingsFromForm() {
    const accent = document.querySelector('.color-dot.selected')?.dataset.color || 'green';
    return {
        volumeInitial: parseInt(document.getElementById('set-volume-initial').value),
        repeatAll: document.getElementById('set-repeat-all').checked,
        shuffleDefault: document.getElementById('set-shuffle-default').checked,
        skipZero: document.getElementById('set-skip-zero').checked,
        defaultFolder: document.getElementById('set-default-folder').value,
        importOnOpen: document.getElementById('set-import-on-open').checked,
        confirmDelete: document.getElementById('set-confirm-delete').checked,
        rescanTags: document.getElementById('set-rescan-tags').checked,
        theme: document.getElementById('set-theme').value,
        accent: accent,
        language: document.getElementById('set-language').value,
        animations: document.getElementById('set-animations').checked,
        showSliders: document.getElementById('set-show-sliders').checked,
        firstRun: false
    };
}

// Auto-guardar cuando cambia cualquier input del panel de settings
function bindSettingsAutoSave() {
    const inputs = document.querySelectorAll('#settings-content input, #settings-content select');
    inputs.forEach(input => {
        input.addEventListener('change', () => {
            const settings = getSettingsFromForm();
            saveSettings(settings);
            applySettings(settings);
            // Feedback visual sutil
            const panel = document.getElementById('settings-content');
            panel.style.background = 'rgba(50, 201, 139, 0.04)';
            setTimeout(() => { panel.style.background = ''; }, 200);
        });
    });
    // Click en los colores de accent
    document.querySelectorAll('.color-dot').forEach(dot => {
        dot.addEventListener('click', () => {
            document.querySelectorAll('.color-dot').forEach(d => d.classList.remove('selected'));
            dot.classList.add('selected');
            const settings = getSettingsFromForm();
            saveSettings(settings);
            applySettings(settings);
        });
    });
    // Añadir iconos a cada settings-row (para reconocimiento visual incluso
    // si el usuario cambió el idioma por error)
    addSettingsIcons();
}

// Iconos SVG para cada setting — identificación visual rápida
function addSettingsIcons() {
    const icons = {
        'set-volume-initial': '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"/></svg>',
        'set-repeat-all': '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 7h10v3l4-4-4-4v3H5v6h2V7zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2v4z"/></svg>',
        'set-shuffle-default': '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M10.59 9.17L5.41 4 4 5.41l5.17 5.17 1.42-1.41zM14.5 4l2.04 2.04L4 18.59 5.41 20 17.96 7.46 20 9.5V4h-5.5zm.33 9.41l-1.41 1.41 3.13 3.13L14.5 20H20v-5.5l-2.04 2.04-3.13-3.13z"/></svg>',
        'set-skip-zero': '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z"/></svg>',
        'set-default-folder': '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M10 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z"/></svg>',
        'set-import-on-open': '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/></svg>',
        'set-confirm-delete': '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-2h2v2zm0-4h-2V7h2v6z"/></svg>',
        'set-rescan-tags': '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M17.65 6.35C16.2 4.9 14.21 4 12 4c-4.42 0-7.99 3.58-7.99 8s3.57 8 7.99 8c3.73 0 6.84-2.55 7.73-6h-2.08c-.82 2.33-3.04 4-5.65 4-3.31 0-6-2.69-6-6s2.69-6 6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z"/></svg>',
        'set-theme': '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 3c-4.97 0-9 4.03-9 9s4.03 9 9 9c.83 0 1.5-.67 1.5-1.5 0-.39-.15-.74-.39-1.01-.23-.26-.38-.61-.38-.99 0-.83.67-1.5 1.5-1.5H16c2.76 0 5-2.24 5-5 0-4.42-4.03-8-9-8zm-5.5 9c-.83 0-1.5-.67-1.5-1.5S5.67 9 6.5 9 8 9.67 8 10.5 7.33 12 6.5 12zm3-4C8.67 8 8 7.33 8 6.5S8.67 5 9.5 5s1.5.67 1.5 1.5S10.33 8 9.5 8zm5 0c-.83 0-1.5-.67-1.5-1.5S13.67 5 14.5 5s1.5.67 1.5 1.5S15.33 8 14.5 8zm3 4c-.83 0-1.5-.67-1.5-1.5s.67-1.5 1.5-1.5 1.5.67 1.5 1.5-.67 1.5-1.5 1.5z"/></svg>',
        'set-accent-picker': '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 22C6.49 22 2 17.51 2 12S6.04 2 11.55 2c2.86 0 5.49 1.09 7.42 3.07l1.27-1.27c.39-.39 1.02-.39 1.41 0l-3.6 3.6c-.39.39-1.02.39-1.41 0l1.27-1.27C16.34 4.16 13.92 3 11.55 3 6.66 3 3 6.66 3 11.55s4.04 8.55 8.55 8.55c4.91 0 8.55-4.04 8.55-8.55h1c0 5.51-4.49 9.45-10 9.45z"/></svg>',
        'set-language': '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M11.99 2C6.47 2 2 6.48 2 12s4.47 10 9.99 10C17.52 22 22 17.52 22 12S17.52 2 11.99 2zm6.93 6h-2.95c-.32-1.25-.78-2.45-1.38-3.56 1.84.63 3.37 1.91 4.33 3.56zM12 4.04c.83 1.2 1.48 2.53 1.91 3.96h-3.82c.43-1.43 1.08-2.76 1.91-3.96zM4.26 14C4.1 13.36 4 12.69 4 12s.1-1.36.26-2h3.38c-.08.66-.14 1.32-.14 2 0 .68.06 1.34.14 2H4.26zm.82 2h2.95c.32 1.25.78 2.45 1.38 3.56-1.84-.63-3.37-1.9-4.33-3.56zm2.95-8H5.08c.96-1.66 2.49-2.93 4.33-3.56C8.81 5.55 8.35 6.75 8.03 8zM12 19.96c-.83-1.2-1.48-2.53-1.91-3.96h3.82c-.43 1.43-1.08 2.76-1.91 3.96zM14.34 14H9.66c-.09-.66-.16-1.32-.16-2 0-.68.07-1.35.16-2h4.68c.09.65.16 1.32.16 2 0 .68-.07 1.34-.16 2zm.25 5.56c.6-1.11 1.06-2.31 1.38-3.56h2.95c-.96 1.65-2.49 2.93-4.33 3.56zM16.36 14c.08-.66.14-1.32.14-2 0-.68-.06-1.34-.14-2h3.38c.16.64.26 1.31.26 2s-.1 1.36-.26 2h-3.38z"/></svg>',
        'set-animations': '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M13 2L3 14h7v8l10-12h-7V2z"/></svg>',
        'set-show-sliders': '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M4 14h4v-4H4v4zm0 5h4v-3H4v3zM4 9h4V6H4v3zm5 5h12v-4H9v4zm0 5h12v-3H9v3zM9 6v3h12V6H9z"/></svg>'
    };

    document.querySelectorAll('#settings-content .settings-row').forEach(row => {
        // Buscar el input/select/color-picker dentro de la fila
        const input = row.querySelector('input, select, .color-picker');
        if (!input || !input.id) return;
        const iconSvg = icons[input.id];
        if (!iconSvg) return;
        // Si ya tiene icono, no duplicar
        if (row.querySelector('.row-icon')) return;
        // Crear el wrapper row-label con icono + label existente
        const label = row.querySelector('label');
        if (!label) return;
        const wrapper = document.createElement('div');
        wrapper.className = 'row-label';
        // Icono
        const iconSpan = document.createElement('span');
        iconSpan.className = 'row-icon';
        iconSpan.innerHTML = iconSvg;
        // Mover el label existente dentro del wrapper
        row.insertBefore(wrapper, label);
        wrapper.appendChild(iconSpan);
        wrapper.appendChild(label);
    });
}

// Aplicar settings al estado actual de la app
function applySettings(settings) {
    // Aplicar tema y accent al <html>
    document.documentElement.setAttribute('data-theme', settings.theme || 'dark');
    document.documentElement.setAttribute('data-accent', settings.accent || 'green');
    // Toggle animaciones
    document.body.classList.toggle('no-animations', !settings.animations);
    // Toggle sliders de recientes y artistas
    const recent = document.getElementById('recent-section');
    const artists = document.getElementById('artists-section');
    if (recent) recent.style.display = settings.showSliders ? '' : 'none';
    if (artists) artists.style.display = settings.showSliders ? '' : 'none';
    // Aplicar idioma
    applyLanguage(settings.language || 'es');
    // Sincronizar con el SettingsService de C# para que el mini player use los valores correctos
    try {
        WaveAPI.call('settings.set', { key: 'theme', value: settings.theme || 'dark' });
        WaveAPI.call('settings.set', { key: 'accent', value: settings.accent || 'green' });
        WaveAPI.call('window.applyTheme', { theme: settings.theme || 'dark', accent: settings.accent || 'green' });
    } catch (e) { /* ignore si el bridge no está listo */ }
}

// Acciones de los botones de settings
async function settingsPickFolder() {
    const res = await WaveAPI.call('window.selectFolder', {});
    if (res && !res.cancelled && res.path) {
        document.getElementById('set-default-folder').value = res.path;
        // Trigger auto-save
        document.getElementById('set-default-folder').dispatchEvent(new Event('change'));
    }
}

async function settingsBackup() {
    await WaveAPI.call('backup.export', { path: '' });
}

async function settingsRestore() {
    if (await modalConfirm(t('import_library'), t('import_library_confirm'))) {
        await WaveAPI.call('library.importBackup', {});
        await loadSongs(); await loadPlaylists();
    }
}

async function settingsRenameFiles() {
    if (await modalConfirm(t('rename_files_title'), t('rename_files_confirm'))) {
        showImportOverlay(t('rename_files_running'));
        let result;
        try {
            result = await WaveAPI.call('library.renameSongsByMetadata', {});
        } finally {
            hideImportOverlay();
        }
        if (result) {
            await loadSongs();
            // Mensaje detallado con número de renombrados/omitidos/errores
            const msg = tf('rename_files_result', {
                renamed: result.renamed,
                skipped: result.skipped,
                errors: result.errors
            });
            await modalAlert(t('rename_files_done'), msg);
        }
    }
}

async function settingsExportLogs() {
    await WaveAPI.call('window.exportLogs', {});
}

async function settingsClearLibrary() {
    if (await modalConfirm(t('delete_library'), t('delete_library_confirm'))) {
        await WaveAPI.call('library.deleteAll', {});
        await loadSongs(); await loadPlaylists();
        await modalAlert(t('library_deleted'), t('library_deleted_msg'));
    }
}

async function settingsReportBug() {
    await modalAlert(t('report_bug'), t('report_bug_msg'));
}

async function settingsShowChangelog() {
    const entries = [
        { ver: 'v2.0.45', title: 'Portadas de canciones y playlists del celular', notes: ['Proxy integrado en WebView2 para cargar portadas y carátulas de playlists del celular sin bloqueos ni caídas', 'Respaldo automático al extraer portadas incrustadas en los archivos del celular'] },
        { ver: 'v2.0.44', title: 'Ondas circulares en canciones sin letra', notes: ['Las canciones sin letra ahora muestran ondas de sonido circulares animadas que cambian de color con el mensaje "Letra no disponible" en el centro'] },
        { ver: 'v2.0.43', title: 'Redimensionado en todas las esquinas y letra interactiva', notes: ['Corregido poder encoger o agrandar la ventana desde cualquier esquina y borde', 'Tocar una línea de la letra sincronizada salta y reproduce desde esa estrofa'] },
        { ver: 'v2.0.42', title: 'Edición real de metadatos, portadas y canciones del celular', notes: ['Editar información en PC ahora guarda título, artista, álbum, género y portada (ID3v2.3 UTF-16) directamente dentro del archivo de audio y actualiza el reproductor', 'Opción "Editar información" habilitada para canciones del celular conectado con actualización de portada y metadatos en vivo', 'Copiar canciones del celular a la computadora también escribe sus metadatos y portada en el archivo'] },
        { ver: 'v2.0.41', title: 'Selección múltiple en canciones del celular', notes: ['Checkboxes, Shift+clic, Ctrl+clic y Ctrl+A habilitados en la lista del celular', 'Barra de selección y menú contextual para copiar varias canciones a la computadora con progreso en tiempo real'] },
        { ver: 'v2.0.40', title: 'Reconexión limpia PC ↔ Celular', notes: ['Corregido error al desconectar y volver a conectar sin reiniciar las apps', 'Evita bloqueos por código antiguo tras desconexión o cambio de código'] },
        { ver: 'v2.0.39', title: 'Biblioteca PC en celular y copiar canciones', notes: ['Ver y reproducir la música de la PC desde Wave Android al estar conectados', 'Copiar canciones de la PC a la carpeta elegida en el celular', 'Sincronización de portadas de la biblioteca PC hacia el celular'] },
        { ver: 'v2.0.38', title: 'Portada PC en celular e ícono de origen', notes: ['Envío de portada de canciones de la PC al celular durante el control remoto', 'Ícono compacto junto a la portada que indica si la canción es del celular o de la PC'] },
        { ver: 'v2.0.37', title: 'Favoritos sincronizados PC ↔ Celular', notes: ['Agregar o quitar favoritos desde la PC actualiza el celular y su lista Favoritos', 'Los cambios de favoritos en el celular se reflejan automáticamente en la PC'] },
        { ver: 'v2.0.36', title: 'Desconexión mutua, switches y changelog', notes: ['Desconectar en celular o PC desconecta ambos lados automáticamente', 'Switches de configuración con tamaño fijo sin deformarse', 'Changelog ordenado en tarjetas con scroll'] },
        { ver: 'v2.0.35', title: 'Control remoto sin bloqueo de firewall', notes: ['Sincronización remota saliente en tiempo real', 'Eliminado botón redundante de Control Remoto en PC'] },
        { ver: 'v2.0.34', title: 'Copiar canciones del celular a PC', notes: ['Corregido menú clic derecho "Copiar a la computadora"', 'Corrección de descarga de audio y portada desde celular'] },
        { ver: 'v2.0.29', title: 'Playlists y carpetas', notes: ['Eliminar + papelera dentro de playlists', 'Importar carpeta con subplaylists', 'Fix color barra mini player'] },
        { ver: 'v2.0.28', title: 'Ventana multi-monitor', notes: ['Fix maximize en monitor secundario y resize desde todos los bordes'] },
        { ver: 'v2.0.26', title: 'Rendimiento en cuadrícula', notes: ['Virtual scroll para vista cuadrícula (renderiza solo las cards visibles)'] },
        { ver: 'v2.0.25', title: 'Renombrar por metadatos', notes: ['Botón en Configuración → Datos (formato: Artista - Título.ext)'] },
        { ver: 'v2.0.23', title: 'Idiomas completos', notes: ['Traducciones completas (es/en/fr/de/ja/ko) en modales, toasts y menús'] },
        { ver: 'v2.0.20', title: 'Gestión de archivos', notes: ['Mover canciones a carpeta, reciclar y restaurar reproducción'] },
        { ver: 'v2.0.16', title: 'Portadas y scroll virtual', notes: ['Virtual scrolling + editar imagen de portada'] },
        { ver: 'v2.0.4', title: 'Colores dinámicos y mini player', notes: ['Colores accent dinámicos, pulso en canción sonando y tema del mini player'] },
        { ver: 'v2.0.0', title: 'Renovación Wave 2.0', notes: ['Drag & drop, atajos, velocidad, A-B repeat, estadísticas, sleep timer y vista grid'] }
    ];
    const html = '<div class="changelog-list">' + entries.map(e => `
        <div class="changelog-item">
            <div class="changelog-head">
                <span class="changelog-ver">${escapeHtml(e.ver)}</span>
                <span class="changelog-title">${escapeHtml(e.title)}</span>
            </div>
            <ul class="changelog-notes">${e.notes.map(n => `<li>${escapeHtml(n)}</li>`).join('')}</ul>
        </div>`).join('') + '</div>';
    showModal(t('changelog_title'), html, `<button class="modal-btn modal-btn-primary" onclick="closeModal()">OK</button>`);
}

// === Keyboard navigation helpers ===
function selectAllVisible() {
    filteredSongs.forEach(s => { if (s.id !== 0) selectedSongIds.add(s.id); });
    renderSongs();
}

function navigateSongs(direction) {
    if (filteredSongs.length === 0) return;
    let currentIdx = -1;
    if (selectedSongIds.size > 0) {
        currentIdx = filteredSongs.findIndex(s => selectedSongIds.has(s.id));
    }
    if (currentIdx === -1) currentIdx = 0;
    const newIdx = Math.max(0, Math.min(filteredSongs.length - 1, currentIdx + direction));
    selectedSongIds.clear();
    selectedSongIds.add(filteredSongs[newIdx].id);
    lastClickedId = filteredSongs[newIdx].id;
    renderSongs();
    // Scroll a la canción seleccionada
    const row = document.querySelector(`[data-id="${filteredSongs[newIdx].id}"]`);
    if (row) row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

// === Sleep timer (temporizador de sueño) ===
let sleepTimerId = null;
function showSleepTimerMenu() {
    const options = [15, 30, 45, 60, 90];
    let bodyHtml = '<div class="playlist-picker">';
    for (const min of options) {
        bodyHtml += `<button class="modal-btn modal-btn-cancel" onclick="window._sleepChoice=${min};closeModal();">${tf('sleep_timer_minutes', { n: min })}</button>`;
    }
    bodyHtml += `<button class="modal-btn modal-btn-cancel" style="color:#ff4444" onclick="window._sleepChoice=0;closeModal();">${t('sleep_timer_cancel')}</button>`;
    bodyHtml += '</div>';
    showModal(t('sleep_timer_title'), bodyHtml, `<button class="modal-btn modal-btn-cancel" onclick="window._sleepChoice=-1;closeModal();">${t('close')}</button>`);
    window._sleepChoice = -1;
    const check = setInterval(() => {
        if (document.getElementById('modal-overlay').classList.contains('hidden')) {
            clearInterval(check);
            if (window._sleepChoice > 0) {
                setSleepTimer(window._sleepChoice);
            } else if (window._sleepChoice === 0) {
                setSleepTimer(0);
            }
        }
    }, 50);
}
function setSleepTimer(minutes) {
    if (sleepTimerId) { clearTimeout(sleepTimerId); sleepTimerId = null; }
    if (minutes > 0) {
        sleepTimerId = setTimeout(() => {
            WaveAPI.call('playback.pause');
            showToast(t('sleep_timer_paused_title'), t('sleep_timer_paused_msg'), '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 4V2h10v2h3v18H4V4h3zm2 0h6V2H9v2z"/></svg>');
            sleepTimerId = null;
        }, minutes * 60 * 1000);
        showToast(t('sleep_timer_set_title'), tf('sleep_timer_set_msg', { n: minutes }), '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm0 18c-4.41 0-8-3.59-8-8s3.59-8 8-8 8 3.59 8 8-3.59 8-8 8zm.5-13H11v6l5.25 3.15.75-1.23-4.5-2.67z"/></svg>');
    } else {
        showToast(t('sleep_timer_cancelled_title'), t('sleep_timer_cancelled_msg'), '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>');
    }
}

// === Playback speed ===
let currentPlaybackRate = 1.0;
const SPEED_OPTIONS = [0.5, 0.75, 1.0, 1.25, 1.5, 2.0];
let speedIdx = 2; // index de 1.0
function setPlaybackRate(rate) {
    currentPlaybackRate = rate;
    speedIdx = SPEED_OPTIONS.indexOf(rate);
    if (speedIdx === -1) speedIdx = 2;
    WaveAPI.call('playback.setRate', { rate });
    const label = document.getElementById('speed-label');
    if (label) label.textContent = rate + 'x';
}
function cycleSpeed() {
    speedIdx = (speedIdx + 1) % SPEED_OPTIONS.length;
    setPlaybackRate(SPEED_OPTIONS[speedIdx]);
    showToast(t('speed'), `${SPEED_OPTIONS[speedIdx]}x`, '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M20.38 8.57l-1.23 1.85a8 8 0 0 1-.22 7.58H5.07A8 8 0 0 1 14.06 6.84l1.85-1.23A10 10 0 0 0 3.35 19a2 2 0 0 0 1.72 1h13.85a2 2 0 0 0 1.74-1 10 10 0 0 0-.27-10.44z"/></svg>');
}

// === A-B Repeat menu ===
async function showAbMenu() {
    const choice = await modalConfirm(t('ab_repeat'),
        tf('ab_repeat_msg', { a: abRepeatA >= 0 ? formatDuration(abRepeatA) : t('ab_no_point'), b: abRepeatB >= 0 ? formatDuration(abRepeatB) : t('ab_no_point') }));
    if (choice) {
        setAbPoint('A');
    } else {
        setAbPoint('B');
    }
}

// === A-B Repeat ===
let abRepeatA = -1;
let abRepeatB = -1;
function setAbPoint(which) {
    const state = window._lastPlaybackState;
    if (!state || !state.currentSong) return;
    const pos = state.positionMs;
    if (which === 'A') {
        abRepeatA = pos;
        showToast(t('ab_repeat'), tf('ab_point_a', { pos: formatDuration(pos) }), '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-2 15l-5-5 1.41-1.41L10 14.17l7.59-7.59L19 8l-9 9z"/></svg>');
    } else {
        abRepeatB = pos;
        showToast(t('ab_repeat'), tf('ab_point_b', { pos: formatDuration(pos) }), '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-2 15l-5-5 1.41-1.41L10 14.17l7.59-7.59L19 8l-9 9z"/></svg>');
    }
}
function clearAbRepeat() {
    abRepeatA = abRepeatB = -1;
    showToast(t('ab_repeat'), t('ab_disabled'), '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>');
}
// Llamar esto desde onPlaybackChanged para verificar A-B
function checkAbRepeat(state) {
    if (abRepeatA >= 0 && abRepeatB >= 0 && abRepeatB > abRepeatA) {
        if (state.positionMs >= abRepeatB) {
            WaveAPI.call('playback.seek', { positionMs: abRepeatA });
        }
    }
}

// === View mode (lista/cuadrícula) ===
let viewMode = 'list';
const ICON_GRID = '<path d="M3,11V3h8v8H3ZM3,21V13h8v8H3ZM13,11V3h8v8H13Zm0,10V13h8v8H13ZM5,9H9V5H5V9ZM15,9h4V5H15V9Zm0,10h4V15H15v4ZM5,19H9V15H5v4ZM15,9Zm0,6ZM9,15ZM9,9Z"/>';
const ICON_LIST = '<path d="M4 14h4v-4H4v4zm0 5h4v-3H4v3zM4 9h4V6H4v3zm5 5h12v-4H9v4zm0 5h12v-3H9v3zM9 6v3h12V6H9z"/>';
function toggleViewMode() {
    viewMode = viewMode === 'list' ? 'grid' : 'list';
    document.body.classList.toggle('grid-view', viewMode === 'grid');
    // Cambiar el icono del botón
    const icon = document.getElementById('view-icon');
    if (icon) icon.innerHTML = viewMode === 'grid' ? ICON_LIST : ICON_GRID;
    renderSongs();
    showToast(t('view'), viewMode === 'grid' ? t('view_grid') : t('view_list'),
        viewMode === 'grid'
            ? '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M3,11V3h8v8H3ZM3,21V13h8v8H3ZM13,11V3h8v8H13Zm0,10V13h8v8H13ZM5,9H9V5H5V9ZM15,9h4V5H15V9Zm0,10h4V15H15v4ZM5,19H9V15H5v4ZM15,9Zm0,6ZM9,15ZM9,9Z"/></svg>'
            : '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M4 14h4v-4H4v4zm0 5h4v-3H4v3zM4 9h4V6H4v3zm5 5h12v-4H9v4zm0 5h12v-3H9v3zM9 6v3h12V6H9z"/></svg>');
}

// === Statistics ===
async function showStats() {
    const songs = allSongs;
    if (songs.length === 0) {
        await modalAlert(t('stats_title'), t('stats_empty'));
        return;
    }
    const totalDuration = songs.reduce((sum, s) => sum + (s.durationMs || 0), 0);
    const totalHours = (totalDuration / 3600000).toFixed(1);
    const artistCount = new Set(songs.map(s => (s.displayArtist || s.artist || '').toLowerCase()).filter(Boolean)).size;
    const albumCount = new Set(songs.map(s => (s.displayAlbum || s.album || '').toLowerCase()).filter(Boolean)).size;

    // Top 5 más reproducidas
    const topPlayed = [...songs].sort((a, b) => (b.lastPlayedAt || 0) - (a.lastPlayedAt || 0)).slice(0, 5);
    const topList = topPlayed.map((s, i) =>
        `<div class="stat-item"><span class="stat-rank">${i + 1}</span><span class="stat-name">${escapeHtml(s.displayTitle || s.title || '?')} — ${escapeHtml(s.displayArtist || s.artist || '?')}</span></div>`
    ).join('');

    // Top artistas
    const artistMap = {};
    songs.forEach(s => {
        const a = (s.displayArtist || s.artist || 'Desconocido');
        artistMap[a] = (artistMap[a] || 0) + 1;
    });
    const topArtists = Object.entries(artistMap).sort((a, b) => b[1] - a[1]).slice(0, 3)
        .map(([name, count]) =>
            `<div class="stat-item"><span class="stat-rank">★</span><span class="stat-name">${escapeHtml(name)} (${count} canciones)</span></div>`
        ).join('');

    let bodyHtml = '<div class="stats-modal">';
    bodyHtml += '<div class="stats-grid">';
    bodyHtml += `<div class="stat-card"><div class="stat-number">${songs.length}</div><div class="stat-label">Canciones</div></div>`;
    bodyHtml += `<div class="stat-card"><div class="stat-number">${totalHours}h</div><div class="stat-label">Tiempo total</div></div>`;
    bodyHtml += `<div class="stat-card"><div class="stat-number">${artistCount}</div><div class="stat-label">Artistas</div></div>`;
    bodyHtml += `<div class="stat-card"><div class="stat-number">${albumCount}</div><div class="stat-label">Álbumes</div></div>`;
    bodyHtml += '</div>';
    bodyHtml += `<div class="stats-section-title">Top 5 reproducidas</div>`;
    bodyHtml += `<div class="stats-list">${topList}</div>`;
    bodyHtml += `<div class="stats-section-title">Artistas más frecuentes</div>`;
    bodyHtml += `<div class="stats-list">${topArtists}</div>`;
    bodyHtml += '</div>';

    showModal(t('stats_title'), bodyHtml, `<button class="modal-btn modal-btn-primary" onclick="closeModal();">${t('close')}</button>`);
}

// === Drag & drop ===
async function handleDrop(e) {
    e.preventDefault();
    e.stopPropagation();
    // En WebView2 no podemos acceder a los paths del File API.
    // Pero podemos detectar si se soltaron archivos y mostrar el modal de importar.
    if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
        // Mostrar overlay de drag-drop
        const dropZone = document.getElementById('drop-zone');
        if (dropZone) dropZone.classList.add('hidden');

        // Como WebView2 no da los paths, abrimos el selector nativo
        const choice = await modalConfirm(t('import_drag_drop'),
            t('import_drag_drop_choice'));
        let result;
        showImportOverlay(t('importing_music'));
        try {
            if (choice) {
                result = await WaveAPI.call('library.importFromFolder', '');
            } else {
                result = await WaveAPI.call('library.importFiles', {});
            }
        } finally {
            hideImportOverlay();
        }
        if (result && !result.cancelled) {
            await modalAlert(t('import_complete'), tf('import_result_short', { added: result.added, duplicates: result.duplicates }));
            await loadSongs(); await loadPlaylists();
        }
    }
}
function handleDragOver(e) {
    e.preventDefault();
    e.stopPropagation();
    const dropZone = document.getElementById('drop-zone');
    if (dropZone) dropZone.classList.remove('hidden');
}
function handleDragLeave(e) {
    e.preventDefault();
    e.stopPropagation();
    const dropZone = document.getElementById('drop-zone');
    if (dropZone) dropZone.classList.add('hidden');
}

// === Internationalization (i18n) ===
// Diccionario de traducciones para los textos principales de la UI.
// Las claves son data-i18n attributes en el HTML; al cambiar el idioma se
// buscan todos los [data-i18n] y se actualiza su texto.
const I18N = {
    es: {
        app_title: 'Wave', add_music: '+ Agregar música', search_placeholder: 'Buscar canciones, artistas, álbumes...',
        all_songs: 'Todas las canciones', playlists: 'Playlists', create_playlist: 'Crear playlist',
        recent_label: 'Recientes', recent_played: 'Reproducidas', title: 'Título', artist: 'Artista', duration: 'Duración',
        no_music: 'Aún no hay música', no_music_desc: 'Arrastra archivos aquí o usa "Agregar música"',
        select_folder: 'Seleccionar carpeta', artists_section: 'Artistas',
        recent_section_title: 'Reproducidas recientemente', cancel: 'Cancelar', accept: 'Aceptar', close: 'Cerrar',
        add_to_playlist: 'Agregar a playlist...', remove_from_playlist: 'Quitar de', edit_info: 'Editar información',
        add_to_favorites: 'Agregar a favoritos', remove_from_favorites: 'Quitar de favoritos',
        delete_song: 'Eliminar canción de la biblioteca', delete_from_playlist: 'Quitar de la playlist',
        create_new_playlist: 'Crear nueva playlist', import_folder_to_playlist: 'Importar carpeta a esta playlist',
        edit_name: 'Editar nombre', delete_playlist: 'Eliminar playlist', cannot_delete_favorites: 'No se puede eliminar Favoritos',
        settings: 'Configuración', playback: 'Reproducción', library: 'Biblioteca', interface: 'Interfaz', data: 'Datos', about: 'Acerca de',
        volume_initial: 'Volumen inicial al abrir', repeat_all_default: 'Repetir todo por defecto',
        shuffle_default: 'Shuffle por defecto al abrir', skip_zero: 'Saltar canciones con duración 0',
        default_folder: 'Carpeta de música por defecto', import_on_open: 'Importar al abrir la app',
        confirm_delete: 'Confirmar antes de eliminar canciones', rescan_tags: 'Re-escanear metadatos al iniciar',
        theme: 'Tema', accent_color: 'Color de acento', language: 'Idioma', animations: 'Animaciones',
        theme_dark: 'Oscuro', theme_light: 'Claro',
        show_sliders: 'Mostrar sliders de recientes y artistas',
        export_library: 'Exportar biblioteca (JSON)', import_library: 'Importar biblioteca (JSON)',
        export_logs: 'Exportar logs (wave.log)', clear_library: 'Borrar toda la biblioteca',
        report_bug: 'Reportar bug', view_changelog: 'Ver changelog',
        // Renombrar archivos por metadatos
        rename_files_btn: 'Renombrar archivos por metadatos',
        rename_files_title: 'Renombrar archivos',
        rename_files_confirm: '¿Renombrar TODOS los archivos de la biblioteca al formato "Artista - Título.ext"?\n\nUsa los metadatos de cada canción (no modifica las carpetas).\n\nEsta acción no se puede deshacer.',
        rename_files_running: 'Renombrando archivos...',
        rename_files_done: 'Renombrado completo',
        rename_files_result: 'Renombradas: {renamed}\nOmitidas (sin cambios): {skipped}\nErrores: {errors}',
        not_selected: 'No seleccionada', browse: 'Examinar', first_run_title: 'Bienvenido a Wave', first_run_msg: 'Selecciona tu idioma para empezar:',
        no_song: 'Canción', no_artist: 'Artista',
        // Importar carpeta con subcarpetas
        folder_with_playlists: 'Carpeta con subplaylists',
        folder_with_playlists_desc: 'Crea una playlist por cada subcarpeta que contenga audio',
        subfolder_playlists_created: 'Playlists creadas',
        subfolder_playlists_summary: 'Se crearon/actualizaron las siguientes playlists',
        no_subfolders_found: 'No se encontraron subcarpetas con archivos de audio.\n\nLas canciones de la carpeta raíz se importaron en "Todas las canciones".',
        duplicates_label: 'duplicadas',
        // === Nuevas keys (v2.0.23) — strings hardcoded ===
        // Acciones de ventana
        close_wave: 'Cerrar Wave', close_wave_msg: '¿Qué quieres hacer?',
        minimize_to_tray: 'Minimizar a bandeja', exit: 'Salir',
        // Importar / agregar música
        importing_music: 'Importando música...', importing_to_playlist: 'Importando a playlist...',
        import_complete: 'Importación completa',
        import_result_long: '{added} canciones nuevas, {duplicates} ya en biblioteca.',
        import_result_short: '{added} canciones nuevas, {duplicates} duplicadas',
        import_failed: 'No se pudo importar la carpeta.',
        add_music_title: 'Agregar música', folder: 'Carpeta',
        folder_desc: 'Importar todos los archivos de audio de una carpeta',
        songs_label: 'Canciones', songs_desc: 'Seleccionar archivos individuales de audio',
        import_drag_drop: 'Arrastrar y soltar',
        import_drag_drop_msg: 'Para importar música, usa el botón "+ Agregar música"',
        import_drag_drop_choice: 'Para importar música arrastrada, usa el botón "+ Agregar música".\n\n¿Importar carpeta (Aceptar) o archivos (Cancelar)?',
        processing_default: 'Procesando 0 / 0',
        processing: 'Procesando {current} / {total} ({pct}%)',
        new_music_found: 'Música nueva encontrada',
        new_music_added: 'Se agregaron {n} canciones nuevas a tu biblioteca.',
        // Biblioteca / playlist
        import_library_confirm: '¿Importar biblioteca desde un archivo JSON?\n\nEsto reemplazará la biblioteca actual.',
        delete_library: 'Borrar biblioteca',
        delete_library_confirm: '¿Borrar TODAS las canciones de la biblioteca?\n\nEsta acción no se puede deshacer.',
        library_deleted: 'Biblioteca borrada', library_deleted_msg: 'Todas las canciones han sido eliminadas.',
        playlist_created: 'Playlist creada',
        playlist_created_with_song: '"{name}" creada con la canción.',
        playlist_created_with_songs: '"{name}" creada con {n} canciones.',
        playlist_created_short: '"{name}" creada. {msg}',
        playlist_not_found: 'No se encontró la playlist creada.',
        playlist_empty_created: 'Playlist vacía creada. Agrega canciones con clic derecho.',
        no_playlists_hint: 'No hay playlists. Crea una nueva arriba ↑',
        added: 'Agregado', added_songs_to_playlist: '{n} canciones agregadas a "{name}"',
        add_n_songs_to_playlist: 'Agregar {n} canción{plural} a playlist',
        delete_playlist_confirm: '¿Eliminar esta playlist?',
        new_playlist_name: 'Nombre de la nueva playlist',
        changelog_title: 'Changelog',
        // Contexto canción / multi-selección
        no_song_playing: 'Sin canción', no_song_playing_msg: 'No hay ninguna canción reproduciéndose.',
        plural_songs: ' ({n} canciones)',
        remove_from_playlist_confirm_multi: '¿Quitar {n} canciones de "{name}"?\n\nNo se borrarán de la biblioteca.',
        remove_from_playlist_confirm_single: '¿Quitar esta canción de "{name}"?\n\nNo se borrará de la biblioteca.',
        delete_songs_confirm_multi: '¿Eliminar {n} canciones de la biblioteca?\n\nSe borrarán de TODAS las playlists.',
        delete_song_confirm_single: '¿Eliminar esta canción de la biblioteca?\n\nSe borrará de TODAS las playlists.',
        delete_files_confirm: '¿Borrar {n} canciones de la biblioteca Y mover {files} a la papelera de reciclaje?',
        files_plural: 'los archivos', files_singular: 'el archivo',
        moved: 'Movido', moved_songs_to_single: 'Canción movida a "{path}"',
        moved_songs_to_multi: '{n} canciones movidas a "{path}"',
        move_songs_result_multi: '{moved} movidas, {errors} con error.',
        move_songs_result_single: '1 movida, {errors} con error.',
        delete_label_playlist: 'Quitar de la playlist{plural}',
        delete_label_library_single: 'Eliminar canción de la biblioteca',
        delete_label_library_multi: 'Eliminar {n} canciones de la biblioteca',
        move_to_folder_multi: 'Mover {n} canciones a carpeta...', move_to_folder_single: 'Mover a carpeta...',
        delete_file_multi: 'Borrar {n} archivos (papelera)', delete_file_single: 'Borrar archivo (papelera)',
        delete_files_title: 'Borrar archivos',
        // Edit song
        edit_info_title: 'Editar información', save: 'Guardar',
        placeholder_title: 'Título', placeholder_artist: 'Artista',
        placeholder_album: 'Álbum', placeholder_genre: 'Género',
        placeholder_art: 'Imagen de portada (click en Examinar)',
        // Sleep timer
        sleep_timer_title: 'Temporizador de sueño', sleep_timer_minutes: '{n} minutos',
        sleep_timer_cancel: 'Cancelar temporizador',
        sleep_timer_paused_title: 'Temporizador', sleep_timer_paused_msg: 'La música se ha pausado.',
        sleep_timer_set_title: 'Temporizador activado', sleep_timer_set_msg: 'La música se pausará en {n} minutos.',
        sleep_timer_cancelled_title: 'Temporizador cancelado', sleep_timer_cancelled_msg: 'El temporizador fue cancelado.',
        // Speed / A-B
        speed: 'Velocidad', ab_repeat: 'Repetir A-B',
        ab_repeat_msg: 'Marcar punto A (Aceptar) o punto B (Cancelar)?\n\nPunto A actual: {a}\nPunto B actual: {b}',
        ab_point_a: 'Punto A: {pos}', ab_point_b: 'Punto B: {pos} — Repitiendo',
        ab_disabled: 'Desactivado', ab_no_point: 'no',
        // View
        view: 'Vista', view_grid: 'Vista cuadrícula', view_list: 'Vista lista',
        // Stats
        stats_title: 'Estadísticas de reproducción', stats_empty: 'No hay canciones en la biblioteca.',
        stats_label_songs: 'Canciones', stats_label_total_time: 'Tiempo total',
        stats_label_artists: 'Artistas', stats_label_albums: 'Álbumes',
        stats_top_played: 'Top 5 reproducidas', stats_top_artists: 'Artistas más frecuentes',
        stats_unknown_artist: 'Desconocido', stats_artist_count: '{count} canciones',
        // Errores / bug report
        error: 'Error', error_prefix: 'Error: ',
        report_bug_msg: 'Para reportar un bug:\n\n1. Exporta los logs desde Configuración → Exportar logs (wave.log)\n2. Ve a: https://github.com/Danielbarrantesv/Wave-escritorio/issues\n3. Crea un nuevo issue con:\n   - Descripción del bug\n   - Pasos para reproducirlo\n   - Archivo wave.log adjunto',
        // Add to playlist modal
        add_to_playlist_title: 'Agregar a playlist',
        phone_btn: 'Celular', phone_btn_connected: 'Celular',
        phone_modal_title: 'Conectar con Wave celular',
        phone_modal_desc: 'Abre Wave en tu celular, toca el icono de computadora y escribe el código de 6 dígitos (mismo Wi-Fi).',
        phone_code_placeholder: '000000',
        phone_ip_placeholder: 'IP del celular (opcional, ej: 192.168.1.50)',
        phone_connect_btn: 'Conectar', phone_connecting: 'Buscando celular...',
        phone_connected_toast: 'Celular conectado',
        phone_connected_msg: '{device} ({n} canciones)',
        phone_view_pc: 'Ver PC', phone_view_phone: 'Ver celular',
        phone_disconnect_btn: 'Desconectar'
    },
    en: {
        app_title: 'Wave', add_music: '+ Add music', search_placeholder: 'Search songs, artists, albums...',
        all_songs: 'All songs', playlists: 'Playlists', create_playlist: 'Create playlist',
        recent_label: 'Recent', recent_played: 'Recently played', title: 'Title', artist: 'Artist', duration: 'Duration',
        no_music: 'No music yet', no_music_desc: 'Drag files here or use "Add music"',
        select_folder: 'Select folder', artists_section: 'Artists',
        recent_section_title: 'Recently played', cancel: 'Cancel', accept: 'OK', close: 'Close',
        add_to_playlist: 'Add to playlist...', remove_from_playlist: 'Remove from', edit_info: 'Edit info',
        add_to_favorites: 'Add to favorites', remove_from_favorites: 'Remove from favorites',
        delete_song: 'Delete song from library', delete_from_playlist: 'Remove from playlist',
        create_new_playlist: 'Create new playlist', import_folder_to_playlist: 'Import folder to this playlist',
        edit_name: 'Edit name', delete_playlist: 'Delete playlist', cannot_delete_favorites: 'Cannot delete Favorites',
        settings: 'Settings', playback: 'Playback', library: 'Library', interface: 'Interface', data: 'Data', about: 'About',
        volume_initial: 'Initial volume on open', repeat_all_default: 'Repeat all by default',
        shuffle_default: 'Shuffle by default on open', skip_zero: 'Skip songs with duration 0',
        default_folder: 'Default music folder', import_on_open: 'Import on app open',
        confirm_delete: 'Confirm before deleting songs', rescan_tags: 'Re-scan metadata on startup',
        theme: 'Theme', accent_color: 'Accent color', language: 'Language', animations: 'Animations',
        theme_dark: 'Dark', theme_light: 'Light',
        show_sliders: 'Show recent and artists sliders',
        export_library: 'Export library (JSON)', import_library: 'Import library (JSON)',
        export_logs: 'Export logs (wave.log)', clear_library: 'Clear entire library',
        report_bug: 'Report bug', view_changelog: 'View changelog',
        // Rename files by metadata
        rename_files_btn: 'Rename files by metadata',
        rename_files_title: 'Rename files',
        rename_files_confirm: 'Rename ALL library files to "Artist - Title.ext" format?\n\nUses each song\'s metadata (folders are not modified).\n\nThis action cannot be undone.',
        rename_files_running: 'Renaming files...',
        rename_files_done: 'Rename complete',
        rename_files_result: 'Renamed: {renamed}\nSkipped (no change): {skipped}\nErrors: {errors}',
        not_selected: 'Not selected', browse: 'Browse', first_run_title: 'Welcome to Wave', first_run_msg: 'Select your language to start:',
        no_song: 'Song', no_artist: 'Artist',
        folder_with_playlists: 'Folder with subplaylists',
        folder_with_playlists_desc: 'Creates one playlist per subfolder containing audio',
        subfolder_playlists_created: 'Playlists created',
        subfolder_playlists_summary: 'The following playlists were created/updated',
        no_subfolders_found: 'No subfolders with audio files found.\n\nRoot folder songs were imported into "All songs".',
        duplicates_label: 'duplicates',
        // === New keys (v2.0.23) — hardcoded strings ===
        close_wave: 'Close Wave', close_wave_msg: 'What do you want to do?',
        minimize_to_tray: 'Minimize to tray', exit: 'Exit',
        importing_music: 'Importing music...', importing_to_playlist: 'Importing to playlist...',
        import_complete: 'Import complete',
        import_result_long: '{added} new songs, {duplicates} already in library.',
        import_result_short: '{added} new songs, {duplicates} duplicates',
        import_failed: 'Could not import the folder.',
        add_music_title: 'Add music', folder: 'Folder',
        folder_desc: 'Import all audio files from a folder',
        songs_label: 'Songs', songs_desc: 'Select individual audio files',
        import_drag_drop: 'Drag and drop',
        import_drag_drop_msg: 'To import music, use the "+ Add music" button',
        import_drag_drop_choice: 'To import dragged music, use the "+ Add music" button.\n\nImport folder (OK) or files (Cancel)?',
        processing_default: 'Processing 0 / 0',
        processing: 'Processing {current} / {total} ({pct}%)',
        new_music_found: 'New music found',
        new_music_added: '{n} new songs added to your library.',
        import_library_confirm: 'Import library from a JSON file?\n\nThis will replace the current library.',
        delete_library: 'Clear library',
        delete_library_confirm: 'Delete ALL songs from the library?\n\nThis action cannot be undone.',
        library_deleted: 'Library cleared', library_deleted_msg: 'All songs have been deleted.',
        playlist_created: 'Playlist created',
        playlist_created_with_song: '"{name}" created with the song.',
        playlist_created_with_songs: '"{name}" created with {n} songs.',
        playlist_created_short: '"{name}" created. {msg}',
        playlist_not_found: 'Created playlist not found.',
        playlist_empty_created: 'Empty playlist created. Add songs with right-click.',
        no_playlists_hint: 'No playlists. Create a new one above ↑',
        added: 'Added', added_songs_to_playlist: '{n} songs added to "{name}"',
        add_n_songs_to_playlist: 'Add {n} song{plural} to playlist',
        delete_playlist_confirm: 'Delete this playlist?',
        new_playlist_name: 'New playlist name',
        changelog_title: 'Changelog',
        no_song_playing: 'No song', no_song_playing_msg: 'No song is currently playing.',
        plural_songs: ' ({n} songs)',
        remove_from_playlist_confirm_multi: 'Remove {n} songs from "{name}"?\n\nThey will not be deleted from the library.',
        remove_from_playlist_confirm_single: 'Remove this song from "{name}"?\n\nIt will not be deleted from the library.',
        delete_songs_confirm_multi: 'Delete {n} songs from the library?\n\nThey will be removed from ALL playlists.',
        delete_song_confirm_single: 'Delete this song from the library?\n\nIt will be removed from ALL playlists.',
        delete_files_confirm: 'Delete {n} songs from the library AND move {files} to the recycle bin?',
        files_plural: 'the files', files_singular: 'the file',
        moved: 'Moved', moved_songs_to_single: 'Song moved to "{path}"',
        moved_songs_to_multi: '{n} songs moved to "{path}"',
        move_songs_result_multi: '{moved} moved, {errors} with error.',
        move_songs_result_single: '1 moved, {errors} with error.',
        delete_label_playlist: 'Remove from playlist{plural}',
        delete_label_library_single: 'Delete song from library',
        delete_label_library_multi: 'Delete {n} songs from library',
        move_to_folder_multi: 'Move {n} songs to folder...', move_to_folder_single: 'Move to folder...',
        delete_file_multi: 'Delete {n} files (recycle bin)', delete_file_single: 'Delete file (recycle bin)',
        delete_files_title: 'Delete files',
        edit_info_title: 'Edit info', save: 'Save',
        placeholder_title: 'Title', placeholder_artist: 'Artist',
        placeholder_album: 'Album', placeholder_genre: 'Genre',
        placeholder_art: 'Cover image (click Browse)',
        sleep_timer_title: 'Sleep timer', sleep_timer_minutes: '{n} minutes',
        sleep_timer_cancel: 'Cancel timer',
        sleep_timer_paused_title: 'Timer', sleep_timer_paused_msg: 'Music has been paused.',
        sleep_timer_set_title: 'Timer set', sleep_timer_set_msg: 'Music will pause in {n} minutes.',
        sleep_timer_cancelled_title: 'Timer cancelled', sleep_timer_cancelled_msg: 'The timer was cancelled.',
        speed: 'Speed', ab_repeat: 'A-B Repeat',
        ab_repeat_msg: 'Mark point A (OK) or point B (Cancel)?\n\nCurrent point A: {a}\nCurrent point B: {b}',
        ab_point_a: 'Point A: {pos}', ab_point_b: 'Point B: {pos} — Repeating',
        ab_disabled: 'Disabled', ab_no_point: 'none',
        view: 'View', view_grid: 'Grid view', view_list: 'List view',
        stats_title: 'Playback statistics', stats_empty: 'No songs in the library.',
        stats_label_songs: 'Songs', stats_label_total_time: 'Total time',
        stats_label_artists: 'Artists', stats_label_albums: 'Albums',
        stats_top_played: 'Top 5 played', stats_top_artists: 'Most frequent artists',
        stats_unknown_artist: 'Unknown', stats_artist_count: '{count} songs',
        error: 'Error', error_prefix: 'Error: ',
        report_bug_msg: 'To report a bug:\n\n1. Export logs from Settings → Export logs (wave.log)\n2. Go to: https://github.com/Danielbarrantesv/Wave-escritorio/issues\n3. Create a new issue with:\n   - Bug description\n   - Steps to reproduce\n   - wave.log file attached',
        add_to_playlist_title: 'Add to playlist',
        phone_btn: 'Phone', phone_btn_connected: 'Phone',
        phone_modal_title: 'Connect to Wave mobile',
        phone_modal_desc: 'Open Wave on your phone, tap the computer icon and enter the 6-digit code (same Wi-Fi).',
        phone_code_placeholder: '000000',
        phone_ip_placeholder: 'Phone IP (optional, e.g. 192.168.1.50)',
        phone_connect_btn: 'Connect', phone_connecting: 'Finding phone...',
        phone_connected_toast: 'Phone connected',
        phone_connected_msg: '{device} ({n} songs)',
        phone_view_pc: 'Show PC', phone_view_phone: 'Show phone',
        phone_disconnect_btn: 'Disconnect'
    },
    fr: {
        app_title: 'Wave', add_music: '+ Ajouter musique', search_placeholder: 'Rechercher chansons, artistes, albums...',
        all_songs: 'Toutes les chansons', playlists: 'Playlists', create_playlist: 'Créer playlist',
        recent_label: 'Récents', recent_played: 'Récemment écoutées', title: 'Titre', artist: 'Artiste', duration: 'Durée',
        no_music: 'Pas de musique', no_music_desc: 'Glissez des fichiers ici ou utilisez "Ajouter musique"',
        select_folder: 'Sélectionner dossier', artists_section: 'Artistes',
        recent_section_title: 'Récemment écoutées', cancel: 'Annuler', accept: 'OK', close: 'Fermer',
        add_to_playlist: 'Ajouter à playlist...', remove_from_playlist: 'Retirer de', edit_info: 'Modifier infos',
        add_to_favorites: 'Ajouter aux favoris', remove_from_favorites: 'Retirer des favoris',
        delete_song: 'Supprimer la chanson de la bibliothèque', delete_from_playlist: 'Retirer de la playlist',
        create_new_playlist: 'Créer nouvelle playlist', import_folder_to_playlist: 'Importer dossier dans cette playlist',
        edit_name: 'Modifier nom', delete_playlist: 'Supprimer playlist', cannot_delete_favorites: 'Impossible de supprimer Favoris',
        settings: 'Paramètres', playback: 'Lecture', library: 'Bibliothèque', interface: 'Interface', data: 'Données', about: 'À propos',
        volume_initial: 'Volume initial à l\'ouverture', repeat_all_default: 'Répéter tout par défaut',
        shuffle_default: 'Aléatoire par défaut à l\'ouverture', skip_zero: 'Passer les chansons de durée 0',
        default_folder: 'Dossier de musique par défaut', import_on_open: 'Importer à l\'ouverture',
        confirm_delete: 'Confirmer avant de supprimer', rescan_tags: 'Re-scanner métadonnées au démarrage',
        theme: 'Thème', accent_color: 'Couleur d\'accent', language: 'Langue', animations: 'Animations',
        theme_dark: 'Sombre', theme_light: 'Clair',
        show_sliders: 'Afficher sliders récents et artistes',
        export_library: 'Exporter bibliothèque (JSON)', import_library: 'Importer bibliothèque (JSON)',
        export_logs: 'Exporter logs (wave.log)', clear_library: 'Vider toute la bibliothèque',
        report_bug: 'Signaler bug', view_changelog: 'Voir changelog',
        // Renommer les fichiers par métadonnées
        rename_files_btn: 'Renommer fichiers par métadonnées',
        rename_files_title: 'Renommer fichiers',
        rename_files_confirm: 'Renommer TOUS les fichiers de la bibliothèque au format « Artiste - Titre.ext » ?\n\nUtilise les métadonnées de chaque chanson (les dossiers ne sont pas modifiés).\n\nCette action est irréversible.',
        rename_files_running: 'Renommage des fichiers...',
        rename_files_done: 'Renommage terminé',
        rename_files_result: 'Renommées : {renamed}\nIgnorées (sans changement) : {skipped}\nErreurs : {errors}',
        not_selected: 'Non sélectionné', browse: 'Parcourir', first_run_title: 'Bienvenue dans Wave', first_run_msg: 'Sélectionnez votre langue pour commencer:',
        no_song: 'Chanson', no_artist: 'Artiste',
        folder_with_playlists: 'Dossier avec sous-playlists',
        folder_with_playlists_desc: 'Crée une playlist par sous-dossier contenant de l\'audio',
        subfolder_playlists_created: 'Playlists créées',
        subfolder_playlists_summary: 'Les playlists suivantes ont été créées/mises à jour',
        no_subfolders_found: 'Aucun sous-dossier avec fichiers audio trouvé.\n\nLes chansons du dossier racine ont été importées dans « Toutes les chansons ».',
        duplicates_label: 'doublons',
        // === Nouvelles clés (v2.0.23) — chaînes codées en dur ===
        close_wave: 'Fermer Wave', close_wave_msg: 'Que voulez-vous faire ?',
        minimize_to_tray: 'Réduire dans la barre', exit: 'Quitter',
        importing_music: 'Importation de musique...', importing_to_playlist: 'Importation vers playlist...',
        import_complete: 'Importation terminée',
        import_result_long: '{added} nouvelles chansons, {duplicates} déjà dans la bibliothèque.',
        import_result_short: '{added} nouvelles chansons, {duplicates} doublons',
        import_failed: 'Impossible d\'importer le dossier.',
        add_music_title: 'Ajouter musique', folder: 'Dossier',
        folder_desc: 'Importer tous les fichiers audio d\'un dossier',
        songs_label: 'Chansons', songs_desc: 'Sélectionner des fichiers audio individuels',
        import_drag_drop: 'Glisser-déposer',
        import_drag_drop_msg: 'Pour importer de la musique, utilisez le bouton « + Ajouter musique »',
        import_drag_drop_choice: 'Pour importer la musique glissée, utilisez le bouton « + Ajouter musique ».\n\nImporter un dossier (OK) ou des fichiers (Annuler) ?',
        processing_default: 'Traitement 0 / 0',
        processing: 'Traitement {current} / {total} ({pct}%)',
        new_music_found: 'Nouvelle musique trouvée',
        new_music_added: '{n} nouvelles chansons ajoutées à votre bibliothèque.',
        import_library_confirm: 'Importer la bibliothèque depuis un fichier JSON ?\n\nCela remplacera la bibliothèque actuelle.',
        delete_library: 'Vider bibliothèque',
        delete_library_confirm: 'Supprimer TOUTES les chansons de la bibliothèque ?\n\nCette action est irréversible.',
        library_deleted: 'Bibliothèque vidée', library_deleted_msg: 'Toutes les chansons ont été supprimées.',
        playlist_created: 'Playlist créée',
        playlist_created_with_song: '« {name} » créée avec la chanson.',
        playlist_created_with_songs: '« {name} » créée avec {n} chansons.',
        playlist_created_short: '« {name} » créée. {msg}',
        playlist_not_found: 'Playlist créée introuvable.',
        playlist_empty_created: 'Playlist vide créée. Ajoutez des chansons avec un clic droit.',
        no_playlists_hint: 'Aucune playlist. Créez-en une ci-dessus ↑',
        added: 'Ajouté', added_songs_to_playlist: '{n} chansons ajoutées à « {name} »',
        add_n_songs_to_playlist: 'Ajouter {n} chanson{plural} à playlist',
        delete_playlist_confirm: 'Supprimer cette playlist ?',
        new_playlist_name: 'Nom de la nouvelle playlist',
        changelog_title: 'Changelog',
        no_song_playing: 'Aucune chanson', no_song_playing_msg: 'Aucune chanson n\'est en cours de lecture.',
        plural_songs: ' ({n} chansons)',
        remove_from_playlist_confirm_multi: 'Retirer {n} chansons de « {name} » ?\n\nElles ne seront pas supprimées de la bibliothèque.',
        remove_from_playlist_confirm_single: 'Retirer cette chanson de « {name} » ?\n\nElle ne sera pas supprimée de la bibliothèque.',
        delete_songs_confirm_multi: 'Supprimer {n} chansons de la bibliothèque ?\n\nElles seront retirées de TOUTES les playlists.',
        delete_song_confirm_single: 'Supprimer cette chanson de la bibliothèque ?\n\nElle sera retirée de TOUTES les playlists.',
        delete_files_confirm: 'Supprimer {n} chansons de la bibliothèque ET déplacer {files} vers la corbeille ?',
        files_plural: 'les fichiers', files_singular: 'le fichier',
        moved: 'Déplacé', moved_songs_to_single: 'Chanson déplacée vers « {path} »',
        moved_songs_to_multi: '{n} chansons déplacées vers « {path} »',
        move_songs_result_multi: '{moved} déplacées, {errors} avec erreur.',
        move_songs_result_single: '1 déplacée, {errors} avec erreur.',
        delete_label_playlist: 'Retirer de la playlist{plural}',
        delete_label_library_single: 'Supprimer la chanson de la bibliothèque',
        delete_label_library_multi: 'Supprimer {n} chansons de la bibliothèque',
        move_to_folder_multi: 'Déplacer {n} chansons vers dossier...', move_to_folder_single: 'Déplacer vers dossier...',
        delete_file_multi: 'Supprimer {n} fichiers (corbeille)', delete_file_single: 'Supprimer fichier (corbeille)',
        delete_files_title: 'Supprimer fichiers',
        edit_info_title: 'Modifier infos', save: 'Enregistrer',
        placeholder_title: 'Titre', placeholder_artist: 'Artiste',
        placeholder_album: 'Album', placeholder_genre: 'Genre',
        placeholder_art: 'Image de couverture (cliquer Parcourir)',
        sleep_timer_title: 'Minuteur de sommeil', sleep_timer_minutes: '{n} minutes',
        sleep_timer_cancel: 'Annuler minuteur',
        sleep_timer_paused_title: 'Minuteur', sleep_timer_paused_msg: 'La musique a été mise en pause.',
        sleep_timer_set_title: 'Minuteur activé', sleep_timer_set_msg: 'La musique s\'arrêtera dans {n} minutes.',
        sleep_timer_cancelled_title: 'Minuteur annulé', sleep_timer_cancelled_msg: 'Le minuteur a été annulé.',
        speed: 'Vitesse', ab_repeat: 'Répétition A-B',
        ab_repeat_msg: 'Marquer point A (OK) ou point B (Annuler) ?\n\nPoint A actuel : {a}\nPoint B actuel : {b}',
        ab_point_a: 'Point A : {pos}', ab_point_b: 'Point B : {pos} — En boucle',
        ab_disabled: 'Désactivé', ab_no_point: 'aucun',
        view: 'Vue', view_grid: 'Vue grille', view_list: 'Vue liste',
        stats_title: 'Statistiques de lecture', stats_empty: 'Aucune chanson dans la bibliothèque.',
        stats_label_songs: 'Chansons', stats_label_total_time: 'Temps total',
        stats_label_artists: 'Artistes', stats_label_albums: 'Albums',
        stats_top_played: 'Top 5 écoutées', stats_top_artists: 'Artistes les plus fréquents',
        stats_unknown_artist: 'Inconnu', stats_artist_count: '{count} chansons',
        error: 'Erreur', error_prefix: 'Erreur : ',
        report_bug_msg: 'Pour signaler un bug :\n\n1. Exportez les logs depuis Paramètres → Exporter logs (wave.log)\n2. Allez à : https://github.com/Danielbarrantesv/Wave-escritorio/issues\n3. Créez un nouveau ticket avec :\n   - Description du bug\n   - Étapes pour le reproduire\n   - Fichier wave.log joint',
        add_to_playlist_title: 'Ajouter à playlist',
        phone_btn: 'Téléphone', phone_btn_connected: 'Téléphone',
        phone_modal_title: 'Connecter à Wave mobile',
        phone_modal_desc: 'Ouvrez Wave sur votre téléphone, touchez l’icône ordinateur et entrez le code à 6 chiffres (même Wi-Fi).',
        phone_code_placeholder: '000000',
        phone_ip_placeholder: 'IP du téléphone (optionnel, ex: 192.168.1.50)',
        phone_connect_btn: 'Connecter', phone_connecting: 'Recherche...',
        phone_connected_toast: 'Téléphone connecté',
        phone_connected_msg: '{device} ({n} titres)',
        phone_view_pc: 'Voir PC', phone_view_phone: 'Voir mobile',
        phone_disconnect_btn: 'Déconnecter'
    },
    de: {
        app_title: 'Wave', add_music: '+ Musik hinzufügen', search_placeholder: 'Lieder, Künstler, Alben suchen...',
        all_songs: 'Alle Lieder', playlists: 'Playlists', create_playlist: 'Playlist erstellen',
        recent_label: 'Neueste', recent_played: 'Zuletzt gespielt', title: 'Titel', artist: 'Künstler', duration: 'Dauer',
        no_music: 'Keine Musik', no_music_desc: 'Dateien hierher ziehen oder "Musik hinzufügen" verwenden',
        select_folder: 'Ordner auswählen', artists_section: 'Künstler',
        recent_section_title: 'Zuletzt gespielt', cancel: 'Abbrechen', accept: 'OK', close: 'Schließen',
        add_to_playlist: 'Zur Playlist hinzufügen...', remove_from_playlist: 'Entfernen aus', edit_info: 'Infos bearbeiten',
        add_to_favorites: 'Zu Favoriten hinzufügen', remove_from_favorites: 'Aus Favoriten entfernen',
        delete_song: 'Lied aus Bibliothek löschen', delete_from_playlist: 'Aus Playlist entfernen',
        create_new_playlist: 'Neue Playlist erstellen', import_folder_to_playlist: 'Ordner in diese Playlist importieren',
        edit_name: 'Name bearbeiten', delete_playlist: 'Playlist löschen', cannot_delete_favorites: 'Favoriten können nicht gelöscht werden',
        settings: 'Einstellungen', playback: 'Wiedergabe', library: 'Bibliothek', interface: 'Oberfläche', data: 'Daten', about: 'Über',
        volume_initial: 'Anfangslautstärke beim Öffnen', repeat_all_default: 'Standardmäßig alles wiederholen',
        shuffle_default: 'Zufallswiedergabe beim Öffnen', skip_zero: 'Lieder mit Dauer 0 überspringen',
        default_folder: 'Standard-Musikordner', import_on_open: 'Beim Öffnen importieren',
        confirm_delete: 'Vor dem Löschen bestätigen', rescan_tags: 'Metadaten beim Start neu scannen',
        theme: 'Design', accent_color: 'Akzentfarbe', language: 'Sprache', animations: 'Animationen',
        theme_dark: 'Dunkel', theme_light: 'Hell',
        show_sliders: 'Slider für Neueste und Künstler anzeigen',
        export_library: 'Bibliothek exportieren (JSON)', import_library: 'Bibliothek importieren (JSON)',
        export_logs: 'Logs exportieren (wave.log)', clear_library: 'Gesamte Bibliothek löschen',
        report_bug: 'Fehler melden', view_changelog: 'Changelog anzeigen',
        // Dateien nach Metadaten umbenennen
        rename_files_btn: 'Dateien nach Metadaten umbenennen',
        rename_files_title: 'Dateien umbenennen',
        rename_files_confirm: 'ALLE Dateien der Bibliothek in das Format „Künstler - Titel.ext" umbenennen?\n\nVerwendet die Metadaten jedes Liedes (Ordner werden nicht geändert).\n\nDiese Aktion kann nicht rückgängig gemacht werden.',
        rename_files_running: 'Dateien werden umbenannt...',
        rename_files_done: 'Umbenennung abgeschlossen',
        rename_files_result: 'Umbenannt: {renamed}\nÜbersprungen (keine Änderung): {skipped}\nFehler: {errors}',
        not_selected: 'Nicht ausgewählt', browse: 'Durchsuchen', first_run_title: 'Willkommen bei Wave', first_run_msg: 'Wählen Sie Ihre Sprache zum Starten:',
        no_song: 'Lied', no_artist: 'Künstler',
        folder_with_playlists: 'Ordner mit Unterplaylists',
        folder_with_playlists_desc: 'Erstellt eine Playlist pro Unterordner mit Audiodateien',
        subfolder_playlists_created: 'Playlists erstellt',
        subfolder_playlists_summary: 'Die folgenden Playlists wurden erstellt/aktualisiert',
        no_subfolders_found: 'Keine Unterordner mit Audiodateien gefunden.\n\nDie Lieder des Stammordners wurden in „Alle Lieder" importiert.',
        duplicates_label: 'Duplikate',
        // === Neue Schlüssel (v2.0.23) — fest codierte Strings ===
        close_wave: 'Wave schließen', close_wave_msg: 'Was möchten Sie tun?',
        minimize_to_tray: 'In Taskleiste minimieren', exit: 'Beenden',
        importing_music: 'Musik wird importiert...', importing_to_playlist: 'In Playlist wird importiert...',
        import_complete: 'Import abgeschlossen',
        import_result_long: '{added} neue Lieder, {duplicates} bereits in Bibliothek.',
        import_result_short: '{added} neue Lieder, {duplicates} Duplikate',
        import_failed: 'Ordner konnte nicht importiert werden.',
        add_music_title: 'Musik hinzufügen', folder: 'Ordner',
        folder_desc: 'Alle Audiodateien eines Ordners importieren',
        songs_label: 'Lieder', songs_desc: 'Einzelne Audiodateien auswählen',
        import_drag_drop: 'Drag & Drop',
        import_drag_drop_msg: 'Verwenden Sie die Schaltfläche „+ Musik hinzufügen“, um Musik zu importieren',
        import_drag_drop_choice: 'Verwenden Sie die Schaltfläche „+ Musik hinzufügen“, um gezogene Musik zu importieren.\n\nOrdner (OK) oder Dateien (Abbrechen) importieren?',
        processing_default: 'Verarbeite 0 / 0',
        processing: 'Verarbeite {current} / {total} ({pct}%)',
        new_music_found: 'Neue Musik gefunden',
        new_music_added: '{n} neue Lieder wurden Ihrer Bibliothek hinzugefügt.',
        import_library_confirm: 'Bibliothek aus JSON-Datei importieren?\n\nDies ersetzt die aktuelle Bibliothek.',
        delete_library: 'Bibliothek leeren',
        delete_library_confirm: 'Alle Lieder aus der Bibliothek löschen?\n\nDiese Aktion kann nicht rückgängig gemacht werden.',
        library_deleted: 'Bibliothek geleert', library_deleted_msg: 'Alle Lieder wurden gelöscht.',
        playlist_created: 'Playlist erstellt',
        playlist_created_with_song: '„{name}" mit dem Lied erstellt.',
        playlist_created_with_songs: '„{name}" mit {n} Liedern erstellt.',
        playlist_created_short: '„{name}" erstellt. {msg}',
        playlist_not_found: 'Erstellte Playlist nicht gefunden.',
        playlist_empty_created: 'Leere Playlist erstellt. Fügen Sie Lieder mit Rechtsklick hinzu.',
        no_playlists_hint: 'Keine Playlists. Erstellen Sie oben eine neue ↑',
        added: 'Hinzugefügt', added_songs_to_playlist: '{n} Lieder zu „{name}" hinzugefügt',
        add_n_songs_to_playlist: '{n} Lied{plural} zur Playlist hinzufügen',
        delete_playlist_confirm: 'Diese Playlist löschen?',
        new_playlist_name: 'Name der neuen Playlist',
        changelog_title: 'Changelog',
        no_song_playing: 'Kein Lied', no_song_playing_msg: 'Es wird gerade kein Lied wiedergegeben.',
        plural_songs: ' ({n} Lieder)',
        remove_from_playlist_confirm_multi: '{n} Lieder aus „{name}" entfernen?\n\nWerden nicht aus der Bibliothek gelöscht.',
        remove_from_playlist_confirm_single: 'Dieses Lied aus „{name}" entfernen?\n\nWird nicht aus der Bibliothek gelöscht.',
        delete_songs_confirm_multi: '{n} Lieder aus der Bibliothek löschen?\n\nSie werden aus ALLEN Playlists entfernt.',
        delete_song_confirm_single: 'Dieses Lied aus der Bibliothek löschen?\n\nEs wird aus ALLEN Playlists entfernt.',
        delete_files_confirm: '{n} Lieder aus der Bibliothek löschen UND {files} in den Papierkorb verschieben?',
        files_plural: 'die Dateien', files_singular: 'die Datei',
        moved: 'Verschoben', moved_songs_to_single: 'Lied nach „{path}" verschoben',
        moved_songs_to_multi: '{n} Lieder nach „{path}" verschoben',
        move_songs_result_multi: '{moved} verschoben, {errors} mit Fehler.',
        move_songs_result_single: '1 verschoben, {errors} mit Fehler.',
        delete_label_playlist: 'Aus Playlist entfernen{plural}',
        delete_label_library_single: 'Lied aus Bibliothek löschen',
        delete_label_library_multi: '{n} Lieder aus Bibliothek löschen',
        move_to_folder_multi: '{n} Lieder in Ordner verschieben...', move_to_folder_single: 'In Ordner verschieben...',
        delete_file_multi: '{n} Dateien löschen (Papierkorb)', delete_file_single: 'Datei löschen (Papierkorb)',
        delete_files_title: 'Dateien löschen',
        edit_info_title: 'Infos bearbeiten', save: 'Speichern',
        placeholder_title: 'Titel', placeholder_artist: 'Künstler',
        placeholder_album: 'Album', placeholder_genre: 'Genre',
        placeholder_art: 'Coverbild (klicken Sie auf Durchsuchen)',
        sleep_timer_title: 'Sleep-Timer', sleep_timer_minutes: '{n} Minuten',
        sleep_timer_cancel: 'Timer abbrechen',
        sleep_timer_paused_title: 'Timer', sleep_timer_paused_msg: 'Die Musik wurde pausiert.',
        sleep_timer_set_title: 'Timer aktiviert', sleep_timer_set_msg: 'Die Musik wird in {n} Minuten pausiert.',
        sleep_timer_cancelled_title: 'Timer abgebrochen', sleep_timer_cancelled_msg: 'Der Timer wurde abgebrochen.',
        speed: 'Geschwindigkeit', ab_repeat: 'A-B Wiederholung',
        ab_repeat_msg: 'Punkt A (OK) oder Punkt B (Abbrechen) markieren?\n\nAktueller Punkt A: {a}\nAktueller Punkt B: {b}',
        ab_point_a: 'Punkt A: {pos}', ab_point_b: 'Punkt B: {pos} — Wiederholt',
        ab_disabled: 'Deaktiviert', ab_no_point: 'kein',
        view: 'Ansicht', view_grid: 'Gitteransicht', view_list: 'Listenansicht',
        stats_title: 'Wiedergabestatistiken', stats_empty: 'Keine Lieder in der Bibliothek.',
        stats_label_songs: 'Lieder', stats_label_total_time: 'Gesamtzeit',
        stats_label_artists: 'Künstler', stats_label_albums: 'Alben',
        stats_top_played: 'Top 5 gespielt', stats_top_artists: 'Häufigste Künstler',
        stats_unknown_artist: 'Unbekannt', stats_artist_count: '{count} Lieder',
        error: 'Fehler', error_prefix: 'Fehler: ',
        report_bug_msg: 'So melden Sie einen Fehler:\n\n1. Exportieren Sie die Logs unter Einstellungen → Logs exportieren (wave.log)\n2. Gehen Sie zu: https://github.com/Danielbarrantesv/Wave-escritorio/issues\n3. Erstellen Sie ein neues Issue mit:\n   - Fehlerbeschreibung\n   - Schritte zur Reproduktion\n   - wave.log-Datei angehängt',
        add_to_playlist_title: 'Zur Playlist hinzufügen',
        phone_btn: 'Handy', phone_btn_connected: 'Handy',
        phone_modal_title: 'Mit Wave Mobil verbinden',
        phone_modal_desc: 'Öffne Wave auf dem Handy, tippe auf das PC-Symbol und gib den 6-stelligen Code ein (gleiches WLAN).',
        phone_code_placeholder: '000000',
        phone_ip_placeholder: 'Handy-IP (optional, z. B. 192.168.1.50)',
        phone_connect_btn: 'Verbinden', phone_connecting: 'Suche Handy...',
        phone_connected_toast: 'Handy verbunden',
        phone_connected_msg: '{device} ({n} Songs)',
        phone_view_pc: 'PC zeigen', phone_view_phone: 'Handy zeigen',
        phone_disconnect_btn: 'Trennen'
    },
    ja: {
        app_title: 'Wave', add_music: '+ 音楽を追加', search_placeholder: '曲、アーティスト、アルバムを検索...',
        all_songs: 'すべての曲', playlists: 'プレイリスト', create_playlist: 'プレイリスト作成',
        recent_label: '最近', recent_played: '最近再生', title: 'タイトル', artist: 'アーティスト', duration: '時間',
        no_music: '曲がありません', no_music_desc: 'ファイルをドラッグするか「音楽を追加」を使用',
        select_folder: 'フォルダーを選択', artists_section: 'アーティスト',
        recent_section_title: '最近再生した曲', cancel: 'キャンセル', accept: 'OK', close: '閉じる',
        add_to_playlist: 'プレイリストに追加...', remove_from_playlist: '削除', edit_info: '情報を編集',
        add_to_favorites: 'お気に入りに追加', remove_from_favorites: 'お気に入りから削除',
        delete_song: 'ライブラリから曲を削除', delete_from_playlist: 'プレイリストから削除',
        create_new_playlist: '新しいプレイリストを作成', import_folder_to_playlist: 'このプレイリストにフォルダーをインポート',
        edit_name: '名前を編集', delete_playlist: 'プレイリストを削除', cannot_delete_favorites: 'お気に入りは削除できません',
        settings: '設定', playback: '再生', library: 'ライブラリ', interface: 'インターフェース', data: 'データ', about: '情報',
        volume_initial: '起動時の音量', repeat_all_default: 'デフォルトで全曲リピート',
        shuffle_default: '起動時にシャッフル', skip_zero: '長さ0の曲をスキップ',
        default_folder: 'デフォルトの音楽フォルダー', import_on_open: '起動時にインポート',
        confirm_delete: '削除前に確認', rescan_tags: '起動時にメタデータを再スキャン',
        theme: 'テーマ', accent_color: 'アクセント色', language: '言語', animations: 'アニメーション',
        theme_dark: 'ダーク', theme_light: 'ライト',
        show_sliders: '最近とアーティストのスライダーを表示',
        export_library: 'ライブラリをエクスポート (JSON)', import_library: 'ライブラリをインポート (JSON)',
        export_logs: 'ログをエクスポート (wave.log)', clear_library: 'ライブラリをすべて削除',
        report_bug: 'バグを報告', view_changelog: '変更履歴を見る',
        // メタデータでファイル名を変更
        rename_files_btn: 'メタデータでファイル名を変更',
        rename_files_title: 'ファイル名を変更',
        rename_files_confirm: 'ライブラリのすべてのファイルを「アーティスト - タイトル.ext」形式に変更しますか？\n\n各曲のメタデータを使用します（フォルダーは変更されません）。\n\nこの操作は元に戻せません。',
        rename_files_running: 'ファイル名を変更中...',
        rename_files_done: 'ファイル名変更完了',
        rename_files_result: '変更済み: {renamed}\nスキップ（変更なし）: {skipped}\nエラー: {errors}',
        not_selected: '未選択', browse: '参照', first_run_title: 'Waveへようこそ', first_run_msg: '開始する言語を選択してください:',
        no_song: '曲', no_artist: 'アーティスト',
        folder_with_playlists: 'サブプレイリスト付きフォルダー',
        folder_with_playlists_desc: '音声を含む各サブフォルダーにプレイリストを作成',
        subfolder_playlists_created: 'プレイリストが作成されました',
        subfolder_playlists_summary: '以下のプレイリストが作成/更新されました',
        no_subfolders_found: '音声ファイルを含むサブフォルダーが見つかりませんでした。\n\nルートフォルダーの曲は「すべての曲」にインポートされました。',
        duplicates_label: '重複',
        // === 新規キー (v2.0.23) — ハードコード文字列 ===
        close_wave: 'Waveを閉じる', close_wave_msg: 'どうしますか？',
        minimize_to_tray: 'トレイに最小化', exit: '終了',
        importing_music: '音楽をインポート中...', importing_to_playlist: 'プレイリストにインポート中...',
        import_complete: 'インポート完了',
        import_result_long: '{added}曲の新規追加、{duplicates}曲はライブラリに既存。',
        import_result_short: '{added}曲の新規追加、{duplicates}曲の重複',
        import_failed: 'フォルダーをインポートできませんでした。',
        add_music_title: '音楽を追加', folder: 'フォルダー',
        folder_desc: 'フォルダー内のすべての音声ファイルをインポート',
        songs_label: '曲', songs_desc: '個別の音声ファイルを選択',
        import_drag_drop: 'ドラッグ＆ドロップ',
        import_drag_drop_msg: '音楽をインポートするには「+ 音楽を追加」ボタンを使用してください',
        import_drag_drop_choice: 'ドラッグされた音楽をインポートするには「+ 音楽を追加」ボタンを使用してください。\n\nフォルダーをインポート（OK）またはファイル（キャンセル）？',
        processing_default: '処理中 0 / 0',
        processing: '処理中 {current} / {total} ({pct}%)',
        new_music_found: '新しい音楽が見つかりました',
        new_music_added: '{n}曲がライブラリに追加されました。',
        import_library_confirm: 'JSONファイルからライブラリをインポートしますか？\n\n現在のライブラリが置き換えられます。',
        delete_library: 'ライブラリを消去',
        delete_library_confirm: 'ライブラリからすべての曲を削除しますか？\n\nこの操作は元に戻せません。',
        library_deleted: 'ライブラリを消去しました', library_deleted_msg: 'すべての曲が削除されました。',
        playlist_created: 'プレイリストを作成しました',
        playlist_created_with_song: '「{name}」を曲と一緒に作成しました。',
        playlist_created_with_songs: '「{name}」を{n}曲で作成しました。',
        playlist_created_short: '「{name}」を作成しました。{msg}',
        playlist_not_found: '作成したプレイリストが見つかりません。',
        playlist_empty_created: '空のプレイリストを作成しました。右クリックで曲を追加。',
        no_playlists_hint: 'プレイリストがありません。上で新規作成 ↑',
        added: '追加しました', added_songs_to_playlist: '{n}曲を「{name}」に追加しました',
        add_n_songs_to_playlist: '{n}曲をプレイリストに追加',
        delete_playlist_confirm: 'このプレイリストを削除しますか？',
        new_playlist_name: '新しいプレイリスト名',
        changelog_title: '変更履歴',
        no_song_playing: '曲なし', no_song_playing_msg: '現在再生中の曲はありません。',
        plural_songs: ' ({n}曲)',
        remove_from_playlist_confirm_multi: '「{name}」から{n}曲を削除しますか？\n\nライブラリからは削除されません。',
        remove_from_playlist_confirm_single: 'この曲を「{name}」から削除しますか？\n\nライブラリからは削除されません。',
        delete_songs_confirm_multi: '{n}曲をライブラリから削除しますか？\n\nすべてのプレイリストから削除されます。',
        delete_song_confirm_single: 'この曲をライブラリから削除しますか？\n\nすべてのプレイリストから削除されます。',
        delete_files_confirm: '{n}曲をライブラリから削除し、{files}をごみ箱に移動しますか？',
        files_plural: 'ファイル群', files_singular: 'ファイル',
        moved: '移動しました', moved_songs_to_single: '曲を「{path}」に移動しました',
        moved_songs_to_multi: '{n}曲を「{path}」に移動しました',
        move_songs_result_multi: '{moved}曲移動、{errors}件エラー。',
        move_songs_result_single: '1曲移動、{errors}件エラー。',
        delete_label_playlist: 'プレイリストから削除{plural}',
        delete_label_library_single: '曲をライブラリから削除',
        delete_label_library_multi: '{n}曲をライブラリから削除',
        move_to_folder_multi: '{n}曲をフォルダーに移動...', move_to_folder_single: 'フォルダーに移動...',
        delete_file_multi: '{n}ファイルを削除（ごみ箱）', delete_file_single: 'ファイルを削除（ごみ箱）',
        delete_files_title: 'ファイルを削除',
        edit_info_title: '情報を編集', save: '保存',
        placeholder_title: 'タイトル', placeholder_artist: 'アーティスト',
        placeholder_album: 'アルバム', placeholder_genre: 'ジャンル',
        placeholder_art: 'カバーアート（参照をクリック）',
        sleep_timer_title: 'スリープタイマー', sleep_timer_minutes: '{n}分',
        sleep_timer_cancel: 'タイマーをキャンセル',
        sleep_timer_paused_title: 'タイマー', sleep_timer_paused_msg: '音楽を一時停止しました。',
        sleep_timer_set_title: 'タイマー設定', sleep_timer_set_msg: '{n}分後に音楽を一時停止します。',
        sleep_timer_cancelled_title: 'タイマーキャンセル', sleep_timer_cancelled_msg: 'タイマーがキャンセルされました。',
        speed: '速度', ab_repeat: 'A-Bリピート',
        ab_repeat_msg: 'ポイントA（OK）またはポイントB（キャンセル）を設定しますか？\n\n現在のポイントA: {a}\n現在のポイントB: {b}',
        ab_point_a: 'ポイントA: {pos}', ab_point_b: 'ポイントB: {pos} — リピート中',
        ab_disabled: '無効', ab_no_point: 'なし',
        view: '表示', view_grid: 'グリッド表示', view_list: 'リスト表示',
        stats_title: '再生統計', stats_empty: 'ライブラリに曲がありません。',
        stats_label_songs: '曲', stats_label_total_time: '合計時間',
        stats_label_artists: 'アーティスト', stats_label_albums: 'アルバム',
        stats_top_played: 'トップ5再生', stats_top_artists: '頻出アーティスト',
        stats_unknown_artist: '不明', stats_artist_count: '{count}曲',
        error: 'エラー', error_prefix: 'エラー: ',
        report_bug_msg: 'バグを報告するには:\n\n1. 設定 → ログをエクスポート（wave.log）からログをエクスポート\n2. https://github.com/Danielbarrantesv/Wave-escritorio/issues にアクセス\n3. 新しいissueを作成し、以下を含めてください:\n   - バグの説明\n   - 再現手順\n   - wave.logファイルを添付',
        add_to_playlist_title: 'プレイリストに追加',
        phone_btn: 'スマホ', phone_btn_connected: 'スマホ',
        phone_modal_title: 'Wave モバイルと接続',
        phone_modal_desc: 'スマホのWaveでPCアイコンをタップし、6桁のコードを入力してください（同じWi-Fi）。',
        phone_code_placeholder: '000000',
        phone_ip_placeholder: 'スマホのIP（任意: 例 192.168.1.50）',
        phone_connect_btn: '接続', phone_connecting: '検索中...',
        phone_connected_toast: 'スマホ接続完了',
        phone_connected_msg: '{device}（{n}曲）',
        phone_view_pc: 'PCを表示', phone_view_phone: 'スマホを表示',
        phone_disconnect_btn: '切断'
    },
    ko: {
        app_title: 'Wave', add_music: '+ 음악 추가', search_placeholder: '곡, 아티스트, 앨범 검색...',
        all_songs: '모든 곡', playlists: '재생목록', create_playlist: '재생목록 만들기',
        recent_label: '최근', recent_played: '최근 재생', title: '제목', artist: '아티스트', duration: '길이',
        no_music: '음악 없음', no_music_desc: '파일을 여기로 드래그하거나 "음악 추가" 사용',
        select_folder: '폴더 선택', artists_section: '아티스트',
        recent_section_title: '최근 재생한 곡', cancel: '취소', accept: '확인', close: '닫기',
        add_to_playlist: '재생목록에 추가...', remove_from_playlist: '제거', edit_info: '정보 편집',
        add_to_favorites: '즐겨찾기에 추가', remove_from_favorites: '즐겨찾기에서 제거',
        delete_song: '라이브러리에서 곡 삭제', delete_from_playlist: '재생목록에서 제거',
        create_new_playlist: '새 재생목록 만들기', import_folder_to_playlist: '이 재생목록에 폴더 가져오기',
        edit_name: '이름 편집', delete_playlist: '재생목록 삭제', cannot_delete_favorites: '즐겨찾기는 삭제할 수 없습니다',
        settings: '설정', playback: '재생', library: '라이브러리', interface: '인터페이스', data: '데이터', about: '정보',
        volume_initial: '열 때 초기 볼륨', repeat_all_default: '기본적으로 모두 반복',
        shuffle_default: '열 때 셔플', skip_zero: '길이가 0인 곡 건너뛰기',
        default_folder: '기본 음악 폴더', import_on_open: '열 때 가져오기',
        confirm_delete: '삭제 전 확인', rescan_tags: '시작 시 메타데이터 다시 스캔',
        theme: '테마', accent_color: '강조 색상', language: '언어', animations: '애니메이션',
        theme_dark: '다크', theme_light: '라이트',
        show_sliders: '최근 및 아티스트 슬라이더 표시',
        export_library: '라이브러리 내보내기 (JSON)', import_library: '라이브러리 가져오기 (JSON)',
        export_logs: '로그 내보내기 (wave.log)', clear_library: '전체 라이브러리 삭제',
        report_bug: '버그 신고', view_changelog: '변경 로그 보기',
        // 메타데이터로 파일 이름 변경
        rename_files_btn: '메타데이터로 파일 이름 변경',
        rename_files_title: '파일 이름 변경',
        rename_files_confirm: '라이브러리의 모든 파일을 "아티스트 - 제목.ext" 형식으로 변경하시겠습니까?\n\n각 곡의 메타데이터를 사용합니다 (폴더는 변경되지 않음).\n\n이 작업은 되돌릴 수 없습니다.',
        rename_files_running: '파일 이름 변경 중...',
        rename_files_done: '이름 변경 완료',
        rename_files_result: '변경됨: {renamed}\n건너뜀 (변경 없음): {skipped}\n오류: {errors}',
        not_selected: '선택되지 않음', browse: '찾아보기', first_run_title: 'Wave에 오신 것을 환영합니다', first_run_msg: '시작하려면 언어를 선택하세요:',
        no_song: '곡', no_artist: '아티스트',
        folder_with_playlists: '하위 재생목록이 있는 폴더',
        folder_with_playlists_desc: '오디오가 포함된 각 하위 폴더마다 재생목록을 생성',
        subfolder_playlists_created: '재생목록이 생성됨',
        subfolder_playlists_summary: '다음 재생목록이 생성/업데이트되었습니다',
        no_subfolders_found: '오디오 파일이 있는 하위 폴더를 찾을 수 없습니다.\n\n루트 폴더의 곡은 "모든 곡"으로 가져왔습니다.',
        duplicates_label: '중복',
        // === 새 키 (v2.0.23) — 하드코딩된 문자열 ===
        close_wave: 'Wave 닫기', close_wave_msg: '무엇을 하시겠습니까?',
        minimize_to_tray: '트레이로 최소화', exit: '종료',
        importing_music: '음악 가져오는 중...', importing_to_playlist: '재생목록으로 가져오는 중...',
        import_complete: '가져오기 완료',
        import_result_long: '{added}곡 신규 추가, {duplicates}곡은 라이브러리에 이미 있음.',
        import_result_short: '{added}곡 신규 추가, {duplicates}곡 중복',
        import_failed: '폴더를 가져올 수 없습니다.',
        add_music_title: '음악 추가', folder: '폴더',
        folder_desc: '폴더의 모든 오디오 파일 가져오기',
        songs_label: '곡', songs_desc: '개별 오디오 파일 선택',
        import_drag_drop: '드래그 앤 드롭',
        import_drag_drop_msg: '음악을 가져오려면 「+ 음악 추가」 버튼을 사용하세요',
        import_drag_drop_choice: '드래그한 음악을 가져오려면 「+ 음악 추가」 버튼을 사용하세요.\n\n폴더 가져오기(확인) 또는 파일(취소)?',
        processing_default: '처리 중 0 / 0',
        processing: '처리 중 {current} / {total} ({pct}%)',
        new_music_found: '새 음악을 찾았습니다',
        new_music_added: '{n}곡이 라이브러리에 추가되었습니다.',
        import_library_confirm: 'JSON 파일에서 라이브러리를 가져오시겠습니까?\n\n현재 라이브러리가 교체됩니다.',
        delete_library: '라이브러리 비우기',
        delete_library_confirm: '라이브러리에서 모든 곡을 삭제하시겠습니까?\n\n이 작업은 되돌릴 수 없습니다.',
        library_deleted: '라이브러리 비움', library_deleted_msg: '모든 곡이 삭제되었습니다.',
        playlist_created: '재생목록 생성됨',
        playlist_created_with_song: '「{name}」 곡 1개로 생성되었습니다.',
        playlist_created_with_songs: '「{name}」 {n}곡으로 생성되었습니다.',
        playlist_created_short: '「{name}」 생성됨. {msg}',
        playlist_not_found: '생성된 재생목록을 찾을 수 없습니다.',
        playlist_empty_created: '빈 재생목록이 생성되었습니다. 우클릭으로 곡을 추가하세요.',
        no_playlists_hint: '재생목록이 없습니다. 위에서 새로 만드세요 ↑',
        added: '추가됨', added_songs_to_playlist: '{n}곡이 「{name}」에 추가되었습니다',
        add_n_songs_to_playlist: '{n}곡을 재생목록에 추가',
        delete_playlist_confirm: '이 재생목록을 삭제하시겠습니까?',
        new_playlist_name: '새 재생목록 이름',
        changelog_title: '변경 로그',
        no_song_playing: '곡 없음', no_song_playing_msg: '현재 재생 중인 곡이 없습니다.',
        plural_songs: ' ({n}곡)',
        remove_from_playlist_confirm_multi: '「{name}」에서 {n}곡을 제거하시겠습니까?\n\n라이브러리에서는 삭제되지 않습니다.',
        remove_from_playlist_confirm_single: '이 곡을 「{name}」에서 제거하시겠습니까?\n\n라이브러리에서는 삭제되지 않습니다.',
        delete_songs_confirm_multi: '{n}곡을 라이브러리에서 삭제하시겠습니까?\n\n모든 재생목록에서 제거됩니다.',
        delete_song_confirm_single: '이 곡을 라이브러리에서 삭제하시겠습니까?\n\n모든 재생목록에서 제거됩니다.',
        delete_files_confirm: '{n}곡을 라이브러리에서 삭제하고 {files}을(를) 휴지통으로 이동하시겠습니까?',
        files_plural: '파일들', files_singular: '파일',
        moved: '이동됨', moved_songs_to_single: '곡을 「{path}」(으)로 이동했습니다',
        moved_songs_to_multi: '{n}곡을 「{path}」(으)로 이동했습니다',
        move_songs_result_multi: '{moved}곡 이동, {errors}건 오류.',
        move_songs_result_single: '1곡 이동, {errors}건 오류.',
        delete_label_playlist: '재생목록에서 제거{plural}',
        delete_label_library_single: '곡을 라이브러리에서 삭제',
        delete_label_library_multi: '{n}곡을 라이브러리에서 삭제',
        move_to_folder_multi: '{n}곡을 폴더로 이동...', move_to_folder_single: '폴더로 이동...',
        delete_file_multi: '{n}개 파일 삭제(휴지통)', delete_file_single: '파일 삭제(휴지통)',
        delete_files_title: '파일 삭제',
        edit_info_title: '정보 편집', save: '저장',
        placeholder_title: '제목', placeholder_artist: '아티스트',
        placeholder_album: '앨범', placeholder_genre: '장르',
        placeholder_art: '커버 이미지(찾아보기 클릭)',
        sleep_timer_title: '슬립 타이머', sleep_timer_minutes: '{n}분',
        sleep_timer_cancel: '타이머 취소',
        sleep_timer_paused_title: '타이머', sleep_timer_paused_msg: '음악이 일시정지되었습니다.',
        sleep_timer_set_title: '타이머 설정됨', sleep_timer_set_msg: '{n}분 후 음악이 일시정지됩니다.',
        sleep_timer_cancelled_title: '타이머 취소됨', sleep_timer_cancelled_msg: '타이머가 취소되었습니다.',
        speed: '속도', ab_repeat: 'A-B 반복',
        ab_repeat_msg: '지점 A(확인) 또는 지점 B(취소)를 표시하시겠습니까?\n\n현재 지점 A: {a}\n현재 지점 B: {b}',
        ab_point_a: '지점 A: {pos}', ab_point_b: '지점 B: {pos} — 반복 중',
        ab_disabled: '비활성화됨', ab_no_point: '없음',
        view: '보기', view_grid: '그리드 보기', view_list: '목록 보기',
        stats_title: '재생 통계', stats_empty: '라이브러리에 곡이 없습니다.',
        stats_label_songs: '곡', stats_label_total_time: '총 시간',
        stats_label_artists: '아티스트', stats_label_albums: '앨범',
        stats_top_played: '상위 5 재생', stats_top_artists: '가장 많은 아티스트',
        stats_unknown_artist: '알 수 없음', stats_artist_count: '{count}곡',
        error: '오류', error_prefix: '오류: ',
        report_bug_msg: '버그를 신고하려면:\n\n1. 설정 → 로그 내보내기(wave.log)에서 로그 내보내기\n2. https://github.com/Danielbarrantesv/Wave-escritorio/issues 방문\n3. 새 이슈를 생성하고 다음을 포함하세요:\n   - 버그 설명\n   - 재현 단계\n   - wave.log 파일 첨부',
        add_to_playlist_title: '재생목록에 추가',
        phone_btn: '휴대폰', phone_btn_connected: '휴대폰',
        phone_modal_title: 'Wave 모바일 연결',
        phone_modal_desc: '휴대폰 Wave에서 PC 아이콘을 누르고 6자리 코드를 입력하세요 (같은 Wi-Fi).',
        phone_code_placeholder: '000000',
        phone_ip_placeholder: '휴대폰 IP (선택 사항, 예: 192.168.1.50)',
        phone_connect_btn: '연결', phone_connecting: '휴대폰 찾는 중...',
        phone_connected_toast: '휴대폰 연결됨',
        phone_connected_msg: '{device} ({n}곡)',
        phone_view_pc: 'PC 보기', phone_view_phone: '휴대폰 보기',
        phone_disconnect_btn: '연결 해제'
    }
};

function t(key) {
    const lang = (loadSettings().language || 'es');
    return (I18N[lang] && I18N[lang][key]) || I18N.es[key] || key;
}

// Versión con interpolación: tf('key', { n: 5, name: 'Rock' })
// Reemplaza {n}, {name}, etc. en el string traducido.
function tf(key, vars = {}) {
    let s = t(key);
    if (!vars) return s;
    for (const [k, v] of Object.entries(vars)) {
        s = s.replaceAll(`{${k}}`, String(v));
    }
    return s;
}

function applyLanguage(lang) {
    // Helper: setear texto del label que está en la misma .settings-row que el input con id
    const setSettingLabel = (inputId, text) => {
        const input = document.getElementById(inputId);
        if (!input) return;
        const row = input.closest('.settings-row');
        if (!row) return;
        // Buscar el <label> directo dentro de .row-label o directamente en la row
        const label = row.querySelector('.row-label > label') || row.querySelector('label:not(.switch):not(.switch-inline)');
        if (label) label.textContent = text;
    };
    const setSettingSpan = (inputId, text) => {
        const input = document.getElementById(inputId);
        if (!input) return;
        const parent = input.closest('label.switch-inline');
        if (parent) {
            const span = parent.querySelector('span');
            if (span) span.textContent = text;
        }
    };
    const setSettingPlaceholder = (inputId, text) => {
        const input = document.getElementById(inputId);
        if (input) input.placeholder = text;
    };

    updatePhoneUI(phoneLinkState);
    // Header de configuración
    const settingsHeader = document.querySelector('.settings-header h2');
    if (settingsHeader) settingsHeader.textContent = t('settings');
    // Group titles
    const groupTitles = document.querySelectorAll('.settings-group-title');
    const groupKeys = ['playback', 'library', 'interface', 'data', 'about'];
    groupTitles.forEach((el, i) => { if (groupKeys[i]) el.textContent = t(groupKeys[i]); });

    // Reproducción
    setSettingLabel('set-volume-initial', t('volume_initial'));
    setSettingLabel('set-repeat-all', t('repeat_all_default'));
    setSettingLabel('set-shuffle-default', t('shuffle_default'));
    setSettingLabel('set-skip-zero', t('skip_zero'));
    // Biblioteca
    setSettingLabel('set-default-folder', t('default_folder'));
    setSettingPlaceholder('set-default-folder', t('not_selected'));
    const btnExaminar = document.querySelector('#set-default-folder + button');
    if (btnExaminar) btnExaminar.textContent = t('browse');
    setSettingSpan('set-import-on-open', t('import_on_open'));
    setSettingLabel('set-confirm-delete', t('confirm_delete'));
    setSettingLabel('set-rescan-tags', t('rescan_tags'));
    // Interfaz
    setSettingLabel('set-theme', t('theme'));
    setSettingLabel('set-accent-picker', t('accent_color'));
    setSettingLabel('set-language', t('language'));
    setSettingLabel('set-animations', t('animations'));
    setSettingLabel('set-show-sliders', t('show_sliders'));
    // Opciones del select de tema
    const themeSelect = document.getElementById('set-theme');
    if (themeSelect) {
        const opts = themeSelect.querySelectorAll('option');
        if (opts[0]) opts[0].textContent = t('theme_dark');
        if (opts[1]) opts[1].textContent = t('theme_light');
    }
    // Datos (botones) — los settings-btn tienen SVG + texto como textContent directo
    const settingsBtns = document.querySelectorAll('#settings-content .settings-btn');
    const btnLabels = [t('export_library'), t('import_library'), t('rename_files_btn'), t('export_logs'), t('clear_library'), t('report_bug'), t('view_changelog')];
    settingsBtns.forEach((btn, i) => {
        if (!btnLabels[i]) return;
        // Conservar el SVG (primer child) y reemplazar el texto que sigue
        // Caso 1: botón con <svg> + texto plano como text node
        const svg = btn.querySelector('svg');
        btn.textContent = btnLabels[i];
        if (svg) btn.insertBefore(svg, btn.firstChild);
    });

    // Actualizar placeholders y textos hardcoded que no tienen data-i18n
    const search = document.getElementById('search');
    if (search) search.placeholder = t('search_placeholder');
    const btnAdd = document.getElementById('btn-add');
    if (btnAdd) btnAdd.textContent = t('add_music');
    const btnAddPlaylist = document.querySelector('.btn-add-playlist span');
    if (btnAddPlaylist) btnAddPlaylist.textContent = t('create_playlist');
    const navAll = document.querySelector('[data-view="all"] span');
    if (navAll) navAll.textContent = t('all_songs');
    const plTitle = document.querySelector('.sidebar-title');
    if (plTitle) plTitle.textContent = t('playlists');
    const recentTitle = document.querySelector('#recent-section .recent-section-title');
    if (recentTitle) recentTitle.textContent = t('recent_section_title');
    const artistsTitle = document.querySelector('#artists-section .recent-section-title');
    if (artistsTitle) artistsTitle.textContent = t('artists_section');
    const playerTitle = document.getElementById('player-title');
    if (playerTitle && playerTitle.textContent === 'Canción') playerTitle.textContent = t('no_song');
    const playerArtist = document.getElementById('player-artist');
    if (playerArtist && playerArtist.textContent === 'Artista') playerArtist.textContent = t('no_artist');
    const emptyH2 = document.querySelector('#empty-state h2');
    if (emptyH2) emptyH2.textContent = t('no_music');
    const emptyP = document.querySelector('#empty-state p');
    if (emptyP) emptyP.textContent = t('no_music_desc');
    // Sort menu labels — usar el <span> interno de cada opción (no sobrescribir SVG)
    const sortOptions = document.querySelectorAll('.sort-option span');
    const sortLabels = [t('recent_label'), t('recent_played'), t('title'), t('artist'), t('duration')];
    sortOptions.forEach((span, i) => { if (sortLabels[i]) span.textContent = sortLabels[i]; });
    // Actualizar el label del sort chip actual
    const sortLabel = document.getElementById('sort-label');
    const sortKey = { 'recentlyAdded': 'recent_label', 'recentlyPlayed': 'recent_played', 'title': 'title', 'artist': 'artist', 'duration': 'duration' }[currentSort];
    if (sortLabel && sortKey) sortLabel.textContent = t(sortKey);
}

// Mostrar modal de selección de idioma en la primera ejecución
async function showFirstRunLanguagePicker() {
    const langs = [
        { code: 'es', name: 'Español', flag: '🇪🇸' },
        { code: 'en', name: 'English', flag: '🇬🇧' },
        { code: 'fr', name: 'Français', flag: '🇫🇷' },
        { code: 'de', name: 'Deutsch', flag: '🇩🇪' },
        { code: 'ja', name: '日本語', flag: '🇯🇵' },
        { code: 'ko', name: '한국어', flag: '🇰🇷' }
    ];
    let bodyHtml = '<div class="lang-picker">';
    for (const l of langs) {
        bodyHtml += `<button class="lang-option" onclick="window._langChoice='${l.code}';closeModal();"><span class="lang-flag">${l.flag}</span><span>${l.name}</span></button>`;
    }
    bodyHtml += '</div>';
    showModal(t('first_run_title'), `<p style="margin-bottom:12px;color:var(--text-dim);font-size:14px;">${t('first_run_msg')}</p>${bodyHtml}`,
        `<button class="modal-btn modal-btn-primary" onclick="window._langChoice='es';closeModal();">OK</button>`);
    window._langChoice = null;
    return new Promise(resolve => {
        const check = setInterval(() => {
            if (document.getElementById('modal-overlay').classList.contains('hidden')) {
                clearInterval(check);
                resolve(window._langChoice || 'es');
            }
        }, 50);
    });
}


// === Phone Link (Wave Android <-> PC) ===
function updatePhoneUI(status) {
    if (status) phoneLinkState = status;
    const btn = document.getElementById('btn-phone');
    const lbl = document.getElementById('btn-phone-label');
    const banner = document.getElementById('phone-banner');
    const nameEl = document.getElementById('phone-banner-name');
    const switchBtn = document.getElementById('phone-switch-btn');
    const addBtn = document.getElementById('btn-add');

    if (phoneLinkState.connected) {
        if (btn) btn.classList.add('connected');
        if (lbl) lbl.textContent = phoneLinkState.deviceName || t('phone_btn_connected');
        if (banner) banner.classList.remove('hidden');
        if (nameEl) nameEl.textContent = `${phoneLinkState.deviceName || 'Android'} (${phoneLinkState.songCount || 0})`;
        if (switchBtn) switchBtn.textContent = phoneLinkState.active ? t('phone_view_pc') : t('phone_view_phone');
    } else {
        if (btn) btn.classList.remove('connected');
        if (lbl) lbl.textContent = t('phone_btn');
        if (banner) banner.classList.add('hidden');
    }
    if (addBtn) addBtn.style.display = phoneLinkState.active ? 'none' : '';
}

function openPhoneConnectModal() {
    if (phoneLinkState.connected) {
        showModal(
            t('phone_modal_title'),
            `<div class="modal-message">${escapeHtml(tf('phone_connected_msg', { device: phoneLinkState.deviceName || 'Android', n: phoneLinkState.songCount || 0 }))}<br><span style="color:var(--text-dim);font-size:12px;">${escapeHtml(phoneLinkState.host || '')}:${phoneLinkState.port || 45454}</span></div>`,
            `<button class="modal-btn modal-btn-cancel" onclick="closeModal();">${t('cancel')}</button>
             <button class="modal-btn modal-btn-cancel" onclick="closeModal();refreshPhoneLibrary();">↻</button>
             <button class="modal-btn modal-btn-primary" onclick="closeModal();disconnectPhone();">${t('phone_disconnect_btn')}</button>`
        );
        return;
    }

    const codeId = 'phone-code-' + Date.now();
    const ipId = 'phone-ip-' + Date.now();
    const errId = 'phone-err-' + Date.now();
    const btnId = 'phone-conn-btn-' + Date.now();

    showModal(
        t('phone_modal_title'),
        `<p style="color:var(--text-dim);font-size:13px;margin:0 0 14px;line-height:1.4;">${escapeHtml(t('phone_modal_desc'))}</p>
         <div id="${errId}" class="phone-error-box hidden"></div>
         <input type="text" id="${codeId}" class="modal-input phone-code-input" maxlength="7" inputmode="numeric" placeholder="${escapeHtml(t('phone_code_placeholder'))}" onkeydown="if(event.key==='Enter')submitPhoneConnect('${codeId}','${ipId}','${errId}','${btnId}');" />
         <input type="text" id="${ipId}" class="modal-input" style="margin-bottom:8px;font-size:12px;" placeholder="${escapeHtml(t('phone_ip_placeholder'))}" onkeydown="if(event.key==='Enter')submitPhoneConnect('${codeId}','${ipId}','${errId}','${btnId}');" />`,
        `<button class="modal-btn modal-btn-cancel" onclick="closeModal();">${t('cancel')}</button>
         <button id="${btnId}" class="modal-btn modal-btn-primary" onclick="submitPhoneConnect('${codeId}','${ipId}','${errId}','${btnId}');">${t('phone_connect_btn')}</button>`
    );
    setTimeout(() => { document.getElementById(codeId)?.focus(); }, 80);
}

async function submitPhoneConnect(codeId, ipId, errId, btnId) {
    const codeInput = document.getElementById(codeId);
    const ipInput = document.getElementById(ipId);
    const errBox = document.getElementById(errId);
    const btn = document.getElementById(btnId);
    if (!codeInput || !btn) return;

    const code = (codeInput.value || '').trim();
    const host = (ipInput?.value || '').trim();
    if (errBox) errBox.classList.add('hidden');

    btn.disabled = true;
    const origText = btn.textContent;
    btn.textContent = t('phone_connecting');

    try {
        const status = await WaveAPI.call('phone.connect', { code, host }, 25000);
        closeModal();
        selectedSongIds.clear();
        updatePhoneUI(status);
        currentPlaylist = null;
        await loadSongs();
        await loadPlaylists();
        renderRecentSlider();
        showToast(
            t('phone_connected_toast'),
            tf('phone_connected_msg', { device: status.deviceName || 'Android', n: status.songCount || 0 }),
            '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M17 1.01L7 1c-1.1 0-2 .9-2 2v18c0 1.1.9 2 2 2h10c1.1 0 2-.9 2-2V3c0-1.1-.9-1.99-2-1.99zM17 19H7V5h10v14z"/></svg>'
        );
    } catch (e) {
        if (errBox) {
            errBox.textContent = e.message || String(e);
            errBox.classList.remove('hidden');
        }
        btn.disabled = false;
        btn.textContent = origText;
    }
}

async function togglePhoneSource() {
    if (!phoneLinkState.connected) return;
    const nextActive = !phoneLinkState.active;
    const status = await WaveAPI.call('phone.setViewActive', { active: nextActive });
    selectedSongIds.clear();
    lastClickedId = null;
    updatePhoneUI(status);
    currentPlaylist = null;
    await loadSongs();
    await loadPlaylists();
    renderRecentSlider();
}

async function refreshPhoneLibrary() {
    if (!phoneLinkState.connected) return;
    try {
        const status = await WaveAPI.call('phone.refresh', {}, 20000);
        updatePhoneUI(status);
        currentPlaylist = null;
        await loadSongs();
        await loadPlaylists();
        showToast(
            t('phone_connected_toast'),
            tf('phone_connected_msg', { device: status.deviceName || 'Android', n: status.songCount || 0 }),
            '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M17 1.01L7 1c-1.1 0-2 .9-2 2v18c0 1.1.9 2 2 2h10c1.1 0 2-.9 2-2V3c0-1.1-.9-1.99-2-1.99zM17 19H7V5h10v14z"/></svg>'
        );
    } catch (e) {
        await modalAlert(t('error'), e.message || String(e));
    }
}

async function disconnectPhone() {
    const status = await WaveAPI.call('phone.disconnect');
    selectedSongIds.clear();
    lastClickedId = null;
    updatePhoneUI(status || { connected: false, active: false });
    currentPlaylist = null;
    await loadSongs();
    await loadPlaylists();
    renderRecentSlider();
}


async function copyPhoneSongsToPc(fallbackSongId) {
    const ids = selectedSongIds.size > 0
        ? Array.from(selectedSongIds).filter(id => id < 0)
        : (fallbackSongId != null && fallbackSongId < 0 ? [fallbackSongId] : []);
    if (ids.length === 0) return;

    const folderRes = await WaveAPI.call('window.selectFolder', {
        title: 'Selecciona la carpeta destino en la computadora'
    });
    if (!folderRes || folderRes.cancelled || !folderRes.path) return;

    showImportOverlay(ids.length > 1
        ? `Copiando ${ids.length} canciones a la computadora...`
        : 'Copiando canción a la computadora...');
    const countEl = document.getElementById('import-count');
    if (countEl) countEl.textContent = `Copiando 0 / ${ids.length}`;

    try {
        const res = await WaveAPI.call('phone.copySongsToPc', { songIds: ids, folderPath: folderRes.path }, 0);
        if (res && res.success && res.count > 0) {
            const msg = res.count === 1
                ? `Se copió 1 canción a ${res.folder}`
                : `Se copiaron ${res.count} canciones a ${res.folder}`;
            showToast('Copia exitosa', msg, '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M9 16.2L4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4L9 16.2z"/></svg>');
            clearSelection();
            if (!phoneLinkState.active) await loadSongs();
        } else if (res && !res.cancelled) {
            await modalAlert(t('error') || 'Error', 'No se pudieron copiar las canciones seleccionadas. Verifica la conexión con el celular.');
        }
    } catch (e) {
        await modalAlert(t('error') || 'Error', e.message || String(e));
    } finally {
        hideImportOverlay();
    }
}

async function refreshRemoteModalState() {
    try {
        const st = await WaveAPI.call('remote.status');
        const chk = document.getElementById('remote-toggle-checkbox');
        const codeEl = document.getElementById('remote-code-display');
        const statusEl = document.getElementById('remote-controller-status');
        if (chk) chk.checked = st.enabled;
        if (codeEl) codeEl.textContent = st.code || '------';
        if (statusEl) {
            statusEl.textContent = st.controllerName ? `Dispositivo conectado: ${st.controllerName}` : 'Esperando conexión del celular...';
        }
    } catch (e) { }
}

async function toggleRemoteEnabled(enabled) {
    try {
        await WaveAPI.call('remote.setEnabled', { enabled });
        refreshRemoteModalState();
    } catch (e) {
        await modalAlert('Error', e.message || String(e));
    }
}

async function regenerateRemoteCode() {
    try {
        await WaveAPI.call('remote.regenerateCode');
        refreshRemoteModalState();
    } catch (e) {
        await modalAlert('Error', e.message || String(e));
    }
}

async function openRemoteModal() {
    try {
        const st = await WaveAPI.call('remote.status');
        showModal(
            'Control remoto PC',
            `<div style="text-align:center;padding:12px 0;">
                <div style="font-size:16px;font-weight:700;color:var(--text);margin-bottom:8px;">Control Remoto Wave</div>
                <div style="font-size:13px;color:var(--text-dim);margin-bottom:14px;">${st.controllerName ? 'Conectado a ' + st.controllerName : 'Tu celular actúa como control a distancia de la PC.'}</div>
                <div style="font-size:13px;color:var(--accent);font-weight:600;background:rgba(var(--accent-rgb),0.12);padding:10px;border-radius:8px;">${st.controllerName ? '✓ Sesión activa y sincronizada' : 'Abre Wave en tu celular para controlar la música en la PC.'}</div>
            </div>`,
            `<button class="modal-btn modal-btn-primary" onclick="closeModal()">Cerrar</button>`
        );
    } catch (e) {
        showModal('Control remoto PC', `<div class="modal-message">Error: ${e.message}</div>`, `<button class="modal-btn modal-btn-primary" onclick="closeModal()">Cerrar</button>`);
    }
}
