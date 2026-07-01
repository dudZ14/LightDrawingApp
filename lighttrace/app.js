// =========================================================
//  LightTrace — app.js
// =========================================================

// ===== CONFIG =====
const Config = {
    brightnessThreshold: 200,
    minSize: 3,
    smoothing: 4,
    brushSize: 8,
    brushColor: '#ff6b35',
    opacity: 0.9,
    glowEffect: true,
    maxSnapshots: 24,
    procWidth: 160,
    procHeight: 120
};

// ===== AUDIO ENGINE =====
const LightAudio = {
    ctx: null,
    osc: null,
    gainNode: null,
    filterNode: null,
    reverbNode: null,
    _active: false,
    _velBuffer: [],      // rolling average of recent velocities
    _velBufSize: 6,
    _lastFreq: 300,
    _fadeOutTimer: null,
    enabled: false,      // user must explicitly enable audio

    _ensureCtx() {
        if (this.ctx) return;
        this.ctx = new (window.AudioContext || window.webkitAudioContext)();

        // Oscillator (sine for smoothness)
        this.osc = this.ctx.createOscillator();
        this.osc.type = 'sine';
        this.osc.frequency.setValueAtTime(300, this.ctx.currentTime);

        // Second oscillator slightly detuned for richness
        this.osc2 = this.ctx.createOscillator();
        this.osc2.type = 'sine';
        this.osc2.frequency.setValueAtTime(302, this.ctx.currentTime);
        this.osc2.detune.setValueAtTime(7, this.ctx.currentTime);

        // Low-pass filter — softens the tone
        this.filterNode = this.ctx.createBiquadFilter();
        this.filterNode.type = 'lowpass';
        this.filterNode.frequency.setValueAtTime(1200, this.ctx.currentTime);
        this.filterNode.Q.setValueAtTime(1.5, this.ctx.currentTime);

        // Master gain (controls silence vs audible)
        this.gainNode = this.ctx.createGain();
        this.gainNode.gain.setValueAtTime(0, this.ctx.currentTime);

        // Gain for second osc (quieter)
        this.gain2 = this.ctx.createGain();
        this.gain2.gain.setValueAtTime(0.4, this.ctx.currentTime);

        // Chain: osc → filter → gainNode → destination
        this.osc.connect(this.filterNode);
        this.osc2.connect(this.gain2);
        this.gain2.connect(this.filterNode);
        this.filterNode.connect(this.gainNode);
        this.gainNode.connect(this.ctx.destination);

        this.osc.start();
        this.osc2.start();
    },

    // Call this with the pixel-distance velocity each frame while recording
    update(velocity) {
        if (!this.enabled) return;
        this._ensureCtx();
        if (this.ctx.state === 'suspended') this.ctx.resume();

        // Rolling average velocity
        this._velBuffer.push(velocity);
        if (this._velBuffer.length > this._velBufSize) this._velBuffer.shift();
        const avgVel = this._velBuffer.reduce((a, b) => a + b, 0) / this._velBuffer.length;

        // Map velocity (0–40 px/frame) to frequency (180–900 Hz), clamped
        const minVel = 0, maxVel = 40;
        const minFreq = 180, maxFreq = 900;
        const t = Math.min(1, Math.max(0, (avgVel - minVel) / (maxVel - minVel)));
        const targetFreq = minFreq + t * (minFreq - minFreq) + t * (maxFreq - minFreq);
        // Smooth freq glide
        const freq = this._lastFreq + (targetFreq - this._lastFreq) * 0.18;
        this._lastFreq = freq;

        this.osc.frequency.setTargetAtTime(freq, this.ctx.currentTime, 0.04);
        this.osc2.frequency.setTargetAtTime(freq * 1.005, this.ctx.currentTime, 0.04);

        // Filter cutoff tracks velocity (brighter when fast)
        const cutoff = 600 + t * 2400;
        this.filterNode.frequency.setTargetAtTime(cutoff, this.ctx.currentTime, 0.08);

        // Fade in
        if (!this._active) {
            this.gainNode.gain.setTargetAtTime(0.18, this.ctx.currentTime, 0.06);
            this._active = true;
        }
        if (this._fadeOutTimer) { clearTimeout(this._fadeOutTimer); this._fadeOutTimer = null; }

        // Auto-silence after 120ms of no updates (light lost)
        this._fadeOutTimer = setTimeout(() => this.silence(), 120);
    },

    silence() {
        if (!this.ctx) return;
        this.gainNode.gain.setTargetAtTime(0, this.ctx.currentTime, 0.1);
        this._active = false;
        this._velBuffer = [];
        this._lastFreq = 300;
    },

    stop() {
        this.silence();
        if (this._fadeOutTimer) { clearTimeout(this._fadeOutTimer); this._fadeOutTimer = null; }
    }
};

// ===== STATE =====
const State = {
    stream: null, videoElement: null,
    processingCtx: null, drawCanvas: null, drawCtx: null,
    recording: false, currentProject: null, projects: [],
    lastX: null, lastY: null, lightLost: true,
    totalTraces: 0, sessionStart: null, timerInterval: null,
    smoothBuffer: [], smoothSumX: 0, smoothSumY: 0, smoothIndex: 0
};

// ===== UTILS =====
function showToast(msg, dur = 2500) {
    const t = document.getElementById('toast');
    t.textContent = msg; t.classList.add('show');
    setTimeout(() => t.classList.remove('show'), dur);
}
function formatTime(sec) {
    return `${String(Math.floor(sec/60)).padStart(2,'0')}:${String(sec%60).padStart(2,'0')}`;
}
function loadProjects() {
    const s = localStorage.getItem('lighttrace_projects');
    State.projects = s ? JSON.parse(s) : [];
}
function saveProjects() {
    localStorage.setItem('lighttrace_projects', JSON.stringify(State.projects));
}
function hexToRgb(hex) {
    const r = parseInt(hex.slice(1,3),16), g = parseInt(hex.slice(3,5),16), b = parseInt(hex.slice(5,7),16);
    return [r,g,b];
}

// ===== CALIBRATION PREVIEW =====
const calibPreview = {
    _stream: null,
    _raf: null,
    _procCanvas: null,

    async start() {
        const video = document.getElementById('calibVideo');
        const overlay = document.getElementById('calibOverlay');
        const status = document.getElementById('calibStatus');
        if (!this._procCanvas) {
            this._procCanvas = document.createElement('canvas');
            this._procCanvas.width = Config.procWidth;
            this._procCanvas.height = Config.procHeight;
        }
        const pc = this._procCanvas.getContext('2d', { willReadFrequently: true });
        try {
            this._stream = await navigator.mediaDevices.getUserMedia({ video: { width:{ideal:800}, height:{ideal:600} } });
            video.srcObject = this._stream;
            await video.play();
            status.textContent = 'Aponte uma fonte de luz para ver a deteção em tempo real.';
        } catch(e) {
            status.textContent = 'Câmara não disponível: ' + e.message;
            return;
        }

        const loop = () => {
            if (!document.getElementById('optionsScreen').classList.contains('active')) return;
            if (video.readyState < 2) { this._raf = requestAnimationFrame(loop); return; }

            const W = overlay.width = overlay.offsetWidth;
            const H = overlay.height = overlay.offsetHeight;
            const ctx = overlay.getContext('2d');
            ctx.clearRect(0, 0, W, H);

            pc.drawImage(video, 0, 0, Config.procWidth, Config.procHeight);
            const id = pc.getImageData(0, 0, Config.procWidth, Config.procHeight);
            const d = id.data, thresh = Config.brightnessThreshold, minSz = Config.minSize;
            let sx=0, sy=0, cnt=0;
            for (let i=0; i<d.length; i+=4) {
                const br = (d[i]*77 + d[i+1]*150 + d[i+2]*29) >> 8;
                if (br >= thresh) { const x=(i/4)%Config.procWidth, y=Math.floor((i/4)/Config.procWidth); sx+=x; sy+=y; cnt++; }
            }
            if (cnt >= minSz) {
                // mirror X to match CSS scaleX(-1)
                const rx = (1 - (sx/cnt)/Config.procWidth) * W;
                const ry = (sy/cnt)/Config.procHeight * H;
                const r = Math.max(18, Math.sqrt(cnt) * 1.5);
                ctx.beginPath(); ctx.arc(rx, ry, r, 0, Math.PI*2);
                ctx.strokeStyle = '#00ff88'; ctx.lineWidth = 2.5; ctx.stroke();
                ctx.beginPath(); ctx.arc(rx, ry, 4, 0, Math.PI*2);
                ctx.fillStyle = '#00ff88'; ctx.fill();
                status.textContent = `Detetado — pixels: ${cnt}, tamanho: ${Math.round(r)}px`;
            } else {
                status.textContent = cnt > 0 ? `Fonte muito pequena (${cnt} px < mín. ${minSz})` : 'Nenhuma fonte detetada';
            }
            this._raf = requestAnimationFrame(loop);
        };
        this._raf = requestAnimationFrame(loop);
    },

    stop() {
        if (this._raf) { cancelAnimationFrame(this._raf); this._raf = null; }
        if (this._stream) { this._stream.getTracks().forEach(t=>t.stop()); this._stream = null; }
        const video = document.getElementById('calibVideo');
        if (video) video.srcObject = null;
        const status = document.getElementById('calibStatus');
        if (status) status.textContent = 'A iniciar câmara…';
    }
};

