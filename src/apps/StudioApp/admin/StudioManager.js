// Events tab of the studio admin: create / edit / activate events.
// The live part (people, queue, guest on air, layout) is in StudioOnAir.
// All state lives in retained MQTT (studio.js).
import React, {Component} from "react";
import {Button, Dropdown, Form, Grid, Header, Label, List, Message, Segment} from "semantic-ui-react";
import log from "loglevel";
import api from "../../../shared/Api";
import {
  busyRooms,
  deleteEvent,
  mountpointPorts,
  newEventId,
  publishEvent,
  publishLayout,
  StudioStore,
  STUDIO_DEFAULTS,
} from "../studio";
import {roomUsers, takeOffAir} from "./onair";

const MOUNTPOINTS = ["host1", "host2", "screen", "guest", "quad"];

const emptyEvent = () => ({
  id: newEventId(),
  name: "",
  date: new Date().toISOString().slice(0, 10),
  rooms: [],
  active: false,
  studio: {...STUDIO_DEFAULTS.studio},
  mountpoints: {...STUDIO_DEFAULTS.mountpoints},
});

class StudioManager extends Component {
  state = {
    events: {},
    selectedId: null,
    draft: null, // event being edited (not yet published)
    rooms: [], // all rooms: {room, description, janus}
  };

  componentDidMount() {
    this.store = new StudioStore((events) => this.setState({events}));
    this.store.start();
    this.fetchRooms();
  }

  componentWillUnmount() {
    if (this.store) this.store.stop();
  }

  fetchRooms = () => {
    api
      .fetchAvailableRooms({with_num_users: true})
      .then((data) => {
        const rooms = (data && data.rooms) || [];
        rooms.sort((a, b) => String(a.description).localeCompare(String(b.description)));
        this.setState({rooms});
      })
      .catch((err) => log.error("[studio-admin] fetch rooms failed:", err));
  };

  selected = () => this.state.events[this.state.selectedId] || null;

  // ---- Events -----------------------------------------------------------------

  newEvent = () => this.setState({selectedId: null, draft: emptyEvent()});

  selectEvent = (id) => {
    const event = this.state.events[id];
    this.setState({selectedId: id, draft: event ? this.toDraft(event) : null});
  };

  toDraft = (event) => {
    const {layout, guest, ts, ...def} = event;
    return JSON.parse(JSON.stringify(def));
  };

  setDraft = (path, value) => {
    const draft = JSON.parse(JSON.stringify(this.state.draft));
    const keys = path.split(".");
    let o = draft;
    keys.slice(0, -1).forEach((k) => (o = o[k] = o[k] || {}));
    o[keys[keys.length - 1]] = value;
    this.setState({draft});
  };

  saveDraft = () => {
    const {draft} = this.state;
    if (!draft.name.trim()) return alert("Введите название события");
    const busy = busyRooms(this.state.events, draft.id);
    const conflict = draft.rooms.filter((r) => busy[Number(r)]);
    if (conflict.length > 0) {
      return alert("Комнаты уже в другом событии: " + conflict.map((r) => this.roomName(r)).join(", "));
    }
    // `active` is changed only by Activate/Stop, never by a (possibly stale) draft.
    const saved = this.state.events[draft.id];
    publishEvent({...draft, active: saved ? !!saved.active : false});
    this.setState({selectedId: draft.id});
  };

  removeEvent = () => {
    const event = this.selected();
    if (!event) return;
    if (event.active) return alert("Сначала деактивируйте событие");
    if (!window.confirm(`Удалить событие "${event.name}"?`)) return;
    deleteEvent(event.id);
    this.setState({selectedId: null, draft: null});
  };

  setActive = (active) => {
    const event = this.selected();
    if (!event) return;
    const name = event.name;
    if (!window.confirm(active ? `Активировать "${name}"? Комнаты переключатся на студию.` : `Остановить "${name}"? Комнаты вернутся на обычную трансляцию.`)) return;
    if (!active) {
      // Fresh users to clear the guest's question flag.
      api
        .fetchActiveRooms()
        .then((rooms) => takeOffAir(event, roomUsers(rooms)))
        .catch(() => takeOffAir(event, []));
      publishLayout(event.id, "hosts");
    }
    publishEvent({...this.toDraft(event), active});
  };

  // ---- Render -----------------------------------------------------------------

  roomName = (id) => {
    const r = this.state.rooms.find((x) => Number(x.room) === Number(id));
    return r ? r.description : String(id);
  };

