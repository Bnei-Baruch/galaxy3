// Studio client for the hosts (entry "studio"):
//   ?event=<eventId>&slot=host1|host2|screen
//
// host1/host2 publish camera + mic, screen publishes a shared screen/tab with
// sound (the "third host", e.g. a prepared clip). All of them are in the studio
// VideoRoom and see/hear each other directly; the guest comes through the
// "guest" mountpoint. The "quad" mountpoint of the event (the rooms) is shown
// next to the studio, so the hosts see who raised a question.
//
// Flow: the host first checks the camera / mic (device choice, mic level), then
// presses "Join studio". In the studio the host is OFF AIR until "Go on air":
// only then our feed is forwarded to the mountpoint of the slot (forward.js).
//
// Top bar: everything about the broadcast (on air, screen, layout).
// Bottom bar: local settings (devices, mic level, mute, camera, quad, leave).
//
// slot=screen also controls the layout seen by the viewers (buttons + keys 1/2/3).

import React, {Component} from "react";
import {Button, Container, Dropdown, Label, Message, Segment} from "semantic-ui-react";
import log from "loglevel";
import {getUser, kc} from "../../components/UserManager";
import mqtt from "../../shared/mqtt";
import {JanusMqtt} from "../../lib/janus-mqtt";
import {PublisherPlugin} from "../../lib/publisher-plugin";
import {SubscriberPlugin} from "../../lib/subscriber-plugin";
import {LAYOUTS, publishLayout, publishOnAir, queryParam, StudioStore} from "./studio";
import {StudioForwarder} from "./forward";
import StudioStream from "./StudioStream";
import {getMedia, listDevices, loadDevice, MicMeter, saveDevice, trackDevice} from "./media";
import "./StudioClient.scss";

const HOST_SLOTS = ["host1", "host2", "screen"];
const QUAD_KEY = "studio-client-show-quad";
const loadShowQuad = () => {
  try {
    return localStorage.getItem(QUAD_KEY) !== "0";
  } catch (e) {
    return true;
  }
};
const SLOT_LABELS = {host1: "Host 1", host2: "Host 2", screen: "Screen"};
const hasParams = () => !!queryParam("event") && HOST_SLOTS.includes(queryParam("slot"));

// Opens the client for |eventId| / |slot| (keeps any other query params).
const openSlot = (eventId, slot) => {
  const q = new URLSearchParams(window.location.search);
  q.set("event", eventId);
  q.set("slot", slot);
  window.location.assign(`${window.location.pathname}?${q.toString()}`);
};

// Without ?event&slot: the URL with the slot params only.
const pickerUrl = () => {
  const q = new URLSearchParams(window.location.search);
  q.delete("event");
  q.delete("slot");
  const rest = q.toString();
  return window.location.pathname + (rest ? "?" + rest : "");
};

const LAYOUT_LABELS = {hosts: "1 · Hosts", screen_hosts: "2 · Screen + hosts", screen: "3 · Screen only"};

const stopTracks = (stream) =>
  stream &&
  stream.getTracks().forEach((t) => {
    t.onended = null;
    try {
      t.stop();
    } catch (e) {
      /* already stopped */
    }
  });

class Video extends Component {
  ref = (el) => {
    this.el = el;
    this.attach();
  };

  componentDidUpdate() {
    this.attach();
  }

  attach() {
    if (!this.el) return;
    if (this.el.srcObject !== this.props.stream) this.el.srcObject = this.props.stream || null;
    this.el.muted = !!this.props.muted;
  }

  render() {
    return <video ref={this.ref} autoPlay playsInline className={this.props.mirror ? "mirror" : undefined} />;
  }
}

class StudioClient extends Component {
  state = {
    user: null,
    loginChecked: false,
    eventId: queryParam("event"),
    slot: queryParam("slot"),
    // No ?event&slot: choose them from the events in MQTT, then reload with them.
    picker: !hasParams(),
    events: {},
    pickEvent: null,
    pickSlot: null,
    event: null,
    entered: false, // "Join studio" pressed: we want to be in the studio room
    joined: false,
    publishing: false,
    media: null, // camera + mic of host1/host2 (also the lobby preview)
    devices: {audio: [], video: []},
    audioId: null,
    videoId: null,
    localStream: null, // what we publish (camera or the screen capture)
    screen: null, // slot=screen: the chosen screen/tab capture (preview before and after Join)
    feeds: {}, // feedId -> {display, stream}
    guestStream: null,
    quadStream: null,
    showQuad: loadShowQuad(),
    micOn: true,
    camOn: true,
    onAir: false, // forwarded to the broadcast; off by default, "Go on air" turns it on
    error: null,
  };