// ===== APP =====
const app = {
    showScreen(id) { document.querySelectorAll('.screen').forEach(s=>s.classList.remove('active')); document.getElementById(id).classList.add('active'); },
    backToMenu() { if (State.stream) drawing.stop(); calibPreview.stop(); this.showScreen('mainMenu'); },
    showOptions() { this.showScreen('optionsScreen'); calibPreview.start(); },
    showProjects() { loadProjects(); projects.render(); this.showScreen('projectsScreen'); },
    startNewProject() {
        const name = prompt('Nome do projeto:', `Projeto ${new Date().toLocaleDateString()}`);
        if (!name) return;
        State.currentProject = { id: Date.now().toString(), name, createdAt: Date.now(), snapshots: [], totalTraces: 0, duration: 0 };
        document.getElementById('projectName').textContent = name;
        document.getElementById('snapshotCount').textContent = '0';
        document.getElementById('maxSnapshots').textContent = Config.maxSnapshots;
        document.getElementById('traceCount').textContent = '0';
        State.totalTraces = 0;
        drawing.init();
        this.showScreen('drawScreen');
    }
};

// ===== DRAWING =====
const drawing = {
    async init() {
        State.drawCanvas = document.createElement('canvas');
        State.drawCanvas.width = 800; State.drawCanvas.height = 600;
        State.drawCtx = State.drawCanvas.getContext('2d');
        State.drawCtx.fillStyle = '#050508'; State.drawCtx.fillRect(0,0,800,600);
        State.drawCtx.lineCap = 'round'; State.drawCtx.lineJoin = 'round';

        const dc = document.getElementById('drawCanvas');
        dc.width = 800; dc.height = 600;

        State.videoElement = document.getElementById('videoFeed');
        const pc = document.createElement('canvas');
        pc.width = Config.procWidth; pc.height = Config.procHeight;
        State.processingCtx = pc.getContext('2d', { willReadFrequently: true });

        try {
            State.stream = await navigator.mediaDevices.getUserMedia({ video: { width:{ideal:800}, height:{ideal:600} } });
            State.videoElement.srcObject = State.stream;
            await State.videoElement.play();
            State.smoothBuffer = Array(Config.smoothing).fill().map(()=>({x:0,y:0}));
            State.smoothSumX = State.smoothSumY = State.smoothIndex = 0;
            State.lastX = State.lastY = null; State.lightLost = true;
            this.startLoop(); this.startTimer();
            showToast('Câmara ativada. Aponte uma fonte de luz e clique Iniciar');
        } catch(e) { showToast('Erro: '+e.message); }
    },

    startTimer() {
        State.sessionStart = Date.now();
        if (State.timerInterval) clearInterval(State.timerInterval);
        State.timerInterval = setInterval(() => {
            document.getElementById('timerDisplay').textContent = formatTime(Math.floor((Date.now()-State.sessionStart)/1000));
        }, 1000);
    },

    startLoop() {
        const loop = () => {
            if (!State.videoElement || State.videoElement.readyState < 2) { requestAnimationFrame(loop); return; }
            State.processingCtx.drawImage(State.videoElement, 0, 0, Config.procWidth, Config.procHeight);
            const id = State.processingCtx.getImageData(0, 0, Config.procWidth, Config.procHeight);
            const lp = this.detectLight(id);
            if (lp.found) {
                this.updateCursorSmooth(lp);
                if (State.recording) this.traceLight(lp);
            } else {
                if (!State.lightLost) {
                    State.lastX = State.lastY = null; State.lightLost = true;
                    document.getElementById('lightCursor').style.opacity = '0';
                }
            }
            requestAnimationFrame(loop);
        };
        requestAnimationFrame(loop);
    },

    detectLight(imageData) {
        const d = imageData.data, thresh = Config.brightnessThreshold;
        let sx=0,sy=0,cnt=0,mx=0;
        for (let i=0;i<d.length;i+=4) {
            const br=(d[i]+d[i+1]+d[i+2])/3;
            if (br>=thresh) {
                const x=(i/4)%Config.procWidth, y=Math.floor((i/4)/Config.procWidth);
                sx+=x; sy+=y; cnt++; if(br>mx)mx=br;
            }
        }
        if (cnt < Config.minSize) return {found:false};
        return { found:true, x:(Config.procWidth-1-sx/cnt)/Config.procWidth, y:(sy/cnt)/Config.procHeight, brightness:mx, count:cnt };
    },

    _smooth(px, py) {
        const buf = State.smoothBuffer, old = buf[State.smoothIndex];
        State.smoothSumX += px - old.x; State.smoothSumY += py - old.y;
        old.x = px; old.y = py;
        State.smoothIndex = (State.smoothIndex+1) % Config.smoothing;
        return [State.smoothSumX/Config.smoothing, State.smoothSumY/Config.smoothing];
    },

    updateCursorSmooth(lp) {
        const [sx,sy] = this._smooth(lp.x*800, lp.y*600);
        const cur = document.getElementById('lightCursor');
        cur.style.left=sx+'px'; cur.style.top=sy+'px'; cur.style.opacity='1';
        cur.style.background=Config.brushColor; cur.style.boxShadow=`0 0 20px ${Config.brushColor}`;
        return [sx,sy];
    },

    traceLight(lp) {
        const [sx,sy] = this.updateCursorSmooth(lp);
        if (State.lightLost) { State.lastX=sx; State.lastY=sy; State.lightLost=false; return; }
        const velocity = State.lastX!==null ? Math.hypot(sx-State.lastX, sy-State.lastY) : 0;
        if (velocity > 0.5) {
            const intensity=(lp.brightness-Config.brightnessThreshold)/(255-Config.brightnessThreshold);
            const size=Config.brushSize*(0.5+Math.min(1,intensity*0.8));
            State.drawCtx.beginPath();
            State.drawCtx.moveTo(State.lastX,State.lastY);
            State.drawCtx.lineTo(sx,sy);
            State.drawCtx.strokeStyle=Config.brushColor;
            State.drawCtx.lineWidth=Math.max(2,size);
            State.drawCtx.globalAlpha=Config.opacity;
            if (Config.glowEffect) { State.drawCtx.shadowBlur=size*1.2; State.drawCtx.shadowColor=Config.brushColor; }
            State.drawCtx.stroke(); State.drawCtx.shadowBlur=0;
            State.totalTraces++;
            document.getElementById('traceCount').textContent=State.totalTraces;
            LightAudio.update(velocity);
        }
        State.lastX=sx; State.lastY=sy;
        document.getElementById('drawCanvas').getContext('2d').drawImage(State.drawCanvas,0,0);
    },

    toggleRecording() {
        State.recording = !State.recording;
        const btn = document.getElementById('recordBtn');
        const voiceBtn = document.getElementById('voiceBtn');
        if (State.recording) {
            btn.textContent='⏹️ Parar'; btn.style.background='#ef4444';
            // Se voz estava ligada, iniciar reconhecimento agora
            if (voice.enabled && voice.recognition) {
                try { voice.recognition.start(); } catch(e) {}
            }
            showToast('Gravando...');
        } else {
            btn.textContent='🔴 Iniciar'; btn.style.background='';
            State.lastX=State.lastY=null; LightAudio.stop();
            // Parar reconhecimento mas manter voice.enabled (retoma no próximo Iniciar)
            if (voice.recognition) {
                try { voice.recognition.stop(); } catch(e) {}
            }
            showToast('Pausado');
        }
    },

    captureSnapshot() {
        if (!State.currentProject) return;
        if (State.currentProject.snapshots.length>=Config.maxSnapshots) { showToast(`Máximo ${Config.maxSnapshots} atingido!`); return; }
        State.currentProject.snapshots.push({ id:Date.now(), data:State.drawCanvas.toDataURL('image/png'), timestamp:Date.now(), tracesAtCapture:State.totalTraces });
        document.getElementById('snapshotCount').textContent=State.currentProject.snapshots.length;
        showToast(`Snapshot ${State.currentProject.snapshots.length}/${Config.maxSnapshots}`);
        const dc=document.getElementById('drawCanvas'), ctx=dc.getContext('2d');
        ctx.fillStyle='rgba(255,255,255,0.15)'; ctx.fillRect(0,0,800,600);
        setTimeout(()=>ctx.drawImage(State.drawCanvas,0,0),100);
    },

    clear() {
        // Reset alpha e sombra antes de limpar — caso contrário o fillRect fica semitransparente
        State.drawCtx.globalAlpha = 1;
        State.drawCtx.shadowBlur = 0;
        State.drawCtx.globalCompositeOperation = 'source-over';
        State.drawCtx.fillStyle = '#050508';
        State.drawCtx.fillRect(0, 0, 800, 600);
        State.lastX = State.lastY = null;
        State.lightLost = true;
        State.totalTraces = 0;
        document.getElementById('traceCount').textContent = '0';
        showToast('Limpo');
        const dc = document.getElementById('drawCanvas');
        const dctx = dc.getContext('2d');
        dctx.globalAlpha = 1;
        dctx.drawImage(State.drawCanvas, 0, 0);
    },

    finish() {
        if (!State.currentProject) return;
        // Stop recording first if active
        if (State.recording) {
            State.recording=false;
            const btn=document.getElementById('recordBtn');
            btn.textContent='🔴 Iniciar'; btn.style.background='';
            State.lastX=State.lastY=null; LightAudio.stop();
            if (voice.recognition) { try { voice.recognition.stop(); } catch(e) {} }
        }
        State.currentProject.totalTraces=State.totalTraces;
        State.currentProject.duration=Math.floor((Date.now()-State.sessionStart)/1000);
        loadProjects(); State.projects.unshift(State.currentProject); saveProjects();
        showToast(`"${State.currentProject.name}" guardado!`);
        app.showProjects(); this.stop();
    },

    stop() {
        State.recording=false;
        LightAudio.stop();
        if (State.stream) { State.stream.getTracks().forEach(t=>t.stop()); State.stream=null; }
        if (State.timerInterval) clearInterval(State.timerInterval);
    }
};

