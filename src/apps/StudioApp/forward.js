// Client-side rtp_forward of a studio publisher to its str mountpoint.
//
// TEMPORARY: until a backend does the forwards, every publisher forwards itself
// through its own VideoRoom handle:
//   - StudioClient host1/host2/screen: its feed in the studio room;
//   - VirtualApp guest: its own feed in its gxy room, while it is on air.
// Janus drops the forwarders together with the publisher, so a reconnect only
// needs a new forward (a new feed id gives a new key below).
//
// Needs event.studio.str_host (IP of the str). STUDIO_ADMIN_KEY is sent only
// when set: it is required when the VideoRoom has lock_rtp_forward = true.
import log from "loglevel";
import {mountpointPorts, STUDIO_ADMIN_KEY, STUDIO_ROOM_SECRET, strHost} from "./studio";

const RETRY_MS = 2000;
const MAX_ATTEMPTS = 15;

// First audio and first video stream the publisher sends, by mid.
const publisherStreams = (plugin, ports) => {
  const streams = [];
  let audio = false;
  let video = false;
  (plugin?.pc?.getTransceivers?.() || []).forEach((t) => {
    const kind = t.receiver?.track?.kind || t.sender?.track?.kind;
    const dir = t.currentDirection || t.direction || "";
    if (t.stopped || t.mid === null || t.mid === undefined || !dir.includes("send")) return;
    if (kind === "audio" && !audio) {
      audio = true;
      streams.push({mid: t.mid, port: ports.audio});
    } else if (kind === "video" && !video) {
      video = true;
      streams.push({mid: t.mid, port: ports.video, rtcp_port: ports.rtcp});
    }
  });
  return streams;
};

// admin_key and the room secret are added only when configured
// (lock_rtp_forward = false / a room without secret need none).
const withKey = (body) => ({
  ...body,
  ...(STUDIO_ADMIN_KEY ? {admin_key: STUDIO_ADMIN_KEY} : {}),
  ...(STUDIO_ROOM_SECRET ? {secret: STUDIO_ROOM_SECRET} : {}),
});

const request = (plugin, body) =>
  plugin.transaction("message", {body}, "success").then((res) => {
    const data = res?.data || {};
    if (data.error_code || data.error) throw new Error(`${data.error_code}: ${data.error}`);
    return data;
  });

// Resolves with stream ids of the new forwarders, [] if the config is missing
// (no retry), or null if the publisher has no negotiated streams yet (retry).
export const forwardPublisher = ({plugin, room, feedId, slot, event}) => {
  const ports = mountpointPorts(event?.mountpoints?.[slot]);
  const host = strHost(event);
  if (!ports || !host) {
    log.error("[studio-forward] missing config:", {slot, ports, host});
    return Promise.resolve([]);
  }
  const streams = publisherStreams(plugin, ports);
  if (streams.length === 0) return Promise.resolve(null);
  const body = withKey({request: "rtp_forward", room, publisher_id: feedId, host, streams});
  log.info("[studio-forward] rtp_forward:", slot, feedId, "->", host, streams);
  return request(plugin, body).then((data) => (data.forwarders || []).map((f) => f.stream_id).filter((id) => id !== undefined));
};

export const stopForwards = ({plugin, room, feedId}, ids) =>
  Promise.all(
    (ids || []).map((stream_id) =>
      request(plugin, withKey({request: "stop_rtp_forward", room, publisher_id: feedId, stream_id})).catch((err) =>
        log.debug("[studio-forward] stop failed (publisher gone?):", err && err.message)
      )
    )
  );

// Keeps exactly one forward for the current target. set(target) is idempotent:
// call it on every relevant change, set(null) stops the forward.
//   target = {plugin, room, feedId, slot, event}
// onStatus({eventId, slot, feedId, state, error}) on every change, state:
//   starting | forwarding | retrying | failed | stopped
export class StudioForwarder {
  constructor(onStatus) {
    this.onStatus = onStatus;
    this.key = null;
    this.target = null;
    this.active = null; // {target, ids}
    this.timer = null;
  }

  emit(target, state, error = null) {
    if (typeof this.onStatus !== "function" || !target) return;
    try {
      this.onStatus({eventId: target.event?.id, slot: target.slot, feedId: target.feedId, state, error});
    } catch (e) {
      log.debug("[studio-forward] onStatus failed:", e && e.message);
    }
  }

  set(target) {
    const ok = target && target.plugin && target.feedId && target.event;
    const key = ok
      ? [target.event.id, target.room, target.feedId, target.slot, target.event.mountpoints?.[target.slot], strHost(target.event)].join("|")
      : null;
    if (key === this.key) return;
    const prev = this.target;
    this.key = key;
    this.target = key ? target : null;
    this.stop();
    // "stopped" only when the forward really ends, not when it moves to a new
    // feed/event (the new target reports "starting" right away).
    if (prev && (!key || prev.event?.id !== target.event?.id)) this.emit(prev, "stopped");
    if (key) {
      this.emit(target, "starting");
      this.attempt(target, key, 1);
    }
  }

  attempt(target, key, n) {
    const retry = (why) => {
      if (this.key !== key) return;
      if (n >= MAX_ATTEMPTS) {
        log.error("[studio-forward] giving up:", target.slot, why);
        this.emit(target, "failed", why);
        return;
      }
      this.emit(target, "retrying", why);
      this.timer = setTimeout(() => this.attempt(target, key, n + 1), RETRY_MS);
    };
    forwardPublisher(target)
      .then((ids) => {
        if (this.key !== key) {
          // Target changed while the request was in flight.
          if (ids && ids.length) stopForwards(target, ids);
          return;
        }
        if (ids === null) return retry("no streams yet");
        if (ids.length) {
          log.info("[studio-forward] forwarding", target.slot, "stream ids:", ids);
          this.active = {target, ids};
          this.emit(target, "forwarding");
        } else {
          this.emit(target, "failed", "нет str_host или id маунтпоинта");
        }
      })
      .catch((err) => {
        log.warn("[studio-forward] rtp_forward failed:", err && err.message);
        retry(err && err.message);
      });
  }

  stop() {
    clearTimeout(this.timer);
    this.timer = null;
    if (this.active) {
      stopForwards(this.active.target, this.active.ids);
      this.active = null;
    }
  }
}
