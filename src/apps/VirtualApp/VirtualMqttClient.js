import React, {Component, Fragment} from "react";
import {createPortal} from "react-dom";
import {CacheProvider} from "@emotion/react";
import classNames from "classnames";
import {Icon, Popup} from "semantic-ui-react";
import {
  checkNotification,
  geoInfo,
  getDateString,
  getIsAv1FromLocalstorage,
  getVideosFromLocalstorage,
  notifyMe,
  sendUserState,
  updateGxyUser,
} from "../../shared/tools";
import "./VirtualClient.scss";
import "./VideoConteiner.scss";
import "./CustomIcons.scss";
import "eqcss";
import VirtualChat from "./VirtualChat";
import {
  media_object,
  NO_VIDEO_OPTION_VALUE,
  SCREEN_SHARE_BITRATE,
  SCREEN_SHARE_CONTENT_HINT,
  SCREEN_SHARE_DEGRADATION,
  SCREEN_SHARE_FPS,
  SCREEN_SHARE_HEIGHT,
  SCREEN_SHARE_LEAVE_TIMEOUT,
  SCREEN_SHARE_ROLE,
  SCREEN_SHARE_WIDTH,
  sketchesByLang,
  VIDEO_360P_OPTION_VALUE,
  VIDEO_IS_AV1_360P_OPTION_VALUE
} from "../../shared/consts";
import {GEO_IP_INFO, PAY_USER_FEE} from "../../shared/env";
import platform from "platform";
import {TopMenu} from "./components/TopMenu";
import {withTranslation} from "react-i18next";
import {
  LINK_STATE_GOOD,
  LINK_STATE_INIT,
  LINK_STATE_MEDIUM,
  LINK_STATE_WEAK,
  MonitoringData,
} from "../../shared/MonitoringData";
import api from "../../shared/Api";
import VirtualStreaming from "./VirtualStreaming";
import PipContent from "./PipContent";
import {closePipWindow, getPipCache, getPipWindow, isPipSupported, openPipWindow, setOnPipClose} from "./PipWindow";
import JanusStream from "../../shared/streaming-utils";
import {kc} from "../../components/UserManager";
import LoginPage from "../../components/LoginPage";
import * as Sentry from "@sentry/react";
import {
  captureNetworkEvent,
  sentryDebugAction,
  setLinkSnapshotProvider,
  setSentryGeo,
  setSentryTag,
  updateSentryUser,
} from "../../shared/sentry";
import {isFullScreen, toggleFullScreen} from "./FullScreenHelper";
import {AppBar, Badge, Box, Button as ButtonMD, ButtonGroup, CircularProgress, Grid, IconButton, useTheme} from "@mui/material";
import {ChevronLeft, ChevronRight, PlayCircleOutline} from "@mui/icons-material";
import {grey} from "@mui/material/colors";
import {AskQuestion, AudioMode, CloseBroadcast, Fullscreen, Layout, Mute, MuteVideo, Vote} from "./buttons";
import Settings from "./settings/Settings";
import SettingsJoined from "./settings/SettingsJoined";
import StudyMaterialsWidget from "./components/StudyMaterialsWidget";
import {initCrisp, Support} from "./components/Support";
import {CookieSettings} from "../../components/CookieSettings";
import SendQuestionContainer from "./components/SendQuestions/container";
import {getUserRole, userRolesEnum} from "../../shared/enums";
import QuadStream from "./components/QuadStream";
import KliOlamiToggle from "./buttons/KliOlamiToggle";
import Toolbar from "@mui/material/Toolbar";
import Typography from "@mui/material/Typography";
import ThemeSwitcher from "./components/ThemeSwitcher/ThemeSwitcher";
import mqtt from "../../shared/mqtt";
import devices from "../../lib/devices";
import {JanusMqtt} from "../../lib/janus-mqtt";
import {PublisherPlugin} from "../../lib/publisher-plugin";
import {SubscriberPlugin} from "../../lib/subscriber-plugin";
import log from "loglevel";
import Donations from "./buttons/Donations";
import version from './Version.js';
import {PopUp} from "./components/PopUp"
import {MobileAppPopup} from "./components/MobileAppPopup";
import {BroadcastNotification} from "./components/BroadcastNotification";
import GlobalOptions, {GlobalOptionsContext} from "./components/GlobalOptions/GlobalOptions";
import ShowSelfBtn from "./buttons/ShowSelfBtn";
import ScreenShare from "./buttons/ScreenShare";
import ScreenShareView from "./components/ScreenShareView";
import OnboardingDoor from "./components/OnboardingDoor.js";
import {CountrySelectionDialog, SKIP_COUNTRY_DIALOG_KEY} from "./components/CountrySelectionDialog.js";
import {REJOIN_ROOM_KEY, SessionEndedDialog} from "./components/SessionEndedDialog";
import {findEventForRoom, publishForwardStatus, StudioStore} from "../StudioApp/studio";
import StudioStream from "../StudioApp/StudioStream";
import {StudioForwarder} from "../StudioApp/forward";
import StudioBroadcast from "../StudioApp/components/StudioBroadcast";

const sortAndFilterFeeds = (feeds) =>
  feeds
    .filter((feed) => !feed.display.role.match(/^(ghost|guest)$/))
    .sort((a, b) => {
      // Groups should go first before non-groups.
      // When both are groups or both non-groups use timestamp
      // to order.
      if (!!a.display.is_group && !b.display.is_group) {
        return -1;
      }
      if (!a.display.is_group && !!b.display.is_group) {
        return 1;
      }
      return a.display.timestamp - b.display.timestamp;
    });

const userFeeds = (feeds) => feeds.filter((feed) => feed.display.role === userRolesEnum.user);

const parseDisplay = (display) => {
  if (typeof display !== "string") return display || {};
  try { return JSON.parse(display); } catch (_) { return {}; }
};
const isScreenFeed = (feed) => parseDisplay(feed.display).role === SCREEN_SHARE_ROLE;
// Sound is mandatory for screen share (it's mainly used to play lesson clips),
// and only desktop Chromium browsers (Chrome, Edge, Opera, ...) can capture it:
// tab audio on every OS, whole-screen system audio on Windows (and recent macOS).
// Firefox and Safari never provide audio from getDisplayMedia.
const isChromiumDesktop = () => {
  const uad = navigator.userAgentData;
  return !!uad && !uad.mobile && Array.isArray(uad.brands) && uad.brands.some((b) => /Chromium/i.test(b.brand));
};
const isScreenShareSupported = () =>
  !!(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia) && isChromiumDesktop();
const monitoringData = new MonitoringData();
// Wire MonitoringData -> Sentry so captureNetworkEvent can pull a connection
// snapshot (rtt/jitter/loss/category/iceCandidate/...) at the moment of failure.
setLinkSnapshotProvider(() => monitoringData.getLinkSnapshot());


class VirtualMqttClient extends Component {
  constructor(props) {
    super(props);
    const isAv1 = getIsAv1FromLocalstorage()
    const videos = getVideosFromLocalstorage(isAv1)

    this.state = {
      show_message: false,
      broadcast_message: {en: ""},
      chatMessagesCount: 0,
      creatingFeed: false,
      delay: true,
      media: media_object,
      audio: null,
      video: null,
      janus: null,
      exit_room: true,
      show_notification: false,
      reconnecting: false,
      feeds: [],
      rooms: [],
      room: "",
      selected_room: localStorage.getItem("room") || "",
      videoroom: null,
      remoteFeed: null,
      myid: null,
      mystream: null,
      localVideoTrack: null,
      localAudioTrack: null,
      mids: [],
      muted: false,
      cammuted: false,
      shidur: true,
      protocol: null,
      user: null,
      chatVisible: false,
      question: false,
      support: false,
      connectionStatus: "",
      numberOfVirtualUsers: localStorage.getItem("number_of_virtual_users") || "1",
      currentLayout: localStorage.getItem("currentLayout") || "split",
      attachedSource: true,
      pipOpen: false,
      pipView: "shidur",
      sourceLoading: true,
      appInitError: null,
      keepalive: null,
      muteOtherCams: false,
      videos,
      isAv1,
      premodStatus: false,
      asideMsgCounter: {drawing: 0, chat: 0},
      leftAsideSize: 3,
      shidurForGuestReady: false,
      kliOlamiAttached: true,
      isKliOlamiShown: true,
      audios: {audios: Number(localStorage.getItem("vrt_lang")) || 2},
      mqttOn: false,
      isGroup: false,
      hideUserDisplays: localStorage.getItem("hideUserDisplays")?.toLowerCase() === "true" || false,
      appFullScreen: false,
      showBars: true,
      barsAnimatingOut: false,
      showCountryDialog: false,
      // Screen share
      screenSharing: false, // we are publishing our screen
      screenFeed: null,     // the screen feed currently shared in the room (ours or someone else's)
      screenStream: null,   // remote MediaStream of screenFeed
      screenPreview: null,  // local video-only preview of our own shared screen
      panelSource: null,    // while screenFeed exists: "screen" | "broadcast" - what the broadcast panel shows
      // Studio mode (apps/StudioApp/README.md)
      studioEvents: {},     // all studio events from MQTT
      studioEvent: null,    // active event that includes our room
      studioStreams: {},    // slot -> MediaStream (host1, host2, screen, guest, quad)
    };

    // Studio runtime (not rendered)
    this.studioStore = null;
    // TEMPORARY: when we are the studio guest, our own room feed is rtp_forwarded
    // to the event's guest mountpoint from here (StudioApp/forward.js).
    // Its status goes to galaxy/studio/<eventId>/forward for the admin.
    this.studioForwarder = new StudioForwarder((st) => {
      const {user} = this.state;
      if (!st.eventId || !user) return;
      publishForwardStatus(st.eventId, {id: user.id, display: user.display, feed: st.feedId, state: st.state, error: st.error});
    });
    this.studioStream = null;
    this.studioUnmutedMic = false; // we unmuted the mic because we went on air as the studio guest

    // Screen share runtime (not rendered)
    this.screenroom = null;      // our screen PublisherPlugin
    this.screenCapture = null;   // our getDisplayMedia stream
    this.screenFeedId = null;    // our screen feed id in the room
    this.screenFeed = null;      // sync mirror of state.screenFeed
    this.preScreenState = null;  // panel state saved when entering screen mode

    this.hideBarsTimer = null;
    this.conferenceReconnectAttempts = 0;
    // Lifetime counter (across all reconnect cycles in this page session).
    // Reset only on full page reload; a single user's many flaps in one
    // session is a strong signal we ship to Sentry as a tag bucket.
    this.reconnectsInSession = 0;
    this.joinedAt = 0;
    this.handleAppFullScreenChange = this.handleAppFullScreenChange.bind(this);
    this.handleUserActivityForBars = this.handleUserActivityForBars.bind(this);
  }

  componentDidMount() {
    // Add fullscreen change listeners for app fullscreen
    document.addEventListener('fullscreenchange', this.handleAppFullScreenChange);
    document.addEventListener('webkitfullscreenchange', this.handleAppFullScreenChange);
    document.addEventListener('mozfullscreenchange', this.handleAppFullScreenChange);
    document.addEventListener('MSFullscreenChange', this.handleAppFullScreenChange);

    // Add user activity listeners for showing bars
    document.addEventListener('mousemove', this.handleUserActivityForBars);
    document.addEventListener('mousedown', this.handleUserActivityForBars);
    document.addEventListener('keydown', this.handleUserActivityForBars);
    document.addEventListener('touchstart', this.handleUserActivityForBars);

    this.registerAutoPip();
  }