// ===== PROJETOS =====
const projects = {
    render() {
        const c = document.getElementById('projectsList');
        if (!State.projects.length) { c.innerHTML='<div class="project-card" style="text-align:center;padding:2rem">Sem projetos ainda.</div>'; return; }
        c.innerHTML = State.projects.map(p=>`
            <div class="project-card">
                <img src="${p.snapshots[0]?.data||''}" alt="${this.esc(p.name)}" onerror="this.style.height='80px'" onclick="projects.open('${p.id}')" style="cursor:pointer">
                <div class="project-info">
                    <div class="project-name-card" onclick="projects.open('${p.id}')" style="cursor:pointer">${this.esc(p.name)}</div>
                    <div class="project-meta">📸 ${p.snapshots.length} | ✏️ ${p.totalTraces} | ⏱ ${formatTime(p.duration||0)}</div>
                    <div class="project-meta">📅 ${new Date(p.createdAt).toLocaleDateString()}</div>
                    <div class="project-card-actions">
                        <button class="project-action-btn" onclick="projects.rename('${p.id}')">✏️ Renomear</button>
                        <button class="project-action-btn danger" onclick="projects.delete('${p.id}')">🗑️ Eliminar</button>
                    </div>
                </div>
            </div>`).join('');
    },
    esc(s) { return s.replace(/[&<>]/g,m=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[m])); },
    open(id) {
        const p = State.projects.find(x=>x.id===id);
        if (!p) return;
        State.currentProject=p;
        player.stop();
        projectView.render(p);
        app.showScreen('projectScreen');
    },
    rename(id) {
        const p = State.projects.find(x=>x.id===id);
        if (!p) return;
        const newName = prompt('Novo nome:', p.name);
        if (!newName || !newName.trim()) return;
        p.name = newName.trim();
        saveProjects();
        this.render();
        showToast('Nome alterado.');
    },
    delete(id) {
        const p = State.projects.find(x=>x.id===id);
        if (!p) return;
        if (!confirm(`Eliminar o projeto "${p.name}"? Esta ação é irreversível.`)) return;
        State.projects = State.projects.filter(x=>x.id!==id);
        saveProjects();
        this.render();
        showToast('Projeto eliminado.');
    },
    createAverageFromAll() {
        if (!State.projects.length) { showToast('Sem projetos'); return; }
        const all=[]; State.projects.forEach(p=>all.push(...p.snapshots));
        if (!all.length) { showToast('Sem snapshots'); return; }
        projectView._buildAverageProject(all, 'Média_Geral');
    }
};

// ===== IMAGE ANALYSIS =====
const imgAnalysis = {
    loadPixels(dataURL) {
        return new Promise(resolve=>{
            const img=new Image(); img.onload=()=>{
                const c=document.createElement('canvas'); c.width=img.width; c.height=img.height;
                c.getContext('2d').drawImage(img,0,0);
                resolve(c.getContext('2d').getImageData(0,0,c.width,c.height));
            }; img.src=dataURL;
        });
    },

    async mergedImageData(snapshots) {
        if (!snapshots.length) return null;
        const ids = await Promise.all(snapshots.map(s=>this.loadPixels(s.data)));
        const w=ids[0].width, h=ids[0].height;
        const acc=new Float32Array(w*h*4);
        ids.forEach(id=>{ for(let i=0;i<id.data.length;i++) acc[i]+=id.data[i]; });
        const res=new ImageData(w,h);
        for(let i=0;i<res.data.length;i++) res.data[i]=Math.round(acc[i]/ids.length);
        return res;
    },

    // Full colour analysis — only active (non-background) pixels
    colourAnalysis(imageData) {
        const d = imageData.data;
        // bins
        const hue   = new Float32Array(360);   // 0–359°
        const rBins = new Uint32Array(256);
        const gBins = new Uint32Array(256);
        const bBins = new Uint32Array(256);
        // scatter: array of {h,s} samples (max 4000)
        const scatter = [];
        const SCATTER_STEP = Math.max(1, Math.floor(d.length / 4 / 4000));
        let sampleIdx = 0;

        for (let i = 0; i < d.length; i += 4) {
            const rv = d[i], gv = d[i+1], bv = d[i+2];
            // Fundo: menos de 12 em todos os canais → ignorar
            if (rv < 12 && gv < 12 && bv < 12) continue;

            // RGB activo
            rBins[rv]++; gBins[gv]++; bBins[bv]++;

            // Converter para HSL
            const rn = rv/255, gn = gv/255, bn = bv/255;
            const mx = Math.max(rn,gn,bn), mn = Math.min(rn,gn,bn);
            const delta = mx - mn;
            const l = (mx + mn) / 2;

            if (delta < 0.05) continue; // quase-cinzento → não contribui para hue/scatter

            let h = 0;
            if (mx === rn)      h = ((gn - bn) / delta + 6) % 6 * 60;
            else if (mx === gn) h = ((bn - rn) / delta + 2) * 60;
            else                h = ((rn - gn) / delta + 4) * 60;

            const s = delta / (1 - Math.abs(2*l - 1));

            hue[Math.round(h) % 360] += s; // weight by saturation → vivid colours count more

            sampleIdx++;
            if (sampleIdx % SCATTER_STEP === 0) scatter.push({ h: Math.round(h) % 360, s });
        }
        return { hue, rBins, gBins, bBins, scatter };
    },

    stats(imageData, thresh=5) {
        const d=imageData.data;
        let sR=0,sG=0,sB=0,sL=0,sSat=0,n=0;
        for(let i=0;i<d.length;i+=4) {
            const rv=d[i],gv=d[i+1],bv=d[i+2];
            if(rv<thresh&&gv<thresh&&bv<thresh) continue;
            sR+=rv; sG+=gv; sB+=bv;
            sL+=0.299*rv+0.587*gv+0.114*bv;
            const mx=Math.max(rv,gv,bv),mn=Math.min(rv,gv,bv),s=(mx+mn)/2;
            sSat+=(mx===mn?0:(s<128?(mx-mn)/(mx+mn):(mx-mn)/(510-mx-mn)));
            n++;
        }
        if(!n) return null;
        return { avgR:Math.round(sR/n), avgG:Math.round(sG/n), avgB:Math.round(sB/n),
                 avgLum:Math.round(sL/n), avgSat:Math.round(sSat/n*100), activePixels:n };
    },

    // Hotspots: find top-N brightest clusters in an imageData (low-res)
    hotspots(imageData, topN=8) {
        const W=imageData.width, H=imageData.height, d=imageData.data;
        const cells=[], cw=Math.ceil(W/20), ch=Math.ceil(H/20);
        for(let cy=0;cy<ch;cy++) for(let cx=0;cx<cw;cx++) {
            let s=0,cnt=0;
            for(let oy=0;oy<20&&cy*20+oy<H;oy++) for(let ox=0;ox<20&&cx*20+ox<W;ox++) {
                const i=((cy*20+oy)*W+(cx*20+ox))*4;
                s+=(d[i]+d[i+1]+d[i+2])/3; cnt++;
            }
            cells.push({x:(cx*20+10)/W, y:(cy*20+10)/H, lum:s/cnt});
        }
        return cells.sort((a,b)=>b.lum-a.lum).slice(0,topN);
    },

    // Dominant colours: k-means lite (k colours, sample every step pixels)
    dominantColors(imageData, k=6) {
        const d=imageData.data, step=8;
        const pts=[];
        for(let i=0;i<d.length;i+=4*step) {
            // lower threshold to catch dim light traces in dark images
            if(d[i]<6&&d[i+1]<6&&d[i+2]<6) continue;
            pts.push([d[i],d[i+1],d[i+2]]);
        }
        if(!pts.length) return [{r:80,g:80,b:80,count:1}]; // fallback
        // init centres: spread sample
        let centres=[];
        for(let j=0;j<k;j++) centres.push(pts[Math.floor(j*pts.length/k)].slice());
        for(let iter=0;iter<8;iter++) {
            const sums=Array.from({length:k},()=>[0,0,0,0]);
            pts.forEach(p=>{
                let best=0,bd=Infinity;
                centres.forEach((c,ci)=>{const d2=(p[0]-c[0])**2+(p[1]-c[1])**2+(p[2]-c[2])**2; if(d2<bd){bd=d2;best=ci;}});
                sums[best][0]+=p[0]; sums[best][1]+=p[1]; sums[best][2]+=p[2]; sums[best][3]++;
            });
            centres=sums.map((s,i)=>s[3]?[s[0]/s[3],s[1]/s[3],s[2]/s[3]]:centres[i]);
        }
        // assign counts
        const counts=new Array(k).fill(0);
        pts.forEach(p=>{ let best=0,bd=Infinity; centres.forEach((c,ci)=>{const d2=(p[0]-c[0])**2+(p[1]-c[1])**2+(p[2]-c[2])**2; if(d2<bd){bd=d2;best=ci;}}); counts[best]++; });
        return centres.map((c,i)=>({ r:Math.round(c[0]), g:Math.round(c[1]), b:Math.round(c[2]), count:counts[i] }))
                       .sort((a,b)=>b.count-a.count);
    }
};

