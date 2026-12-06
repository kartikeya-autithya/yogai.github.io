/*!
 * YogAI – My Medicines (Arduino Uno USB demo)
 * Self-contained module. Usage:  YogAIMyMedicines.mount(document.getElementById('myMedicinesRoot'));
 * Modules inside: MEDICINES (data) | ArduinoLink (Web Serial) | Dispenser (controller) | History | UI
 * DEMO ONLY: dummy packages, no real medicine dispensing.
 */
(function (global) {
  'use strict';

  /* ------------------------------------------------------------------ */
  /* 1. MEDICINE DATA – add a new object here to add a card (slot 1..5). */
  /* ------------------------------------------------------------------ */
  const MEDICINES = [
    { id: '01', slot: '01', name: 'Ashwagandha',  useAndNeed: 'DEMO PLACEHOLDER. Example text for Use and Need. Not a medical recommendation.' },
    { id: '02', slot: '02', name: 'Shilajeet',    useAndNeed: 'DEMO PLACEHOLDER. Example text for Use and Need. Not a medical recommendation.' },
    { id: '03', slot: '03', name: 'Bramhivati',   useAndNeed: 'DEMO PLACEHOLDER. Example text for Use and Need. Not a medical recommendation.' },
    { id: '04', slot: '04', name: 'Triphala',     useAndNeed: 'DEMO PLACEHOLDER. Example text for Use and Need. Not a medical recommendation.' },
    { id: '05', slot: '05', name: 'Giloy',        useAndNeed: 'DEMO PLACEHOLDER. Example text for Use and Need. Not a medical recommendation.' }
  ];
  const VALID_SLOTS = new Set(MEDICINES.map(m => m.slot));

  const BAUD = 115200;
  const TIMEOUT_PING_MS = 2000;
  const TIMEOUT_READY_MS = 6000;   // Uno resets when the port opens
  const TIMEOUT_DISPENSE_MS = 8000;

  /* ------------------------------------------------------------------ */
  /* 2. HISTORY (storage adapter – swap for IndexedDB/Supabase later)   */
  /* ------------------------------------------------------------------ */
  const History = {
    KEY: 'yogai_my_medicines_history_v1',
    load() { try { return JSON.parse(localStorage.getItem(this.KEY)) || []; } catch (e) { return []; } },
    save(list) { try { localStorage.setItem(this.KEY, JSON.stringify(list.slice(-200))); } catch (e) { /* storage full/blocked */ } }
  };

  /* ------------------------------------------------------------------ */
  /* 3. ARDUINO LINK – Web Serial, line buffering, single pending request */
  /* ------------------------------------------------------------------ */
  class ArduinoLink {
    constructor() {
      this.port = null; this.reader = null; this.writer = null;
      this.buffer = ''; this.pending = null; this.seq = 0;
      this.state = 'disconnected';   // disconnected | connecting | ready | error
      this.needsSync = false;
      this.handlers = {};
      this.lastError = '';
      if ('serial' in navigator) {
        navigator.serial.addEventListener('disconnect', e => { if (e.target === this.port) this._lost('USB cable unplugged.'); });
      }
    }
    on(evt, fn) { (this.handlers[evt] = this.handlers[evt] || []).push(fn); }
    _emit(evt, data) { (this.handlers[evt] || []).forEach(fn => { try { fn(data); } catch (e) { console.error(e); } }); }
    _set(state, err) { this.state = state; this.lastError = err || ''; this._emit('state', { state, error: this.lastError }); }

    static supported() { return 'serial' in navigator; }

    async connect() {
      if (!ArduinoLink.supported()) throw new Error('Web Serial is not supported. Use desktop Chrome or Edge.');
      if (this.state === 'connecting' || this.state === 'ready') return;
      this._set('connecting');
      try {
        this.port = await navigator.serial.requestPort();      // explicit user selection
        await this.port.open({ baudRate: BAUD });
      } catch (e) {
        this.port = null;
        this._set('error', e && e.name === 'NotFoundError' ? 'No port selected.' :
          'Could not open port (is Smart Tracker or Arduino IDE Serial Monitor using it?): ' + (e.message || e));
        throw e;
      }
      this.buffer = '';
      const enc = new TextEncoderStream();
      this._writeDone = enc.readable.pipeTo(this.port.writable).catch(() => {});
      this.writer = enc.writable.getWriter();
      this._readLoop();
      try {
        await this._handshake();
        this.needsSync = false;
        this._set('ready');
      } catch (e) {
        await this.disconnect();
        this._set('error', 'Arduino did not report YOGAI_READY. Check the sketch is uploaded. (' + e.message + ')');
        throw e;
      }
    }

    async _handshake() {
      // Uno auto-resets on open and prints YOGAI_READY. If we missed it, PING asks again.
      const p = this._request({ cmd: null, timeout: TIMEOUT_READY_MS, onLine: l => l === 'YOGAI_READY' ? 'resolve' : 'ignore' });
      const nudge = setTimeout(() => { this._write('PING').catch(() => {}); }, 2500);
      try { await p; } finally { clearTimeout(nudge); }
    }

    async disconnect() {
      this._rejectPending(new Error('Disconnected.'), 'interrupted');
      try { this.reader && await this.reader.cancel(); } catch (e) {}
      try { this.writer && await this.writer.close(); } catch (e) {}
      try { this.port && await this.port.close(); } catch (e) {}
      this.port = this.reader = this.writer = null; this.buffer = '';
      if (this.state !== 'error') this._set('disconnected');
    }

    _lost(msg) {
      this._rejectPending(new Error(msg), 'interrupted');
      this.port = this.reader = this.writer = null; this.buffer = '';
      this._set('disconnected', msg);
    }

    async _readLoop() {
      const port = this.port;
      const dec = new TextDecoder();
      try {
        while (port && port.readable && port === this.port) {
          this.reader = port.readable.getReader();
          try {
            for (;;) {
              const { value, done } = await this.reader.read();
              if (done) break;
              if (value) this._feed(dec.decode(value, { stream: true }));
            }
          } finally { this.reader.releaseLock(); }
        }
      } catch (e) {
        if (port === this.port) this._lost('Serial read failed: ' + (e.message || e));
      }
    }

    // Handles partial and multiple messages: only complete '\n'-terminated lines are dispatched.
    _feed(chunk) {
      this.buffer += chunk;
      if (this.buffer.length > 4096) this.buffer = this.buffer.slice(-256); // runaway-noise guard
      let i;
      while ((i = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, i).replace(/\r/g, '').trim();
        this.buffer = this.buffer.slice(i + 1);
        if (line) this._onLine(line);
      }
    }

    _onLine(line) {
      this._emit('rx', line);
      const p = this.pending;
      if (!p) { this._emit('stale', line); return; }              // nothing waiting -> never completes anything
      const verdict = p.onLine(line);                             // 'resolve' | 'ignore' | 'busy' | Error
      if (verdict === 'resolve') this._settle(p, true, line);
      else if (verdict === 'busy') this._emit('busy', { id: p.id });
      else if (verdict instanceof Error) this._settle(p, false, verdict);
      else this._emit('stale', line);
    }

    _settle(p, ok, val) {
      if (this.pending !== p) return;
      clearTimeout(p.timer); this.pending = null;
      ok ? p.resolve(val) : p.reject(val);
    }
    _rejectPending(err, kind) {
      const p = this.pending; if (!p) return;
      err.kind = kind || 'failed';
      this._settle(p, false, err);
    }

    async _write(text) {
      if (!this.writer) throw new Error('Not connected.');
      await this.writer.write(text + '\n');
    }

    // One request at a time. A late reply from an old request finds no pending request and is discarded.
    _request({ cmd, timeout, onLine }) {
      if (this.pending) return Promise.reject(new Error('Another operation is in progress.'));
      return new Promise((resolve, reject) => {
        const p = { id: ++this.seq, resolve, reject, onLine, timer: null };
        p.timer = setTimeout(() => {
          const e = new Error('Timed out waiting for Arduino.'); e.kind = 'failed'; e.timeout = true;
          this.needsSync = true;                                  // outcome unknown -> must re-sync before next command
          this._settle(p, false, e);
        }, timeout);
        this.pending = p;
        if (cmd) this._write(cmd).catch(err => { err.kind = 'failed'; this._settle(p, false, err); });
      });
    }

    async ping() {
      await this._request({ cmd: 'PING', timeout: TIMEOUT_PING_MS, onLine: l =>
        l === 'YOGAI_READY' ? 'resolve' : (l === 'BUSY' ? 'ignore' : (l === 'DONE,00' ? 'ignore' : 'ignore')) });
      return true;
    }

    async resync() {            // after a timeout: late DONE lines are ignored until the Uno answers PING idle
      for (let i = 0; i < 3; i++) {
        try { await this.ping(); this.needsSync = false; return; } catch (e) { if (this.state !== 'ready') throw e; }
        await new Promise(r => setTimeout(r, 1500));
      }
      throw new Error('Arduino is not responding or still busy. Try again in a few seconds.');
    }

    async dispenseDemo(slot) {
      if (this.state !== 'ready') throw Object.assign(new Error('Arduino is not connected.'), { kind: 'failed' });
      if (!VALID_SLOTS.has(slot)) throw Object.assign(new Error('Invalid slot ID: ' + slot), { kind: 'failed' });
      if (this.needsSync) await this.resync();
      let started = false;
      const line = await this._request({
        cmd: 'DISPENSE_DEMO,' + slot, timeout: TIMEOUT_DISPENSE_MS,
        onLine: l => {
          if (l === 'BUSY') { started = true; return 'busy'; }
          if (l === 'DONE,' + slot) return started ? 'resolve' : Object.assign(new Error('DONE received without BUSY.'), { kind: 'failed' });
          if (l === 'ERROR') return Object.assign(new Error('Arduino reported ERROR.'), { kind: 'failed' });
          if (/^DONE,\d\d$/.test(l)) return 'ignore';             // other slot = stale, never completes this op
          if (l === 'YOGAI_READY') return Object.assign(new Error('Arduino restarted during operation.'), { kind: 'interrupted' });
          return Object.assign(new Error('Invalid Arduino response: ' + l), { kind: 'failed' });
        }
      });
      return line;
    }
  }

  /* ------------------------------------------------------------------ */
  /* 4. DISPENSER CONTROLLER – single common entry point for all cards   */
  /* ------------------------------------------------------------------ */
  class Dispenser {
    constructor(link) { this.link = link; this.history = History.load(); this.active = null; this.handlers = []; this.sweepStale();
      link.on('busy', () => { if (this.active) { this._update(this.active, 'In progress', false); } }); }
    onChange(fn) { this.handlers.push(fn); }
    _notify() { this.handlers.forEach(f => f()); }
    sweepStale() {   // entries left Pending/In progress by a page reload can never be confirmed
      let ch = false;
      this.history.forEach(h => { if (h.status === 'Pending' || h.status === 'In progress') { h.status = 'Interrupted'; h.confirmed = false; ch = true; } });
      if (ch) History.save(this.history);
    }
    _update(entry, status, confirmed, error) {
      entry.status = status; entry.confirmed = !!confirmed; if (error) entry.error = error;
      History.save(this.history); this._notify();
    }
    async dispense(medicineId) {
      const med = MEDICINES.find(m => m.id === medicineId);
      if (!med || !VALID_SLOTS.has(med.slot)) return;             // validate before anything is sent
      if (this.active) return;                                    // no overlapping operations
      if (this.link.state !== 'ready') return;
      const entry = { name: med.name, medicineId: med.id, slot: med.slot, time: new Date().toISOString(),
                      status: 'Pending', confirmed: false };
      this.history.push(entry); this.active = entry; this._notify();
      try {
        await this.link.dispenseDemo(med.slot);
        this._update(entry, 'Completed', true);                   // ONLY after matching DONE,NN
      } catch (e) {
        this._update(entry, e.kind === 'interrupted' ? 'Interrupted' : 'Failed', false, e.message);
      } finally { this.active = null; this._notify(); }
    }
  }

  /* ------------------------------------------------------------------ */
  /* 5. UI                                                               */
  /* ------------------------------------------------------------------ */
  const CSS = `
  .mm-root{--mm-bg:var(--card-bg,var(--card,#ffffff));--mm-text:var(--text,var(--text-color,#1f2937));--mm-muted:var(--muted,#6b7280);
    --mm-accent:var(--accent,var(--primary,#16a34a));--mm-border:var(--border,#e5e7eb);--mm-ok:#16a34a;--mm-bad:#dc2626;--mm-warn:#d97706;
    font-family:inherit;color:var(--mm-text);max-width:1100px;margin:0 auto;padding:16px}
  .mm-root h2{margin:0 0 4px}.mm-sub{color:var(--mm-muted);margin:0 0 16px;font-size:.9rem}
  .mm-banner{border:1px dashed var(--mm-warn);border-radius:12px;padding:8px 12px;margin-bottom:14px;font-size:.85rem;color:var(--mm-warn)}
  .mm-panel,.mm-card{background:var(--mm-bg);border:1px solid var(--mm-border);border-radius:16px;padding:16px}
  .mm-panel{margin-bottom:16px;display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between}
  .mm-status{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
  .mm-pill{display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:999px;font-size:.8rem;border:1px solid var(--mm-border)}
  .mm-dot{width:9px;height:9px;border-radius:50%;background:#9ca3af}.mm-ok .mm-dot{background:var(--mm-ok)}.mm-bad .mm-dot{background:var(--mm-bad)}.mm-warn .mm-dot{background:var(--mm-warn)}
  .mm-err{color:var(--mm-bad);font-size:.85rem;width:100%}
  .mm-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:16px}
  .mm-card h3{margin:0}.mm-meta{color:var(--mm-muted);font-size:.8rem;margin:2px 0 10px}
  .mm-toggle{width:100%;text-align:left;background:none;border:1px solid var(--mm-border);border-radius:10px;padding:8px 10px;cursor:pointer;color:inherit;font:inherit;display:flex;justify-content:space-between}
  .mm-toggle .mm-chev{transition:transform .2s}.mm-toggle[aria-expanded=true] .mm-chev{transform:rotate(180deg)}
  .mm-more{display:none;padding:8px 10px;font-size:.9rem}.mm-more.open{display:block}
  .mm-btn{background:var(--mm-accent);color:#fff;border:0;border-radius:10px;padding:10px 14px;font:inherit;cursor:pointer}
  .mm-btn.sec{background:none;color:var(--mm-accent);border:1px solid var(--mm-accent)}
  .mm-btn:disabled{opacity:.45;cursor:not-allowed}
  .mm-card .mm-btn{width:100%;margin-top:10px}
  .mm-feedback{font-size:.85rem;margin-top:8px;min-height:1.2em}
  .mm-hist{margin-top:10px;font-size:.78rem;color:var(--mm-muted)}.mm-hist div{padding:2px 0}
  .mm-s-Completed{color:var(--mm-ok)}.mm-s-Failed{color:var(--mm-bad)}.mm-s-Interrupted{color:var(--mm-warn)}.mm-s-Pending,.mm-s-In\\ progress{color:var(--mm-muted)}
  .mm-table{width:100%;border-collapse:collapse;font-size:.82rem;margin-top:8px}
  .mm-table th,.mm-table td{text-align:left;padding:6px;border-bottom:1px solid var(--mm-border)}
  .mm-wrap{overflow-x:auto}.mm-section{margin-top:24px}
  @media(max-width:600px){.mm-root{padding:10px}.mm-panel{flex-direction:column;align-items:stretch}}`;

  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = iso => new Date(iso).toLocaleString();

  function mount(root) {
    if (!root) throw new Error('My Medicines: mount element not found');
    if (!document.getElementById('mm-style')) {
      const st = document.createElement('style'); st.id = 'mm-style'; st.textContent = CSS; document.head.appendChild(st);
    }
    const link = new ArduinoLink();
    const disp = new Dispenser(link);
    const expanded = new Set();
    const feedback = {};   // medicineId -> {text, cls}

    function connPills() {
      const s = link.state;
      const conn = s === 'ready' ? ['ok', 'Connected'] : s === 'connecting' ? ['warn', 'Connecting…'] : s === 'error' ? ['bad', 'Error'] : ['', 'Disconnected'];
      const ready = s === 'ready' ? ['ok', 'Device ready'] : ['', 'Device not ready'];
      return `<span class="mm-pill mm-${conn[0]}"><span class="mm-dot"></span>${conn[1]}</span>
              <span class="mm-pill mm-${ready[0]}"><span class="mm-dot"></span>${ready[1]}</span>`;
    }

    function render() {
      const ready = link.state === 'ready';
      const busy = !!disp.active;
      const supported = ArduinoLink.supported();
      root.innerHTML = `
      <div class="mm-root">
        <h2>My Medicines</h2>
        <p class="mm-sub">Your approved medicine recommendations</p>

        <div class="mm-panel">
          <div class="mm-status">${connPills()}</div>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button class="mm-btn" data-act="connect" ${(!supported || link.state === 'connecting' || ready) ? 'disabled' : ''}>Connect Arduino</button>
            <button class="mm-btn sec" data-act="ping" ${(!ready || busy) ? 'disabled' : ''}>Ping</button>
            <button class="mm-btn sec" data-act="disconnect" ${(!ready || busy) ? 'disabled' : ''}>Disconnect</button>
          </div>
          ${!supported ? '<div class="mm-err">Web Serial is not supported in this browser. Use desktop Chrome or Edge.</div>' : ''}
          ${link.lastError ? `<div class="mm-err">${esc(link.lastError)}</div>` : ''}
          <div class="mm-feedback" id="mm-pingmsg" style="width:100%"></div>
        </div>

        <div class="mm-grid">
          ${MEDICINES.map(m => {
            const open = expanded.has(m.id);
            const hist = disp.history.filter(h => h.medicineId === m.id).slice(-3).reverse();
            const fb = feedback[m.id];
            const avail = !ready ? 'Unavailable: Arduino disconnected' : busy ? 'Busy: operation running' : 'Available';
            const running = busy && disp.active.medicineId === m.id;
            return `<div class="mm-card">
              <h3>${esc(m.name)}</h3>
              <div class="mm-meta">Medicine ID: ${esc(m.id)} · Demo slot: ${esc(m.slot)}</div>
              <button class="mm-toggle" data-act="toggle" data-id="${m.id}" aria-expanded="${open}" aria-controls="mm-more-${m.id}">
                <span>Use and Need</span><span class="mm-chev">▾</span></button>
              <div class="mm-more ${open ? 'open' : ''}" id="mm-more-${m.id}">${esc(m.useAndNeed)}</div>
              <div class="mm-meta" style="margin-top:10px">Status: ${avail}</div>
              <button class="mm-btn" data-act="dispense" data-id="${m.id}" ${(!ready || busy) ? 'disabled' : ''}>${running ? 'Dispensing…' : 'Dispense This Medicine'}</button>
              <div class="mm-feedback" style="color:${fb ? fb.color : 'inherit'}">${fb ? esc(fb.text) : ''}</div>
              <div class="mm-hist">${hist.length ? hist.map(h => `<div><span class="mm-s-${h.status}">${h.status}</span> · ${fmt(h.time)}</div>`).join('') : 'No demonstrations yet'}</div>
            </div>`;
          }).join('')}
        </div>

        <div class="mm-section"><h3>Activity history</h3>
          <div class="mm-wrap">${historyTable(disp.history)}</div>
          <button class="mm-btn sec" style="margin-top:10px" data-act="clear">Clear history</button>
        </div>
      </div>`;
    }

    function historyTable(list) {
      if (!list.length) return '<p class="mm-sub">No activity yet.</p>';
      const rows = list.slice().reverse().map(h => `<tr><td>${fmt(h.time)}</td><td>${esc(h.name)}</td><td>${esc(h.medicineId)}</td><td>${esc(h.slot)}</td>
        <td class="mm-s-${h.status}">${h.status}</td><td>${h.confirmed ? 'Yes' : 'No'}</td><td>${h.error ? esc(h.error) : ''}</td></tr>`).join('');
      return `<table class="mm-table"><thead><tr><th>Date/time</th><th>Medicine</th><th>ID</th><th>Slot</th><th>Status</th><th>Arduino confirmed</th><th>Failure reason</th></tr></thead><tbody>${rows}</tbody></table>`;
    }

    root.addEventListener('click', async ev => {
      const b = ev.target.closest('[data-act]'); if (!b || b.disabled) return;
      const act = b.dataset.act, id = b.dataset.id;
      if (act === 'toggle') { expanded.has(id) ? expanded.delete(id) : expanded.add(id); render(); }
      else if (act === 'connect') { try { await link.connect(); } catch (e) { /* state event renders error */ } }
      else if (act === 'disconnect') { await link.disconnect(); }
      else if (act === 'clear') { disp.history = []; History.save([]); render(); }
      else if (act === 'ping') {
        const msg = () => root.querySelector('#mm-pingmsg');
        msg().textContent = 'Pinging…';
        try { await link.ping(); msg().textContent = 'Arduino responded (YOGAI_READY).'; msg().style.color = 'var(--mm-ok,#16a34a)'; }
        catch (e) { msg().textContent = 'Ping failed: ' + e.message; msg().style.color = 'var(--mm-bad,#dc2626)'; }
      }
      else if (act === 'dispense') {
        feedback[id] = { text: 'Waiting for Arduino confirmation…', color: 'inherit' }; render();
        await disp.dispense(id);
        const last = disp.history.filter(h => h.medicineId === id).slice(-1)[0];
        feedback[id] = last && last.status === 'Completed' ? { text: 'Dispensed (demo) – confirmed by Arduino.', color: '#16a34a' }
          : { text: (last && last.status || 'Failed') + ': ' + (last && last.error || 'not completed'), color: '#dc2626' };
        render();
      }
    });

    link.on('state', render);
    disp.onChange(render);
    render();
    return { link, dispenser: disp, medicines: MEDICINES };
  }

  global.YogAIMyMedicines = { mount, MEDICINES };
})(window);