  componentWillUnmount() {
    if (this.studioStore) this.studioStore.stop();
    if (this.studioStream) this.studioStream.stop();
    this.studioForwarder.set(null);
    this.clearHideBarsTimer();
    this.unregisterAutoPip();
    closePipWindow();

    // Remove fullscreen listeners
    document.removeEventListener('fullscreenchange', this.handleAppFullScreenChange);
    document.removeEventListener('webkitfullscreenchange', this.handleAppFullScreenChange);
    document.removeEventListener('mozfullscreenchange', this.handleAppFullScreenChange);
    document.removeEventListener('MSFullscreenChange', this.handleAppFullScreenChange);

    // Remove user activity listeners
    document.removeEventListener('mousemove', this.handleUserActivityForBars);
    document.removeEventListener('mousedown', this.handleUserActivityForBars);
    document.removeEventListener('keydown', this.handleUserActivityForBars);
    document.removeEventListener('touchstart', this.handleUserActivityForBars);
  }

  componentDidUpdate(prevProps, prevState) {
    if (prevState.room !== this.state.room || prevState.studioEvents !== this.state.studioEvents) {
      this.syncStudio();
    }
    if (
      prevState.studioEvent !== this.state.studioEvent ||
      prevState.videoroom !== this.state.videoroom ||
      prevState.myid !== this.state.myid
    ) {
      this.syncStudioForward();
    }
    const {videoroom, localVideoTrack, localAudioTrack, user} = this.state;
    if (videoroom !== prevState.videoroom || localVideoTrack !== prevState.localVideoTrack || localAudioTrack !== prevState.localAudioTrack || JSON.stringify(user) !== JSON.stringify(prevState.user)) {
      monitoringData.setConnection(videoroom, localAudioTrack, localVideoTrack, user, JanusStream);
      monitoringData.setOnStatus((connectionStatus, formula) => {
        const prev = this.state.connectionStatus;
        if (prev !== connectionStatus) {
          log.warn(`[connection] status changed: ${prev || "(none)"} -> ${connectionStatus}. ${formula || ""}`);
          Sentry.setTag("net.linkState", connectionStatus || "unknown");
        }
        this.setState({connectionStatus});
      });
    }
  }

  handleAppFullScreenChange() {
    const appFullScreen = isFullScreen();
    this.setState({appFullScreen, showBars: true});

    if (appFullScreen) {
      // Start hide timer when entering fullscreen
      this.showBarsTemporarily();
    } else {
      // Clear timer when exiting fullscreen - keep bars visible
      this.clearHideBarsTimer();
    }
  }

  handleUserActivityForBars() {
    // Only auto-hide when in app fullscreen mode
    if (this.state.appFullScreen) {
      this.showBarsTemporarily();
    }
  }

  showBarsTemporarily() {
    this.setState({showBars: true, barsAnimatingOut: false});
    this.clearHideBarsTimer();
    // Hide bars after 5 seconds of inactivity
    this.hideBarsTimer = setTimeout(() => {
      // Don't hide bars if mic is unmuted
      if (!this.state.muted) {
        return;
      }
      // Start fade-out animation
      this.setState({barsAnimatingOut: true});
      // Remove bars after animation completes (300ms)
      setTimeout(() => {
        this.setState({showBars: false, barsAnimatingOut: false});
      }, 300);
    }, 5000);
  }

  clearHideBarsTimer() {
    if (this.hideBarsTimer) {
      clearTimeout(this.hideBarsTimer);
      this.hideBarsTimer = null;
    }
  }

  checkPermission = (user) => {
    log.info(" :: Version :: ", version);
    user.role = getUserRole();
    user.isClient = true;
    if (user.role !== null) {
      api.fetchVHInfo(user.id).then((data) => {
        user.vhinfo = data;
      }).catch(err => {
        log.error('Error fetching VH info data: ', err?.message);
        user.vhinfo = {active: false, error: err?.message};
      }).finally(() => {
        user.allowed = !!user.vhinfo.active && user.role === userRolesEnum.user;
        // Show country dialog to all allowed users
        const skipDialog = sessionStorage.getItem(SKIP_COUNTRY_DIALOG_KEY) === "true" || localStorage.getItem(SKIP_COUNTRY_DIALOG_KEY) === "true";
        const shouldShowDialog = user.allowed && !skipDialog;
        if (shouldShowDialog) {
          this.setState({showCountryDialog: true});
        }
        this.initApp(user);
      });
    } else {
      alert("Access denied!");
      kc.logout();
      updateSentryUser(null);
    }
  };

  initApp = (user) => {
    initCrisp(user, this.props.i18n.language);

    if (!user.allowed) {
      this.setState({user});
      return;
    }

    JanusStream.setUser(user);
    JanusStream.onReconnectExhausted = () => {
      log.error("[client] broadcast reconnect exhausted after 30 attempts, exiting room");
      this.setState({reconnecting: false});
      this.exitRoom(false, () => {
        alert(this.props.t("oldClient.networkSettingsChanged"));
      });
    };
    this.initMQTT(user);

    const {t} = this.props;
    localStorage.setItem("question", false);
    localStorage.setItem("sound_test", false);
    localStorage.setItem("uuid", user.id);
    checkNotification();

    let system = navigator.userAgent;
    user.system = system;
    user.extra = {};

    let browser = platform.parse(system);
    if (!/Safari|Firefox|Chrome|Yandex Browser|Edge/.test(browser.name)) {
      alert(t("oldClient.browserNotSupported"));
      return;
    }

    geoInfo(`${GEO_IP_INFO}`, (data) => {
      setSentryGeo(user, data)
      user.ip = data && data.ip ? data.ip : "127.0.0.1";
      user.country = data && data.country ? data.country : "XX";

      this.setState({user});
      updateSentryUser(user);

      api.fetchAvailableRooms({with_num_users: true}).then(data => {
        const {rooms} = data;
        this.setState({rooms});
        // Set by SessionEndedDialog before the re-login redirect: return the user to the room
        const rejoin = sessionStorage.getItem(REJOIN_ROOM_KEY) === "true";
        sessionStorage.removeItem(REJOIN_ROOM_KEY);
        const devicesReady = this.initDevices();
        const {selected_room} = this.state;
        if (selected_room !== "") {
          const room = rooms.find((r) => r.room === selected_room);
          if (room) {
            user.room = selected_room;
            user.janus = room.janus;
            user.group = room.description;
            this.setState({delay: false, user});
            updateSentryUser(user);
            if (rejoin) {
              log.info("[client] rejoining room after re-login: ", selected_room);
              devicesReady.then(() => this.initClient(false));
            }
          } else {
            this.setState({selected_room: "", delay: false});
          }
        } else {
          this.setState({delay: false});
        }
      }).catch((err) => {
        log.error("[client] error initializing app", err);
        this.setState({appInitError: err});
      });
    });
  };

  initMQTT = (user) => {
    mqtt.init(user, (reconnected, error) => {
      if (error) {
        log.info("[client] MQTT disconnected");
        captureNetworkEvent("disconnected", "mqtt", {
          reconnectsInSession: this.reconnectsInSession,
          joinedAt: this.joinedAt,
          role: this.state.user && this.state.user.role,
        });
        this.setState({mqttOn: false});
        window.location.reload();
        alert("- Lost Connection to Arvut System -");
      } else if (reconnected) {
        this.setState({mqttOn: true});
        log.info("[client] MQTT reconnected");
      } else {
        this.setState({mqttOn: true});
        log.info("[client] MQTT connected", mqtt);
        mqtt.join("galaxy/users/notification");
        mqtt.join("galaxy/users/broadcast");
        mqtt.join("galaxy/users/" + user.id);

        mqtt.watch((message) => {
          this.handleCmdData(message);
        });

        // Studio mode: retained events, layout and guest (apps/StudioApp/studio.js)
        this.studioStore = new StudioStore((studioEvents) => this.setState({studioEvents}));
        this.studioStore.start();

        // Public chat
        mqtt.mq.on("MqttChatEvent", (data) => {
          let json = JSON.parse(data);
          if (json?.type === "client-chat") {
            this.chat.onChatMessage(json);
          }
        });

        // Private chat
        mqtt.mq.on("MqttPrivateMessage", (data) => {
          let message = JSON.parse(data);
          if (message?.type === "client-chat") {
            notifyMe("Arvut System", message.text, true);
          }
          //TODO: Make private dialog exchange
        });

        // Broadcast message
        mqtt.mq.on("MqttBroadcastMessage", (data) => {
          let message = JSON.parse(data);
          if (message?.type === "client-chat") {
            message.time = getDateString();
            notifyMe("Arvut System", message.text, true);
          } else {
            this.handleCmdData(message);
          }
        });

        // Notification message
        mqtt.mq.on("MqttNotificationMessage", (data) => {
          let message = JSON.parse(data);
          if(message?.type === "broadcast-message" && user.role === userRolesEnum.user) {
            const readed = localStorage.getItem("msg_id");
            if(readed !== message.id) {
              localStorage.setItem("msg_id" , message.id);
              this.setState({broadcast_message: message.text, show_message: true})
            }
          }
        });

        // Clients not authorized to app may see shidur only
        if (user.role !== userRolesEnum.user) {
          localStorage.setItem("room", "-1");
          this.setState({user});
          JanusStream.initStreaming( "str1");
        }
      }
    });
  };

  initClient = (reconnect) => {
    if (!reconnect) {
      this.conferenceReconnectAttempts = 0;
    }
    this.setState({delay: true});
    const {user, shidur} = this.state;
    if (this.state.janus) {
      this.state.janus.destroy();
    }
    api.fetchGxyServer(user).then((data) => {
      log.info("[client] Got Gxy Server: ", data);
      user.janus = data.janus;
      this.initJanus(user);
      JanusStream.setUser(user);
      if (!reconnect && shidur) {
        JanusStream.initStreaming();
      }
    }).catch((err) => {
      log.error("[client] Failed to fetch Gxy Server: ", err);
    })
  };

  reinitClient = () => {
    this.conferenceReconnectAttempts++;
    log.warn("[client] conference reconnect attempt: " + this.conferenceReconnectAttempts + "/30");
    // Send only one Sentry event per incident (first attempt); subsequent
    // retries stay visible in breadcrumbs via the log.warn above.
    if (this.conferenceReconnectAttempts === 1) {
      this.reconnectsInSession += 1;
      captureNetworkEvent("conference_reconnect", "mqtt", {
        attempt: this.conferenceReconnectAttempts,
        reconnectsInSession: this.reconnectsInSession,
        room: this.state.selected_room,
        joinedAt: this.joinedAt,
        role: this.state.user && this.state.user.role,
        isGroup: this.state.isGroup,
        shidur: this.state.shidur,
        numVU: this.state.numberOfVirtualUsers,
        feeds: (this.state.feeds || []).length,
        hasVideo: !!this.state.localVideoTrack,
      });
    }
    this.setState({reconnecting: true});

    if (this.conferenceReconnectAttempts > 30) {
      const failedAfter = this.conferenceReconnectAttempts;
      this.conferenceReconnectAttempts = 0;
      this.setState({reconnecting: false});
      this.exitRoom(false, () => {
        log.error("[client] conference reconnect failed after 30 attempts");
        captureNetworkEvent(
          "conference_reconnect_failed",
          "mqtt",
          {
            attempt: failedAfter,
            reconnectsInSession: this.reconnectsInSession,
            room: this.state.selected_room,
            joinedAt: this.joinedAt,
            role: this.state.user && this.state.user.role,
            isGroup: this.state.isGroup,
            shidur: this.state.shidur,
            numVU: this.state.numberOfVirtualUsers,
            feeds: (this.state.feeds || []).length,
            hasVideo: !!this.state.localVideoTrack,
          },
          "error"
        );
        alert(this.props.t("oldClient.networkSettingsChanged"));
      });
      return;
    }

    // Wait for MQTT to be available before calling initClient — otherwise
    // fetchGxyServer / janus.attach will time out silently.
    // The wait itself must not burn attempts (was a bug: every 5s recursion
    // bumped the counter and could exhaust all 30 retries just waiting).
    this._scheduleInitClient(0);
  };

  _scheduleInitClient = (waitedMs) => {
    if (mqtt.mq?.connected) {
      setTimeout(() => {
        this.initClient(true);
      }, 2000);
      return;
    }
    if (waitedMs >= 60000) {
      log.error("[client] MQTT didn't reconnect in 60s, trying initClient anyway");
      setTimeout(() => {
        this.initClient(true);
      }, 2000);
      return;
    }
    log.debug("[client] MQTT not connected yet, waiting...");
    setTimeout(() => this._scheduleInitClient(waitedMs + 1000), 1000);
  };

