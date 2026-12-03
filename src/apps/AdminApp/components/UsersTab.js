import React, {Component} from "react";
import {Button, Dropdown, Header, Icon, Input, Label, Pagination, Popup, Segment, Table} from "semantic-ui-react";
import platform from "platform";
import log from "loglevel";
import api from "../../../shared/Api";

// Users tab of AdminApp: who is connected to Galaxy right now.
// Source: gxydb GET /users (v1) — open to any gxy_* role, unlike the root-only
// /admin/sessions. It returns every active session at once as a map keyed by
// rfid, so search, sorting and paging are done on the client.
const POLL_MS = 10 * 1000;
const PAGE_SIZES = [10, 25, 50, 100, 200];

const describeSystem = (ua) => {
  if (!ua) return "";
  try {
    const p = platform.parse(ua);
    return [p.name, p.version && p.version.split(".")[0], p.os && p.os.family].filter(Boolean).join(" ");
  } catch (e) {
    return ua;
  }
};

const since = (ts) => {
  if (!ts) return "";
  const s = Math.max(0, Math.floor(Date.now() / 1000 - ts));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h}h ${m}m` : `${m}m`;
};

const COLUMNS = [
  {key: "display", title: "Name"},
  {key: "email", title: "Email"},
  {key: "group", title: "Room"},
  {key: "janus", title: "Janus"},
  {key: "camera", title: "Camera"},
  {key: "question", title: "Question"},
  {key: "system", title: "System"},
  {key: "ip", title: "IP"},
  {key: "timestamp", title: "Connected"},
];

class UsersTab extends Component {
  state = {
    users: [],
    loading: true,
    error: null,
    search: "",
    room: "",
    sort_by: "display",
    sort_dir: "ascending",
    page_no: 1,
    page_size: 10,
    selected: null, // rfid of the selected user
    feed_info: null, // platform.parse(user.system)
    feed_rtcp: {}, // {video, audio} rtcp stats from janus handle_info
    rtcp_error: null,
    rtcp_loading: false,
  };

  componentDidMount() {
    this.fetchUsers();
    this._timer = setInterval(this.fetchUsers, POLL_MS);
  }

  componentWillUnmount() {
    clearInterval(this._timer);
  }

  fetchUsers = () => {
    api
      .fetchUsers()
      .then((data) => {
        const users = Object.values(data || {});
        const {selected} = this.state;
        // Selected user disconnected: drop the selection.
        if (selected && !users.find((u) => u.rfid === selected)) {
          this.setState({
            selected: null,
            feed_info: null,
            feed_rtcp: {},
            rtcp_error: null,
          });
        }
        this.setState({users, loading: false, error: null});
      })
      .catch((err) => {
        log.error("[admin] error fetching users", err);
        this.setState({loading: false, error: err.message || String(err)});
      });
  };

  // Same idea as getUserInfo/getFeedInfo in AdminRootMqtt: parse the user agent
  // and pull the publisher's rtcp stats from janus via gxydb handle_info.
  getUserInfo = (selected_user) => {
    if (!selected_user) return;
    if (this.state.selected === selected_user.rfid) {
      this.clearSelection();
      return;
    }
    console.log("[admin] selected user", JSON.stringify(selected_user, null, 2));
    const feed_info = selected_user.system ? platform.parse(selected_user.system) : null;
    this.setState(
      {
        selected: selected_user.rfid,
        feed_info,
        feed_rtcp: {},
        rtcp_error: null,
      },
      this.getFeedInfo
    );
  };

  selectedUser = () => {
    const {users, selected} = this.state;
    return selected ? users.find((u) => u.rfid === selected) || null : null;
  };

  getFeedInfo = () => {
    const feed_user = this.selectedUser();
    if (!feed_user) return;
    const {janus, session, handle, rfid} = feed_user;
    if (!(janus && session && handle)) {
      this.setState({rtcp_error: "No janus session/handle for this user"});
      return;
    }
    this.setState({rtcp_loading: true});
    api
      .fetchHandleInfo(janus, session, handle)
      .then((data) => {
        if (this.state.selected !== rfid) return;
        log.debug("[admin] Publisher info", data);
        const media = Object.values((data && data.webrtc && data.webrtc.media) || {}); // janus: object keyed by mid (or array)
        const rtcp = (type) => {
          const m = media.find((x) => x && x.type === type);
          return m && m.rtcp ? m.rtcp.main : null;
        };
        this.setState({
          feed_rtcp: {video: rtcp("video"), audio: rtcp("audio")},
          rtcp_error: null,
          rtcp_loading: false,
        });
      })
      .catch((err) => {
        if (this.state.selected !== rfid) return;
        log.error("[admin] error fetching handle_info", err);
        this.setState({
          rtcp_error: err.message || String(err),
          rtcp_loading: false,
        });
      });
  };

  clearSelection = () =>
    this.setState({selected: null, feed_info: null, feed_rtcp: {}, rtcp_error: null, rtcp_loading: false});

  copy = (text) => {
    if (navigator.clipboard) navigator.clipboard.writeText(String(text)).catch(() => {});
  };

  // Popup content for the selected user: connection ids, system and rtcp stats.
  renderInfo = (u) => {
    const {feed_info, feed_rtcp, rtcp_error, rtcp_loading} = this.state;
    const empty = (v) => v === undefined || v === null || v === "";
    const info = [
      ["Session", u.session],
      ["Handle", u.handle],
      ["RFID", u.rfid],
      ["OS", feed_info && feed_info.os ? feed_info.os.toString() : ""],
      ["Browser", feed_info ? [feed_info.name, feed_info.version].filter(Boolean).join(" ") : ""],
    ];
    const metrics = ["in-link-quality", "in-media-link-quality", "jitter-local", "jitter-remote", "lost"];
    const {video, audio} = feed_rtcp;
    return (
      <div style={{minWidth: "22em"}}>
        <Table definition compact="very" size="small" unstackable>
          <Table.Body>
            {info.map(([k, v]) => (
              <Table.Row key={k}>
                <Table.Cell collapsing>{k}</Table.Cell>
                <Table.Cell style={{wordBreak: "break-all", userSelect: "text"}}>
                  {empty(v) ? "—" : String(v)}
                </Table.Cell>
                <Table.Cell collapsing>
                  {empty(v) ? null : (
                    <Popup
                      trigger={<Icon link name="copy outline" color="grey" onClick={() => this.copy(v)} />}
                      content="Copied"
                      on="click"
                      size="mini"
                      inverted
                    />
                  )}
                </Table.Cell>
              </Table.Row>
            ))}
          </Table.Body>
        </Table>

        <Header as="h5" style={{margin: "0.8em 0 0.4em"}}>
          Connection
          <Button
            size="mini"
            basic
            compact
            icon="refresh"
            floated="right"
            loading={rtcp_loading}
            onClick={this.getFeedInfo}
          />
        </Header>
        {rtcp_error ? (
          <Label basic color="red">
            {rtcp_error}
          </Label>
        ) : (
          <Table celled compact="very" size="small" unstackable textAlign="center">
            <Table.Header>
              <Table.Row>
                <Table.HeaderCell textAlign="left">RTCP</Table.HeaderCell>
                <Table.HeaderCell>Video</Table.HeaderCell>
                <Table.HeaderCell>Audio</Table.HeaderCell>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {metrics.map((m) => (
                <Table.Row key={m}>
                  <Table.Cell textAlign="left">{m}</Table.Cell>
                  <Table.Cell>{video && !empty(video[m]) ? video[m] : "—"}</Table.Cell>
                  <Table.Cell>{audio && !empty(audio[m]) ? audio[m] : "—"}</Table.Cell>
                </Table.Row>
              ))}
            </Table.Body>
          </Table>
        )}
      </div>
    );
  };

  setSort = (key) => {
    const {sort_by, sort_dir} = this.state;
    if (sort_by === key) {
      this.setState({
        sort_dir: sort_dir === "ascending" ? "descending" : "ascending",
      });
    } else {
      this.setState({sort_by: key, sort_dir: "ascending"});
    }
  };

  filtered = () => {
    const {users, search, room, sort_by, sort_dir} = this.state;
    const q = search.trim().toLowerCase();
    const list = users.filter((u) => {
      if (room && u.group !== room) return false;
      if (!q) return true;
      return [u.display, u.email, u.username, u.ip, u.group, u.rfid].some(
        (v) => v && String(v).toLowerCase().includes(q)
      );
    });
    const dir = sort_dir === "ascending" ? 1 : -1;
    return list.sort((a, b) => {
      const x = a[sort_by];
      const y = b[sort_by];
      if (typeof x === "number" || typeof x === "boolean") return (Number(x) - Number(y)) * dir;
      return String(x || "").localeCompare(String(y || "")) * dir;
    });
  };

  renderRow = (u) => {
    const open = u.rfid === this.state.selected;
    // Row itself is plain text (selectable/copyable); details open from the info icon.
    // Closing (outside click / Esc) clears the selection, unless another icon has
    // already been clicked by that same click.
    const info = (
      <Popup
        trigger={
          <Icon
            link
            name="info circle"
            color={open ? "blue" : "grey"}
            size="large"
            onClick={() => this.getUserInfo(u)}
          />
        }
        open={open}
        position="bottom left"
        wide
        header={u.display || u.username}
        content={open ? this.renderInfo(u) : null}
        on="click"
        closeOnTriggerMouseLeave={false}
        closeOnPortalMouseLeave={false}
        onClose={() => this.state.selected === u.rfid && this.clearSelection()}
      />
    );
    return (
      <Table.Row key={u.rfid || u.id} active={open}>
        <Table.Cell collapsing textAlign="center">
          {info}
        </Table.Cell>
        <Table.Cell>{u.display || u.username}</Table.Cell>
        <Table.Cell>{u.email}</Table.Cell>
        <Table.Cell>{u.group}</Table.Cell>
        <Table.Cell>{u.janus}</Table.Cell>
        <Table.Cell textAlign="center">
          <Icon name={u.camera ? "video camera" : "video slash"} color={u.camera ? "green" : "grey"} />
        </Table.Cell>
        <Table.Cell textAlign="center">{u.question ? <Icon name="question circle" color="red" /> : null}</Table.Cell>
        <Table.Cell>{describeSystem(u.system)}</Table.Cell>
        <Table.Cell>{u.ip}</Table.Cell>
        <Table.Cell>{since(u.timestamp)}</Table.Cell>
      </Table.Row>
    );
  };

  render() {
    const {users, loading, error, search, room, sort_by, sort_dir, page_no, page_size} = this.state;

    const rooms = [...new Set(users.map((u) => u.group).filter(Boolean))].sort();
    const roomOptions = [{key: "", text: "All rooms", value: ""}].concat(
      rooms.map((r) => ({key: r, text: r, value: r}))
    );

    const list = this.filtered();
    const total_pages = Math.max(1, Math.ceil(list.length / page_size));
    const page = Math.min(page_no, total_pages);
    const rows = list.slice((page - 1) * page_size, page * page_size);

    return (
      <Segment basic loading={loading}>
        <div
          style={{
            display: "flex",
            gap: "0.5em",
            alignItems: "center",
            flexWrap: "wrap",
            marginBottom: "1em",
          }}
        >
          <Label color="blue" size="large">
            Online <Label.Detail>{users.length}</Label.Detail>
          </Label>
          {list.length !== users.length ? (
            <Label size="large">
              Shown <Label.Detail>{list.length}</Label.Detail>
            </Label>
          ) : null}
          <Input
            icon="search"
            placeholder="Name, email, IP..."
            value={search}
            onChange={(e, {value}) => this.setState({search: value, page_no: 1})}
          />
          <Dropdown
            selection
            search
            clearable
            placeholder="All rooms"
            options={roomOptions}
            value={room}
            onChange={(e, {value}) => this.setState({room: value, page_no: 1})}
          />
          {error ? (
            <Label color="red" basic>
              <Icon name="warning circle" />
              {error}
            </Label>
          ) : null}
        </div>

        <Table sortable celled compact size="small">
          <Table.Header>
            <Table.Row>
              <Table.HeaderCell collapsing />
              {COLUMNS.map((c) => (
                <Table.HeaderCell
                  key={c.key}
                  sorted={sort_by === c.key ? sort_dir : null}
                  onClick={() => this.setSort(c.key)}
                >
                  {c.title}
                </Table.HeaderCell>
              ))}
            </Table.Row>
          </Table.Header>
          <Table.Body>{rows.map(this.renderRow)}</Table.Body>
        </Table>

        <div style={{display: "flex", gap: "1em", alignItems: "center"}}>
          <Pagination
            activePage={page}
            totalPages={total_pages}
            onPageChange={(e, {activePage}) => this.setState({page_no: activePage})}
            size="mini"
          />
          <Dropdown
            selection
            compact
            options={PAGE_SIZES.map((n) => ({
              key: n,
              text: `${n} / page`,
              value: n,
            }))}
            value={page_size}
            onChange={(e, {value}) => this.setState({page_size: value, page_no: 1})}
          />
        </div>
      </Segment>
    );
  }
}

export default UsersTab;