  renderEvents() {
    const {events, selectedId} = this.state;
    const list = Object.values(events).sort((a, b) => String(b.date).localeCompare(String(a.date)));
    return (
      <Segment>
        <Header as="h4">
          События
          <Button size="mini" floated="right" primary icon="plus" content="Новое" onClick={this.newEvent} />
        </Header>
        <List divided selection>
          {list.map((e) => (
            <List.Item key={e.id} active={e.id === selectedId} onClick={() => this.selectEvent(e.id)}>
              <List.Content floated="right">
                {e.active ? <Label color="red" size="mini">ACTIVE</Label> : null}
              </List.Content>
              <List.Content>
                <List.Header>{e.name || e.id}</List.Header>
                <List.Description>
                  {e.date} · комнат: {(e.rooms || []).length}
                </List.Description>
              </List.Content>
            </List.Item>
          ))}
          {list.length === 0 && <List.Item disabled>Нет событий</List.Item>}
        </List>
      </Segment>
    );
  }

  renderEditor() {
    const {draft, rooms, events} = this.state;
    if (!draft) return <Message info content="Выберите событие или создайте новое" />;
    const saved = events[draft.id];
    const locked = !!saved?.active; // rooms and streams can't change while active
    const busy = busyRooms(events, draft.id);
    const roomOptions = rooms.map((r) => ({
      key: r.room,
      value: r.room,
      text: r.description,
      disabled: !!busy[Number(r.room)],
      description: busy[Number(r.room)] ? busy[Number(r.room)].name : undefined,
    }));

    return (
      <Segment>
        <Header as="h4">{saved ? "Событие" : "Новое событие"}</Header>
        <Form>
          <Form.Group widths="equal">
            <Form.Input label="Название" value={draft.name} onChange={(e, {value}) => this.setDraft("name", value)} />
            <Form.Input label="Дата" type="date" value={draft.date} onChange={(e, {value}) => this.setDraft("date", value)} />
          </Form.Group>
          <Form.Field>
            <label>Комнаты ({draft.rooms.length})</label>
            <Dropdown
              placeholder="Комнаты"
              fluid
              multiple
              search
              selection
              disabled={locked}
              options={roomOptions}
              value={draft.rooms}
              onChange={(e, {value}) => this.setDraft("rooms", value)}
            />
          </Form.Field>
          <Form.Group widths="equal">
            <Form.Input label="Студия: gxy" disabled={locked} value={draft.studio.janus} onChange={(e, {value}) => this.setDraft("studio.janus", value)} />
            <Form.Input label="Студия: комната" disabled={locked} value={String(draft.studio.room ?? "")} onChange={(e, {value}) => this.setDraft("studio.room", value.trim())} />
            <Form.Input label="Студия: str" disabled={locked} value={draft.studio.str} onChange={(e, {value}) => this.setDraft("studio.str", value)} />
            <Form.Input label="Студия: str host (IP для rtp_forward)" disabled={locked} value={draft.studio.str_host || ""} onChange={(e, {value}) => this.setDraft("studio.str_host", value.trim())} />
          </Form.Group>
          <Form.Group widths="equal">
            {MOUNTPOINTS.map((m) => (
              <Form.Input
                key={m}
                label={`Mountpoint ${m}`}
                type="number"
                disabled={locked}
                value={draft.mountpoints[m]}
                onChange={(e, {value}) => this.setDraft("mountpoints." + m, Number(value))}
              />
            ))}
          </Form.Group>
          <Form.Group widths="equal">
            {MOUNTPOINTS.map((m) => {
              const p = mountpointPorts(draft.mountpoints[m]);
              return (
                <Form.Field key={m}>
                  {p ? (
                    <small>
                      {m === "quad" ? `video ${p.video}` : `audio ${p.audio} · video ${p.video} · rtcp ${p.rtcp}`}
                    </small>
                  ) : (
                    <small style={{color: "#db2828"}}>id вне 9001–9099</small>
                  )}
                </Form.Field>
              );
            })}
          </Form.Group>
          <Button primary onClick={this.saveDraft}>
            Сохранить
          </Button>
          {saved && !saved.active && (
            <Button color="green" onClick={() => this.setActive(true)}>
              Активировать
            </Button>
          )}
          {saved && saved.active && (
            <Button color="orange" onClick={() => this.setActive(false)}>
              Остановить
            </Button>
          )}
          {saved && (
            <Button basic negative floated="right" onClick={this.removeEvent}>
              Удалить
            </Button>
          )}
        </Form>
        {saved && (
          <Message size="tiny">
            URL ведущих: <code>?event={saved.id}&amp;slot=host1|host2|screen</code> · Quad: <code>?event={saved.id}</code>
          </Message>
        )}
      </Segment>
    );
  }

  render() {
    return (
      <Grid columns={3} stackable>
        <Grid.Column width={5}>{this.renderEvents()}</Grid.Column>
        <Grid.Column width={11}>{this.renderEditor()}</Grid.Column>
      </Grid>
    );
  }
}

export default StudioManager;