// ===== PLAYER =====
const player = {
    frames: [],       // {img, data, analysed}
    frameIdx: 0,
    playing: false,
    _raf: null,
    _lastT: 0,
    fps: 4,
    _ctx: null,
    _W: 800, _H: 600,
    _frameAnalysis: [],  // per-frame {hotspots, colours}
    _trail: null,        // accumulated canvas for trail mode

    init(snapshots) {
        this.stop();
        this.frames = [];
        this._frameAnalysis = [];
        this._trail = null;
        this.frameIdx = 0;

        const canvas = document.getElementById('playerCanvas');
        canvas.width = this._W; canvas.height = this._H;
        this._ctx = canvas.getContext('2d');

        const overlay = document.getElementById('playerOverlay');
        if (!snapshots.length) { overlay.style.display='flex'; return; }
        overlay.style.display = 'none';

        // load images
        let loaded=0;
        snapshots.forEach((snap,i)=>{
            const img=new Image();
            img.onload=()=>{
                this.frames[i]={ img, data:snap.data, ts:snap.timestamp };
                loaded++;
                if(loaded===snapshots.length) {
                    this._buildFilmstrip(snapshots);
                    this.analyseAllFrames().then(()=>{ this.redraw(); });
                }
            };
            img.src=snap.data;
        });
    },

    async analyseAllFrames() {
        showToast('A analisar frames…');
        for(let i=0;i<this.frames.length;i++) {
            if(!this.frames[i]) continue;
            const id = await imgAnalysis.loadPixels(this.frames[i].data);
            const hs = imgAnalysis.hotspots(id, 12);
            const cols = imgAnalysis.dominantColors(id, parseInt(document.getElementById('paletteN').value)||6);
            const st = imgAnalysis.stats(id, 15); // same threshold logic as global analysis (30/2 for single snapshot)
            this._frameAnalysis[i] = { hotspots:hs, colours:cols, stats:st, imageData:id };
        }
        showToast('Análise pronta!');
    },

    _buildFilmstrip(snapshots) {
        const fs = document.getElementById('filmstrip');
        fs.innerHTML = snapshots.map((s,i)=>`
            <div class="film-thumb${i===0?' active':''}" id="ft${i}" onclick="player.goTo(${i})">
                <img src="${s.data}" alt="F${i+1}">
                <span>${i+1}</span>
            </div>`).join('');
    },

    _updateFilmstrip() {
        document.querySelectorAll('.film-thumb').forEach((el,i)=>el.classList.toggle('active',i===this.frameIdx));
    },

    draw(t) {
        if (!this.frames.length || !this._ctx) return;
        const ctx = this._ctx, W=this._W, H=this._H;
        const n = this.frames.length;

        // --- crossfade ---
        const cf = document.getElementById('chkCrossfade').checked;
        const steps = parseInt(document.getElementById('fadeSteps').value)||6;

        // determine fractional frame position for crossfade
        const curFrame = this.frames[this.frameIdx];
        const nextFrame = this.frames[(this.frameIdx+1)%n];

        if (cf && nextFrame && curFrame) {
            // sub-step blend: use _cfStep counter
            if (this._cfStep===undefined) this._cfStep=0;
            const alpha = this._cfStep / steps;
            ctx.globalAlpha=1;
            ctx.drawImage(curFrame.img, 0, 0, W, H);
            ctx.globalAlpha=alpha;
            ctx.drawImage(nextFrame.img, 0, 0, W, H);
            ctx.globalAlpha=1;
        } else {
            ctx.drawImage(curFrame.img, 0, 0, W, H);
        }

        // --- trail (accumulate) ---
        if (document.getElementById('chkTrail').checked) {
            if (!this._trail) {
                this._trail=document.createElement('canvas');
                this._trail.width=W; this._trail.height=H;
                // pre-populate with all frames so trail is immediately visible
                const tc0=this._trail.getContext('2d');
                tc0.globalAlpha=1/n;
                this.frames.forEach(f=>{ if(f) tc0.drawImage(f.img,0,0,W,H); });
            }
            const tc=this._trail.getContext('2d');
            tc.globalAlpha=Math.min(0.12, 1/n);
            tc.drawImage(curFrame.img,0,0,W,H);
            const to=parseInt(document.getElementById('trailOpacity').value)/100;
            ctx.globalAlpha=to;
            ctx.drawImage(this._trail,0,0);
            ctx.globalAlpha=1;
        }

        const fa = this._frameAnalysis[this.frameIdx];

        // --- hotspots overlay ---
        if (document.getElementById('chkHotspots').checked && fa) {
            const intensity = parseInt(document.getElementById('hotIntensity').value)/100;
            const radius = parseInt(document.getElementById('hotRadius').value);
            fa.hotspots.forEach((hs,rank)=>{
                const x=hs.x*W, y=hs.y*H;
                const alpha=intensity*(1-rank/fa.hotspots.length)*0.9;
                const grad=ctx.createRadialGradient(x,y,0,x,y,radius*(1-rank/fa.hotspots.length*0.5));
                grad.addColorStop(0,`rgba(255,220,80,${alpha})`);
                grad.addColorStop(0.4,`rgba(255,120,0,${alpha*0.6})`);
                grad.addColorStop(1,'rgba(255,60,0,0)');
                ctx.fillStyle=grad;
                ctx.beginPath();
                ctx.arc(x,y,radius*(1-rank/fa.hotspots.length*0.5),0,Math.PI*2);
                ctx.fill();
                // ring
                ctx.strokeStyle=`rgba(255,220,80,${alpha*0.5})`;
                ctx.lineWidth=1;
                ctx.stroke();
            });
        }

        // --- palette bar ---
        if (document.getElementById('chkPalette').checked && fa) {
            const cols=fa.colours;
            if (cols && cols.length) {
                const barH=28, barW=W/cols.length;
                cols.forEach((c,i)=>{
                    ctx.fillStyle=`rgb(${c.r},${c.g},${c.b})`;
                    ctx.fillRect(i*barW, H-barH, barW, barH);
                    // swatch border
                    ctx.strokeStyle='rgba(0,0,0,0.3)';
                    ctx.lineWidth=1;
                    ctx.strokeRect(i*barW, H-barH, barW, barH);
                });
                // label bg
                ctx.fillStyle='rgba(0,0,0,0.65)';
                ctx.fillRect(0,H-barH-16,110,16);
                ctx.fillStyle='rgba(255,255,255,0.9)';
                ctx.font='bold 10px monospace';
                ctx.fillText('🎨 cores prevalentes',4,H-barH-4);
            }
        }

        // --- HUD ---
        if (document.getElementById('chkHud').checked && fa?.stats) {
            const s=fa.stats;
            const lines=[
                `frame ${this.frameIdx+1}/${n}`,
                `R:${s.avgR} G:${s.avgG} B:${s.avgB}`,
                `lum: ${Math.round(s.avgLum/2.55)}%`,
                `sat: ${s.avgSat}%`,
                `px: ${s.activePixels.toLocaleString()}`
            ];
            ctx.fillStyle='rgba(0,0,0,0.55)';
            ctx.fillRect(8,8,130,lines.length*14+8);
            ctx.fillStyle='rgba(255,255,255,0.85)';
            ctx.font='11px monospace';
            lines.forEach((l,i)=>ctx.fillText(l,12,20+i*14));

            // live frame stats panel
            this._updateFrameStats(s, fa.colours);
        }

        // badge
        document.getElementById('frameBadge').textContent = `${this.frameIdx+1}/${n}`;
    },

    _updateFrameStats(s, cols) {
        if (!s) return;
        const el = document.getElementById('frameStats');
        const swatches = (cols||[]).slice(0,6).map(c=>`<span class="swatch" style="background:rgb(${c.r},${c.g},${c.b})" title="rgb(${c.r},${c.g},${c.b})"></span>`).join('');
        el.innerHTML=`
            <div class="fs-row"><span>R:</span><span>${s.avgR}</span></div>
            <div class="fs-row"><span>G:</span><span>${s.avgG}</span></div>
            <div class="fs-row"><span>B:</span><span>${s.avgB}</span></div>
            <div class="fs-row"><span>Brilho:</span><span>${Math.round(s.avgLum/2.55)}%</span></div>
            <div class="fs-row"><span>Saturação:</span><span>${s.avgSat}%</span></div>
            <div class="fs-row"><span>Px activos:</span><span>${s.activePixels.toLocaleString()}</span></div>
            <div class="fs-row swatches"><span>Paleta:</span><span>${swatches}</span></div>`;
    },

    redraw() { this.draw(0); },

    goTo(i) {
        this.frameIdx = i;
        this._cfStep = 0;
        this._updateFilmstrip();
        this.draw(0);
    },

    prev() { this.goTo((this.frameIdx-1+this.frames.length)%this.frames.length); },
    next() { this.goTo((this.frameIdx+1)%this.frames.length); },
    jumpFirst() { this.goTo(0); },

    togglePlay() {
        this.playing = !this.playing;
        document.getElementById('playBtn').textContent = this.playing ? '⏸' : '▶';
        if (this.playing) this._tick();
    },

    setFps(v) { this.fps = parseInt(v); },

    _tick() {
        if (!this.playing) return;
        const cf = document.getElementById('chkCrossfade').checked;
        const steps = parseInt(document.getElementById('fadeSteps').value)||6;
        const mspf = 1000 / this.fps;

        if (cf) {
            // advance sub-steps at higher rate for smooth crossfade
            if (this._cfStep===undefined) this._cfStep=0;
            this._cfStep++;
            this.draw(0);
            if (this._cfStep>=steps) {
                this._cfStep=0;
                this.frameIdx=(this.frameIdx+1)%this.frames.length;
                if (!document.getElementById('loopCheck').checked && this.frameIdx===0) {
                    this.playing=false; document.getElementById('playBtn').textContent='▶'; return;
                }
                this._updateFilmstrip();
            }
            this._raf = setTimeout(()=>requestAnimationFrame(()=>this._tick()), mspf/steps);
        } else {
            this.frameIdx=(this.frameIdx+1)%this.frames.length;
            if (!document.getElementById('loopCheck').checked && this.frameIdx===0) {
                this.playing=false; document.getElementById('playBtn').textContent='▶'; return;
            }
            this._updateFilmstrip();
            this.draw(0);
            this._raf = setTimeout(()=>requestAnimationFrame(()=>this._tick()), mspf);
        }
    },

    stop() {
        this.playing=false;
        if (this._raf) { clearTimeout(this._raf); cancelAnimationFrame(this._raf); }
        const btn=document.getElementById('playBtn');
        if(btn) btn.textContent='▶';
    },

    resetProc() {
        document.getElementById('chkHotspots').checked=true;
        document.getElementById('hotIntensity').value=60; document.querySelectorAll('.proc-val')[0].textContent='60';
        document.getElementById('hotRadius').value=18;    document.querySelectorAll('.proc-val')[1].textContent='18';
        document.getElementById('chkPalette').checked=true;
        document.getElementById('paletteN').value=6;      document.querySelectorAll('.proc-val')[2].textContent='6';
        document.getElementById('chkCrossfade').checked=true;
        document.getElementById('fadeSteps').value=6;     document.querySelectorAll('.proc-val')[3].textContent='6';
        document.getElementById('chkTrail').checked=false;
        document.getElementById('trailOpacity').value=30; document.querySelectorAll('.proc-val')[4].textContent='30';
        document.getElementById('chkHud').checked=true;
        this._trail=null;
        this.redraw();
    },

    // Export WebM via MediaRecorder
    async exportWebM() {
        if (!this.frames.length) { showToast('Sem frames para exportar'); return; }
        const btn=document.getElementById('exportBtn'), prog=document.getElementById('exportProgress');
        const bar=document.getElementById('exportBar'), lbl=document.getElementById('exportLabel');
        btn.disabled=true; prog.style.display='block'; bar.style.width='0%'; lbl.textContent='A preparar…';

        const scale=parseFloat(document.getElementById('exportRes').value);
        const W=Math.round(this._W*scale), H=Math.round(this._H*scale);

        // create offscreen canvas
        const oc=document.createElement('canvas'); oc.width=W; oc.height=H;
        const octx=oc.getContext('2d');

        const stream=oc.captureStream(this.fps);
        let mimeType='video/webm;codecs=vp9';
        if(!MediaRecorder.isTypeSupported(mimeType)) mimeType='video/webm';
        const rec=new MediaRecorder(stream,{mimeType, videoBitsPerSecond:5_000_000});
        const chunks=[];
        rec.ondataavailable=e=>{ if(e.data.size>0) chunks.push(e.data); };

        rec.onstop=()=>{
            const blob=new Blob(chunks,{type:'video/webm'});
            const url=URL.createObjectURL(blob);
            const a=document.createElement('a');
            a.href=url; a.download=`${State.currentProject?.name||'lighttrace'}_loop.webm`;
            a.click();
            URL.revokeObjectURL(url);
            btn.disabled=false; prog.style.display='none';
            showToast('WebM exportado!');
        };

        const n=this.frames.length;
        const loops=2; // export 2 full loops
        const mspf=1000/this.fps;
        const cf=document.getElementById('chkCrossfade').checked;
        const steps=cf?(parseInt(document.getElementById('fadeSteps').value)||6):1;

        rec.start(mspf/steps);

        let fi=0, si=0;
        const total=n*loops*steps;
        let done=0;

        const renderFrame=()=>{
            // draw current frame to offscreen (reuse main draw logic scaled)
            const fr=this.frames[fi], nx=this.frames[(fi+1)%n];
            octx.save(); octx.scale(scale,scale);

            if(cf&&nx) {
                const alpha=si/steps;
                octx.globalAlpha=1; octx.drawImage(fr.img,0,0,this._W,this._H);
                octx.globalAlpha=alpha; octx.drawImage(nx.img,0,0,this._W,this._H);
                octx.globalAlpha=1;
            } else {
                octx.drawImage(fr.img,0,0,this._W,this._H);
            }

            // hotspots
            const fa=this._frameAnalysis[fi];
            if(document.getElementById('chkHotspots').checked&&fa) {
                const intensity=parseInt(document.getElementById('hotIntensity').value)/100;
                const radius=parseInt(document.getElementById('hotRadius').value);
                fa.hotspots.forEach((hs,rank)=>{
                    const x=hs.x*this._W, y=hs.y*this._H;
                    const a=intensity*(1-rank/fa.hotspots.length)*0.9;
                    const g=octx.createRadialGradient(x,y,0,x,y,radius*(1-rank/fa.hotspots.length*0.5));
                    g.addColorStop(0,`rgba(255,220,80,${a})`);
                    g.addColorStop(0.4,`rgba(255,120,0,${a*0.6})`);
                    g.addColorStop(1,'rgba(255,60,0,0)');
                    octx.fillStyle=g;
                    octx.beginPath(); octx.arc(x,y,radius*(1-rank/fa.hotspots.length*0.5),0,Math.PI*2); octx.fill();
                });
            }
            // palette
            if(document.getElementById('chkPalette').checked&&fa) {
                const cols=fa.colours, bh=18, bw=this._W/cols.length;
                cols.forEach((c,i)=>{ octx.fillStyle=`rgb(${c.r},${c.g},${c.b})`; octx.fillRect(i*bw,this._H-bh,bw,bh); });
            }
            octx.restore();

            done++;
            const pct=Math.round(done/total*100);
            bar.style.width=pct+'%'; lbl.textContent=`Frame ${fi+1}/${n} — ${pct}%`;

            si++;
            if(si>=steps) { si=0; fi=(fi+1)%n; }
            const loop=Math.floor(done/(n*steps));

            if(loop>=loops) { setTimeout(()=>rec.stop(),300); }
            else { setTimeout(renderFrame, mspf/steps); }
        };

        setTimeout(renderFrame, 100);
    }
};