  janus = null;
  publisher = null;
  myId = null;
  sent = null; // {video, audio} streams given to the publisher
  // TEMPORARY: forwards our own feed to the str mountpoint of our slot (forward.js).
  forwarder = new StudioForwarder();
  subscriber = null;
  subscribed = new Set(); // feed ids
  capture = null;

  componentDidMount() {
    getUser((user) => this.setState({user, loginChecked: true}, () => user && this.init()));
    window.addEventListener("keydown", this.onKey);
    window.addEventListener("beforeunload", this.leave);
    if (navigator.mediaDevices) navigator.mediaDevices.addEventListener("devicechange", this.refreshDevices);
  }

  componentWillUnmount() {
    this.unmounted = true;
    window.removeEventListener("keydown", this.onKey);
    window.removeEventListener("beforeunload", this.leave);
    if (navigator.mediaDevices) navigator.mediaDevices.removeEventListener("devicechange", this.refreshDevices);
    this.leave();
    stopTracks(this.state.media);
    stopTracks(this.capture);
    if (this.store) this.store.stop();
    if (this.strStream) this.strStream.stop();
  }

  isHost = () => this.state.slot !== "screen";

  init = () => {
    const {user, picker} = this.state;
    if (!picker && this.isHost()) this.startMedia();
    mqtt.init(user, (reconnected, error) => {
      if (error) {
        this.setState({error: "No connection to MQTT"});
        return;
      }
      if (reconnected) return;
      mqtt.watch(() => {});
      this.store = new StudioStore(picker ? this.onPickerEvents : this.onEvents);
      this.store.start();
    });
  };

  // ---- Event / slot picker (no URL params) ------------------------------------

  onPickerEvents = (events) => {
    const {pickEvent} = this.state;
    const keep = pickEvent && events[pickEvent];
    // Preselect the active event (the most recent one if several).
    const active = Object.values(events)
      .filter((e) => e.active)
      .sort((a, b) => (b.ts || 0) - (a.ts || 0))[0];
    this.setState({events, pickEvent: keep ? pickEvent : active ? active.id : null});
  };

  renderPicker() {
    const {events, pickEvent, pickSlot, error} = this.state;
    const list = Object.values(events).sort(
      (a, b) => Number(!!b.active) - Number(!!a.active) || String(b.date).localeCompare(String(a.date))
    );
    const options = list.map((e) => ({
      key: e.id,
      value: e.id,
      text: `${e.name || e.id}${e.date ? " · " + e.date : ""}`,
      description: e.active ? "LIVE" : undefined,
    }));
    const event = pickEvent ? events[pickEvent] : null;
    return (
      <div className="studio-client studio-client--picker">
        <Segment className="studio-picker">
          <h3>Studio</h3>
          {error && <Message negative size="small">{error}</Message>}
          <div className="studio-picker__field">
            <label>Event</label>
            <Dropdown
              fluid
              selection
              placeholder={list.length ? "Choose an event" : "No events yet"}
              noResultsMessage="No events"
              options={options}
              value={pickEvent || ""}
              onChange={(e, {value}) => this.setState({pickEvent: value})}
            />
          </div>
          <div className="studio-picker__field">
            <label>Slot</label>
            <Button.Group fluid>
              {HOST_SLOTS.map((s) => (
                <Button key={s} active={pickSlot === s} color={pickSlot === s ? "blue" : undefined} onClick={() => this.setState({pickSlot: s})}>
                  {SLOT_LABELS[s]}
                  {event?.onAir?.[s] && <span className="studio-picker__onair"> · on air</span>}
                </Button>
              ))}
            </Button.Group>
            {event && pickSlot && event.onAir?.[pickSlot] && (
              <div className="studio-picker__warn">Someone is on air in this slot now.</div>
            )}
          </div>
          <Button primary fluid size="large" disabled={!pickEvent || !pickSlot} onClick={() => openSlot(pickEvent, pickSlot)}>
            Open
          </Button>
        </Segment>
      </div>
    );
  }

