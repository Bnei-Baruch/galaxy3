// Guest on air: shared by the Events tab (stop event) and the On-air tab.
import mqtt from "../../../shared/mqtt";
import {publishGuest} from "../studio";

export const userName = (u) => (u ? u.display || u.name || u.username || u.id : "");

// Users of |activeRooms| (api.fetchActiveRooms) enriched with their room data,
// which /rooms keeps on the room, not on the user.
export const roomUsers = (activeRooms) => {
  const out = [];
  (activeRooms || []).forEach((r) =>
    (r.users || []).forEach((u) =>
      out.push({...u, room: r.room, janus: u.janus || r.janus, room_name: r.description})
    )
  );
  return out;
};

export const sendRoomCommand = (type, u, extra = {}) => {
  if (!u) return;
  const cmd = {
    type,
    room: u.room,
    status: true,
    id: u.id,
    user: {camera: u.camera, question: u.question, rfid: u.rfid},
    ...extra,
  };
  mqtt.send(JSON.stringify(cmd), false, "galaxy/room/" + u.room);
};

export const putOnAir = (event, u, users) => {
  if (event.guest && event.guest.id !== u.id) takeOffAir(event, users);
  publishGuest(event.id, {id: u.id, display: userName(u), room: u.room, janus: u.janus, rfid: u.rfid});
};

// Clears the guest and the question flag of the user that was on air.
// |users| is roomUsers(...) to find the guest's current question state.
export const takeOffAir = (event, users) => {
  const guest = event && event.guest;
  if (!guest) return;
  publishGuest(event.id, null);
  const u = (users || []).find((x) => x.id === guest.id);
  if (u && u.question) sendRoomCommand("client-question", u);
};
