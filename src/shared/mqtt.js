import mqtt from 'mqtt';
import {MQTT_PWD, MQTT_URL, MSG_URL} from "./env";
import {isServiceID, userRolesEnum} from "./enums";
import {randomString} from "./tools";
import log from "loglevel";

const mqttTimeout = 30 // Seconds
const mqttKeepalive = 2 // Seconds

class MqttMsg {
  constructor() {
    this.user = null;
    this.mq = null;
    this.mit = null;
    this.isConnected = false;
    this.room = null;
    this.token = null;
    this.reconnect_count = 0;
    this.clientId = null;
    // Refcount topic subscriptions so that when two components subscribe
    // to the same topic (e.g. OLD and NEW JanusMqtt instances for the
    // same server during reconnect) one calling exit() does not kill
    // the other's subscription. Without this, destroy of an old Janus
    // session unsubscribes 'janus/<srv>/from-janus' and the freshly
    // created session silently stops receiving messages.
    this.subRefs = new Map();
  }

  _incSubRef = (topic) => {
    const count = (this.subRefs.get(topic) || 0) + 1;
    this.subRefs.set(topic, count);
    return count;
  };

  _decSubRef = (topic) => {
    const count = (this.subRefs.get(topic) || 0) - 1;
    if (count <= 0) this.subRefs.delete(topic);
    else this.subRefs.set(topic, count);
    return Math.max(count, 0);
  };

  init = (user, callback) => {
    this.user = user;
    const RC = mqttTimeout;
    const service = isServiceID(user.id);
    const svc_token = MQTT_PWD;
    const token = service ? svc_token : this.token;
    this.clientId = user.id + "-" + randomString(3);
    const id = service ? user.id : this.clientId;

    const transformUrl = (url, options, client) => {
      client.options.clientId = service ? user.id : this.clientId;
      client.options.password = service ? svc_token : this.token;
      return url;
    };

    let options = {
      keepalive: mqttKeepalive,
      clientId: id,
      protocolId: "MQTT",
      protocolVersion: 5,
      clean: false,
      username: user.email,
      password: token,
      transformWsUrl: transformUrl,
      properties: {
        sessionExpiryInterval: mqttTimeout,
        maximumPacketSize: 256000,
        requestResponseInformation: true,
        requestProblemInformation: true,
      },
    };

    if (service) {
      options.will = {
        qos: 2,
        retain: true,
        topic: "galaxy/service/" + user.role,
        payload: JSON.stringify({type: "event", [user.role]: false}),
        properties: {userProperties: user},
      };
    }

    const url = user.role !== userRolesEnum.user && !service && user?.isClient ? MQTT_URL : MSG_URL;
    console.log(options, user)
    this.mq = mqtt.connect(`wss://${url}`, options);
    this.mq.setMaxListeners(50)

    this.mq.on("connect", (data) => {
      const reconnecting = this.reconnect_count > 0;
      const prevCount = this.reconnect_count;
      this.isConnected = true;
      this.reconnect_count = 0;
      if (!reconnecting) {
        log.info('[mqtt] Connected to server: ', data);
        if (typeof callback === "function") callback(false, false);
      } else {
        log.info("[mqtt] Reconnected after " + prevCount + " attempts: ", data);
        if (prevCount > RC) {
          if (typeof callback === "function") callback(true, false);
        }
      }
    });

    this.mq.on("close", () => {
      this.isConnected = false;
      if (this.reconnect_count < RC + 2) {
        this.reconnect_count++;
        log.debug("[mqtt] reconnecting counter: " + this.reconnect_count)
      }
      if (this.reconnect_count === RC) {
        this.reconnect_count++;
        log.warn("[mqtt] - disconnected - after: " + this.reconnect_count + " seconds")
        if (typeof callback === "function") callback(false, true);
      }
    });

  };

  join = (topic, chat) => {
    if (!this.mq) return;
    this._incSubRef(topic);
    log.info("[mqtt] Subscribe to: ", topic);
    let options = chat ? {qos: 0, nl: false} : {qos: 1, nl: true};
    this.mq.subscribe(topic, {...options}, (err) => {
      err && log.error("[mqtt] Error: ", err);
    });
  };

