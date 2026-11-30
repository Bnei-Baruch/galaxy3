// "On air" tab of the studio admin, based on WebinarApp/admin/RoomUsers.js:
//   left   - people in the rooms of the selected event (filters), click = preview;
//   center - preview of the selected person (subscriber only, with audio);
//   right  - air queue (on air / off air) and raised hands;
//   bottom - chat with the selected person / their room.
// On air = the event guest (galaxy/studio/<id>/guest), one at a time.
// Remote control of the client (mute, reload, kick...) is for root only and is
// hidden behind a toggle.
import React, {Component} from "react";
import {Button, Dropdown, Grid, Icon, Input, Label, List, Message, Popup, Segment, Select, Table} from "semantic-ui-react";
import platform from "platform";
import log from "loglevel";
import api from "../../../shared/Api";
import mqtt from "../../../shared/mqtt";
import {JanusMqtt} from "../../../lib/janus-mqtt";
import ChatBox from "../../AdminApp/components/ChatBox";
import {LAYOUTS, publishLayout, StudioStore} from "../studio";
import {putOnAir, roomUsers, sendRoomCommand, takeOffAir, userName} from "./onair";
import UserPreview from "./UserPreview";
import "./StudioOnAir.scss";

const POLL_MS = 5000;
const LAYOUT_LABELS = {hosts: "Hosts", screen_hosts: "Screen + hosts", screen: "Screen only"};
const TRI = [
  {key: "any", text: "All", value: ""},
  {key: "on", text: "Yes", value: "on"},
  {key: "off", text: "No", value: "off"},
];

// rtp_forward status of the guest, reported by the guest's VirtualApp
// (galaxy/studio/<eventId>/forward). Shown only when it is about the current guest.
const FORWARD_STATES = {
  starting: {color: "yellow", icon: "hourglass half", text: "forward starting"},
  retrying: {color: "orange", icon: "redo", text: "forward retrying"},
  forwarding: {color: "green", icon: "check", text: "forwarding"},
  failed: {color: "red", icon: "warning sign", text: "forward failed"},
  stopped: {color: "grey", icon: "stop", text: "forward stopped"},
};

export const ForwardStatus = ({event}) => {
  const guest = event && event.guest;
  if (!guest) return null;
  const f = event.forward;
  if (!f || f.id !== guest.id) {
    return (
      <Label basic title="The guest client has not answered yet: old client code, no connection, or not in a room of the event">
        <Icon name="hourglass outline" /> waiting for the guest client
      </Label>
    );
  }
  const st = FORWARD_STATES[f.state] || {color: "grey", icon: "question", text: f.state};
  const time = f.ts ? new Date(f.ts).toLocaleTimeString() : "";
  return (
    <Label color={st.color} title={[f.error, time].filter(Boolean).join(" · ")}>
      <Icon name={st.icon} /> {st.text}
      {f.error && f.state !== "forwarding" ? <Label.Detail>{f.error}</Label.Detail> : null}
    </Label>
  );
};

const queueKey = (eventId) => `studio-air-queue-${eventId}`;
const loadQueue = (eventId) => {
  try {
    return JSON.parse(localStorage.getItem(queueKey(eventId)) || "[]");
  } catch (e) {
    return [];
  }
};
const saveQueue = (eventId, queue) => {
  try {
    localStorage.setItem(queueKey(eventId), JSON.stringify(queue));
  } catch (e) {
    /* storage unavailable */
  }
};

class StudioOnAir extends Component {
  state = {
    events: {},
    eventId: null,
    activeRooms: [],
    filters: {display: "", room: "", camera: "", question: ""},
    feed_user: null, // selected person (preview, chat, remote control)
    feed_info: null,
    feed_rtcp: {},
    air_queue: [], // user ids, kept per event in localStorage
    showControl: false,
    gateways: {},
  };

  componentDidMount() {
    this.store = new StudioStore(this.onEvents);
    this.store.start();
    this.fetchActiveRooms();
    this.timer = setInterval(this.fetchActiveRooms, POLL_MS);
  }

  componentWillUnmount() {
    this.unmounted = true;
    clearInterval(this.timer);
    if (this.store) this.store.stop();
    this.selectUser(null);
    Object.values(this.state.gateways).forEach((g) => g && g.destroy());
  }