    iceFailed = (data) => {
      const {exit_room} = this.state;
      if(!exit_room && (data === "publisher" || data === "subscriber")) {
        captureNetworkEvent("ice_failed", data, {
          reconnectsInSession: this.reconnectsInSession,
          room: this.state.selected_room,
          joinedAt: this.joinedAt,
          role: this.state.user && this.state.user.role,
          isGroup: this.state.isGroup,
          shidur: this.state.shidur,
          numVU: this.state.numberOfVirtualUsers,
          feeds: (this.state.feeds || []).length,
          hasVideo: !!this.state.localVideoTrack,
        });
        log.warn("[client] iceFailed for: ", data, " - attempting silent reconnect");
        this.exitRoom(true, () => {
          this.reinitClient();
        });
      }
    };

  // Any critical failure during an active reconnect (attach/join/publish) must
  // not be silently swallowed, otherwise the client lands in a half-connected
  // state (e.g. subscriber ok but publisher lost) and the user never notices.
  // Roll the whole reinit forward via reinitClient — the attempts counter
  // caps at 30 and triggers the user-visible alert on exhaustion.
  _handleReconnectStepFailure = (where, err) => {
    if (!this.state.reconnecting) return false;
    log.warn("[client] " + where + " failed during reconnect, retrying reinit:", err && err.message);
    this.exitRoom(true, () => {
      this.reinitClient();
    });
    return true;
  };

  initJanus = (user) => {
    setSentryTag(user.janus)
    let janus = new JanusMqtt(user, user.janus, mqtt.clientId);
    janus.onStatus = (srv, status) => {
      if (status === "offline") {
        log.warn("[client] Janus Server - " + srv + " - Offline, attempting silent reconnect");
        this.exitRoom(true, () => {
          this.reinitClient();
        });
      }

      if (status === "error") {
        log.error("[client] Janus error, reconnecting...");
        this.exitRoom(true, () => {
          this.reinitClient();
        });
      }
    };

    let videoroom = new PublisherPlugin();
    videoroom.subTo = this.makeSubscription;
    videoroom.unsubFrom = this.unsubscribeFrom;
    videoroom.talkEvent = this.handleTalking;
    videoroom.iceFailed = this.iceFailed;

    let subscriber = new SubscriberPlugin();
    subscriber.onTrack = this.onRemoteTrack;
    subscriber.onUpdate = this.onUpdateStreams;
    subscriber.iceFailed = this.iceFailed;

    janus.init().then((data) => {
        log.info("[client] Janus init", data);

      janus.attach(videoroom).then((data) => {
        log.info("[client] Publisher Handle: ", data);
        this.joinRoom(false, janus, videoroom, user);
      }).catch((err) => {
        log.warn("[client] Publisher attach failed:", err && err.message);
        this._handleReconnectStepFailure("Publisher attach", err);
      });

      janus.attach(subscriber).then((data) => {
        this.setState({subscriber});
        log.info("[client] Subscriber Handle: ", data);
      }).catch((err) => {
        log.warn("[client] Subscriber attach failed:", err && err.message);
        this._handleReconnectStepFailure("Subscriber attach", err);
      });
    })
      .catch((err) => {
        log.error("[client] Janus init", err);
        this.exitRoom(true, () => {
          this.reinitClient();
        });
      });
  };

  initDevices = () => {
    const {t} = this.props;

    return devices.init((media, prevAudioDevice) => {
      this.setState({media});
      setTimeout(() => {
        if (media.audio.device) {
          if (media.audio.device !== prevAudioDevice) {
            // Active device was removed and replaced — re-acquire stream
            this.setAudioDevice(media.audio.device);
          }
        } else {
          log.warn("[client] No left audio devices");
          //FIXME: remove it from pc?
        }
        if (!media.video.device) {
          log.warn("[client] No left video devices");
          //FIXME: remove it from pc?
        }
      }, 1000);
    }).then((data) => {
      log.info("[client] init devices: ", data);
      const {audio, video} = data;
      if (audio.error && video.error) {
        alert(t("oldClient.noInputDevices"));
        this.setState({cammuted: true});
      } else if (audio.error) {
        alert("audio device not detected");
      } else if (video.error) {
        alert(t("oldClient.videoNotDetected"));
        this.setState({cammuted: true});
      }

      if (video.stream) {
        let myvideo = this.refs.localVideo;
        if (myvideo) myvideo.srcObject = video.stream;
      }

      const localVideoTrack = video?.stream ? video.stream?.getVideoTracks()[0] : null;
      const localAudioTrack = audio?.stream ? audio.stream?.getAudioTracks()[0] : null;

      this.setState({media: data, localVideoTrack, localAudioTrack});
    }).catch((err) => log.warn("[client] init devices failed:", err && err.message));
  };

  setVideoSize = (setting) => {
    devices.setVideoSize(setting).then((media) => {
      if (media.video.stream) {
        let myvideo = this.refs.localVideo;
        myvideo.srcObject = media.video.stream;
        this.setState({media, localVideoTrack: media.video.stream.getVideoTracks()[0]});
      }
    }).catch((err) => log.warn("[client] setVideoSize failed:", err && err.message));
  };

  setVideoDevice = (device) => {
    return devices.setVideoDevice(device).then((media) => {
      if (media.video.device) {
        let myvideo = this.refs.localVideo;
        myvideo.srcObject = media.video.stream;
        this.setState({media, localVideoTrack: media.video.stream.getVideoTracks()[0]});
      }
      return media;
    });
  };

  setAudioDevice = (device, cam_mute) => {
    log.debug("[client] setAudioDevice:", device, "muted:", this.state.muted);
    devices.setAudioDevice(device, cam_mute).then((media) => {
      if (media.audio.device) {
        this.setState({media, localAudioTrack: media.audio.stream.getAudioTracks()[0]});
        const {videoroom, muted} = this.state;
        log.debug("[client] setAudioDevice result: device:", media.audio.device, "videoroom:", !!videoroom, "enabled:", !muted);
        if (videoroom) {
          media.audio.stream.getAudioTracks()[0].enabled = !muted;
          // During camera mute the renegotiation is handled by videoroom.mute();
          // skip it here so Janus isn't re-offered (and the publisher event fired) twice.
          try { videoroom.audio(media.audio.stream, cam_mute); }
          catch (err) { log.warn("[client] videoroom.audio failed:", err && err.message); }
        }
      }
    }).catch((err) => log.warn("[client] setAudioDevice failed:", err && err.message));
  };

  selectRoom = (selected_room) => {
    const {rooms, user} = this.state;
    const room = rooms.find((r) => r.room === selected_room);
    const name = room.description;
    if (this.state.room === selected_room) {
      return;
    }
    localStorage.setItem("room", selected_room);
    user.room = selected_room;
    user.group = name;
    user.janus = room.janus;
    this.setState({selected_room, user});
    updateSentryUser(user);
    Sentry.setTag("gxy.room", String(selected_room));
  };

  joinRoom = (reconnect, janus, videoroom, user) => {
    this.setState({exit_room: false});
    let {selected_room, media, cammuted, isGroup} = this.state;
    const {video: {device}} = media;

    user.camera = !!device && cammuted === false;
    user.question = false;
    user.timestamp = Date.now();
    user.session = janus.sessionId;
    user.handle = videoroom.janusHandleId;

    this.setState({janus, videoroom, user, room: selected_room});

    this.micMute();

    const {id, timestamp, role, username} = user;
    const d = {id, timestamp, role, display: username, is_group: isGroup, is_desktop: true};

    videoroom.join(selected_room, d, user).then((data) => {
      log.info("[client] Joined respond :", data);
      // Mark the moment we are inside the room — used by network telemetry
      // events to compute gxy.uptimeBucket (lt5s / 5_30s / 30s_2m / ...).
      this.joinedAt = Date.now();
      Sentry.setTag("gxy.role", (user && user.role) || "unknown");

      // Feeds count with user role
      let feeds_count = userFeeds(data.publishers).length;
      if (feeds_count > 25) {
        alert(t("oldClient.maxUsersInRoom"));
        this.exitRoom(false);
        return;
      }

      const {id, room} = data;
      user.rfid = data.id;

      const {audio, video} = this.state.media;
      videoroom.publish(video.stream, audio.stream).then((json) => {
        user.extra.streams = json.streams;
        user.extra.isGroup = this.state.isGroup;

        const vst = json.streams.find((v) => v.type === "video" && v.h264_profile);
        if (vst && vst?.h264_profile !== "42e01f") {
          captureNetworkEvent("h264_profile", "publisher", {
            room: this.state.selected_room,
            joinedAt: this.joinedAt,
            role: user && user.role,
            isGroup: this.state.isGroup,
            h264_profile: vst.h264_profile,
            mid: vst.mid,
          }, "info");
        }

        this.conferenceReconnectAttempts = 0;
        this.setState({user, myid: id, delay: false, sourceLoading: false, reconnecting: false});
        updateSentryUser(user);
        updateGxyUser(user);

        mqtt.join("galaxy/room/" + selected_room);
        mqtt.join("galaxy/room/" + selected_room + "/chat", true);
        if (isGroup) {
          const bp = videoroom.setBitrate(600000);
          if (bp && typeof bp.catch === "function") {
            bp.catch((err) => log.debug("[client] setBitrate failed:", err && err.message));
          }
        }

        log.info("[client] Pulbishers list: ", data.publishers);

        this.makeSubscription(data.publishers);
        // Rejoined after a reconnect and the screen share is gone meanwhile.
        if (this.preScreenState && !this.screenFeed) this.exitScreenMode();

        // Safety watchdog: publish() resolves once the SDP answer is sent,
        // but the publisher can still fail to actually start sending media
        // (e.g. TURN not reachable). If ICE doesn't reach "connected" within
        // 15s, treat it as a silent publisher loss and retry.
        this._armPublisherWatchdog(videoroom);
      }).catch((err) => {
        log.error("[client] Publish error :", err);
        if (!this._handleReconnectStepFailure("Publish", err)) {
          this.exitRoom(false);
        }
      });
    }).catch((err) => {
      log.error("[client] Join error :", err);
      if (!this._handleReconnectStepFailure("Join", err)) {
        this.exitRoom(false);
      }
    });
  };

  _armPublisherWatchdog = (videoroom) => {
    if (this._publisherWatchdog) {
      clearTimeout(this._publisherWatchdog);
      this._publisherWatchdog = null;
    }
    this._publisherWatchdog = setTimeout(() => {
      this._publisherWatchdog = null;
      const pc = videoroom && videoroom.pc;
      const st = pc && pc.connectionState;
      if (this.state.videoroom !== videoroom) return;
      if (st === "connected") return;
      log.warn("[client] publisher watchdog: pc state=" + st + " after 15s, triggering reconnect");
      this.exitRoom(true, () => {
        this.reinitClient();
      });
    }, 15000);
  };

  exitRoom = (reconnect, callback) => {
    this.setState({delay: true, exit_room: true});
    const {videoroom} = this.state;

    if (!videoroom) {
      this.resetClient(reconnect, callback);
      return;
    }

    // videoroom.leave() is best-effort cleanup. During an iceFailed / MQTT
    // blip the ack can take up to 20s (janus-mqtt transaction timeout),
    // which freezes the whole reconnect chain (reinitClient never fires,
    // overlay never shows, publisher stays dead on the server). Race the
    // leave against a short timeout: whichever wins, we keep moving.
    let done = false;
    const proceed = () => {
      if (done) return;
      done = true;
      this.resetClient(reconnect, callback);
    };
    const fallbackMs = reconnect ? 3000 : 5000;
    setTimeout(() => {
      if (!done) log.warn("[client] leave timed out after " + fallbackMs + "ms, proceeding anyway");
      proceed();
    }, fallbackMs);
    videoroom.leave().then((data) => {
      log.info("[client] leave respond:", data);
      proceed();
    }).catch(() => {
      proceed();
    });
  };