// ===== PROJECT VIEW =====
const projectView = {
    _colourData: null, _currentTab: 'hue', _avgImgs: [],

    render(project) {
        document.getElementById('projectViewTitle').textContent = project.name;
        document.getElementById('headerMeta').textContent =
            `📸 ${project.snapshots.length} snapshots  ✏️ ${project.totalTraces} traços  ⏱ ${formatTime(project.duration||0)}`;

        // snapshots grid
        const sc = document.getElementById('projectSnapshots');
        sc.innerHTML = project.snapshots.map((s,i)=>`
            <div class="snapshot-thumb" onclick="projectView.viewSnapshot(${i})">
                <img src="${s.data}" alt="F${i+1}">
                <div class="snapshot-date">${new Date(s.timestamp).toLocaleTimeString()}</div>
            </div>`).join('');

        // reset
        this._colourData=null; this._currentTab='hue'; this._avgImgs=[];

        // init player
        player.init(project.snapshots);

        // stats
        document.getElementById('motionStats').textContent = project.totalTraces;
        document.getElementById('durationStats').textContent = formatTime(project.duration||0);

        // async pixel analysis
        this._doPixelAnalysis(project);
        this._loadAverageImages(project);
    },

    async _doPixelAnalysis(project) {
        if (!project.snapshots.length) return;
        const merged = await imgAnalysis.mergedImageData(project.snapshots);
        if (!merged) return;
        // threshold scales with snapshot count: a pixel averaged across n frames
        // needs value > 30/n to have been visibly lit in at least one frame
        const thresh = Math.max(3, Math.round(30 / project.snapshots.length));
        const s = imgAnalysis.stats(merged, thresh);
        if (s) {
            document.getElementById('avgBrightness').textContent=`${Math.round(s.avgLum/2.55)}%`;
            document.getElementById('avgSaturation').textContent=`${s.avgSat}%`;
            document.getElementById('activePixels').textContent=s.activePixels.toLocaleString();
            document.getElementById('avgR').textContent=s.avgR;
            document.getElementById('avgG').textContent=s.avgG;
            document.getElementById('avgB').textContent=s.avgB;
        }
        this._colourData = imgAnalysis.colourAnalysis(merged);
        this._currentTab = this._currentTab || 'hue';
        this.drawColourViz(this._currentTab);
    },

    async _loadAverageImages(project) {
        if (!project.snapshots.length) return;
        this._avgImgs = await Promise.all(project.snapshots.map(s=>new Promise(res=>{
            const img=new Image(); img.onload=()=>res(img); img.src=s.data;
        })));
        document.getElementById('avgSnapshotCount').textContent=this._avgImgs.length;
        this.recomputeAverage();
    },

    showColourTab(tab, ev) {
        this._currentTab = tab;
        document.querySelectorAll('.hist-tab').forEach(t => t.classList.remove('active'));
        if (ev) ev.target.classList.add('active');
        this.drawColourViz(tab);
    },

    drawColourViz(tab) {
        const canvas = document.getElementById('histogramCanvas');
        const ctx = canvas.getContext('2d'), W = canvas.width, H = canvas.height;
        ctx.fillStyle = '#050508'; ctx.fillRect(0, 0, W, H);
        const legend = document.getElementById('histLegend');

        if (!this._colourData) {
            ctx.fillStyle = '#8a8580'; ctx.font = '13px Inter'; ctx.textAlign = 'center';
            ctx.fillText('A calcular…', W/2, H/2);
            legend.innerHTML = ''; return;
        }

        const { hue, rBins, gBins, bBins, scatter } = this._colourData;

        if (tab === 'hue') {
            // ── Roda de matiz como histograma circular + barra linear ──
            this._drawHueBar(ctx, hue, W, H);
            legend.innerHTML = '<span style="color:#aaa;font-size:.75rem">Distribuição de matiz dos traços (pesada por saturação). Picos = cores dominantes da sessão.</span>';

        } else if (tab === 'scatter') {
            // ── Scatter H×S ──
            this._drawScatter(ctx, scatter, W, H);
            legend.innerHTML = '<span style="color:#aaa;font-size:.75rem">Cada ponto = amostra de pixel activo. X = Matiz (0–360°) &nbsp;|&nbsp; Y = Saturação (0–100%)</span>';

        } else if (tab === 'rgb') {
            // ── Histograma RGB apenas de pixels activos, sem bin-0 ──
            this._drawActiveRGB(ctx, rBins, gBins, bBins, W, H);
            legend.innerHTML = '<span style="color:#ef4444">■ R</span>&nbsp;<span style="color:#4ade80">■ G</span>&nbsp;<span style="color:#60a5fa">■ B</span>&nbsp;<span style="color:#666;font-size:.73rem">&nbsp;(bin 0–11 excluído; escala 1–255)</span>';
        }
    },

    _drawHueBar(ctx, hue, W, H) {
        // Smooth with wrap-around kernel
        const smooth = new Float32Array(360);
        const kernel = [0.07, 0.15, 0.56, 0.15, 0.07];
        for (let i = 0; i < 360; i++) {
            let v = 0;
            kernel.forEach((k, ki) => { v += hue[(i + ki - 2 + 360) % 360] * k; });
            smooth[i] = v;
        }
        const mx = Math.max(...smooth, 0.001);
        const padT = 14, padB = 22, barH = H - padT - padB;
        // Offset by 180° so Red (0°) appears at centre, avoiding split at edges
        const OFFSET = 180;

        // grid lines
        ctx.globalAlpha = 0.25; ctx.fillStyle = '#444';
        [0, 60, 120, 180, 240, 300].forEach(deg => {
            const x = ((deg - OFFSET + 360) % 360) / 360 * W;
            ctx.fillRect(x, padT, 1, barH);
        });
        ctx.globalAlpha = 1;

        // filled bars
        for (let d = 0; d < 360; d++) {
            const srcDeg = (d + OFFSET) % 360;
            const x = d / 360 * W;
            const bw = Math.max(1, W / 360);
            const bh = (smooth[srcDeg] / mx) * barH;
            ctx.fillStyle = `hsl(${srcDeg},90%,55%)`;
            ctx.fillRect(x, padT + barH - bh, bw, bh);
        }

        // outline curve
        ctx.beginPath(); ctx.strokeStyle = 'rgba(255,255,255,0.5)'; ctx.lineWidth = 1.2;
        for (let d = 0; d < 360; d++) {
            const srcDeg = (d + OFFSET) % 360;
            const x = d / 360 * W, y = padT + barH - (smooth[srcDeg]/mx)*barH;
            d === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
        }
        ctx.stroke();

        // labels (shifted by OFFSET) — clamp first/last so text stays inside canvas
        ctx.fillStyle = '#8a8580'; ctx.font = '9px monospace';
        [['180° C',180], ['240° B',240], ['300° M',300], ['0° R',0], ['60° Y',60], ['120° G',120]].forEach(([lbl,deg]) => {
            const xCentre = ((deg - OFFSET + 360) % 360) / 360 * W;
            const halfW = ctx.measureText(lbl).width / 2 + 2;
            const x = Math.min(W - halfW, Math.max(halfW, xCentre));
            ctx.textAlign = 'center';
            ctx.fillText(lbl, x, H - 4);
        });
    },

    _drawScatter(ctx, scatter, W, H) {
        const padL = 28, padR = 8, padT = 10, padB = 22;
        const pW = W - padL - padR, pH = H - padT - padB;

        // background grid
        ctx.globalAlpha = 0.15; ctx.strokeStyle = '#555'; ctx.lineWidth = 1;
        [0, 0.25, 0.5, 0.75, 1].forEach(t => {
            ctx.beginPath(); ctx.moveTo(padL, padT + t*pH); ctx.lineTo(W - padR, padT + t*pH); ctx.stroke();
            ctx.beginPath(); ctx.moveTo(padL + t*pW, padT); ctx.lineTo(padL + t*pW, padT + pH); ctx.stroke();
        });
        ctx.globalAlpha = 1;

        // points — offset 180° so Red appears at centre
        const SC_OFF = 180;
        scatter.forEach(({ h, s }) => {
            const hShifted = (h - SC_OFF + 360) % 360;
            const x = padL + (hShifted / 360) * pW;
            const y = padT + (1 - s) * pH;
            const alpha = 0.25 + s * 0.6;
            ctx.fillStyle = `hsla(${h},80%,60%,${alpha.toFixed(2)})`;
            ctx.fillRect(x - 1, y - 1, 2.5, 2.5);
        });

        // axes labels (shifted)
        ctx.fillStyle = '#8a8580'; ctx.font = '9px monospace';
        ctx.textAlign = 'center';
        [180, 270, 0, 90, 180].forEach((v,i) => {
            const label = v === 0 ? '0°/360°' : v+'°';
            ctx.fillText(label, padL + (i/4)*pW, H - 4);
        });
        ctx.textAlign = 'right';
        ['100%','75%','50%','25%','0%'].forEach((lbl, i) => {
            ctx.fillText(lbl, padL - 3, padT + (i/4)*pH + 3);
        });
    },

    _drawActiveRGB(ctx, r, g, b, W, H) {
        // Skip bins 0–11 (near-black background bleed), normalise from 12–255
        const padT = 10, padB = 22, barH = H - padT - padB;
        const slice = (bins) => { const s = new Uint32Array(244); for (let i=12;i<256;i++) s[i-12]=bins[i]; return s; };
        const rS = slice(r), gS = slice(g), bS = slice(b);
        const mx = Math.max(Math.max(...rS), Math.max(...gS), Math.max(...bS), 1);

        const rPadL = 8, rPadR = 8, rW = W - rPadL - rPadR;
        const drawCh = (bins, color, alpha) => {
            ctx.beginPath(); ctx.strokeStyle = color; ctx.lineWidth = 1.4; ctx.globalAlpha = alpha;
            for (let i = 0; i < 244; i++) {
                const x = rPadL + (i + 12) / 255 * rW, y = padT + barH - (bins[i]/mx)*barH;
                i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
            }
            ctx.stroke();
            ctx.beginPath(); ctx.globalAlpha = alpha * 0.15; ctx.fillStyle = color;
            ctx.moveTo(rPadL + 12/255*rW, padT+barH);
            for (let i = 0; i < 244; i++) ctx.lineTo(rPadL + (i+12)/255*rW, padT + barH - (bins[i]/mx)*barH);
            ctx.lineTo(rPadL + rW, padT+barH); ctx.closePath(); ctx.fill();
            ctx.globalAlpha = 1;
        };

        // grid — rPadL/rPadR/rW already declared above in drawCh
        ctx.globalAlpha = 0.2; ctx.fillStyle = '#444';
        [64,128,192,255].forEach(v => ctx.fillRect(rPadL + (v/255)*rW, padT, 1, barH));
        ctx.globalAlpha = 1;
        ctx.font = '9px monospace';
        [[64,'64','25%'],[128,'128','50%'],[192,'192','75%'],[255,'255','100%']].forEach(([v, top, bot]) => {
            const x = rPadL + (v/255)*rW;
            ctx.textAlign = v === 255 ? 'right' : 'center';
            ctx.fillStyle = '#8a8580';
            ctx.fillText(top, x, H - 13);
            ctx.fillStyle = '#555';
            ctx.fillText(bot, x, H - 3);
        });

        drawCh(rS, '#ef4444', 0.85);
        drawCh(gS, '#4ade80', 0.85);
        drawCh(bS, '#60a5fa', 0.85);
    },

    recomputeAverage() {
        const imgs=this._avgImgs; if(!imgs.length) return;
        const canvas=document.getElementById('projectAverageCanvas');
        const ctx=canvas.getContext('2d'), W=canvas.width, H=canvas.height;
        const mode=document.getElementById('blendMode').value;
        const exposure=parseFloat(document.getElementById('exposureSlider').value);

        // Extract ImageData from each snapshot (pixel-level, avoids canvas blend mode quirks)
        const frames=imgs.map(img=>{
            const tc=document.createElement('canvas'); tc.width=W; tc.height=H;
            tc.getContext('2d').drawImage(img,0,0,W,H);
            return tc.getContext('2d').getImageData(0,0,W,H).data;
        });
        const n=frames.length;
        const out=ctx.createImageData(W,H);

        for(let i=0;i<out.data.length;i+=4){
            let r=0,g=0,b=0;
            if(mode==='avg'){
                // arithmetic mean — red+yellow at same pixel → orange
                frames.forEach(f=>{r+=f[i];g+=f[i+1];b+=f[i+2];});
                r=r/n; g=g/n; b=b/n;
            } else if(mode==='max'){
                // per-channel maximum — red+yellow → yellow (each channel takes its peak)
                frames.forEach(f=>{r=Math.max(r,f[i]);g=Math.max(g,f[i+1]);b=Math.max(b,f[i+2]);});
            } else if(mode==='add'){
                // additive sum — saturates to white at intersections
                frames.forEach(f=>{r+=f[i];g+=f[i+1];b+=f[i+2];});
            } else if(mode==='difference'){
                // sequential absolute difference — same pixels→black, different→bright
                r=frames[0][i]; g=frames[0][i+1]; b=frames[0][i+2];
                for(let j=1;j<n;j++){
                    r=Math.abs(r-frames[j][i]);
                    g=Math.abs(g-frames[j][i+1]);
                    b=Math.abs(b-frames[j][i+2]);
                }
            } else { // layers
                // weighted stack: first snapshot most opaque, later ones fade
                frames.forEach((f,fi)=>{
                    const w=Math.max(0,1-fi*0.2);
                    r+=f[i]*w; g+=f[i+1]*w; b+=f[i+2]*w;
                });
            }
            out.data[i]  =Math.min(255,Math.round(r*exposure));
            out.data[i+1]=Math.min(255,Math.round(g*exposure));
            out.data[i+2]=Math.min(255,Math.round(b*exposure));
            out.data[i+3]=255;
        }
        ctx.putImageData(out,0,0);
    },

    saveAverage() {
        const canvas=document.getElementById('projectAverageCanvas');
        const modeNames = { avg:'Média', max:'Máximo', add:'Adição', difference:'Diferença', layers:'Camadas' };
        const blendLabel = modeNames[document.getElementById('blendMode').value] || 'Composta';
        State.currentProject.snapshots.push({ id:Date.now(), data:canvas.toDataURL('image/png'), timestamp:Date.now(), isAverage:true, blendLabel });
        saveProjects(); this.render(State.currentProject); showToast('Média guardada!');
    },
    downloadAverage() {
        const modeLabels = { avg:'media', max:'maximo', screen:'ecra', add:'adicao', difference:'diferenca', layers:'camadas' };
        const mode = document.getElementById('blendMode').value;
        const suffix = modeLabels[mode] || mode;
        const n = State.currentProject.snapshots.length;
        const a=document.createElement('a');
        a.download=`${State.currentProject.name}_${n}snap_${suffix}.png`;
        a.href=document.getElementById('projectAverageCanvas').toDataURL('image/png');
        a.click();
    },

    _buildAverageProject(snapshots, label) {
        Promise.all(snapshots.map(s=>new Promise(res=>{ const img=new Image(); img.onload=()=>res(img); img.src=s.data; }))).then(imgs=>{
            const c=document.createElement('canvas'); c.width=800; c.height=600;
            const ctx=c.getContext('2d');
            ctx.fillStyle='#050508'; ctx.fillRect(0,0,800,600);
            imgs.forEach(img=>{ ctx.globalAlpha=1/imgs.length; ctx.drawImage(img,0,0,800,600); });
            ctx.globalAlpha=1;
            State.projects.unshift({ id:Date.now().toString(), name:`${label}_${new Date().toLocaleDateString()}`, createdAt:Date.now(),
                snapshots:[{id:Date.now(),data:c.toDataURL('image/png'),timestamp:Date.now(),isAverage:true}],
                totalTraces:snapshots.reduce((a,s)=>a+(s.tracesAtCapture||0),0), duration:0, isAverageProject:true });
            saveProjects(); projects.render(); showToast('Média criada!');
        });
    },

    exportAll() {
        if (!State.currentProject.snapshots.length) { showToast('Sem snapshots'); return; }
        State.currentProject.snapshots.forEach((s,i)=>{
            const a=document.createElement('a');
            a.download=`${State.currentProject.name}_${i+1}.png`; a.href=s.data; a.click();
        });
        showToast(`Exportando ${State.currentProject.snapshots.length} PNGs…`);
    },

    deleteProject() {
        if(!confirm(`Apagar "${State.currentProject.name}"?`)) return;
        State.projects=State.projects.filter(p=>p.id!==State.currentProject.id);
        saveProjects(); showToast('Apagado'); app.showProjects();
    },

    viewAverageCanvas() {
        const canvas = document.getElementById('projectAverageCanvas');
        const mode = document.getElementById('blendMode').value;
        const modeNames = { avg:'Média', max:'Máximo', add:'Adição', difference:'Diferença', layers:'Camadas' };
        const label = modeNames[mode] || mode;
        document.getElementById('modalImage').src = canvas.toDataURL('image/png');
        document.getElementById('modalInfo').innerHTML = `<strong>🖼️</strong> Composição — ${label}<br><strong>📸</strong> ${this._avgImgs.length} snapshots`;
        const btn = document.getElementById('modalDownloadBtn');
        btn.onclick = () => projectView.downloadAverage();
        document.getElementById('snapshotModal').classList.add('active');
    },

    viewSnapshot(i) {
        const s=State.currentProject.snapshots[i];
        document.getElementById('modalImage').src=s.data;
        const label=s.isAverage?`<br><strong>🖼️</strong> ${s.blendLabel||'Composta'}`:'<br><strong>📷</strong> Snapshot original';
        document.getElementById('modalInfo').innerHTML=`<strong>📸</strong> Snapshot ${i+1} de ${State.currentProject.snapshots.length}<br><strong>📅</strong> ${new Date(s.timestamp).toLocaleString()}${s.tracesAtCapture?`<br><strong>✏️</strong> ${s.tracesAtCapture} traços`:''}${label}`;
        const btn=document.getElementById('modalDownloadBtn');
        btn.onclick=()=>{
            const a=document.createElement('a');
            const suffix=s.isAverage?`_${(s.blendLabel||'composta').toLowerCase().replace('ã','a').replace('é','e').replace('í','i')}`:'';
            a.download=`${State.currentProject.name}_snap${i+1}${suffix}.png`;
            a.href=s.data; a.click();
        };
        document.getElementById('snapshotModal').classList.add('active');
    }
};