  onEvents = (events) => {
    const event = events[this.state.eventId] || null;
    const prev = this.state.event;
    this.setState({event}, this.syncForward);
    if (!event) return;
    if (!this.janus && this.state.entered) this.joinStudio(event);
    // guest + quad from the str of the event.
    if (!this.strStream) {
      this.strStream = new StudioStream(this.state.user, (slot, stream) => this.setState({[slot + "Stream"]: stream}), [
        "guest",
        "quad",
      ]);
    }
    const mp = (e, s) => e?.mountpoints?.[s];
    if (!prev || prev.studio?.str !== event.studio?.str || mp(prev, "guest") !== mp(event, "guest") || mp(prev, "quad") !== mp(event, "quad")) {
      this.strStream.start(event);
    }
  };

  toggleQuad = () => {
    const showQuad = !this.state.showQuad;
    try {
      localStorage.setItem(QUAD_KEY, showQuad ? "1" : "0");
    } catch (e) {}
    this.setState({showQuad});
  };

  // ---- Local camera / mic (host1/host2) -------------------------------------

  startMedia = () => {
    getMedia({audioId: loadDevice("audio"), videoId: loadDevice("video")})
      .then((media) => {
        if (this.unmounted) return stopTracks(media);
        this.applyEnabled(media);
        this.setState({media, audioId: trackDevice(media, "audio"), videoId: trackDevice(media, "video"), error: null});
        this.refreshDevices();
      })
      .catch((err) => {
        log.error("[studio-client] getUserMedia failed:", err);
        this.setState({error: "No access to the camera or microphone: " + (err && err.name)});
      });
  };

  refreshDevices = () =>
    listDevices()
      .then((devices) => !this.unmounted && this.setState({devices}))
      .catch((err) => log.warn("[studio-client] enumerateDevices failed:", err));

  // Switches the camera or the mic. In the studio the new track replaces the old
  // one in the publisher (same mid): no renegotiation, the forward goes on.
  changeDevice = (kind, id) => {
    const {media} = this.state;
    if (!media || id === this.state[kind + "Id"]) return;
    getMedia({audio: kind === "audio", video: kind === "video", audioId: id, videoId: id})
      .then((fresh) => {
        const track = (kind === "audio" ? fresh.getAudioTracks() : fresh.getVideoTracks())[0];
        const old = (kind === "audio" ? media.getAudioTracks() : media.getVideoTracks())[0];
        track.enabled = kind === "audio" ? this.state.micOn : this.state.camOn;
        const sender = this.publisher?.pc?.getSenders().find((s) => s.track && s.track.kind === kind);
        return (sender ? sender.replaceTrack(track) : Promise.resolve()).then(() => {
          const other = kind === "audio" ? media.getVideoTracks() : media.getAudioTracks();
          const next = new MediaStream(kind === "audio" ? [...other, track] : [track, ...other]);
          if (old) stopTracks(new MediaStream([old]));
          if (this.sent) this.sent = {video: next, audio: next};
          saveDevice(kind, trackDevice(next, kind));
          this.setState({
            media: next,
            [kind + "Id"]: trackDevice(next, kind),
            localStream: this.state.publishing ? next : this.state.localStream,
          });
        });
      })
      .catch((err) => {
        log.error("[studio-client] change device failed:", err);
        this.setState({error: `Failed to switch the ${kind === "audio" ? "microphone" : "camera"}: ${err && err.name}`});
      });
  };

  // ---- Studio VideoRoom ------------------------------------------------------

  enterStudio = () => {
    this.setState({entered: true, error: null}, () => this.state.event && !this.janus && this.joinStudio(this.state.event));
  };

  leaveStudio = () => {
    this.setState({entered: false, onAir: false});
    this.leave();
  };