  resetClient = (reconnect, callback) => {
    let {janus, room, shidur} = this.state;

    // Screen share: our screen publisher dies with the session anyway.
    this.stopScreenShare();
    this.screenFeedId = null;
    this.screenFeed = null;
    const preScreenState = this.preScreenState;
    // On reconnect keep preScreenState: rejoin re-detects the screen feed or exits screen mode.
    if (!reconnect) this.preScreenState = null;
    const screenReset = {screenFeed: null, screenStream: null, panelSource: null};
    if (!reconnect && preScreenState) {
      // Restore the panel state for the next room (broadcast is started by initClient).
      screenReset.shidur = preScreenState.shidur;
      screenReset.isKliOlamiShown = preScreenState.isKliOlamiShown;
      screenReset.currentLayout = preScreenState.currentLayout;
      shidur = shidur || preScreenState.shidur;
    }

    if (this._publisherWatchdog) {
      clearTimeout(this._publisherWatchdog);
      this._publisherWatchdog = null;
    }

    localStorage.setItem("question", false);

    const params = {with_num_users: true};
    api.fetchAvailableRooms(params).then(data => {
      const {rooms} = data;
      this.setState({rooms});
    }).catch((err) => {
      log.error("[client] Error exiting room", err);
    });

    mqtt.exit("galaxy/room/" + room);
    mqtt.exit("galaxy/room/" + room + "/chat");

    if (shidur && !reconnect) {
      JanusStream.destroy();
    }

    if (!reconnect && isFullScreen()) {
      toggleFullScreen();
    }

    if (janus) janus.destroy();

    this.setState({
      muted: false,
      question: false,
      feeds: [],
      mids: [],
      localAudioTrack: null,
      localVideoTrack: null,
      remoteFeed: null,
      videoroom: null,
      subscriber: null,
      janus: null,
      delay: reconnect,
      room: reconnect ? room : "",
      chatMessagesCount: 0,
      isSettings: false,
      sourceLoading: true,
      ...screenReset,
    });

    if (typeof callback === "function") callback();
  }

  // ---------------------------------------------------------------------------
  // Screen share
  //
  // Our screen is published by a second PublisherPlugin (this.screenroom) that
  // joins the same room as a separate participant with display.role "screen".
  // Camera and microphone stay untouched. Everybody (including us) detects the
  // screen feed in makeSubscription and switches the broadcast panel to it:
  // broadcast and quad are turned off and restored when the screen feed leaves.
  // Only one screen share per room: if two start at the same time, the one that
  // started earlier (display.timestamp) wins and the other stops itself.
  // ---------------------------------------------------------------------------

  startScreenShare = async () => {
    const {t} = this.props;
    const {janus, user, room} = this.state;
    if (!janus || !room || this.screenroom || this.screenFeed) return;
    if (!user || user.role === userRolesEnum.ghost || !isScreenShareSupported()) return;

    let capture;
    try {
      capture = await navigator.mediaDevices.getDisplayMedia({
        // Open the picker on the "Chrome tab" pane: a clip played in a tab gives
        // clean tab audio without the room's own sound.
        video: {displaySurface: "browser", frameRate: {ideal: SCREEN_SHARE_FPS, max: SCREEN_SHARE_FPS}, width: {max: SCREEN_SHARE_WIDTH}, height: {max: SCREEN_SHARE_HEIGHT}},
        audio: {
          echoCancellation: false, noiseSuppression: false, autoGainControl: false,
          // Chromium: don't capture the audio played by this tab (the room itself).
          restrictOwnAudio: true,
        },
        systemAudio: "include",
        // Sharing the room tab itself makes no sense (mirror effect + room audio).
        selfBrowserSurface: "exclude",
        preferCurrentTab: false,
        // Let the user switch the shared tab without stopping the share.
        surfaceSwitching: "include",
      });
    } catch (err) {
      log.info("[screen] getDisplayMedia cancelled/failed:", err && err.name);
      return;
    }

    // Somebody may have started sharing (or we left) while the picker was open.
    if (this.screenFeed || !this.state.janus || this.state.janus !== janus || this.screenroom) {
      capture.getTracks().forEach((tr) => tr.stop());
      if (this.screenFeed) alert(t("oldClient.screenShareTaken", {name: this.screenFeed.display?.display || ""}));
      return;
    }

    const vTrack = capture.getVideoTracks()[0];
    const aTrack = capture.getAudioTracks()[0];
    if (!vTrack) {
      capture.getTracks().forEach((tr) => tr.stop());
      return;
    }
    // No sound - no share: the user picked a window, didn't tick "Share audio",
    // or the OS can't capture system audio for the whole screen.
    if (!aTrack) {
      const surface = vTrack.getSettings ? vTrack.getSettings().displaySurface : "";
      capture.getTracks().forEach((tr) => tr.stop());
      log.info("[screen] no audio track captured, surface:", surface);
      alert(t("oldClient.screenShareNoAudio"));
      return;
    }
    // Encoder hint, see SCREEN_SHARE_CONTENT_HINT in consts.
    try { vTrack.contentHint = SCREEN_SHARE_CONTENT_HINT; } catch (_) { /* not supported */ }
    // Browser's own "Stop sharing" button.
    vTrack.onended = () => this.stopScreenShare();

    const screenroom = new PublisherPlugin();
    screenroom.subTo = () => {};
    screenroom.unsubFrom = () => {};
    screenroom.talkEvent = () => {};
    // Screen connection problems must not trigger a full room reconnect.
    screenroom.iceFailed = () => {
      if (this.screenroom !== screenroom) return;
      log.warn("[screen] screen publisher connection failed, stopping screen share");
      this.stopScreenShare();
    };

    this.screenroom = screenroom;
    this.screenCapture = capture;
    // Video-only preview for ourselves (no sound - we already hear it locally).
    this.setState({screenSharing: true, screenPreview: new MediaStream([vTrack])});

    try {
      await janus.attach(screenroom);
      if (this.screenroom !== screenroom) return;
      const d = {
        id: user.id, timestamp: Date.now(), role: SCREEN_SHARE_ROLE,
        display: user.username, is_group: false, is_desktop: true,
      };
      const meta = {owner: user.id, rfid: user.rfid, display: user.username};
      const data = await screenroom.join(room, d, meta);
      if (this.screenroom !== screenroom) return;
      this.screenFeedId = data && data.id;
      await screenroom.publish(new MediaStream([vTrack]), new MediaStream([aTrack]));
      log.info("[screen] screen share published, feed:", this.screenFeedId);
      await screenroom.setBitrate(SCREEN_SHARE_BITRATE)
        .catch((err) => log.warn("[screen] setBitrate failed:", err?.data?.error || err?.message || err));
      this.setScreenSenderParams(screenroom);
    } catch (err) {
      log.error("[screen] screen share failed:", err);
      if (this.screenroom === screenroom) {
        this.stopScreenShare();
        alert(t("oldClient.screenShareFailed"));
      }
    }
  };

  // Encoder hints for the screen video sender: own max bitrate (matching the Janus
  // cap) and prefer keeping the frame rate over the resolution.
  setScreenSenderParams = (screenroom) => {
    const sender = screenroom?.pc?.getSenders().find((s) => s.track && s.track.kind === "video");
    if (!sender || !sender.getParameters) return;
    try {
      const params = sender.getParameters();
      if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
      params.encodings[0].maxBitrate = SCREEN_SHARE_BITRATE;
      params.degradationPreference = SCREEN_SHARE_DEGRADATION;
      sender.setParameters(params).catch((err) => log.debug("[screen] setParameters failed:", err && err.message));
    } catch (err) {
      log.debug("[screen] setParameters threw:", err && err.message);
    }
  };

  stopScreenShare = () => {
    const screenroom = this.screenroom;
    const capture = this.screenCapture;
    this.screenroom = null;
    this.screenCapture = null;

    if (capture) {
      capture.getTracks().forEach((tr) => {
        tr.onended = null;
        try { tr.stop(); } catch (_) { /* already stopped */ }
      });
    }

    if (screenroom) {
      const janus = screenroom.janus;
      let done = false;
      const detach = () => {
        if (done) return;
        done = true;
        if (janus) {
          janus.detach(screenroom).catch((err) => log.debug("[screen] detach failed:", err && err.message));
        } else {
          screenroom.detach();
        }
      };
      // leave() is best-effort: don't wait for a slow ack too long.
      setTimeout(detach, SCREEN_SHARE_LEAVE_TIMEOUT);
      const lp = screenroom.roomId ? screenroom.leave() : null;
      if (lp && typeof lp.then === "function") {
        lp.then(detach, detach);
      } else {
        detach();
      }
    }

    if (this.state.screenSharing || this.state.screenPreview) this.setState({screenSharing: false, screenPreview: null});
  };

  // A screen feed appeared in the room (from makeSubscription).
  handleScreenFeed = (feed) => {
    const {t} = this.props;
    feed.display = parseDisplay(feed.display);
    const current = this.screenFeed;
    if (current && current.id === feed.id) return;

    if (current) {
      // Two simultaneous shares: the one that started first wins.
      const ts = (f) => f.display?.timestamp || 0;
      const newWins = ts(feed) < ts(current) || (ts(feed) === ts(current) && String(feed.id) < String(current.id));
      const loser = newWins ? current : feed;
      const winner = newWins ? feed : current;
      if (loser.id === this.screenFeedId && this.screenroom) {
        log.info("[screen] another screen share started first, stopping ours");
        this.stopScreenShare();
        alert(t("oldClient.screenShareTaken", {name: winner.display?.display || ""}));
      }
      if (!newWins) return;
      this.unsubscribeScreenFeed(current);
    }

    log.info("[screen] screen feed in room:", feed.id, feed.display);
    this.screenFeed = feed;
    this.setState({screenFeed: feed, screenStream: null});
    this.enterScreenMode();

    // Our own screen: nothing to subscribe to (we show a notice instead of a preview).
    if (feed.id === this.screenFeedId) return;
    const subscription = (feed.streams || [])
      .filter((st) => (st.type === "video" && st.codec === "h264") || (st.type === "audio" && st.codec === "opus"))
      .map((st) => ({feed: feed.id, mid: st.mid}));
    if (subscription.length > 0) this.subscribeTo(subscription);
  };

  unsubscribeScreenFeed = (feed) => {
    const {remoteFeed, subscriber} = this.state;
    if (!feed || feed.id === this.screenFeedId || !remoteFeed || !subscriber) return;
    const p = subscriber.unsub([{feed: feed.id}]);
    if (p && typeof p.catch === "function") {
      p.catch((err) => log.debug("[screen] unsub failed:", err && err.message));
    }
  };

  // The screen feed left the room.
  clearScreenFeed = () => {
    const feed = this.screenFeed;
    if (!feed) return;
    log.info("[screen] screen feed left:", feed.id);
    this.unsubscribeScreenFeed(feed);
    if (feed.id === this.screenFeedId) this.screenFeedId = null;
    this.screenFeed = null;
    this.setState({screenFeed: null, screenStream: null, panelSource: null});
    this.exitScreenMode();
  };

  // Show the shared screen in the broadcast panel: broadcast and quad off, split layout.
  enterScreenMode = () => {
    if (this.preScreenState) {
      // Already in screen mode (another screen feed or rejoin after reconnect).
      this.setState({panelSource: this.state.shidur ? "broadcast" : "screen"});
      return;
    }
    const {shidur, isKliOlamiShown, currentLayout} = this.state;
    this.preScreenState = {shidur, isKliOlamiShown, currentLayout};
    if (shidur) JanusStream.toggle("shidur");
    this.setState({
      shidur: false,
      isKliOlamiShown: false,
      currentLayout: "split", // not persisted, restored on exit
      attachedSource: true,
      panelSource: "screen",
    });
  };

