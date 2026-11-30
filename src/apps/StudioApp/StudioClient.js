// Studio client for the hosts (entry "studio"):
//   ?event=<eventId>&slot=host1|host2|screen
//
// host1/host2 publish camera + mic, screen publishes a shared screen/tab with
// sound (the "third host", e.g. a prepared clip). All of them are in the studio
// VideoRoom and see/hear each other directly; the guest comes through the
// "guest" mountpoint. The "quad" mountpoint of the event (the rooms) is shown
// next to the studio, so the hosts see who raised a question. The backend forwards each publisher to the mountpoint of
// its slot (the slot is in the join display).
//
// slot=screen also controls the layout seen by the viewers (buttons + keys 1/2/3).

import React, {Component} from "react";
import {Button, Container, Label, Message, Segment} from "semantic-ui-react";
import log from "loglevel";
import {getUser, kc} from "../../components/UserManager";
import mqtt from "../../shared/mqtt";
import {JanusMqtt} from "../../lib/janus-mqtt";
import {PublisherPlugin} from "../../lib/publisher-plugin";
import {SubscriberPlugin} from "../../lib/subscriber-plugin";
import {LAYOUTS, publishLayout, queryParam, StudioStore} from "./studio";
import {StudioForwarder} from "./forward";
import StudioStream from "./StudioStream";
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
const LAYOUT_LABELS = {hosts: "1 · Hosts", screen_hosts: "2 · Screen + hosts", screen: "3 · Screen only"};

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
    return <video ref={this.ref} autoPlay playsInline />;
  }
}

class StudioClient extends Component {
  state = {
    user: null,
    loginChecked: false,
    eventId: queryParam("event"),
    slot: queryParam("slot"),
    event: null,
    joined: false,
    publishing: false,
    localStream: null,
    feeds: {}, // feedId -> {display, stream}
    guestStream: null,
    quadStream: null,
    showQuad: loadShowQuad(),
    micOn: true,
    camOn: true,
    onAir: true, // false: still in the studio room (hosts talk), but not forwarded to the broadcast
    error: null,
  };

  janus = null;
  publisher = null;
  myId = null;
  // TEMPORARY: forwards our own feed to the str mountpoint of our slot (forward.js).
  forwarder = new StudioForwarder();
  subscriber = null;
  subscribed = new Set(); // feed ids
  capture = null;

  componentDidMount() {
    getUser((user) => this.setState({user, loginChecked: true}, () => user && this.init()));
    window.addEventListener("keydown", this.onKey);
    window.addEventListener("beforeunload", this.leave);
  }

  componentWillUnmount() {
    window.removeEventListener("keydown", this.onKey);
    window.removeEventListener("beforeunload", this.leave);
    this.leave();
    if (this.store) this.store.stop();
    if (this.strStream) this.strStream.stop();
  }

  init = () => {
    const {user, eventId, slot} = this.state;
    if (!eventId || !HOST_SLOTS.includes(slot)) {
      this.setState({error: "Missing parameters: ?event=<id>&slot=host1|host2|screen"});
      return;
    }
    mqtt.init(user, (reconnected, error) => {
      if (error) {
        this.setState({error: "No connection to MQTT"});
        return;
      }
      if (reconnected) return;
      mqtt.watch(() => {});
      this.store = new StudioStore(this.onEvents);
      this.store.start();
    });
  };