  joinStudio = (event) => {
    const {user, slot} = this.state;
    const srv = event.studio?.janus;
    // The studio VideoRoom uses string_ids: the room id must be a string
    // (events saved earlier may still have it as a number).
    const room = event.studio?.room != null && event.studio.room !== "" ? String(event.studio.room) : null;
    if (!srv || !room) {
      this.setState({error: "The event has no studio.janus / studio.room"});
      return;
    }
    const janus = new JanusMqtt(user, srv, mqtt.clientId);
    janus.onStatus = (s, status) => {
      if (status !== "online") {
        log.warn("[studio-client] janus status:", status);
        this.setState({error: "Lost connection to the studio, reconnecting..."});
        this.leave();
        setTimeout(() => this.state.entered && this.state.event && !this.janus && this.joinStudio(this.state.event), 5000);
      }
    };
    this.janus = janus;

    janus
      .init()
      .then(() => {
        const publisher = new PublisherPlugin();
        publisher.subTo = this.onPublishers;
        publisher.unsubFrom = this.onLeaving;
        publisher.talkEvent = () => {};
        publisher.iceFailed = () => this.setState({error: "Connection problem (ICE)"});
        this.publisher = publisher;
        return janus.attach(publisher);
      })
      .then(() => {
        const display = {id: user.id, display: `${user.display} (${slot})`, role: "studio", slot, timestamp: Date.now()};
        return this.publisher.join(room, display, {slot});
      })
      .then((data) => {
        log.info("[studio-client] joined:", data);
        this.myId = data.id;
        this.setState({joined: true, error: null});
        this.onPublishers(data.publishers || []);
        if (this.isHost()) this.publishCamera();
        else if (this.capture) this.publishScreen();
      })
      .catch((err) => {
        log.error("[studio-client] join failed:", err);
        this.setState({error: "Failed to join the studio"});
      });
  };

  // Leaves the studio room; the camera / mic and the chosen screen stay for the
  // lobby preview (and are published again on the next join).
  leave = () => {
    this.forwarder.set(null);
    this.announceOnAir(false);
    this.myId = null;
    this.sent = null;
    const janus = this.janus;
    this.janus = null;
    this.publisher = null;
    this.subscriber = null;
    this.subscribed = new Set();
    if (janus) {
      try {
        janus.destroy();
      } catch (e) {
        log.debug("[studio-client] destroy failed:", e && e.message);
      }
    }
    this.setState({joined: false, publishing: false, localStream: null, feeds: {}});
  };

  publishCamera = () => {
    const {media} = this.state;
    if (!media) {
      this.setState({error: "No camera / microphone to publish"});
      return;
    }
    this.publish(media, media);
  };

  // Chooses the screen / tab to share. Works before Join (preview) and in the
  // studio. A new choice while publishing restarts the studio session.
  startScreen = () => {
    navigator.mediaDevices
      .getDisplayMedia({video: {frameRate: 30}, audio: true, systemAudio: "include", preferCurrentTab: false})
      .then((capture) => {
        const v = capture.getVideoTracks()[0];
        const a = capture.getAudioTracks()[0];
        if (!a) {
          alert('No sound: choose a tab and check "Share tab audio"');
        }
        try {
          v.contentHint = "motion";
        } catch (e) {
          /* not supported */
        }
        const old = this.capture;
        v.onended = () => this.capture === capture && this.stopScreen();
        this.capture = capture;
        this.applyEnabled(capture);
        this.setState({screen: capture});
        stopTracks(old);
        if (this.state.publishing) this.restartStudio();
        else if (this.state.joined) this.publishScreen();
      })
      .catch((err) => log.info("[studio-client] getDisplayMedia cancelled:", err && err.name));
  };

  publishScreen = () => {
    const capture = this.capture;
    if (!capture) return;
    const v = capture.getVideoTracks()[0];
    const a = capture.getAudioTracks()[0];
    this.publish(new MediaStream([v]), a ? new MediaStream([a]) : null, capture);
  };

  // Stops sharing. In the studio this restarts the session: a fresh publisher
  // is simpler and more reliable than renegotiating tracks on the old one.
  stopScreen = () => {
    stopTracks(this.capture);
    this.capture = null;
    this.setState({screen: null});
    if (this.state.publishing) this.restartStudio();
  };

