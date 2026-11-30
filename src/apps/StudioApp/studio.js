// Shared protocol of the Studio mode (see README.md in this folder).
//
// Retained MQTT topics, one set per event:
//   galaxy/studio/<eventId>          event definition (written by the admin only)
//   galaxy/studio/<eventId>/layout   {layout, ts}     (admin + StudioClient slot=screen)
//   galaxy/studio/<eventId>/guest    {id, display, room, janus, rfid, ts} | empty (admin)
//   galaxy/studio/<eventId>/forward  {id, state, error, ts} | empty: rtp_forward
//                                    status of the guest (guest's VirtualApp; the
//                                    admin clears it when the guest changes)
// Layout and guest live in their own topics so two writers never overwrite each
// other's fields of one big document.
// An empty retained payload clears a topic (= event deleted / no guest).

import log from "loglevel";
import mqtt from "../../shared/mqtt";

export const STUDIO_NS = "galaxy/studio";
export const STUDIO_SUB = `${STUDIO_NS}/#`;
export const eventTopic = (id) => `${STUDIO_NS}/${id}`;
export const layoutTopic = (id) => `${STUDIO_NS}/${id}/layout`;
export const guestTopic = (id) => `${STUDIO_NS}/${id}/guest`;
export const forwardTopic = (id) => `${STUDIO_NS}/${id}/forward`;
// One topic per slot (written by that slot's StudioClient), so the hosts never
// overwrite each other: {on: true|false, ts}. No message = off air.
export const ON_AIR_SLOTS = ["host1", "host2", "screen"];
export const onAirTopic = (id, slot) => `${STUDIO_NS}/${id}/onair-${slot}`;

export const SLOTS = ["host1", "host2", "screen", "guest"];
export const LAYOUTS = ["hosts", "screen_hosts", "screen"];
export const DEFAULT_LAYOUT = "hosts";

// Defaults for a new event in the admin form. Every value can be changed per event.
// TODO: replace with the real studio gxy/str names and mountpoint ids.
// room: string, the studio gxy runs VideoRoom with string_ids.
// str_host: IP/host of the str that the VideoRooms rtp_forward to (see forward.js).
export const STUDIO_DEFAULTS = {
  studio: {janus: "gxy1", room: "9999", str: "str10", str_host: "51.178.2.193"},
  mountpoints: {host1: 9001, host2: 9002, screen: 9003, guest: 9004, quad: 9005},
};

// TEMPORARY client-side rtp_forward (forward.js): admin_key of the VideoRoom
// plugin (general.admin_key, required with lock_rtp_forward = true). It ends up
// in the browser bundle, so set it via REACT_APP_STUDIO_ADMIN_KEY in .env rather
// than committing the real key here.
export const STUDIO_ADMIN_KEY = process.env.REACT_APP_STUDIO_ADMIN_KEY || "";

// Room secret for rtp_forward: required when the VideoRoom room has a "secret"
// (gxy rooms do). REACT_APP_STUDIO_ROOM_SECRET, falls back to REACT_APP_SECRET.
export const STUDIO_ROOM_SECRET = process.env.REACT_APP_STUDIO_ROOM_SECRET || process.env.REACT_APP_SECRET || "";

// str host of an event; events saved before str_host existed use the default.
export const strHost = (event) => event?.studio?.str_host || STUDIO_DEFAULTS.studio.str_host;

export const newEventId = () => Date.now().toString(36);

// RTP ports of a mountpoint on the studio str, derived from its id (same scheme
// as infra/janus.plugin.streaming.studio.jcfg): 90NN -> 190NN0 base,
//   audio = base, video = base + 2, video RTCP (rtp_forward rtcp_port) = base + 3.
// Temporary convention for testing; later the ports should come from str itself.
export const PORT_BASE = 19000;
export const MOUNTPOINT_BASE = 9000;
export const mountpointPorts = (id) => {
  const n = Number(id) - MOUNTPOINT_BASE;
  if (!Number.isInteger(n) || n < 1 || n > 99) return null;
  const base = PORT_BASE + n * 10;
  return {audio: base, video: base + 2, rtcp: base + 3};
};
export const eventPorts = (mountpoints = {}) => {
  const out = {};
  Object.keys(mountpoints).forEach((slot) => (out[slot] = mountpointPorts(mountpoints[slot])));
  return out;
};

// `ports` is derived from `mountpoints` on every publish, so the backend can read
// the rtp_forward ports right from galaxy/studio/<eventId>.
export const publishEvent = (event) =>
  publishRetained(eventTopic(event.id), {...event, ports: eventPorts(event.mountpoints), ts: Date.now()});