  isRoot = () => this.props.user?.role === "root";

  // ---- Data -------------------------------------------------------------------

  onEvents = (events) => {
    let {eventId} = this.state;
    if (!eventId || !events[eventId]) {
      const list = Object.values(events);
      const active = list.find((e) => e.active);
      eventId = (active || list[0] || {}).id || null;
      if (eventId !== this.state.eventId) this.setState({air_queue: eventId ? loadQueue(eventId) : []});
    }
    this.setState({events, eventId});
  };

  selectEvent = (eventId) => {
    this.selectUser(null);
    this.setState({eventId, air_queue: loadQueue(eventId), filters: {display: "", room: "", camera: "", question: ""}});
  };

  fetchActiveRooms = () => {
    api
      .fetchActiveRooms()
      .then((activeRooms) => {
        if (this.unmounted) return;
        this.setState({activeRooms: activeRooms || []}, () => {
          // Keep the selected person fresh (question/camera flags, new feed after reconnect).
          const sel = this.state.feed_user;
          const fresh = sel && roomUsers(this.state.activeRooms).find((u) => u.id === sel.id && Number(u.room) === Number(sel.room));
          if (fresh) this.setState({feed_user: {...sel, ...fresh}});
        });
      })
      .catch((err) => log.error("[studio-onair] fetch active rooms failed:", err));
  };

  event = () => this.state.events[this.state.eventId] || null;

  eventRooms = () => {
    const ids = new Set((this.event()?.rooms || []).map(Number));
    return this.state.activeRooms.filter((r) => ids.has(Number(r.room)));
  };

  users = () => roomUsers(this.eventRooms());

  findUser = (id) => this.users().find((u) => u.id === id) || null;

  filteredUsers = () => {
    const {display, room, camera, question} = this.state.filters;
    const name = display.trim().toLowerCase();
    const tri = (v, f) => f === "" || (f === "on" ? !!v : !v);
    return this.users()
      .filter((u) => !name || userName(u).toLowerCase().includes(name))
      .filter((u) => room === "" || Number(u.room) === Number(room))
      .filter((u) => tri(u.camera, camera) && tri(u.question, question))
      .sort((a, b) => String(a.room_name).localeCompare(String(b.room_name)) || userName(a).localeCompare(userName(b)));
  };

  setFilter = (name, value) => this.setState((s) => ({filters: {...s.filters, [name]: value}}));

  // ---- Selection / preview ------------------------------------------------------

  selectUser = (u) => {
    const {feed_user} = this.state;
    if (feed_user) {
      mqtt.exit("galaxy/users/" + feed_user.id);
      if (!u || Number(u.room) !== Number(feed_user.room)) {
        mqtt.exit("galaxy/room/" + feed_user.room);
        mqtt.exit("galaxy/room/" + feed_user.room + "/chat");
      }
    }
    if (!u) {
      if (this.state.feed_user && !this.unmounted) this.setState({feed_user: null, feed_info: null, feed_rtcp: {}});
      return;
    }
    mqtt.join("galaxy/users/" + u.id);
    if (!feed_user || Number(u.room) !== Number(feed_user.room)) {
      mqtt.join("galaxy/room/" + u.room);
      mqtt.join("galaxy/room/" + u.room + "/chat", true);
    }
    const feed_info = u.system ? platform.parse(u.system) : null;
    this.setState({feed_user: u, feed_info, feed_rtcp: {}});
  };

  // One preview connection at a time (as in the webinar admin).
  ensureGateway = (server) => {
    const {gateways} = this.state;
    Object.keys(gateways).forEach((srv) => {
      if (srv !== server && gateways[srv]) {
        try {
          gateways[srv].destroy();
        } catch (e) {
          log.debug("[studio-onair] destroy failed:", e && e.message);
        }
        delete gateways[srv];
      }
    });
    if (gateways[server]?.isConnected) return Promise.resolve(gateways[server]);
    const janus = new JanusMqtt(this.props.user, server, server);
    gateways[server] = janus;
    janus.onStatus = (srv, status) => {
      if (status !== "online") {
        log.error("[studio-onair] " + srv + " janus:", status);
        delete gateways[srv];
        this.setState({gateways});
      }
    };
    return janus.init().then(() => {
      this.setState({gateways});
      return janus;
    });
  };