  // nl (No Local, default true): don't receive our own publications.
  sub = (topic, qos, nl = true) => {
    if (!this.mq) return;
    this._incSubRef(topic);
    log.info("[mqtt] Subscribe to: ", topic);
    let options = {qos, nl};
    this.mq.subscribe(topic, {...options}, (err) => {
      err && log.error("[mqtt] Error: ", err);
    });
  };

  exit = (topic) => {
    if (!this.mq) return;
    const remaining = this._decSubRef(topic);
    if (remaining > 0) {
      log.debug("[mqtt] Unsubscribe deferred (still " + remaining + " refs): " + topic);
      return;
    }
    let options = {};
    log.info("[mqtt] Unsubscribe from: ", topic);
    this.mq.unsubscribe(topic, {...options}, (err) => {
      err && log.error("[mqtt] Error: ", err);
    });
  };

  send = (message, retain, topic, rxTopic, user) => {
    if (!this.mq) return;
    let correlationData = JSON.parse(message)?.transaction
    let cd = correlationData ? " | transaction: " + correlationData : ""
    log.debug("%c[mqtt] --> send message" + cd + " | topic: " + topic + " | data: " + message, "color: darkgrey");
    let properties = !!rxTopic ? {
      userProperties: user || this.user,
      responseTopic: rxTopic,
      correlationData
    } : {userProperties: user || this.user};
    let options = {qos: 1, retain, properties};
    this.mq.publish(topic, message, {...options}, (err) => {
      err && log.error("[mqtt] Error: ", err);
    });
  };

  watch = (callback) => {
    this.mq.on("message", (topic, data, packet) => {
      log.trace("[mqtt] <-- receive packet: ", packet)
      let cd = packet?.properties?.correlationData ? " | transaction: " + packet?.properties?.correlationData?.toString() : ""
      log.debug("%c[mqtt] <-- receive message" + cd + " | topic : " + topic, "color: darkgrey");
      const t = topic.split("/")
      if (t[0] === "msg") t.shift()
      const [root, service, id, target] = t
      switch (root) {
        case "subtitles":
          this.mq.emit("MqttSubtitlesEvent", {data, language: id, target});
          break;
        case "webinar":
        case "galaxy":
          // FIXME: we need send cmd messages to separate topic
          if (root === "galaxy" && service === "studio")
            // Studio mode: galaxy/studio/<eventId>[/layout|/guest], payload may be empty (cleared).
            this.mq.emit("MqttStudioEvent", {id, target, data});
          else if (service === "room" && target === "chat")
            this.mq.emit("MqttChatEvent", data);
          else if (service === "room" && target !== "chat" || service === "service" && id !== "user") {
            try {
              let msg = JSON.parse(data.toString());
              callback(msg, topic);
            } catch (e) {
              let str = data.toString().replace(/[^a-z0-9 -\{\}\,\:\[\]]/gi, '');
              try {
                let msg = JSON.parse(str);
                callback(msg, topic);
              } catch (e) {
                log.error(e);
                log.error("[mqtt] Not valid JSON, ", data.toString());
                return;
              }
            }
          } else if (service === "users" && id === "broadcast")
            this.mq.emit("MqttBroadcastMessage", data);
          else if (service === "users" && id === "notification")
            this.mq.emit("MqttNotificationMessage", data);
          else if (service === "users" && id === "notification_test")
            this.mq.emit("MqttTestMessage", data);
          else if (service === "users" && id === "chat")
            this.mq.emit("MqttUsersChatEvent", data);
          else if (service === "users" && id === "questions")
            // target = author id (4th segment of galaxy/users/questions/<id>)
            this.mq.emit("MqttQuestionEvent", data, target);
          else
            this.mq.emit("MqttPrivateMessage", data);
          break;
        case "januswnr":
        case "janus":
          const json = JSON.parse(data)
          const mit = json?.session_id || packet?.properties?.userProperties?.mit || service
          this.mq.emit(mit, data, id);
          break;
        default:
          if (typeof callback === "function")
            callback(JSON.parse(data.toString()), topic);
      }
    });
  };

  setToken = (token) => {
    this.token = token;
  };

}

const defaultMqtt = new MqttMsg();

export default defaultMqtt;