  // Restore the panel state saved in enterScreenMode.
  exitScreenMode = () => {
    const prev = this.preScreenState;
    if (!prev) return;
    this.preScreenState = null;
    const {shidur, room, currentLayout} = this.state;
    const update = {isKliOlamiShown: prev.isKliOlamiShown, panelSource: null};
    // The user may have changed the layout meanwhile - keep his choice then.
    if (currentLayout === "split") update.currentLayout = prev.currentLayout;
    // If the user switched back to the broadcast during the share, it's already on.
    if (prev.shidur && !shidur && room !== "") {
      JanusStream.initStreaming();
      update.shidur = true;
    }
    this.setState(update);
  };

  // Somebody else shares and we watch the broadcast: switch the panel to the screen.
  showSharedScreen = () => {
    if (!this.screenFeed) return;
    if (this.state.shidur) {
      this.toggleShidur();
    } else {
      this.setState({panelSource: "screen"});
    }
  };

  handleScreenShareButton = () => {
    const {screenSharing, screenFeed, panelSource} = this.state;
    if (screenSharing) {
      this.stopScreenShare();
    } else if (screenFeed) {
      if (panelSource !== "screen") this.showSharedScreen();
    } else {
      this.startScreenShare();
    }
  };

  makeSubscription = (newFeeds) => {
    log.info("[client] makeSubscription", newFeeds);
    // Screen share feeds are not room participants: handle them separately.
    newFeeds.filter(isScreenFeed).forEach(this.handleScreenFeed);
    newFeeds = newFeeds.filter((feed) => !isScreenFeed(feed));
    const subscription = [];
    const {feeds: prevFeeds, muteOtherCams} = this.state;
    const prevFeedsMap = new Map(prevFeeds.map((f) => [f.id, f]));

    newFeeds.forEach((feed) => {
      const {id, streams} = feed;
      feed.display = JSON.parse(feed.display);
      const vst = streams.find((v) => v.type === "video" && v.h264_profile);
      if (vst) {
        feed.video = vst.h264_profile === "42e01f";
      } else {
        feed.video = !!streams.find((v) => v.type === "video" && v.codec === "h264");
      }
      feed.audio = !!streams.find((a) => a.type === "audio" && a.codec === "opus");
      feed.data = !!streams.find((d) => d.type === "data");
      feed.cammute = !feed.video;

      const prevFeed = prevFeedsMap.get(feed.id);
      const prevVideo = !!prevFeed && prevFeed.streams?.find((v) => v.type === "video" && v.codec === "h264");
      const prevAudio = !!prevFeed && prevFeed.streams?.find((a) => a.type === "audio" && a.codec === "opus");

      streams.forEach((stream) => {
        let hasVideo = !muteOtherCams && stream.type === "video" && stream.codec === "h264" && !prevVideo;
        const hasAudio = stream.type === "audio" && stream.codec === "opus" && !prevAudio;
        if (stream?.h264_profile && stream?.h264_profile !== "42e01f") {
          hasVideo = false;
        }

        if (hasVideo || hasAudio || stream.type === "data") {
          prevFeedsMap.set(feed.id, feed);
          subscription.push({feed: id, mid: stream.mid});
        }
      });
    });
    const feeds = Array.from(prevFeedsMap, ([k, v]) => v);
    this.setState({feeds: sortAndFilterFeeds(feeds)});
    if (subscription.length > 0) {
      this.subscribeTo(subscription);
      // Send question event for new feed, by notifying all room.
      // FIXME: Can this be done by notifying only the joined feed?
      setTimeout(() => {
        if (this.state.question || this.state.cammuted) {
          sendUserState(this.state.user);
        }
      }, 3000);
    }
  };

  makeSubscriptionAudioMode = () => {
    const subscription = [];
    const {feeds} = this.state;

    feeds.forEach(({id, streams}) => {
      streams
        .filter((s) => s.type === "video" && s.codec === "h264")
        .forEach((s) => subscription.push({feed: id, mid: s.mid}));
    });

    if (subscription.length > 0) this.subscribeTo(subscription);
  };

  subscribeTo = (subscription) => {
    if (this.state.remoteFeed) {
      this.state.subscriber.sub(subscription);
      return;
    }

    if (this.state.creatingFeed) {
      setTimeout(() => {
        this.subscribeTo(subscription);
      }, 500);
      return;
    }

    this.setState({creatingFeed: true});

    this.state.subscriber.join(subscription, this.state.room).then((data) => {
      log.info("[client] Subscriber join: ", data);

      this.onUpdateStreams(data.streams);

      this.setState({remoteFeed: true, creatingFeed: false});
    }).catch((err) => {
      log.warn("[client] Subscriber join failed:", err && err.message);
      this.setState({creatingFeed: false});
    });
  };

  handleTalking = (id, talking) => {
    const {feeds} = this.state;
    for (let i = 0; i < feeds.length; i++) {
      if (feeds[i] && feeds[i].id === id) {
        feeds[i].talking = talking;
      }
    }
    this.setState({feeds});
  };

  onUpdateStreams = (streams) => {
    const {mids} = this.state;
    log.debug("[client] Updated streams :", streams);
    for (let i in streams) {
      let mindex = streams[i]["mid"];
      //let feed_id = streams[i]["feed_id"];
      mids[mindex] = streams[i];
    }
    this.setState({mids});
  };

  onRemoteTrack = (track, stream, on) => {
    let mid = track.id;
    let feed = stream.id;
    log.info("[client] >> This track is coming from feed " + feed + ":", mid, track);
    if (on && this.screenFeed && String(this.screenFeed.id) === String(feed)) {
      // Audio and video of the screen feed share one MediaStream, played by ScreenShareView.
      this.setState({screenStream: stream});
      return;
    }
    if (on) {
      if (track.kind === "audio") {
        log.debug("[client] Created remote audio stream:", stream);
        let remoteaudio = this.refs["remoteAudio" + feed];
        if (remoteaudio) remoteaudio.srcObject = stream;
      } else if (track.kind === "video") {
        log.debug("[client] Created remote video stream:", stream);
        const remotevideo = this.refs["remoteVideo" + feed];
        if (remotevideo) remotevideo.srcObject = stream;
      }
    }
  };

  // Unsubscribe from feeds defined by |ids| (with all streams) and remove it when |onlyVideo| is false.
  // If |onlyVideo| is true, will unsubscribe only from video stream of those specific feeds, keeping those feeds.
  unsubscribeFrom = (ids, onlyVideo) => {
    const {feeds} = this.state;
    const idsSet = new Set(ids);
    if (!onlyVideo && this.screenFeed && idsSet.has(this.screenFeed.id)) {
      this.clearScreenFeed();
    }
    const streams = [];
    feeds
      .filter((feed) => idsSet.has(feed.id))
      .forEach((feed) => {
        if (onlyVideo) {
          // Unsubscribe only from one video stream (not all publisher feed).
          // Acutally expecting only one video stream, but writing more generic code.
          feed.streams
            .filter((stream) => stream.type === "video")
            .map((stream) => ({feed: feed.id, mid: stream.mid}))
            .forEach((stream) => streams.push(stream));
        } else {
          // Unsubscribe the whole feed (all it's streams).
          streams.push({feed: feed.id});
          log.info("[client] Feed " + JSON.stringify(feed) + " (" + feed.id + ") has left the room, detaching");
        }
      });
    // Send an unsubscribe request.
    const {remoteFeed} = this.state;
    if (remoteFeed !== null && streams.length > 0) {
      this.state.subscriber.unsub(streams);
    }
    if (!onlyVideo) {
      this.setState({feeds: feeds.filter((feed) => !idsSet.has(feed.id))});
    }
  };

  userState = (user) => {
    const {feeds} = this.state;
    const {camera, question, rfid} = user;

    for (let i = 0; i < feeds.length; i++) {
      if (feeds[i] && feeds[i].id === rfid) {
        feeds[i].cammute = !camera;
        feeds[i].question = question;
        this.setState({feeds});
        break;
      }
    }
  };

  handleCmdData = (data) => {
    const {user, cammuted, videoroom} = this.state;
    const {type, id, bitrate} = data;

    if (type === "client-reconnect" && user.id === id) {
      this.conferenceReconnectAttempts = 0;
      this.exitRoom(true, () => {
        this.reinitClient();
      });
    } else if (type === "client-reload" && user.id === id) {
      window.location.reload();
    } else if (type === "client-disconnect" && user.id === id) {
      this.exitRoom(false);
    } else if (type === "client-kicked" && user.id === id) {
      kc.logout();
      updateSentryUser(null);
    } else if (type === "client-question" && user.id === id) {
      this.handleQuestion();
    } else if (type === "client-mute" && user.id === id) {
      this.micMute();
    } else if (type === "video-mute" && user.id === id) {
      this.camMute(cammuted);
    } else if (type === "sound_test" && user.id === id) {
      user.sound_test = true;
      localStorage.setItem("sound_test", true);
      this.setState({user});
      updateSentryUser(user);
    } else if (type === "client-bitrate" && user.id === id) {
      const isGroup = bitrate !== 64000;
      user.extra.isGroup = isGroup;
      this.setState({isGroup, user});
      if (videoroom) {
        const bp = videoroom.setBitrate(bitrate);
        if (bp && typeof bp.catch === "function") {
          bp.catch((err) => log.debug("[client] setBitrate failed:", err && err.message));
        }
      }
    } else if (type === "audio-out") {
      this.handleAudioOut(data);
    } else if (type === "client-reload-all") {
      window.location.reload();
    } else if (type === "client-state") {
      this.userState(data.user);
    }
  };

  makeDelay = () => {
    this.setState({delay: true});
    setTimeout(() => {
      this.setState({delay: false});
    }, 3000);
  };

  handleQuestion = () => {
    const {question, user} = this.state;
    if (user.role === userRolesEnum.ghost) return;
    this.makeDelay();
    this.questionState(user, question);
  };

  questionState = (user, question) => {
    user.question = !question;

    localStorage.setItem("question", !question);
    this.setState({user, question: !question});

    updateSentryUser(user);
    updateGxyUser(user);
    sendUserState(user);
  };

  handleAudioOut = (data) => {
    JanusStream.streamGalaxy(data.status, 4, "");
    if (data.status) {
      // remove question mark when sndman unmute our room
      if (this.state.question) {
        this.handleQuestion();
      }
    }
  };

  camMute = (cammuted) => {
    const {videoroom, user} = this.state;

    if (user.role === userRolesEnum.ghost) return;
    this.makeDelay();

    const op = cammuted ? this.startLocalMedia(videoroom) : this.stopLocalMedia(videoroom);

    // Outside of a room there is nothing to report to the server.
    if (!videoroom) return;

    // Publish the ACTUAL resulting camera state (this.state.cammuted) instead of
    // the button intent. start/stopLocalMedia are async and may fail (no device,
    // permission denied, unsupported codec, ...), so reporting the intent could
    // leave the server with camera:true while no video is published (and vice
    // versa). Reading the real state after the operation settled keeps MQTT in sync.
    Promise.resolve(op).then(() => {
      this.publishCameraState();
    });
  };

  // Send the real local camera status over MQTT, derived from this.state.cammuted
  // (the single source of truth that gates the published video track), not from a
  // button press. cammuted === true  -> camera is off -> user.camera = false.
  publishCameraState = () => {
    const {user, cammuted} = this.state;
    const cameraOn = !cammuted;
    if (user.camera === cameraOn) return;
    user.camera = cameraOn;
    this.setState({user});
    updateSentryUser(user);
    updateGxyUser(user);
    sendUserState(user);
  };

  stopLocalMedia = (videoroom) => {
    const {media, cammuted} = this.state;
    if (cammuted) return Promise.resolve();
    log.info("[client] Stop local video stream");
    media?.video?.stream?.getTracks().forEach((t) => t.stop());
    devices?.audio_stream?.getTracks().forEach((t) => t.stop());
    const deviceId = media?.audio?.device || media?.audio?.devices?.[0]?.deviceId;
    if (deviceId) {
      this.setAudioDevice(deviceId, !!videoroom);
    }
    // Clear the video track reference so that MonitoringData stops probing it
    // with pc.getStats(track) after the track has been detached from the sender.
    return new Promise((resolve) => {
      this.setState({cammuted: true, media, localVideoTrack: null}, () => {
        if (videoroom) {
          try { videoroom.mute(true); }
          catch (err) { log.warn("[client] videoroom.mute(true) failed:", err && err.message); }
        }
        resolve();
      });
    });
  };