  restartStudio = () => {
    const event = this.state.event;
    this.leave();
    if (event) setTimeout(() => this.state.entered && !this.janus && this.joinStudio(event), 500);
  };

  publish = (video, audio, preview) => {
    if (!this.publisher) return;
    this.sent = {video, audio};
    // Keep mute / camera off across reconnects and screen restarts.
    this.setTracks("audio", this.state.micOn);
    this.setTracks("video", this.state.camOn);
    this.publisher
      .publish(video, audio)
      .then(() => this.setState({publishing: true, localStream: preview || video}, this.syncForward))
      .catch((err) => {
        log.error("[studio-client] publish failed:", err);
        this.setState({error: "Failed to start publishing"});
      });
  };

  // Forward while we publish and are on air; re-forwards when the event's
  // str/mountpoint changes.
  syncForward = () => {
    const {event, publishing, onAir, slot} = this.state;
    const live = !!(event && publishing && onAir && this.publisher && this.myId);
    this.announceOnAir(live);
    if (!live) return this.forwarder.set(null);
    this.forwarder.set({plugin: this.publisher, room: String(event.studio.room), feedId: this.myId, slot, event});
  };

  // Tells the viewers whether our slot is on air, so they hide its tile when it
  // is not (galaxy/studio/<id>/onair-<slot>). Sent only on a change.
  announceOnAir = (on) => {
    const id = this.state.event?.id || this.state.eventId;
    const key = id + "|" + on;
    if (!id || key === this.announced) return;
    this.announced = key;
    publishOnAir(id, this.state.slot, on);
  };

  // ---- Mic / camera / on air ---------------------------------------------------
  // Mic and camera only disable the tracks (silence / black frames): no
  // renegotiation, the feed and its forward stay as they are.

  setTracks = (kind, on) => {
    const streams = new Set([this.sent && this.sent[kind], this.state.media, this.capture].filter(Boolean));
    streams.forEach((s) => (kind === "audio" ? s.getAudioTracks() : s.getVideoTracks()).forEach((t) => (t.enabled = on)));
  };

  applyEnabled = (stream) => {
    stream.getAudioTracks().forEach((t) => (t.enabled = this.state.micOn));
    stream.getVideoTracks().forEach((t) => (t.enabled = this.state.camOn));
  };

  toggleMic = () => {
    const micOn = !this.state.micOn;
    this.setTracks("audio", micOn);
    this.setState({micOn});
  };

  toggleCam = () => {
    const camOn = !this.state.camOn;
    this.setTracks("video", camOn);
    this.setState({camOn});
  };

  // Off air: no rtp_forward of our feed. We stay in the studio room, so the
  // hosts still see and hear each other, but nothing goes to the broadcast.
  toggleOnAir = () => this.setState({onAir: !this.state.onAir}, this.syncForward);

  // Other publishers of the studio room: the other hosts and the screen.
  onPublishers = (publishers) => {
    const feeds = {...this.state.feeds};
    const subscription = [];
    publishers.forEach((p) => {
      if (this.subscribed.has(p.id)) return;
      let display = {};
      try {
        display = JSON.parse(p.display);
      } catch (e) {
        display = {display: p.display};
      }
      this.subscribed.add(p.id);
      feeds[p.id] = {display, stream: null};
      (p.streams || []).forEach((s) => {
        if (!s.disabled && (s.type === "video" || s.type === "audio")) subscription.push({feed: p.id, mid: s.mid});
      });
    });
    this.setState({feeds});
    if (subscription.length === 0 || !this.janus) return;

    if (!this.subscriber) {
      const subscriber = new SubscriberPlugin();
      subscriber.onTrack = this.onTrack;
      subscriber.onUpdate = () => {};
      subscriber.iceFailed = () => this.setState({error: "Connection problem (ICE)"});
      this.subscriber = subscriber;
      this.janus
        .attach(subscriber)
        .then(() => subscriber.join(subscription, String(this.state.event.studio.room)))
        .catch((err) => log.error("[studio-client] subscribe failed:", err));
    } else {
      this.subscriber.sub(subscription).catch((err) => log.error("[studio-client] sub failed:", err));
    }
  };