// ===== UI =====
const ui = { closeModal() { document.getElementById('snapshotModal').classList.remove('active'); } };

// ===== AUDIO TOGGLE =====
function toggleAudio() {
    LightAudio.enabled = !LightAudio.enabled;
    if (!LightAudio.enabled) LightAudio.stop();
    updateAudioButton();
    showToast(LightAudio.enabled ? '🔊 Áudio ativado' : '🔇 Áudio desativado');
}

function setAudioVolume(val) {
    if (LightAudio.gainNode) {
        LightAudio.gainNode.gain.setTargetAtTime(val / 100 * 0.28, LightAudio.ctx.currentTime, 0.05);
    }
    document.getElementById('audioVolLabel').textContent = val + '%';
}

function updateAudioButton() {
    const btn = document.getElementById('audioBtn');
    if (!btn) return;
    const on = LightAudio.enabled;
    btn.classList.toggle('tool-btn-active', on);
    btn.classList.toggle('voice-btn-off', !on);
    btn.title = on ? 'Desativar áudio' : 'Ativar áudio';
    btn.querySelector('.audio-btn-label').textContent = on ? 'Áudio: on' : 'Áudio: off';
    btn.querySelector('.icon-audio-off').style.display = on ? 'none' : '';
    btn.querySelector('.icon-audio-on').style.display  = on ? '' : 'none';
}

