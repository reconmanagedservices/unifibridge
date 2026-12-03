// Minimal stand-in for an MSE-based surveillance web player. It mirrors the
// behaviour relevant to the bridge: an HEVC capability check that shows an
// "Enhanced encoding" error when it fails, fMP4 fed into MSE in small
// appends, recordings with seeking, and progressive file playback.
window.MockProtect = {
  HEVC: 'video/mp4; codecs="hvc1.1.6.L90.90"',
  HEVC_AV: 'video/mp4; codecs="hvc1.1.6.L90.90, mp4a.40.2"',
  errors: [],
  supported(mime) {
    return MediaSource.isTypeSupported(mime || this.HEVC);
  },
  showError() {
    document.getElementById('status').textContent =
      "Unable to Stream — Your browser doesn't support Enhanced encoding. Please use mobile app or change Encoding settings.";
  },
  makeVideo(parent) {
    const v = document.createElement('video');
    v.muted = true;
    v.autoplay = true;
    v.playsInline = true;
    parent.append(v);
    return v;
  },
  async feed(v, url, mime, endOfStream) {
    if (!this.supported(mime)) {
      this.showError();
      return;
    }
    const ms = new MediaSource();
    v.src = URL.createObjectURL(ms);
    await new Promise((r) => ms.addEventListener('sourceopen', r, { once: true }));
    const sb = ms.addSourceBuffer(mime);
    const queue = [];
    const pump = () => {
      if (sb.updating || !queue.length) return;
      try {
        sb.appendBuffer(queue.shift());
      } catch (e) {
        this.errors.push(String(e));
      }
    };
    sb.addEventListener('updateend', pump);
    sb.addEventListener('error', () => this.errors.push('sourcebuffer error'));
    const res = await fetch(url);
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      queue.push(value);
      pump();
    }
    await new Promise((r) => {
      const t = setInterval(() => {
        if (!queue.length && !sb.updating) {
          clearInterval(t);
          r();
        }
      }, 20);
    });
    if (endOfStream) ms.endOfStream();
    v.play().catch(() => {});
  },
  liveTile(parent, url) {
    const v = this.makeVideo(parent);
    this.feed(v, url, this.HEVC, false).catch((e) => this.errors.push(String(e)));
    return v;
  },
  recording(parent, url) {
    const v = this.makeVideo(parent);
    v.controls = true;
    this.feed(v, url, this.HEVC_AV, true).catch((e) => this.errors.push(String(e)));
    return v;
  },
};