  onEvents = (events) => {
    const event = events[this.state.eventId] || null;
    const prev = this.state.event;
    this.setState({event}, this.syncForward);
    if (!event) return;
    if (!this.janus) this.joinStudio(event);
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

  // ---- Studio VideoRoom ------------------------------------------------------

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
        setTimeout(() => this.state.event && this.joinStudio(this.state.event), 5000);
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
        if (slot !== "screen") this.publishCamera();
      })
      .catch((err) => {
        log.error("[studio-client] join failed:", err);
        this.setState({error: "Failed to join the studio"});
      });
  };

  leave = () => {
    this.forwarder.set(null);
    this.myId = null;
    this.stopCapture();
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
    navigator.mediaDevices
      .getUserMedia({audio: true, video: {width: 1280, height: 720}})
      .then((stream) => this.publish(stream, stream))
      .catch((err) => {
        log.error("[studio-client] getUserMedia failed:", err);
        this.setState({error: "No access to the camera or microphone"});
      });
  };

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
        v.onended = () => this.stopScreen();
        this.capture = capture;
        this.publish(new MediaStream([v]), a ? new MediaStream([a]) : null, capture);
      })
      .catch((err) => log.info("[studio-client] getDisplayMedia cancelled:", err && err.name));
  };

  // Screen publishing restarts the whole studio session: a fresh publisher is
  // simpler and more reliable than renegotiating tracks on the old one.
  stopScreen = () => {
    const event = this.state.event;
    this.leave();
    if (event) setTimeout(() => this.joinStudio(event), 500);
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

  // Forward while we publish; re-forwards when the event's str/mountpoint changes.
  syncForward = () => {
    const {event, publishing, slot} = this.state;
    if (!event || !publishing || !this.state.onAir || !this.publisher || !this.myId) return this.forwarder.set(null);
    this.forwarder.set({plugin: this.publisher, room: String(event.studio.room), feedId: this.myId, slot, event});
  };

  // ---- Mic / camera / on air ---------------------------------------------------
  // Mic and camera only disable the tracks (silence / black frames): no
  // renegotiation, the feed and its forward stay as they are.

  setTracks = (kind, on) => {
    const s = this.sent && this.sent[kind];
    (s ? (kind === "audio" ? s.getAudioTracks() : s.getVideoTracks()) : []).forEach((t) => (t.enabled = on));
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

  // Off air: stops the rtp_forward of our feed. We stay in the studio room, so
  // the hosts still see and hear each other, but nothing goes to the broadcast.
  toggleOnAir = () => this.setState({onAir: !this.state.onAir}, this.syncForward);

  stopCapture = () => {
    this.sent = null;
    const tracks = [
      ...(this.capture ? this.capture.getTracks() : []),
      ...(this.state.localStream ? this.state.localStream.getTracks() : []),
    ];
    tracks.forEach((t) => {
      t.onended = null;
      try {
        t.stop();
      } catch (e) {
        /* already stopped */
      }
    });
    this.capture = null;
  };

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

  renderTile = (key, stream, label, muted) => (
    <div className="studio-client__tile" key={key}>
      <Video stream={stream} muted={muted} />
      <Label className="studio-client__label" size="small">
        {label}
      </Label>
    </div>
  );

  render() {
    const {user, loginChecked, event, slot, joined, publishing, localStream, feeds, guestStream, quadStream, showQuad, error} =
      this.state;
    const {micOn, camOn, onAir} = this.state;

    if (!loginChecked) return null;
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

    const tiles = [];
    if (localStream) tiles.push(this.renderTile("me", localStream, `Me (${slot})`, true));
    Object.entries(feeds).forEach(([id, f]) => tiles.push(this.renderTile(id, f.stream, f.display?.display || id, false)));
    if (event?.guest) tiles.push(this.renderTile("guest", guestStream, `Guest: ${event.guest.display}`, false));

    return (
      <div className="studio-client">
        <Segment className="studio-client__bar" basic>
          <b>{event ? event.name : "Event not found"}</b>
          <Label color={event?.active ? "red" : "grey"}>{event?.active ? "EVENT LIVE" : "event not active"}</Label>
          <Label>{slot}</Label>
          <Label color={joined ? "green" : "grey"}>{joined ? "in studio" : "not connected"}</Label>
          {publishing && (
            <Button.Group size="small">
              <Button icon={micOn ? "microphone" : "microphone slash"} color={micOn ? undefined : "red"} content={micOn ? "Mute" : "Unmute"} onClick={this.toggleMic} disabled={!this.sent?.audio} />
              {slot !== "screen" && (
                <Button icon={camOn ? "video camera" : "eye slash"} color={camOn ? undefined : "red"} content={camOn ? "Camera off" : "Camera on"} onClick={this.toggleCam} />
              )}
            </Button.Group>
          )}
          {publishing && (
            <Button size="small" color={onAir ? "red" : "grey"} onClick={this.toggleOnAir} title={onAir ? "Stop sending to the broadcast (stay in the studio)" : "Send to the broadcast again"}>
              {onAir ? "ON AIR · go off air" : "OFF AIR · go on air"}
            </Button>
          )}
          <Button size="small" toggle active={showQuad} onClick={this.toggleQuad}>
            Rooms quad
          </Button>
          {slot === "screen" && joined && !publishing && (
            <Button size="small" primary onClick={this.startScreen}>
              Share screen
            </Button>
          )}
          {slot === "screen" && publishing && (
            <Button size="small" negative onClick={this.stopScreen}>
              Stop screen
            </Button>
          )}
          {slot === "screen" && event && (
            <Button.Group size="small">
              {LAYOUTS.map((l) => (
                <Button key={l} active={event.layout === l} color={event.layout === l ? "blue" : undefined} onClick={() => this.setLayout(l)}>
                  {LAYOUT_LABELS[l]}
                </Button>
              ))}
            </Button.Group>
          )}
        </Segment>
        {error && <Message negative>{error}</Message>}
        <div className="studio-client__main">
          <div className={`studio-client__grid studio-client__grid--${tiles.length}`}>{tiles}</div>
          {showQuad && (
            <div className="studio-client__quad">
              <Video stream={quadStream} muted />
              <Label className="studio-client__label" size="small">
                {quadStream ? "Rooms quad" : "Rooms quad: no stream"}
              </Label>
            </div>
          )}
        </div>
      </div>
    );
  }
}

export default StudioClient;