  getFeedInfo = () => {
    const u = this.state.feed_user;
    if (!u || !u.janus || !u.session || !u.handle) return;
    api
      .fetchHandleInfo(u.janus, u.session, u.handle)
      .then((data) => {
        const media = (data && data.webrtc && data.webrtc.media) || [];
        const rtcp = {};
        media.forEach((m) => m && m.type && m.rtcp && (rtcp[m.type] = m.rtcp.main));
        this.setState({feed_rtcp: rtcp});
      })
      .catch((err) => alert("Error fetching handle_info: " + err));
  };

  // ---- Air queue ------------------------------------------------------------------

  setQueue = (air_queue) => {
    this.setState({air_queue});
    if (this.state.eventId) saveQueue(this.state.eventId, air_queue);
  };

  addToQueue = (u) => {
    if (!u || this.state.air_queue.includes(u.id)) return;
    this.setQueue([...this.state.air_queue, u.id]);
  };

  removeFromQueue = (id) => {
    const event = this.event();
    if (event?.guest?.id === id) takeOffAir(event, this.users());
    this.setQueue(this.state.air_queue.filter((x) => x !== id));
  };

  toggleOnAir = (u) => {
    const event = this.event();
    if (!event) return;
    if (event.guest?.id === u.id) return takeOffAir(event, this.users());
    // Replacing the guest: the previous one is taken off air and leaves the queue.
    const prev = event.guest?.id;
    putOnAir(event, u, this.users());
    if (prev) this.setQueue(this.state.air_queue.filter((x) => x !== prev));
  };

  // ---- Render ---------------------------------------------------------------------

  renderHeader(event) {
    const {events, eventId} = this.state;
    const options = Object.values(events).map((e) => ({
      key: e.id,
      value: e.id,
      text: e.name || e.id,
      label: e.active ? {color: "red", empty: true, circular: true} : null,
    }));
    return (
      <Segment className="studio-onair__header">
        <Dropdown selection placeholder="Event" options={options} value={eventId} onChange={(e, {value}) => this.selectEvent(value)} />
        {event && (event.active ? <Label color="red">ACTIVE</Label> : <Label>not active</Label>)}
        {event && (
          <Button.Group size="small">
            {LAYOUTS.map((l) => (
              <Button key={l} color={event.layout === l ? "blue" : undefined} onClick={() => publishLayout(event.id, l)}>
                {LAYOUT_LABELS[l]}
              </Button>
            ))}
          </Button.Group>
        )}
        {event?.guest ? (
          <>
            <Label color="red">
              <Icon name="microphone" /> {event.guest.display}
            </Label>
            <ForwardStatus event={event} />
          </>
        ) : (
          event && <Label basic>nobody on air</Label>
        )}
        {this.isRoot() && (
          <Button
            basic
            size="small"
            floated="right"
            icon="settings"
            content="Client control"
            active={this.state.showControl}
            onClick={() => this.setState({showControl: !this.state.showControl})}
          />
        )}
      </Segment>
    );
  }

  renderControl() {
    const {feed_user} = this.state;
    if (!this.isRoot() || !this.state.showControl) return null;
    const cmd = (type, icon, color, title) => (
      <Popup key={type} content={title} inverted trigger={<Button color={color} icon={icon} disabled={!feed_user} onClick={() => sendRoomCommand(type, feed_user)} />} />
    );
    return (
      <Segment textAlign="center" color="orange">
        {cmd("client-question", "question", "yellow", "Raise/lower question")}
        {cmd("client-reconnect", "sync alternate", "brown", "Reconnect")}
        {cmd("client-reload", "redo alternate", "olive", "Reload page")}
        {cmd("client-mute", "microphone", "teal", "Mic on/off")}
        {cmd("video-mute", "eye", "pink", "Camera on/off")}
        {cmd("client-kicked", "user x", "red", "Kick")}
        {!feed_user && <span className="studio-onair__hint">select a person in the list</span>}
      </Segment>
    );
  }