  onTrack = (track, stream, on) => {
    if (!on) return;
    const id = Number(stream.id) || stream.id;
    this.setState((state) => {
      const feed = state.feeds[id];
      if (!feed) return null;
      return {feeds: {...state.feeds, [id]: {...feed, stream}}};
    });
  };

  onLeaving = (ids) => {
    const feeds = {...this.state.feeds};
    ids.forEach((id) => {
      delete feeds[id];
      this.subscribed.delete(id);
    });
    this.setState({feeds});
    if (this.subscriber) {
      const p = this.subscriber.unsub(ids.map((feed) => ({feed})));
      if (p && typeof p.catch === "function") p.catch(() => {});
    }
  };

  // ---- Layout (slot=screen) -------------------------------------------------

  setLayout = (layout) => {
    const {event} = this.state;
    if (event) publishLayout(event.id, layout);
  };

  onKey = (e) => {
    if (this.state.slot !== "screen" || e.target.tagName === "INPUT") return;
    const layout = LAYOUTS[Number(e.key) - 1];
    if (layout) this.setLayout(layout);
  };

  // ---- Render -----------------------------------------------------------------

  renderTile = (key, stream, label, muted, mirror) => (
    <div className="studio-client__tile" key={key}>
      <Video stream={stream} muted={muted} mirror={mirror} />
      <Label className="studio-client__label" size="small">
        {label}
      </Label>
    </div>
  );

  // Broadcast: statuses (plain text, not clickable) on the left, actions on the right.
  renderTopBar() {
    const {event, slot, entered, joined, publishing, onAir} = this.state;
    const isHost = this.isHost();
    const status = (color, text) => <span className={`studio-status studio-status--${color}`}>{text}</span>;
    return (
      <Segment className="studio-client__bar" basic>
        <div className="studio-client__statuses">
          <b>{event ? event.name : "Event not found"}</b>
          {status(event?.active ? "red" : "grey", event?.active ? "Event live" : "Event not active")}
          {status("plain", "Slot: " + slot)}
          {status(!entered ? "grey" : joined ? "green" : "yellow", !entered ? "Not in studio" : joined ? "In studio" : "Connecting...")}
          {publishing && status(onAir ? "red" : "grey", onAir ? "ON AIR" : "OFF AIR")}
        </div>
        <div className="studio-client__actions">
          {slot === "screen" && event && (
            <Button.Group size="small">
              {LAYOUTS.map((l) => (
                <Button key={l} active={event.layout === l} color={event.layout === l ? "blue" : undefined} onClick={() => this.setLayout(l)}>
                  {LAYOUT_LABELS[l]}
                </Button>
              ))}
            </Button.Group>
          )}
          {slot === "screen" && !this.state.screen && (
            <Button size="small" primary icon="desktop" content="Share screen" onClick={this.startScreen} />
          )}
          {slot === "screen" && this.state.screen && (
            <Button size="small" basic inverted icon="desktop" content="Change screen" onClick={this.startScreen} />
          )}
          {slot === "screen" && this.state.screen && (
            <Button size="small" basic inverted icon="stop" content="Stop screen" onClick={this.stopScreen} />
          )}
          {!entered && <Button size="small" basic inverted icon="exchange" content="Change event / slot" as="a" href={pickerUrl()} />}
          {!entered && (
            <Button color="green" icon="sign-in" content="Join studio" disabled={!event || (isHost && !this.state.media)} onClick={this.enterStudio} />
          )}
          {publishing && (
            <Button
              className="studio-client__air-btn"
              color={onAir ? "grey" : "red"}
              icon={onAir ? "stop circle" : "circle"}
              content={onAir ? "Go off air" : "Go on air"}
              onClick={this.toggleOnAir}
              title={onAir ? "Stop sending to the broadcast (stay in the studio)" : "Start sending to the broadcast"}
            />
          )}
        </div>
      </Segment>
    );
  }