// ===== VOICE RECOGNITION =====
const voice = {
    recognition: null,
    enabled: false,
    supported: null,
};
const VOICE_COOLDOWN_MS = 300;
const VOICE_COMMANDS = [
    { name: 'foto',        pattern: /\bfoto\b/,              lastFire: 0, action() { drawing.captureSnapshot(); showToast('📸 Snapshot por voz!'); } },
    { name: 'limpar tudo', pattern: /\blimpar\s+tudo\b/,     lastFire: 0, action() { drawing.clear(); showToast('🗑️ Tela limpa por voz.'); } },
];

function initVoiceRecognition() {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) { voice.supported = false; return; }
    const r = new SR();
    r.lang = 'pt-PT';
    r.continuous = false;      // sessão por frase — reinicia via onend para permitir repetição
    r.interimResults = false;
    r.maxAlternatives = 1;
    r.onresult = e => {
        if (!voice.enabled) return;
        const transcript = e.results[0][0].transcript.toLowerCase().trim();
        const now = Date.now();
        for (const cmd of VOICE_COMMANDS) {
            const matches = transcript.match(new RegExp(cmd.pattern.source, 'g'));
            if (matches) {
                if (now - cmd.lastFire > VOICE_COOLDOWN_MS) {
                    cmd.lastFire = now;
                    for (let n = 0; n < matches.length; n++) {
                        setTimeout(() => cmd.action(), n * 350);
                    }
                }
                break;
            }
        }
    };
    r.onerror = e => {
        if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
            voice.enabled = false;
            showToast('Microfone bloqueado. Permite o acesso nas definições do browser.');
            updateVoiceButton();
        }
        // 'no-speech' e 'aborted' são normais — o onend reinicia
    };
    r.onend = () => {
        if (voice.enabled && State.recording) {
            try { voice.recognition.start(); } catch(e) {}
        }
    };
    voice.recognition = r;
    voice.supported = true;
}