  startLocalMedia = (videoroom) => {
    const {media: {video: {devices, device} = {}}, cammuted,} = this.state;
    if (!cammuted) return Promise.resolve();
    log.info("[client] Bind local video stream");
    const deviceId = device || devices?.[0]?.deviceId;
    if (!deviceId) {
      log.warn("[client] No video device available to start local media");
      return Promise.resolve();
    }
    return this.setVideoDevice(deviceId).then((media) => {
      const stream = media?.video?.stream;
      const liveVideoTrack = stream?.getVideoTracks?.().some((t) => t.readyState === "live");
      // The camera is only really "on" if we obtained a live video track.
      if (!stream || !liveVideoTrack) {
        log.warn("[client] startLocalMedia: no live video track acquired, keeping camera muted");
        return;
      }
      if (videoroom) {
        try { videoroom.mute(false, stream); }
        catch (err) { log.warn("[client] videoroom.mute(false) failed:", err && err.message); }
      }
      return new Promise((resolve) => this.setState({cammuted: false}, resolve));
    }).catch((err) => log.warn("[client] setVideoDevice failed:", err && err.message));
  };

  micMute = () => {
    const {media: {audio: {stream}}, muted} = this.state;
    if (stream) {
      if (muted) this.micVolume();
      stream.getAudioTracks()[0].enabled = muted;
      devices.micMuted = !muted; // true when going muted, false when going unmuted
      muted ? devices.audio.context.resume() : devices.audio.context.suspend();
      this.setState({muted: !muted});
    }
  };

  micVolume = () => {
    const c = this.refs.canvas1;
    let cc = c.getContext("2d");
    let gradient = cc.createLinearGradient(0, 0, 0, 55);
    gradient.addColorStop(1, "green");
    gradient.addColorStop(0.35, "#80ff00");
    gradient.addColorStop(0.1, "orange");
    gradient.addColorStop(0, "red");
    devices.micLevel = (volume) => {
      log.trace("[client] volume: ", volume);
      cc.clearRect(0, 0, c.width, c.height);
      cc.fillStyle = gradient;
      cc.fillRect(0, c.height - volume * 300, c.width, c.height);
    };
  };

  otherCamsMuteToggle = () => {
    const {feeds, muteOtherCams, isAv1} = this.state;

    if (!muteOtherCams) {
      // Should hide/mute now all videos.
      this.unsubscribeFrom(
        feeds.map((feed) => feed.id),
        /* onlyVideo= */ true
      );
      this.camMute(/* cammuted= */ false);
      this.setState({videos: NO_VIDEO_OPTION_VALUE, isKliOlamiShown: false});
      JanusStream.setVideo(NO_VIDEO_OPTION_VALUE);
    } else {
      // Should unmute/show now all videos.
      this.makeSubscriptionAudioMode();
      this.camMute(/* cammuted= */ true);
      const videos = isAv1 ? VIDEO_IS_AV1_360P_OPTION_VALUE : VIDEO_360P_OPTION_VALUE;
      this.setState({videos, isKliOlamiShown: true});
      JanusStream.setVideo(videos);
    }

    this.setState({muteOtherCams: !muteOtherCams});
  };

  // ---- Studio mode ----------------------------------------------------------

  // Enter / update / leave the studio mode of our room. Called when the room or
  // the studio events change.
  syncStudio = () => {
    const {studioEvents, studioEvent: prev, room, user, shidur} = this.state;
    const event = room !== "" ? findEventForRoom(studioEvents, room) : null;
    if (!event && !prev) return;

    if (event && !prev) {
      log.info("[studio] enter event:", event.id, event.name);
      JanusStream.suspend(true);
      if (!this.studioStream) this.studioStream = new StudioStream(user, this.onStudioStream);
      if (shidur) this.studioStream.start(event);
    } else if (!event && prev) {
      log.info("[studio] leave event:", prev.id);
      if (this.studioStream) this.studioStream.stop();
      JanusStream.suspend(false);
      // On room exit the broadcast is restarted by the next join, not here.
      // suspend() closed the str session; with the broadcast off we still need
      // it back for the main quad.
      if (room !== "") {
        if (shidur) JanusStream.initStreaming();
        else JanusStream.initStrServer(null);
      }
    } else if (shidur) {
      // Same or another event: start() is a no-op when the str/mountpoints didn't change.
      this.studioStream.start(event);
    }

    this.setState({studioEvent: event});
    this.syncStudioGuest(event);
  };

  onStudioStream = (slot, stream) => {
    this.setState((state) => ({studioStreams: {...state.studioStreams, [slot]: stream}}));
  };

  isStudioGuest = (event = this.state.studioEvent) => {
    const {user} = this.state;
    return !!(event && event.guest && user && event.guest.id === user.id);
  };

  // The studio guest is forwarded from their room feed, so their mic must be on.
  // We remember that we unmuted it and mute it back when they go off air.
  syncStudioGuest = (event) => {
    const isGuest = this.isStudioGuest(event);
    if (isGuest && this.state.muted) {
      log.info("[studio] we are on air, unmute mic");
      this.studioUnmutedMic = true;
      this.micMute();
    } else if (!isGuest && this.studioUnmutedMic) {
      this.studioUnmutedMic = false;
      if (!this.state.muted) this.micMute();
    }
  };

  // Guest on air: forward our current feed (a reconnect gives a new feed id and
  // a new forward). Off air or out of the event: stop it.
  syncStudioForward = () => {
    const {studioEvent, videoroom, myid, room} = this.state;
    if (!this.isStudioGuest(studioEvent) || !videoroom || !myid) return this.studioForwarder.set(null);
    this.studioForwarder.set({plugin: videoroom, room: String(room), feedId: myid, slot: "guest", event: studioEvent});
  };

  // Neighbours of the studio guest hear them through the studio broadcast, so the
  // guest's feed in our room is muted locally (otherwise they would be heard twice).
  isStudioGuestFeed = (feed) => {
    const {studioEvent, room} = this.state;
    const guest = studioEvent && studioEvent.guest;
    return !!(guest && Number(guest.room) === Number(room) && feed?.display?.id === guest.id);
  };

  toggleShidur = () => {
    const {shidur, studioEvent} = this.state;
    if (studioEvent) {
      // In the studio mode the broadcast button turns the studio streams on/off.
      if (!this.studioStream) return;
      if (shidur) this.studioStream.stop();
      else this.studioStream.start(studioEvent);
      this.setState({shidur: !shidur});
      return;
    }
    const stateUpdate = {shidur: !shidur};
    // While a screen is shared, the panel shows either the broadcast or the screen.
    if (this.screenFeed) stateUpdate.panelSource = shidur ? "screen" : "broadcast";
    if (shidur) {
      JanusStream.toggle('shidur');
      this.setState(stateUpdate);
    } else {
      JanusStream.initStreaming();
      //stateUpdate.sourceLoading = true;
      this.setState(stateUpdate);
    }
  };

  toggleQuad = (isKliOlamiShown = !this.state.isKliOlamiShown) => {
    // JanusStream.toggle('quad');
    this.setState({isKliOlamiShown});
  }

  toggleUsersDisplays = () => {
    const hideUserDisplays = !this.state.hideUserDisplays
    localStorage.setItem("hideUserDisplays", hideUserDisplays);
    this.setState({hideUserDisplays});
  }

  updateLayout = (currentLayout) => {
    this.setState({currentLayout}, () => {
      localStorage.setItem("currentLayout", currentLayout);
    });
  };

  onChatMessage = () => {
    const {asideMsgCounter, chatMessagesCount} = this.state;
    asideMsgCounter.chat++;
    this.setState({chatMessagesCount: chatMessagesCount + 1, asideMsgCounter});
  };

  mapDevices = (devices) => {
    return devices.map(({label, deviceId}, i) => {
      return {key: i, text: label, value: deviceId};
    });
  };

  connectionColor = () => {
    switch (this.state.connectionStatus) {
      case LINK_STATE_INIT:
        return "grey";
      case LINK_STATE_GOOD:
        return null; // white.
      case LINK_STATE_MEDIUM:
        return "orange";
      case LINK_STATE_WEAK:
        return "red";
      default:
        return "grey";
    }
  };

  connectionLabel = () => {
    const {t} = this.props;
    switch (this.state.connectionStatus) {
      case LINK_STATE_GOOD:
        return t("oldClient.connectionGood");
      case LINK_STATE_MEDIUM:
        return t("oldClient.connectionMedium");
      case LINK_STATE_WEAK:
        return t("oldClient.connectionWeak");
      case LINK_STATE_INIT:
      default:
        return t("oldClient.connectionInit");
    }
  };

  openPip = async () => {
    if (this.state.pipOpen) return;
    try {
      await openPipWindow({width: 363, height: 240});
      setOnPipClose(() => this.setState({pipOpen: false}));
      this.setState({pipOpen: true});
    } catch (e) {
      log.error("[client] Failed to open picture-in-picture window", e);
    }
  };

  // Chrome opens PiP automatically on tab switch while camera/mic is captured (HTTPS only)
  registerAutoPip = () => {
    if (!isPipSupported() || !("mediaSession" in navigator)) return;
    try {
      navigator.mediaSession.setActionHandler("enterpictureinpicture", () => {
        if (!this.state.room || !this.state.attachedSource) return;
        this.openPip();
      });
    } catch (e) {
      // enterpictureinpicture action is not supported
    }
  };

  unregisterAutoPip = () => {
    try {
      navigator.mediaSession?.setActionHandler("enterpictureinpicture", null);
    } catch (e) {
    }
  };

  renderPip = () => {
    const {pipOpen, pipView, room, shidur, feeds, muteOtherCams, user, muted, cammuted} = this.state;
    if (!pipOpen) return null;

    const pipFeeds = sortAndFilterFeeds(feeds).map((feed) => ({
      id: feed.id,
      name: feed.display.display,
      cammute: feed.cammute || muteOtherCams,
      talking: feed.talking,
      getStream: () => this.refs["remoteVideo" + feed.id]?.srcObject,
    }));

    const content = (
      <PipContent
        view={pipView}
        setView={(view) => this.setState({pipView: view})}
        shidurOn={room !== "" && shidur}
        getShidurStream={() => JanusStream.videoMediaStream}
        feeds={pipFeeds}
        local={{
          name: user ? user.username : "",
          muted,
          cammuted,
        }}
        getLocalStream={() => this.refs.localVideo?.srcObject}
        micMute={this.micMute}
        backToTab={closePipWindow}
      />
    );

    const pipWindow = getPipWindow();
    return pipWindow ? createPortal(<CacheProvider value={getPipCache()}>{content}</CacheProvider>, pipWindow.document.body) : null;
  };

  renderLocalMedia = (width, height, index, isGroup) => {
    const {user, cammuted, question, muted, reconnecting} = this.state;
    const userName = user ? user.username : "";
    const {t} = this.props;

    return (
      <div className={classNames("video", {"hidden": this.context.hideSelf})} key={index}>
        {this.renderVideoOverlay(!muted, question, cammuted, userName, isGroup, true)}

        {reconnecting && (
          <div style={{
            position: "absolute", top: 0, left: 0, width: "100%", height: "100%",
            background: "rgba(0,0,0,0.78)", zIndex: 2,
            display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center",
            gap: "10px", color: "#fff", textAlign: "center", padding: "8px",
          }}>
            <CircularProgress size={28} style={{color: "#ffb300"}} />
            <span style={{fontWeight: 700, fontSize: "1.5em", lineHeight: 1.3}}>
              {t("oldClient.reconnectingTitle")}
            </span>
            {/* <span style={{fontSize: "1.2em", opacity: 0.85, lineHeight: 1.3}}>
              {t("oldClient.reconnectingHint")}
            </span> */}
          </div>
        )}

        {this.renderVideo(cammuted, "localVideo", width, height)}
      </div>
    );
  }