  // Local: devices, mic level, mute, camera, quad, leave.
  renderBottomBar() {
    const {devices, audioId, videoId, media, micOn, camOn, showQuad, entered} = this.state;
    const isHost = this.isHost();
    const options = (list, kind) =>
      list.map((d, i) => ({key: d.deviceId, value: d.deviceId, text: d.label || `${kind} ${i + 1}`}));
    const {screen} = this.state;
    const meterStream = isHost ? media : screen;
    const canMute = isHost ? !!media : !!(screen && screen.getAudioTracks().length);
    return (
      <Segment className="studio-client__bar studio-client__bar--bottom" basic>
        {isHost && (
          <Dropdown
            className="studio-client__device"
            selection
            upward
            compact
            placeholder="Camera"
            options={options(devices.video, "Camera")}
            value={videoId || ""}
            onChange={(e, {value}) => this.changeDevice("video", value)}
          />
        )}
        {isHost && (
          <Dropdown
            className="studio-client__device"
            selection
            upward
            compact
            placeholder="Microphone"
            options={options(devices.audio, "Microphone")}
            value={audioId || ""}
            onChange={(e, {value}) => this.changeDevice("audio", value)}
          />
        )}
        <MicMeter stream={meterStream} />
        <Button.Group size="small">
          <Button
            icon={micOn ? "microphone" : "microphone slash"}
            color={micOn ? undefined : "red"}
            content={micOn ? "Mute" : "Unmute"}
            onClick={this.toggleMic}
            disabled={!canMute}
          />
          {isHost && (
            <Button
              icon={camOn ? "video camera" : "eye slash"}
              color={camOn ? undefined : "red"}
              content={camOn ? "Camera off" : "Camera on"}
              onClick={this.toggleCam}
              disabled={!media}
            />
          )}
        </Button.Group>
        <Button size="small" toggle active={showQuad} onClick={this.toggleQuad}>
          Rooms quad
        </Button>
        {entered && <Button size="small" basic inverted icon="sign-out" content="Leave studio" onClick={this.leaveStudio} />}
      </Segment>
    );
  }

  render() {
    const {user, loginChecked, event, slot, entered, media, feeds, guestStream, quadStream, showQuad, error} =
      this.state;

    if (!loginChecked) return null;
    if (user && this.state.picker) return this.renderPicker();
    if (!user) {
      return (
        <Container textAlign="center" className="studio-client__login">
          <Message size="large">
            <Message.Header>Studio</Message.Header>
            <Button primary size="large" onClick={() => kc.login({redirectUri: window.location.href})}>
              Login
            </Button>
          </Message>
        </Container>
      );
    }

    const isHost = this.isHost();
    const me = isHost ? media : this.state.screen;
    const tiles = [];
    if (me) tiles.push(this.renderTile("me", me, isHost ? `Me (${slot})` : "My screen", true, isHost));
    if (!isHost && !me) {
      tiles.push(
        <div className="studio-client__tile studio-client__tile--empty" key="me">
          <Button primary size="huge" icon="desktop" content="Share screen" onClick={this.startScreen} />
          <div className="studio-client__tile-note">Choose a screen or a browser tab (with "Share tab audio" for sound)</div>
        </div>
      );
    }
    if (entered) {
      Object.entries(feeds).forEach(([id, f]) => tiles.push(this.renderTile(id, f.stream, f.display?.display || id, false)));
      if (event?.guest) tiles.push(this.renderTile("guest", guestStream, `Guest: ${event.guest.display}`, false));
    }

    return (
      <div className="studio-client">
        {/* Studio column: the bars belong to the hosts' window only. */}
        <div className="studio-client__studio">
          {this.renderTopBar()}
          {error && <Message negative>{error}</Message>}
          {!entered && (
            <Message info className="studio-client__hint">
              {isHost
                ? "Check your camera and microphone below, then press Join studio. You join OFF AIR: press Go on air when ready."
                : "Choose the screen to share, check the preview, then press Join studio. You join OFF AIR: press Go on air when ready."}
            </Message>
          )}
          <div className={`studio-client__grid studio-client__grid--${tiles.length}`}>{tiles}</div>
          {this.renderBottomBar()}
        </div>
        {/* Quad of the rooms: full height, no bars. */}
        {showQuad && (
            <div className="studio-client__quad">
              <Video stream={quadStream} muted />
              <Label className="studio-client__label" size="small">
                {quadStream ? "Rooms quad" : "Rooms quad: no stream"}
              </Label>
            </div>
          )}
      </div>
    );
  }
}

export default StudioClient;
