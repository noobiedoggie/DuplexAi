'use strict';
/* WaveFlow for PC: gives the shared WaveFlow UI the same native bridge (window.DuplexNative) as the Android
   app, backed by the WaveFlow server on this PC. window.WaveFlowPC ({catalog, state}) is set by the server. */
(() => {
  const PC = window.WaveFlowPC;
  const headers = { 'Content-Type': 'application/json', 'X-WaveFlow': '1' };
  const post = (path, body) => fetch(path, { method: 'POST', headers, body: JSON.stringify(body || {}) }).then(r => r.json());
  const runs = new Map();

  // Live state (files, downloads, MCP servers, phone link) pushed by the server.
  new EventSource('/pc/events').onmessage = e => {
    const before = JSON.stringify(PC.state.files);
    PC.state = JSON.parse(e.data);
    if (JSON.stringify(PC.state.files) !== before) window.Duplex?._filesChanged();
    window.dispatchEvent(new Event('pcstate'));
  };

  async function stream(method, id, payload) {
    const ctrl = new AbortController();
    runs.set(id, ctrl);
    const fire = (ev, args) => window.Duplex['_' + ev]?.(id, ...args);
    try {
      const res = await fetch('/pc/call', { method: 'POST', headers, body: JSON.stringify({ method, payload }), signal: ctrl.signal });
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const [ev, ...args] = JSON.parse(buf.slice(0, i));
          buf = buf.slice(i + 1);
          fire(ev, args);
        }
      }
    } catch (e) {
      fire(e.name === 'AbortError' ? 'done' : 'error', e.name === 'AbortError' ? [{}] : ['WaveFlow on this PC stopped. Restart it and try again.']);
    }
    runs.delete(id);
  }

  window.DuplexNative = {
    deviceInfo: () => JSON.stringify(PC.state.device),
    localFiles: () => JSON.stringify(PC.state.files),
    downloads: () => JSON.stringify(PC.state.downloads),
    download(url, file) { post('/pc/download', { url, file }).then(r => r.error && alert(r.error)); return ''; },
    cancelDownload: file => { post('/pc/cancel', { file }); },
    deleteFile: file => { post('/pc/delete', { file }); },
    chat: (id, json) => { stream('chat', id, JSON.parse(json)); },
    image: (id, json) => { stream('image', id, JSON.parse(json)); },
    stop: () => runs.forEach(c => c.abort()),
    saveFile(name, mime, b64) {
      const a = document.createElement('a');
      a.href = `data:${mime};base64,${b64}`;
      a.download = name;
      a.click();
      return 'your Downloads folder';
    },
  };
  PC.post = post;
})();