  renderMedia = (feed, width, height, layout) => {
    const {id, talking, question, cammute, display: {display: userName, is_group: isGroup}} = feed;
    const {muteOtherCams} = this.state;
    const muteCamera = cammute || muteOtherCams;

    const videoId = "video" + id;
    const remoteVideoId = "remoteVideo" + id;
    const remoteAudioId = "remoteAudio" + id;

    return (
      <div className={classNames("video", {"is-double-size": isGroup && layout !== "equal"})} key={"v" + id}
           ref={videoId} id={videoId}>
        {this.renderVideoOverlay(talking, question, muteCamera, userName, isGroup)}

        {this.renderVideo(muteCamera, remoteVideoId, width, height)}

        <audio
          key={"a" + id}
          ref={remoteAudioId}
          id={remoteAudioId}
          muted={this.isStudioGuestFeed(feed)}
          autoPlay={true}
          controls={false}
          playsInline={true}
        />
      </div>
    );
  };

  renderVideoOverlay = (talking, question, muteCamera, userName, isGroup, isLocal = false) => {
    const { hideUserDisplays } = this.state;

    return (
      <div className={classNames("video__overlay", { "talk-frame": talking })}>
        {question ? (
          <div className="question">
            <svg viewBox="0 0 50 50">
              <text x="25" y="25" textAnchor="middle" alignmentBaseline="central" dominantBaseline="central">
                &#xF128;
              </text>
            </svg>
          </div>
        ) : (
          ""
        )}
        {muteCamera &&
          <div className="camera-off-name">
              <span>{userName}</span>
          </div>
        }
        <div className="video__title">
          {!talking ? <Icon name="microphone slash" size="small" color="red" /> : ""}
          {isGroup ? <Icon name="group" size="small" style={{ margin: "0 .7em 0 .7em" }} /> : ""}
          {!muteCamera && !hideUserDisplays && (
            <Popup
              content={userName}
              mouseEnterDelay={200}
              mouseLeaveDelay={500}
              on="hover"
              trigger={<span className="title-name">{userName}</span>}/>
          )}
          {isLocal && (
            <Popup
              content={this.connectionLabel()}
              mouseEnterDelay={200}
              mouseLeaveDelay={500}
              on="hover"
              trigger={
                <Icon style={{marginLeft: "0.3rem"}} name="signal" size="small" color={this.connectionColor()} />
              }
            />
          )}
        </div>
      </div>
    );
  };

  renderVideo = (cammuted, id, width, height) =>
    <video
      className={classNames("", {hidden: cammuted})}
      ref={id}
      id={id}
      width={width}
      height={height}
      autoPlay={true}
      controls={false}
      muted={true}
      playsInline={true}
    />;

  renderBottomBar = (layout, otherFeedHasQuestion) => {
    const {t} = this.props;
    const {
      cammuted,
      delay,
      muteOtherCams,
      muted,
      question,
      room,
      shidur,
      sourceLoading,
      user,
      premodStatus,
      media,
      isKliOlamiShown,
      mqttOn,
      screenSharing,
      screenFeed,
      panelSource,
    } = this.state;

    let screenShareMode = "start";
    if (screenSharing) screenShareMode = "stop";
    else if (screenFeed) screenShareMode = panelSource === "screen" ? "busy" : "show";

    return (
      <AppBar position="static" color="default">
        <Toolbar className="bottom-toolbar" variant="dense">
          <ButtonGroup variant="contained" className={classNames("bottom-toolbar__item")} disableElevation>
            <Mute t={t} action={this.micMute.bind(this)} isOn={muted} ref="canvas1"/>
            <MuteVideo
              t={t}
              action={this.camMute.bind(this)}
              disabled={media.video.device === null || delay}
              isOn={cammuted}
            />
          </ButtonGroup>

          <ButtonGroup className={classNames("bottom-toolbar__item")} variant="contained" disableElevation>
            <Fullscreen t={t} isOn={isFullScreen()} action={toggleFullScreen}/>
            <KliOlamiToggle isOn={isKliOlamiShown} action={this.toggleQuad}/>
            <CloseBroadcast
              t={t}
              isOn={shidur}
              action={this.toggleShidur.bind(this)}
              disabled={room === "" || sourceLoading}
            />
            <ShowSelfBtn/>
            {(isScreenShareSupported() || screenFeed) && (
              <ScreenShare
                mode={screenShareMode}
                name={screenFeed?.display?.display}
                action={this.handleScreenShareButton}
                disabled={room === "" || sourceLoading || user?.role === userRolesEnum.ghost || (screenShareMode === "start" && !isScreenShareSupported())}
              />
            )}
            <Layout
              t={t}
              active={layout}
              action={this.updateLayout.bind(this)}
              disabled={room === "" || sourceLoading}
              iconDisabled={sourceLoading}
            />
            <AudioMode t={t} action={this.otherCamsMuteToggle.bind(this)} isOn={muteOtherCams} />
          </ButtonGroup>

          <ButtonGroup className={classNames("bottom-toolbar__item")} variant="contained" disableElevation>
            <AskQuestion
              t={t}
              isOn={!!question}
              disabled={!mqttOn || premodStatus || !media.audio.device || delay || otherFeedHasQuestion}
              action={this.handleQuestion.bind(this)}
            />
            <Vote t={t} id={user?.id} disabled={!user || !user.id || room === ""} />
          </ButtonGroup>

          <ButtonMD
            onClick={() => this.exitRoom(false)}
            variant="contained"
            color="error"
            className={classNames("bottom-toolbar__item")}
            disableElevation
          >
            {t("oldClient.leave")}
          </ButtonMD>
        </Toolbar>
      </AppBar>
    );
  };

  toggleRightAside = (name) => {
    const {rightAsideName: oldName, asideMsgCounter} = this.state;
    const rightAsideName = name === oldName ? null : name;

    if (asideMsgCounter[name]) asideMsgCounter[name] = 0;

    this.setState({rightAsideName, asideMsgCounter});
  };

  toggleLeftAside = (name) => {
    const {leftAsideName: oldName, asideMsgCounter} = this.state;
    const leftAsideName = name === oldName ? null : name;

    if (asideMsgCounter[name]) asideMsgCounter[name] = 0;

    this.setState({leftAsideName, asideMsgCounter});
  };

  renderRightAside = () => {
    const {t, theme} = this.props;
    const {user, room, rightAsideName, isRoomChat} = this.state;

    let content;
    let displayChat = "none";

    if (rightAsideName === "chat" || rightAsideName === "support") {
      displayChat = "block";
    }

    if (rightAsideName === "question") {
      content = <SendQuestionContainer user={user} />;
    }

    return (
      <Grid item xs={3} size={3} style={{backgroundColor: this.props.theme.palette.background.paper, display: !rightAsideName ? "none" : undefined}}>
        {content}
        <Box style={{display: displayChat, height: "100%"}}>
          <VirtualChat
            t={t}
            ref={(chat) => {this.chat = chat;}}
            visible={rightAsideName === "chat"}
            room={room}
            user={user}
            onCmdMsg={this.handleCmdData}
            onNewMsg={this.onChatMessage}
            room_chat={isRoomChat}
            setIsRoomChat={this.setIsRoomChat}
          />
        </Box>
      </Grid>
    );
  };

  handleAsideResize = (incr) => {
    const {leftAsideSize, rightAsideName, leftAsideName} = this.state;

    const size = incr ? leftAsideSize + 1 : leftAsideSize - 1;

    const rightName = size > 3 ? null : rightAsideName;

    const leftName = size > 3 ? leftAsideName : null;

    this.setState({leftAsideSize: size, rightAsideName: rightName, leftAsideName: leftName});
  };

  renderTopBar = () => {
    const {t, i18n} = this.props;
    const {user, asideMsgCounter, leftAsideName, rightAsideName, isOpenTopMenu} = this.state;

    return (
      <AppBar color="default" position="static">
        <Toolbar className="top-toolbar">
          <TopMenu
            t={t}
            openSettings={() => this.setState({isSettings: true})}
            open={isOpenTopMenu}
            setOpen={(isOpen) => this.setState({isOpenTopMenu: isOpen})}
            user={user}
            i18n={i18n}
          />
          {this.state.studioEvent && (
            <Typography
              component="span"
              className="top-toolbar__item top-toolbar__studio"
              title={this.state.studioEvent.name}
            >
              ● {this.state.studioEvent.name}
            </Typography>
          )}
          <ButtonMD
            color="info"
            variant="contained"
            onClick={() => window.open(`${PAY_USER_FEE}` + i18n.language, "_blank")}
            className="top-toolbar__item"
            disableElevation
            size="small"
          >
            {t("oldClient.myProfile")}
          </ButtonMD>
          { user?.allowed && (
            <>
              <ButtonGroup
                variant="outlined"
                color="primary"
                size="small"
                disableElevation
                className={classNames("top-toolbar__item", "top-toolbar__toggle")}
              >
                <Badge color="error" badgeContent={asideMsgCounter.drawing} showZero={false} overlap="circular">
                  <ButtonMD
                    variant={leftAsideName === "drawing" ? "contained" : "outlined"}
                    onClick={() => this.toggleLeftAside("drawing")}
                    disableElevation
                  >
                    {t("oldClient.drawing")}
                  </ButtonMD>
                </Badge>
                <ButtonMD
                  variant={leftAsideName === "material" ? "contained" : "outlined"}
                  onClick={() => this.toggleLeftAside("material")}
                >
                  {t("oldClient.material")}
                </ButtonMD>
              </ButtonGroup>

              <Typography variant="h6" align="center" className={classNames("top-toolbar__item", "top-toolbar__title")}>
                {user?.group}
              </Typography>

              <ButtonGroup
                variant="outlined"
                color="primary"
                size="small"
                disableElevation
                className={classNames("top-toolbar__item", "top-toolbar__toggle")}
              >
                <Badge badgeContent={asideMsgCounter.chat} showZero={false} color="error" overlap="circular">
                  <ButtonMD
                    variant={rightAsideName === "chat" ? "contained" : "outlined"}
                    onClick={() => {
                      this.toggleRightAside("chat");
                      this.setState({isRoomChat: true});
                    }}
                    disableElevation
                  >
                    {t("oldClient.chat")}
                  </ButtonMD>
                </Badge>
                <ButtonMD
                  onClick={() => this.toggleRightAside("question")}
                  variant={rightAsideName === "question" ? "contained" : "outlined"}
                >
                  {t("oldClient.sendQuestion")}
                </ButtonMD>
              </ButtonGroup>
            </>)
          }

          <CookieSettings />
          <Support />
          <Donations />
        </Toolbar>
      </AppBar>
    );
  };

  renderLeftAside = () => {
    const {leftAsideName, leftAsideSize} = this.state;
    const {i18n: {language}, theme,} = this.props;

    if (!leftAsideName || leftAsideSize < 3) {
      return null;
    }

    let content;
    if (leftAsideName === "material") {
      // Add key to force remount when toggled
      content = <StudyMaterialsWidget key="study-materials" language={language} apiUrl={process.env.REACT_APP_STUDY_MATERIALS_API_URL || "http://10.66.1.76:8080"} />;
    } else if (leftAsideName === "drawing") {
      content = (
        <iframe
          title={"classboard"}
          src={`https://www.kab.tv/classboard/classboard.php?lang=${sketchesByLang[language]}`}
          style={{width: "100%", height: "100%", padding: "1rem"}}
          frameBorder="0"
        />
      );
    }

    return (
      <Grid
        item
        xs={3}
        size={3}
        style={{
          backgroundColor: theme.palette.background.paper,
          height: '100%',
          overflow: 'auto',
          display: 'flex',
          flexDirection: 'column'
        }}
      >
        {
          //buttons for resize tab (if want open study materials on browser tab)
          false ? (
            <ButtonGroup>
              <IconButton onClick={() => this.handleAsideResize(false)} size="large">
                <ChevronLeft />
              </IconButton>
              <IconButton onClick={() => this.handleAsideResize(true)} disabled={leftAsideSize > 7} size="large">
                <ChevronRight />
              </IconButton>
            </ButtonGroup>
          ) : null
        }
        {content}
      </Grid>
    );
  };

