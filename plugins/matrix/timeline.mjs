import { matrixGet } from "./client.mjs";

/*
 * Lazy-loaded members give the senders' display names; encrypted
 * events are fetched only to count them (they can't be read).
 * Reactions are read for config.reactions.
 */
const MESSAGES_FILTER = JSON.stringify({
  lazy_load_members: true,
  types: [
    "m.room.message",
    "m.room.encrypted",
    "m.reaction"
  ]
});

export function matrixApi(matrix, signal) {
  return (path, query) =>
    matrixGet({
      homeserver: matrix.homeserver,
      token: matrix.token,
      path,
      query,
      signal,
      timeoutMs: matrix.timeoutMs
    });
}

export async function whoami(get) {
  const { user_id: userId } =
    await get("/account/whoami");

  return userId;
}

/*
 * The rooms to read: config.rooms (ids or aliases) plus the direct
 * message rooms of config.dms, as [{ roomId, direct, dmUser }].
 *
 * DM rooms come from the account's m.direct account data. Accounts
 * that never had m.direct set (bots joining over the API) fall back
 * to joined rooms whose only members are this account and the user.
 *
 * A room that can't be resolved is returned as { error } so one bad
 * entry doesn't stop the others.
 */
export async function resolveRooms(get, matrix, userId) {
  const resolved =
    new Map();

  const failures = [];

  for (const room of matrix.rooms) {
    try {
      const roomId = room.startsWith("#")
        ? (await get(`/directory/room/${encodeURIComponent(room)}`)).room_id
        : room;

      resolved.set(roomId, {
        roomId,
        configured: room,
        direct: false,
        dmUser: null
      });
    }
    catch (error) {
      failures.push({
        room,
        error
      });
    }
  }

  if (matrix.dms === true || matrix.dms.length > 0) {
    for (const dm of await directRooms(get, matrix.dms, userId)) {
      resolved.set(dm.roomId, {
        ...resolved.get(dm.roomId),
        roomId: dm.roomId,
        configured: resolved.get(dm.roomId)?.configured ?? dm.dmUser,
        direct: true,
        dmUser: dm.dmUser
      });
    }
  }

  return {
    rooms: [...resolved.values()],
    failures
  };
}

async function directRooms(get, dms, userId) {
  const joined = new Set(
    (await get("/joined_rooms")).joined_rooms ?? []
  );

  const direct =
    await get(`/user/${encodeURIComponent(userId)}/account_data/m.direct`)
      .catch(error => {
        if (error.status === 404) {
          return {};
        }

        throw error;
      });

  const found = [];

  const wanted = dms === true
    ? Object.keys(direct)
    : dms;

  for (const user of wanted) {
    for (const roomId of direct[user] ?? []) {
      if (joined.has(roomId)) {
        found.push({ roomId, dmUser: user });
      }
    }
  }

  const missing = dms === true
    ? null
    : wanted.filter(user => !found.some(dm => dm.dmUser === user));

  if (missing === null || missing.length > 0) {
    const known =
      new Set(found.map(dm => dm.roomId));

    for (const roomId of joined) {
      if (known.has(roomId)) {
        continue;
      }

      const { joined: members = {} } =
        await get(`/rooms/${encodeURIComponent(roomId)}/joined_members`);

      const others = Object.keys(members)
        .filter(member => member !== userId);

      if (
        Object.keys(members).length === 2 &&
        others.length === 1 &&
        (missing === null || missing.includes(others[0]))
      ) {
        found.push({ roomId, dmUser: others[0] });
      }
    }
  }

  return found;
}

/*
 * Read a room backwards from now until the checkpoint `cursor`
 * ({ eventId, ts }) plus `contextSize` readable messages before it,
 * or until maxPages pages.
 *
 * Returns the events oldest first, the index of the first event
 * after the cursor (newStart), display names, and whether the
 * cursor was reached.
 */
export async function readRoom(get, roomId, cursor, {
  contextSize,
  pageSize,
  maxPages
}) {
  const newestFirst = [];
  const members = new Map();

  let from;
  let boundary = -1;

  for (let page = 0; page < maxPages; page += 1) {
    const response =
      await get(`/rooms/${encodeURIComponent(roomId)}/messages`, {
        dir: "b",
        limit: pageSize,
        from,
        filter: MESSAGES_FILTER
      });

    for (const event of response.state ?? []) {
      if (
        event.type === "m.room.member" &&
        typeof event.content?.displayname === "string"
      ) {
        members.set(event.state_key, event.content.displayname);
      }
    }

    for (const event of response.chunk ?? []) {
      if (
        boundary < 0 &&
        (
          event.event_id === cursor.eventId ||
          event.origin_server_ts < cursor.ts
        )
      ) {
        boundary = newestFirst.length;
      }

      newestFirst.push(event);
    }

    const enoughContext =
      boundary >= 0 &&
      newestFirst
        .slice(boundary)
        .filter(isReadable)
        .length >= contextSize;

    if (
      enoughContext ||
      !response.end ||
      response.end === from
    ) {
      // Ran out of history: everything fetched is new.
      if (boundary < 0) {
        boundary = newestFirst.length;
      }

      break;
    }

    from = response.end;
  }

  const events =
    newestFirst.reverse();

  return {
    events,
    members,
    reachedCursor: boundary >= 0,
    newStart: boundary >= 0
      ? events.length - boundary
      : 0
  };
}

/*
 * The newest message event, for a first poll that starts from now.
 */
export async function latestEvent(get, roomId) {
  const response =
    await get(`/rooms/${encodeURIComponent(roomId)}/messages`, {
      dir: "b",
      limit: 1,
      filter: MESSAGES_FILTER
    });

  return response.chunk?.[0] ?? null;
}

/*
 * One event by id (the message a reply or reaction points at), or
 * null when it can't be read.
 */
export async function fetchEvent(get, roomId, eventId) {
  try {
    return await get(`/rooms/${encodeURIComponent(roomId)}/event/${encodeURIComponent(eventId)}`);
  }
  catch (error) {
    if (error.status === 403 || error.status === 404) {
      return null;
    }

    throw error;
  }
}

/*
 * A display label for the room: its name, else its canonical alias,
 * else "DM with <user>" for a direct room, else its id.
 */
export async function roomLabel(get, room, members) {
  const base =
    `/rooms/${encodeURIComponent(room.roomId)}/state`;

  const name =
    await stateContent(get, `${base}/m.room.name`);

  if (name?.name) {
    return name.name;
  }

  const alias =
    await stateContent(get, `${base}/m.room.canonical_alias`);

  if (alias?.alias) {
    return alias.alias;
  }

  if (room.dmUser) {
    return `DM with ${members.get(room.dmUser) ?? room.dmUser}`;
  }

  return room.roomId;
}

async function stateContent(get, path) {
  try {
    return await get(path);
  }
  catch (error) {
    if (error.status === 404) {
      return null;
    }

    throw error;
  }
}

/*
 * A plain message event with text: not redacted (empty content),
 * not an edit of another message.
 */
export function isReadable(event) {
  return (
    event.type === "m.room.message" &&
    typeof event.content?.body === "string" &&
    event.content?.["m.relates_to"]?.rel_type !== "m.replace"
  );
}

/*
 * An emoji reaction (m.annotation) on another event.
 */
export function isReaction(event) {
  const relation =
    event.content?.["m.relates_to"];

  return (
    event.type === "m.reaction" &&
    relation?.rel_type === "m.annotation" &&
    typeof relation.event_id === "string" &&
    typeof relation.key === "string"
  );
}