export const deleteEvent = (id) => {
  clearRetained(layoutTopic(id));
  clearRetained(guestTopic(id));
  clearRetained(forwardTopic(id));
  ON_AIR_SLOTS.forEach((slot) => clearRetained(onAirTopic(id, slot)));
  clearRetained(eventTopic(id));
};
export const publishLayout = (id, layout) => publishRetained(layoutTopic(id), {layout, ts: Date.now()});
// The forward status of the previous guest is cleared first, so the admin never
// shows a stale "forwarding" for a new guest.
export const publishGuest = (id, guest) => {
  clearRetained(forwardTopic(id));
  if (guest) publishRetained(guestTopic(id), {...guest, ts: Date.now()});
  else clearRetained(guestTopic(id));
};
// status: {id (user id), state: starting|forwarding|retrying|failed|stopped, error}
export const publishForwardStatus = (id, status) => publishRetained(forwardTopic(id), {...status, ts: Date.now()});
export const publishOnAir = (id, slot, on) => publishRetained(onAirTopic(id, slot), {on: !!on, ts: Date.now()});

function publishRetained(topic, payload) {
  mqtt.send(JSON.stringify(payload), true, topic);
}

// mqtt.send() parses the message as JSON, so an empty payload goes directly.
function clearRetained(topic) {
  if (!mqtt.mq) return;
  mqtt.mq.publish(topic, "", {qos: 1, retain: true}, (err) => err && log.error("[studio] clear failed:", err));
}

// Collects all studio events from MQTT. `onChange(events)` gets the full map
// {id: {...definition, layout, guest}} on every change.
// Requires the "studio" route in shared/mqtt.js watch() (MqttStudioEvent).
export class StudioStore {
  constructor(onChange) {
    this.onChange = onChange;
    this.defs = {};
    this.layouts = {};
    this.guests = {};
    this.forwards = {};
    this.onAir = {}; // id -> {slot: true}
  }

  start() {
    mqtt.mq.on("MqttStudioEvent", this.onMessage);
    // nl = false: the admin (and StudioClient slot=screen) must also see its own
    // writes, e.g. a cleared guest; with No Local the state would go stale.
    mqtt.sub(STUDIO_SUB, 1, false);
  }

  stop() {
    if (mqtt.mq) mqtt.mq.removeListener("MqttStudioEvent", this.onMessage);
    mqtt.exit(STUDIO_SUB);
  }

  onMessage = ({id, target, data}) => {
    if (!id) return;
    let msg = null;
    if (data && data.length > 0) {
      try {
        msg = JSON.parse(data.toString());
      } catch (e) {
        log.error("[studio] bad payload:", id, target, e);
        return;
      }
    }
    if (!target) {
      if (msg) this.defs[id] = msg;
      else delete this.defs[id];
    } else if (target === "layout") {
      if (msg) this.layouts[id] = msg.layout;
      else delete this.layouts[id];
    } else if (target === "guest") {
      if (msg) this.guests[id] = msg;
      else delete this.guests[id];
    } else if (target === "forward") {
      if (msg) this.forwards[id] = msg;
      else delete this.forwards[id];
    } else if (target && target.startsWith("onair-")) {
      const slot = target.slice("onair-".length);
      if (!ON_AIR_SLOTS.includes(slot)) return;
      this.onAir[id] = {...this.onAir[id], [slot]: !!(msg && msg.on)};
    } else {
      return;
    }
    if (typeof this.onChange === "function") this.onChange(this.events());
  };

  events() {
    const out = {};
    Object.keys(this.defs).forEach((id) => {
      out[id] = {
        ...this.defs[id],
        layout: LAYOUTS.includes(this.layouts[id]) ? this.layouts[id] : DEFAULT_LAYOUT,
        guest: this.guests[id] || null,
        forward: this.forwards[id] || null,
        onAir: {...this.onAir[id]},
      };
    });
    return out;
  }
}

// Active event that includes |room|. If a misconfiguration puts a room into two
// active events, the most recently changed one wins.
export const findEventForRoom = (events, room) => {
  if (room === "" || room === null || room === undefined) return null;
  const list = Object.values(events || {}).filter(
    (e) => e.active && Array.isArray(e.rooms) && e.rooms.map(Number).includes(Number(room))
  );
  if (list.length === 0) return null;
  return list.sort((a, b) => (b.ts || 0) - (a.ts || 0))[0];
};

// Rooms already used by other active-or-not events (one room — one event).
export const busyRooms = (events, exceptId) => {
  const busy = {};
  Object.values(events || {}).forEach((e) => {
    if (e.id === exceptId) return;
    (e.rooms || []).forEach((r) => (busy[Number(r)] = e));
  });
  return busy;
};

export const queryParam = (name) => new URLSearchParams(window.location.search).get(name);