  isScreenShown = () => {
    const {room, screenFeed, panelSource} = this.state;
    return !!room && !!screenFeed && panelSource === "screen";
  };

  renderNewVersionContent = (layout, isDeb, source, otherFeedHasQuestion, noOfVideos, remoteVideos) => {
    const {i18n} = this.props;
    const {attachedSource, chatVisible, room, shidur, user, rightAsideName, leftAsideSize, leftAsideName, isKliOlamiShown, kliOlamiAttached, screenFeed, screenStream, screenPreview} = this.state;

    const notApproved = user && user.role !== userRolesEnum.user;

    // Shared screen replaces the broadcast (and quad) in the broadcast panel.
    const showScreen = this.isScreenShown();
    const isMyScreen = !!screenFeed && screenFeed.id === this.screenFeedId;
    const screenView = showScreen && (
      <ScreenShareView
        key="screen"
        stream={isMyScreen ? screenPreview : screenStream}
        isMine={isMyScreen}
        name={screenFeed?.display?.display}
        onStop={this.stopScreenShare}
        isDoubleSize={"double" === layout}
      />
    );
    const panelContent = showScreen ? screenView : source;

    const {studioEvent, studioStreams} = this.state;
    const kliOlami = !!room && isKliOlamiShown && (
      <QuadStream
        // Remount when switching to/from the studio quad (different stream source).
        key={studioEvent ? "studio-quad" : "quad"}
        stream={studioEvent ? studioStreams.quad || null : undefined}
        close={() => this.toggleQuad(false)}
        toggleAttach={(val = !kliOlamiAttached) => this.setState({kliOlamiAttached: val})}
        attached={kliOlamiAttached}
        isDoubleSize={"double" === layout}
      />
    );

    const noBroadcastPanel = layout !== "split" || (!showScreen &&
      (((room === "" || !shidur) || !attachedSource) && (!isKliOlamiShown || !kliOlamiAttached)));

    return (
      <div className={classNames("vclient", {
        "vclient--chat-open": chatVisible,
        "hide-cursor": !this.state.showBars,
        "bars-animating-out": this.state.barsAnimatingOut
      })}>
        {this.state.showBars && this.renderTopBar(isDeb)}

        <Grid container className="vclient__main">
          {this.renderLeftAside()}
          <Grid
            item
            xs={12 - (!leftAsideName ? 0 : 3) - (!rightAsideName ? 0 : 3)}
            size={12 - (!leftAsideName ? 0 : 3) - (!rightAsideName ? 0 : 3)}
            style={{display: "flex", flexDirection: "column", overflow: "hidden"}}
          >
            <div
              className={`
                  vclient__main-wrapper
                  no-of-videos-${noOfVideos}
                  layout--${layout}
                  broadcast--${(room !== "" && shidur) || showScreen ? "on" : "off"}
                  broadcast--${!attachedSource && !showScreen ? "popup" : "inline"}
                  kli-olami--${isKliOlamiShown ? "on" : "off"}
                  kli-olami--${!kliOlamiAttached ? "popup" : "inline"}
                  ${noBroadcastPanel ? "no-broadcast-panel" : ""}
              `}
            >
              <div className="broadcast-panel">
                <div className="broadcast__wrapper">
                  {layout === "split" && !notApproved && panelContent}
                  {layout === "split" && !notApproved && !showScreen && kliOlami}
                </div>
              </div>

              <div className="videos-panel">
                <div className="videos__wrapper">
                  {(layout === "equal" || layout === "double" || notApproved) && panelContent}
                  {(layout === "equal" || layout === "double" || notApproved) && !showScreen && kliOlami}
                  {!notApproved && remoteVideos}
                </div>
              </div>
            </div>
            {this.state.showBars && !notApproved && this.renderBottomBar(layout, otherFeedHasQuestion)}
          </Grid>

          {this.renderRightAside()}
        </Grid>
      </div>
    );
  };

  renderNotAllowed = (isDeb) => {
    const {user} = this.state;

    return (
      <div className={classNames("vclient", {
        "hide-cursor": !this.state.showBars,
        "bars-animating-out": this.state.barsAnimatingOut
      })}>
        {this.state.showBars && this.renderTopBar(isDeb)}
        <OnboardingDoor user={user} />
      </div>
    );
  }

  updateUserRole = () => {
    //getUser(this.checkPermission);
  };

  setIsRoomChat = (isRoomChat) => this.setState({isRoomChat});

  setVideos = (videos, isAv1 = this.state.isAv1) => this.setState({videos, isAv1});

  setAudio(audios, text) {
    this.setState({audios: {audios, text}});
    JanusStream.setAudio(audios, text);
  }

  render() {
    const {
      show_message,
      broadcast_message,
      show_notification,
      delay,
      appInitError,
      attachedSource,
      cammuted,
      currentLayout,
      feeds,
      media,
      muteOtherCams,
      myid,
      numberOfVirtualUsers,
      room,
      rooms,
      selected_room,
      shidur,
      user,
      videos,
      isAv1,
      isSettings,
      audios,
      shidurForGuestReady,
      isGroup,
      hideUserDisplays,
      isKliOlamiShown,
      kliOlamiAttached
    } = this.state;

    if (appInitError) {
      return (
        <Fragment>
          <h1>Error Initializing Application</h1>
          {`${appInitError}`}
        </Fragment>
      );
    }

    const notApproved = user && user.role !== userRolesEnum.user;
    const width = "134";
    const height = "100";
    const layout = room === "" || currentLayout;

    let source;

    //in chrome must be any event for audio autorun https://developers.google.com/web/updates/2017/09/autoplay-policy-changes
    if (!shidurForGuestReady && notApproved) {
      source = (
        <Grid container justifyContent="center" style={{height: "100%", fontSize: "100em"}}>
          <IconButton onClick={() => this.setState({shidurForGuestReady: true})} size="large">
            <PlayCircleOutline style={{fontSize: "20em", color: grey[200]}} />
          </IconButton>
        </Grid>
      );
    } else if (room !== "" && shidur && this.state.studioEvent) {
      const {studioEvent, studioStreams} = this.state;
      source = (
        <StudioBroadcast
          streams={studioStreams}
          layout={studioEvent.layout}
          guest={studioEvent.guest}
          onAir={studioEvent.onAir}
          isGuest={this.isStudioGuest()}
        />
      );
    } else if ((room !== "" && shidur) || notApproved) {
      source = (
        <VirtualStreaming
          attached={attachedSource}
          openPip={this.openPip}
          closeShidur={this.toggleShidur}
          setVideo={this.setVideos.bind(this)}
          setDetached={() => {
            this.setState({attachedSource: false});
          }}
          setAttached={() => {
            this.setState({attachedSource: true});
          }}
          videos={videos}
          isAv1={isAv1}
          setAudio={this.setAudio.bind(this)}
          audios={audios.audios}
          isDoubleSize={"double" === layout}
        />
      );
    }

    let otherFeedHasQuestion = false;
    let localPushed = false;
    let groupsNum = 0;
    let remoteVideos = sortAndFilterFeeds(feeds).reduce((result, feed) => {
      const {question, id} = feed;
      otherFeedHasQuestion = otherFeedHasQuestion || (question && id !== myid);

      if (!localPushed && ((!feed.display.is_group && isGroup) ||
          (feed.display.is_group === isGroup && feed.display.timestamp >= user.timestamp))) {
        localPushed = true;
        for (let i = 0; i < parseInt(numberOfVirtualUsers, 10); i++) {
          result.push(this.renderLocalMedia(width, height, i, isGroup));
        }
      }

      if (feed.display.is_group) {
        groupsNum += 1;
      }

      result.push(this.renderMedia(feed, width, height, layout));
      return result;
    }, []);

    if (!localPushed) {
      for (let i = 0; i < parseInt(numberOfVirtualUsers, 10); i++) {
        remoteVideos.push(this.renderLocalMedia(width, height, i, isGroup));
      }
    }

    const groupMultiplier = "equal" === layout ? 0 : 3;
    let noOfVideos = remoteVideos.length + groupMultiplier * groupsNum;
    if (this.context.hideSelf)
      noOfVideos -= 1;

    if ((room !== "" && shidur && attachedSource) || this.isScreenShown()) {
      if ("double" === layout) {
        noOfVideos += 4;
      } else if ("equal" === layout) {
        noOfVideos += 1;
      }
    }

    if (isKliOlamiShown && kliOlamiAttached) {
      if ("double" === layout) {
        noOfVideos += 4;
      } else if ("equal" === layout) {
        noOfVideos += 1;
      }
    }

    let login = <LoginPage user={user} checkPermission={this.checkPermission} loading={true} />;

    const isDeb = new URL(window.location.href).searchParams.has("deb");

    let content = user?.allowed ?
      this.renderNewVersionContent(layout, isDeb, source, otherFeedHasQuestion, noOfVideos, remoteVideos) :
      this.renderNotAllowed(isDeb);

    return (
      <Fragment>
        {this.renderPip()}
        <PopUp show={show_notification} setClose={() => this.setState({show_notification: false})}/>
        <MobileAppPopup/>
        <SessionEndedDialog inRoom={Boolean(room)}/>
        <BroadcastNotification show={show_message} msg={broadcast_message} setClose={() => this.setState({show_message: false})} />
        <CountrySelectionDialog
          isOpen={this.state.showCountryDialog}
          onClose={() => this.setState({showCountryDialog: false})}
        />
        {user?.allowed && Boolean(room) && (
          <SettingsJoined
            userDisplay={user.display}
            isOpen={isSettings}
            audio={media.audio}
            video={media.video}
            closeModal={() => this.setState({isSettings: false, isOpenTopMenu: false})}
            setAudio={this.setAudio.bind(this)}
            videoLength={media.video?.devices.length}
            audioModeChange={this.otherCamsMuteToggle}
            isAudioMode={muteOtherCams}
            audioDevice={media.audio?.device}
            setAudioDevice={this.setAudioDevice.bind(this)}
            audios={audios.audios}
            hideUserDisplays={hideUserDisplays}
            toggleUsersDisplays={this.toggleUsersDisplays.bind(this)}
          />
        )}
        {user?.allowed && !Boolean(room) && (
          <Settings
            user={user}
            rooms={rooms}
            selectRoom={this.selectRoom.bind(this)}
            selectedRoom={selected_room}
            initClient={this.initClient.bind(this)}
            isAudioMode={muteOtherCams}
            isGroup={isGroup}
            setAudioDevice={this.setAudioDevice.bind(this)}
            setVideoDevice={this.setVideoDevice.bind(this)}
            settingsChange={this.setVideoSize}
            audioModeChange={this.otherCamsMuteToggle}
            handleGroupChange={() => this.setState({isGroup: !isGroup})}
            audio={media.audio}
            video={media.video}
            cammuted={cammuted}
            videoDevice={media.video?.device}
            audioDevice={media.audio?.device}
            videoLength={media.video?.devices.length}
            videoSettings={JSON.stringify(media.video.setting)}
            delay={delay}
            startLocalMedia={this.startLocalMedia.bind(this)}
            stopLocalMedia={this.stopLocalMedia.bind(this)}
            hideUserDisplays={hideUserDisplays}
            toggleUsersDisplays={this.toggleUsersDisplays.bind(this)}
          />
        )}
        {user ? content : login}
      </Fragment>
    );
  }
}

VirtualMqttClient.contextType = GlobalOptionsContext
const WrappedClass = withTranslation()(VirtualMqttClient);

function WrapperWithTheme() {
  const theme = useTheme();
  return <WrappedClass theme={theme} />;
}

export default class WrapperForThemes extends React.Component {
  render() {
    return (
      <ThemeSwitcher>
        <GlobalOptions>
          <WrapperWithTheme/>
        </GlobalOptions>
      </ThemeSwitcher>
    );
  }
}
