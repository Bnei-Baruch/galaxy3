// Admin of the Studio mode (entry "sadmin"): login + two tabs
//   События - create / edit / activate events (StudioManager)
//   Эфир    - people of the event rooms, preview, air queue, guest on air,
//             layout; client remote control for root only (StudioOnAir).
import React, {Component} from "react";
import {Tab} from "semantic-ui-react";
import log from "loglevel";
import {kc} from "../../../components/UserManager";
import LoginPage from "../../../components/LoginPage";
import mqtt from "../../../shared/mqtt";
import StudioManager from "./StudioManager";
import StudioOnAir from "./StudioOnAir";

class StudioAdmin extends Component {
  state = {
    user: null,
  };

  checkPermission = (user) => {
    const roles = new Set(user.roles || []);
    let role = null;
    if (roles.has("gxy_root")) role = "root";
    else if (roles.has("gxy_admin")) role = "admin";

    delete user.roles;
    user.role = role;

    if (!role) {
      alert("Access denied!");
      kc.logout();
      return;
    }
    this.setState({user}, () => this.initMQTT(user));
  };

  initMQTT = (user) => {
    mqtt.init(user, (data) => {
      log.info("[studio-admin] mqtt init: ", data);
      mqtt.join("galaxy/users/broadcast");
      mqtt.join("galaxy/users/" + user.id);
      mqtt.watch(() => {});
      this.setState({mqttReady: true});
    });
  };

  render() {
    const {user, mqttReady} = this.state;
    if (!user) return <LoginPage user={user} checkPermission={this.checkPermission} />;
    if (!mqttReady) return <Tab.Pane loading />;

    const panes = [
      {
        menuItem: {key: "onair", icon: "microphone", content: "Эфир"},
        render: () => (
          <Tab.Pane attached={false}>
            <StudioOnAir user={user} />
          </Tab.Pane>
        ),
      },
      {
        menuItem: {key: "events", icon: "calendar alternate outline", content: "События"},
        render: () => (
          <Tab.Pane attached={false}>
            <StudioManager user={user} />
          </Tab.Pane>
        ),
      },
    ];

    return <Tab menu={{secondary: true, pointing: true, color: "blue"}} panes={panes} />;
  }
}

export default StudioAdmin;