function toggleVoiceTrigger() {
    if (voice.supported === null) initVoiceRecognition();
    if (!voice.supported) {
        showToast('Reconhecimento de voz não suportado neste navegador.');
        document.getElementById('voiceBtn')?.classList.add('tool-btn-unsupported');
        return;
    }
    if (voice.enabled) {
        voice.enabled = false;
        if (State.recording) { try { voice.recognition.stop(); } catch(e) {} }
        showToast('🎤 Voz desativada.');
    } else {
        voice.enabled = true;
        if (State.recording) { try { voice.recognition.start(); } catch(e) {} }
        showToast(State.recording ? '🎤 Voz ativada — diga "foto" ou "limpar tudo"' : '🎤 Voz ativada — terá efeito ao clicar Iniciar');
    }
    updateVoiceButton();
}

function updateVoiceButton() {
    const btn = document.getElementById('voiceBtn');
    if (!btn) return;
    const on = voice.enabled;
    btn.classList.toggle('tool-btn-active', on);
    btn.classList.toggle('voice-btn-off', !on);
    btn.title = on
        ? 'Desativar voz ("foto" → snapshot, "limpar tudo" → apagar)'
        : 'Ativar controlo por voz ("foto" → snapshot, "limpar tudo" → apagar)';
    btn.textContent = on ? '🎙️' : '🎤';
}

window.app=app; window.drawing=drawing; window.projects=projects;
window.projectView=projectView; window.player=player; window.ui=ui;
window.toggleAudio=toggleAudio; window.setAudioVolume=setAudioVolume;
window.toggleVoiceTrigger=toggleVoiceTrigger;

// ===== OPTIONS SLIDERS =====
document.addEventListener('DOMContentLoaded', () => {
    const sliders = [
        { id:'brightnessThreshold', display:'threshValue',     fmt: v => v,        cfg: v => { Config.brightnessThreshold = +v; } },
        { id:'minSize',             display:'minSizeValue',     fmt: v => v+'px',   cfg: v => { Config.minSize = +v; } },
        { id:'smoothing',           display:'smoothValue',      fmt: v => v,        cfg: v => { Config.smoothing = +v; } },
        { id:'maxSnapshotsCfg',     display:'maxSnapValue',     fmt: v => v,        cfg: v => { Config.maxSnapshots = +v; } },
        { id:'brushSize',           display:'brushSizeValue',   fmt: v => v+'px',   cfg: v => { Config.brushSize = +v; } },
    ];
    sliders.forEach(({ id, display, fmt, cfg }) => {
        const el = document.getElementById(id);
        const lbl = document.getElementById(display);
        if (!el || !lbl) return;
        lbl.textContent = fmt(el.value);
        el.addEventListener('input', () => {
            lbl.textContent = fmt(el.value);
            cfg(el.value);
        });
    });

    // Brush color picker
    const colorPicker = document.getElementById('brushColor');
    if (colorPicker) {
        colorPicker.addEventListener('input', () => {
            Config.brushColor = colorPicker.value;
        });
    }
});

window.app=app; window.drawing=drawing; window.projects=projects;
window.projectView=projectView; window.player=player; window.ui=ui;
window.toggleAudio=toggleAudio; window.setAudioVolume=setAudioVolume;
window.toggleVoiceTrigger=toggleVoiceTrigger;