  renderFilters() {
    const {filters} = this.state;
    const roomOptions = [{key: "all", text: "All rooms", value: ""}].concat(
      this.eventRooms().map((r) => ({key: r.room, text: r.description, value: r.room}))
    );
    return (
      <div className="studio-onair__filters">
        <Input icon="search" placeholder="Name" value={filters.display} onChange={(e, {value}) => this.setFilter("display", value)} />
        <Select compact options={roomOptions} value={filters.room} onChange={(e, {value}) => this.setFilter("room", value)} />
        <span>
          Cam:&nbsp;
          <Select compact options={TRI} value={filters.camera} onChange={(e, {value}) => this.setFilter("camera", value)} />
        </span>
        <span>
          Question:&nbsp;
          <Select compact options={TRI} value={filters.question} onChange={(e, {value}) => this.setFilter("question", value)} />
        </span>
      </div>
    );
  }

  renderInfo() {
    const {feed_info, feed_rtcp, feed_user} = this.state;
    const rtcp = (title, r) =>
      r ? (
        <List.Item as="li">
          {title}
          <List.List as="ul">
            {["in-link-quality", "in-media-link-quality", "jitter-local", "jitter-remote", "lost"].map((k) => (
              <List.Item as="li" key={k}>
                {k}: {r[k]}
              </List.Item>
            ))}
          </List.List>
        </List.Item>
      ) : null;
    return (
      <Popup
        on="click"
        position="bottom left"
        trigger={<Button size="mini" positive icon="info" disabled={!feed_user} onClick={this.getFeedInfo} />}
        content={
          <List as="ul">
            <List.Item as="li">
              System
              <List.List as="ul">
                <List.Item as="li">OS: {feed_info ? String(feed_info.os) : ""}</List.Item>
                <List.Item as="li">Browser: {feed_info ? feed_info.name : ""}</List.Item>
                <List.Item as="li">Version: {feed_info ? feed_info.version : ""}</List.Item>
              </List.List>
            </List.Item>
            {rtcp("Video", feed_rtcp.video)}
            {rtcp("Audio", feed_rtcp.audio)}
          </List>
        }
      />
    );
  }

