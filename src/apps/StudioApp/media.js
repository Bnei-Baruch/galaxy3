// Local camera / microphone of a studio host: device choice and the mic level.
import React, {Component} from "react";
import log from "loglevel";

const VIDEO = {width: 1280, height: 720};
const storageKey = (kind) => `studio-${kind}-device`;

export const loadDevice = (kind) => {
  try {
    return localStorage.getItem(storageKey(kind)) || null;
  } catch (e) {
    return null;
  }
};

export const saveDevice = (kind, id) => {
  try {
    if (id) localStorage.setItem(storageKey(kind), id);
  } catch (e) {
    /* storage blocked */
  }
};

// {audio: [{deviceId, label}], video: [...]}; labels are known only after a
// getUserMedia permission.
export const listDevices = () =>
  navigator.mediaDevices.enumerateDevices().then((list) => ({
    audio: list.filter((d) => d.kind === "audioinput" && d.deviceId),
    video: list.filter((d) => d.kind === "videoinput" && d.deviceId),
  }));

const constraints = (audio, video, audioId, videoId) => ({
  audio: audio ? (audioId ? {deviceId: {exact: audioId}} : true) : false,
  video: video ? {...VIDEO, ...(videoId ? {deviceId: {exact: videoId}} : {})} : false,
});

// getUserMedia for the chosen devices; a device that is gone falls back to the default.
export const getMedia = ({audio = true, video = true, audioId = null, videoId = null} = {}) =>
  navigator.mediaDevices.getUserMedia(constraints(audio, video, audioId, videoId)).catch((err) => {
    if ((audioId || videoId) && (err.name === "OverconstrainedError" || err.name === "NotFoundError")) {
      log.warn("[studio-media] saved device not available, using default:", err.name);
      return navigator.mediaDevices.getUserMedia(constraints(audio, video, null, null));
    }
    throw err;
  });

export const trackDevice = (stream, kind) => {
  const t = stream && (kind === "audio" ? stream.getAudioTracks() : stream.getVideoTracks())[0];
  return (t && t.getSettings && t.getSettings().deviceId) || null;
};

// Horizontal mic level bar of the audio track of |stream|. A disabled (muted)
// track gives silence, so the bar also shows that the mute works.
export class MicMeter extends Component {
  componentDidMount() {
    this.bind();
    // AudioContext may start suspended until the first user gesture.
    document.addEventListener("click", this.resume);
  }

  componentDidUpdate(prev) {
    if (prev.stream !== this.props.stream) this.bind();
  }

  componentWillUnmount() {
    document.removeEventListener("click", this.resume);
    this.unbind();
    if (this.ctx) this.ctx.close().catch(() => {});
  }

  resume = () => {
    if (this.ctx && this.ctx.state === "suspended") this.ctx.resume().catch(() => {});
  };

  unbind() {
    cancelAnimationFrame(this.raf);
    if (this.source) this.source.disconnect();
    this.source = null;
    if (this.bar) this.bar.style.width = "0%";
  }

  bind() {
    this.unbind();
    const track = this.props.stream && this.props.stream.getAudioTracks()[0];
    if (!track) return;
    try {
      if (!this.ctx) this.ctx = new (window.AudioContext || window.webkitAudioContext)();
      this.resume();
      this.analyser = this.analyser || this.ctx.createAnalyser();
      this.analyser.fftSize = 512;
      this.data = new Uint8Array(this.analyser.fftSize);
      this.source = this.ctx.createMediaStreamSource(new MediaStream([track]));
      this.source.connect(this.analyser);
      this.level = 0;
      this.tick();
    } catch (e) {
      log.warn("[studio-media] mic meter failed:", e && e.message);
    }
  }

  tick = () => {
    this.analyser.getByteTimeDomainData(this.data);
    let sum = 0;
    for (let i = 0; i < this.data.length; i++) {
      const v = (this.data[i] - 128) / 128;
      sum += v * v;
    }
    const rms = Math.sqrt(sum / this.data.length);
    // Fast attack, slow release; rms of speech is ~0.05-0.3.
    const target = Math.min(1, rms * 4);
    this.level = target > this.level ? target : this.level * 0.9 + target * 0.1;
    if (this.bar) {
      this.bar.style.width = Math.round(this.level * 100) + "%";
      this.bar.style.background = this.level > 0.85 ? "#db2828" : this.level > 0.6 ? "#fbbd08" : "#21ba45";
    }
    this.raf = requestAnimationFrame(this.tick);
  };

  render() {
    return (
      <div className="studio-meter" title="Microphone level">
        <div className="studio-meter__bar" ref={(el) => (this.bar = el)} />
      </div>
    );
  }
}