  render() {
    const {user} = this.props;
    const {feed_user, air_queue} = this.state;
    const event = this.event();
    if (!event) return <Message info content="No events. Create one in the Events tab." />;

    const users = this.filteredUsers();
    const all = this.users();
    const guestId = event.guest?.id;
    const q = <Icon color="red" name="help" />;
    const cam = <Icon name="video camera" size="small" />;
    const isSel = (u) => feed_user && feed_user.id === u.id;
    const inQueue = (u) => air_queue.includes(u.id);

    const usersGrid = users.map((u) => (
      <Table.Row key={u.id} active={isSel(u)} negative={u.id === guestId} onClick={() => this.selectUser(u)}>
        <Table.Cell>
          {u.question ? q : ""}
          {userName(u)}
          <div className="studio-onair__room">{u.room_name}</div>
        </Table.Cell>
        <Table.Cell collapsing>{u.camera ? cam : ""}</Table.Cell>
        <Table.Cell collapsing>
          <Button compact size="mini" icon="plus" color="blue" disabled={inQueue(u)} title="Add to the air queue" onClick={(e) => (e.stopPropagation(), this.addToQueue(u))} />
        </Table.Cell>
      </Table.Row>
    ));

    const queueGrid = air_queue.map((id) => {
      const u = this.findUser(id);
      const onAir = id === guestId;
      return (
        <Table.Row key={id} active={u && isSel(u)} negative={onAir} disabled={!u && !onAir} onClick={() => u && this.selectUser(u)}>
          <Table.Cell>
            {onAir ? <Icon color="red" name="microphone" /> : ""}
            {u ? userName(u) : onAir ? event.guest.display : "(left)"}
            {u && <div className="studio-onair__room">{u.room_name}</div>}
          </Table.Cell>
          <Table.Cell collapsing>{u?.camera ? cam : ""}</Table.Cell>
          <Table.Cell collapsing>
            {/* "On air" publishes the event guest; the guest's VirtualApp then
                unmutes its mic and rtp_forwards its own feed (forward.js). */}
            <Button
              compact
              size="mini"
              content={onAir ? "Take off" : "On air"}
              color={onAir ? "red" : "green"}
              title={onAir ? "Take off air and remove from the queue: the guest stops the forward" : "Put on air: the guest turns on the mic and forwards their feed to the studio"}
              disabled={!onAir && (!u || !event.active)}
              onClick={(e) => (e.stopPropagation(), onAir ? this.removeFromQueue(id) : this.toggleOnAir(u))}
            />
            <Button compact size="mini" basic icon="trash" title="Remove from the queue" onClick={(e) => (e.stopPropagation(), this.removeFromQueue(id))} />
          </Table.Cell>
        </Table.Row>
      );
    });

    const hands = all.filter((u) => u.question && !inQueue(u));
    const handsGrid = hands.map((u) => (
      <Table.Row key={u.id} active={isSel(u)} onClick={() => this.selectUser(u)}>
        <Table.Cell>
          {q}
          {userName(u)}
          <div className="studio-onair__room">{u.room_name}</div>
        </Table.Cell>
        <Table.Cell collapsing>{u.camera ? cam : ""}</Table.Cell>
        <Table.Cell collapsing>
          <Button compact size="mini" icon="plus" color="blue" title="Add to the air queue" onClick={(e) => (e.stopPropagation(), this.addToQueue(u))} />
        </Table.Cell>
      </Table.Row>
    ));

    return (
      <div className="studio-onair">
        {this.renderHeader(event)}
        {this.renderControl()}
        {!event.active && <Message warning size="tiny" content="The event is not active: you can only prepare the queue, not put people on air." />}
        <Grid stackable>
          <Grid.Row>
            <Grid.Column width={4}>
              <Segment className="studio-onair__list">
                {this.renderFilters()}
                <Table selectable compact="very" basic unstackable>
                  <Table.Body>
                    <Table.Row disabled positive>
                      <Table.Cell colSpan={3}>
                        People: {users.length} / {all.length}
                      </Table.Cell>
                    </Table.Row>
                    {usersGrid}
                  </Table.Body>
                </Table>
              </Segment>
            </Grid.Column>
            <Grid.Column width={8}>
              <Segment className="studio-onair__preview">
                <div className="studio-onair__preview-title">
                  {feed_user ? (
                    <>
                      <b>{userName(feed_user)}</b> · {feed_user.room_name} {this.renderInfo()}
                    </>
                  ) : (
                    "Select a person to preview"
                  )}
                </div>
                <div className="studio-onair__video">
                  <UserPreview
                    // VideoRoom uses string_ids: the room must be a string.
                    user={feed_user ? {...feed_user, room: String(feed_user.room)} : null}
                    gateways={this.state.gateways} initJanus={this.ensureGateway} withAudio={true} />
                </div>
              </Segment>
            </Grid.Column>
            <Grid.Column width={4}>
              <Segment className="studio-onair__queue">
                <Table selectable compact="very" basic unstackable>
                  <Table.Body>
                    <Table.Row disabled warning>
                      <Table.Cell colSpan={3}>Air queue: {air_queue.length}</Table.Cell>
                    </Table.Row>
                    {queueGrid}
                  </Table.Body>
                </Table>
              </Segment>
              <Segment className="studio-onair__hands">
                <Table selectable compact="very" basic unstackable>
                  <Table.Body>
                    <Table.Row disabled positive>
                      <Table.Cell colSpan={3}>Raised hands: {hands.length}</Table.Cell>
                    </Table.Row>
                    {handsGrid}
                  </Table.Body>
                </Table>
              </Segment>
            </Grid.Column>
          </Grid.Row>
          <Grid.Row>
            <Grid.Column width={16}>
              <ChatBox
                onRef={(ref) => (this.chat = ref)}
                user={user}
                rooms={this.eventRooms()}
                selected_room={feed_user ? feed_user.room : ""}
                selected_group={feed_user ? feed_user.room_name : ""}
                selected_user={feed_user}
              />
            </Grid.Column>
          </Grid.Row>
        </Grid>
      </div>
    );
  }
}

export default StudioOnAir;
