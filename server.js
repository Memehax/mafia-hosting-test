const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { WebSocketServer, WebSocket } = require("ws");

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, "public");

const MIN_PLAYERS = 4;
const MAX_PLAYERS = 16;

// Stable, high-contrast player colors. Each active player gets one unique color.
const PLAYER_COLORS = [
  "#FF6B6B",
  "#4DABF7",
  "#69DB7C",
  "#FFD43B",
  "#DA77F2",
  "#FFA94D",
  "#38D9A9",
  "#F06595",
  "#74C0FC",
  "#A9E34B",
  "#B197FC",
  "#FF8787",
  "#20C997",
  "#FCC419",
  "#9775FA",
  "#66D9E8",
];

function getAvailablePlayerColor(room) {
  const used = new Set(
    [...room.players.values()].map((player) => player.color),
  );
  return PLAYER_COLORS.find((color) => !used.has(color)) || PLAYER_COLORS[0];
}

const PHASE_DURATIONS = {
  night: 30 * 1000,
  discussion: 2 * 60 * 1000,
  voting: 30 * 1000,
  results: 5 * 1000,
  tieDiscussion: 30 * 1000,
  tieVoting: 30 * 1000,
};

const ROLE_CATALOG = {
  mafia: ["mafia", "spy", "sniper", "revenant", "hitman", "saboteur", "forger"],
  civilian: [
    "detective",
    "doctor",
    "judge",
    "soldier",
    "nurse",
    "insomniac",
    "martyrdom",
    "reporter",
    "priest",
    "bounty_hunter",
    "witch",
    "investigator",
    "archivist",
  ],
  neutral: ["jester", "grave_robber", "snitch", "survivor", "deceiver"],
};

const ALL_ROLES = Object.values(ROLE_CATALOG).flat();

const HELPER_ROLES = [
  "spy",
  "sniper",
  "revenant",
  "hitman",
  "saboteur",
  "forger",
];

const PASSIVE_ROLES = ["judge", "soldier", "nurse", "insomniac", "martyrdom"];

const SPECIAL_ROLES = [
  "reporter",
  "priest",
  "bounty_hunter",
  "witch",
  "investigator",
  "archivist",
];

function createEmptyRoleConfig() {
  return Object.fromEntries(ALL_ROLES.map((role) => [role, 0]));
}

function createEmptyAutomaticConfig() {
  return {
    mafia: 0,
    civilian: 0,
    neutral: 0,
    helpersEnabled: false,
  };
}

function getRoleTotal(config) {
  return Object.values(config).reduce((total, quantity) => total + quantity, 0);
}

function getAutomaticConfigError(config, playerCount) {
  if (!config || typeof config !== "object") {
    return "Invalid automatic configuration.";
  }

  const counts = [config.mafia, config.civilian, config.neutral];

  if (
    counts.some(
      (count) => !Number.isInteger(count) || count < 0 || count > MAX_PLAYERS,
    ) ||
    typeof config.helpersEnabled !== "boolean"
  ) {
    return "Invalid faction counts or Helpers setting.";
  }

  const total = counts.reduce((sum, count) => sum + count, 0);

  if (total !== playerCount) {
    return `Faction counts must total exactly ${playerCount} players.`;
  }

  if (playerCount < MIN_PLAYERS) {
    return `At least ${MIN_PLAYERS} players are required.`;
  }

  if (config.mafia < 1) {
    return "At least one Mafia-team slot is required.";
  }

  if (playerCount - config.mafia < 3) {
    return "At least three non-Mafia players are required.";
  }

  if (config.civilian > ROLE_CATALOG.civilian.length) {
    return "There are not enough unique Civilian roles for this configuration.";
  }

  if (config.neutral > ROLE_CATALOG.neutral.length) {
    return "There are not enough unique Neutral roles for this configuration.";
  }

  return null;
}

function shuffleArray(items) {
  const result = [...items];

  for (let i = result.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);

    [result[i], result[j]] = [result[j], result[i]];
  }

  return result;
}

function generateAutomaticRoles(config, playerCount) {
  const error = getAutomaticConfigError(config, playerCount);

  if (error) {
    throw new Error(error);
  }

  const assignedRoles = [];

  // -------------------------
  // MAFIA TEAM
  // -------------------------

  const mafiaRoles = Array(config.mafia).fill("mafia");

  if (config.helpersEnabled) {
    const helperIndex = crypto.randomInt(HELPER_ROLES.length);
    const mafiaSlot = crypto.randomInt(config.mafia);

    mafiaRoles[mafiaSlot] = HELPER_ROLES[helperIndex];
  }

  mafiaRoles.forEach((role) => {
    assignedRoles.push({
      faction: "mafia",
      role,
    });
  });

  // -------------------------
  // CIVILIANS
  // -------------------------

  const availableCivilianRoles = new Set(ROLE_CATALOG.civilian);
  const selectedCivilianRoles = [];

  function addCivilianRole(role) {
    if (availableCivilianRoles.has(role)) {
      selectedCivilianRoles.push(role);
      availableCivilianRoles.delete(role);
    }
  }

  // Priority 1: Detective
  if (config.civilian >= 1) {
    addCivilianRole("detective");
  }

  // Priority 2: Doctor
  if (config.civilian >= 2) {
    addCivilianRole("doctor");
  }

  // Priority 3 and 4: Up to two distinct Passive/Special roles
  const priorityRoles = shuffleArray([...PASSIVE_ROLES, ...SPECIAL_ROLES]);

  const prioritySlots = Math.min(
    2,
    config.civilian - selectedCivilianRoles.length,
  );

  for (let i = 0; i < prioritySlots; i++) {
    addCivilianRole(priorityRoles[i]);
  }

  // Fill remaining slots with unused Civilian roles
  const remainingSlots = config.civilian - selectedCivilianRoles.length;

  const remainingCivilianRoles = shuffleArray([...availableCivilianRoles]);

  for (let i = 0; i < remainingSlots; i++) {
    selectedCivilianRoles.push(remainingCivilianRoles[i]);
  }

  selectedCivilianRoles.forEach((role) => {
    assignedRoles.push({
      faction: "civilian",
      role,
    });
  });

  // -------------------------
  // NEUTRALS
  // -------------------------

  const neutralRoles = shuffleArray(ROLE_CATALOG.neutral);

  for (let i = 0; i < config.neutral; i++) {
    assignedRoles.push({
      faction: "neutral",
      role: neutralRoles[i],
    });
  }

  // Randomize the final role list
  return shuffleArray(assignedRoles);
}

function generateManualRoles(config, playerCount) {
  if (playerCount < MIN_PLAYERS) {
    throw new Error(`At least ${MIN_PLAYERS} players are required.`);
  }

  if (getRoleTotal(config) !== playerCount) {
    throw new Error(
      `The selected roles must total exactly ${playerCount} players.`,
    );
  }

  const roles = [];

  for (const [role, quantity] of Object.entries(config)) {
    if (!ALL_ROLES.includes(role)) {
      throw new Error(`Unknown role: ${role}.`);
    }

    if (!Number.isInteger(quantity) || quantity < 0) {
      throw new Error("Invalid role quantity.");
    }

    let faction = null;

    for (const [category, availableRoles] of Object.entries(ROLE_CATALOG)) {
      if (availableRoles.includes(role)) {
        faction = category;
        break;
      }
    }

    for (let i = 0; i < quantity; i++) {
      roles.push({ faction, role });
    }
  }

  const mafiaCount = roles.filter((role) => role.faction === "mafia").length;
  const nonMafiaCount = playerCount - mafiaCount;

  if (mafiaCount < 1) {
    throw new Error("At least one Mafia-team role is required.");
  }

  if (nonMafiaCount < 3) {
    throw new Error("At least three non-Mafia players are required.");
  }

  return shuffleArray(roles);
}

const rooms = new Map();

const server = http.createServer((req, res) => {
  const pathname = new URL(req.url, `http://${req.headers.host}`).pathname;
  const requested =
    pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const filePath = path.resolve(PUBLIC_DIR, requested);

  if (!filePath.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403);
    return res.end("Forbidden");
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404);
      return res.end("Not found");
    }

    const ext = path.extname(filePath);
    const types = {
      ".html": "text/html; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".js": "text/javascript; charset=utf-8",
    };

    res.writeHead(200, {
      "Content-Type": types[ext] || "application/octet-stream",
    });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server });

function makeCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code;

  do {
    code = Array.from(
      { length: 5 },
      () => alphabet[crypto.randomInt(alphabet.length)],
    ).join("");
  } while (rooms.has(code));

  return code;
}

function send(socket, payload) {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(payload));
  }
}

function cleanName(value) {
  return String(value || "")
    .trim()
    .slice(0, 18);
}

function nameExists(room, name) {
  const normalized = name.toLowerCase();

  return [...room.players.values()].some(
    (player) => player.name.toLowerCase() === normalized,
  );
}

function addPublicAnnouncement(room, message) {
  if (!Array.isArray(room.messages)) room.messages = [];

  room.messages.push({
    name: "Announcement",
    message,
    time: new Date().toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
    }),
    createdAt: Date.now(),
    type: "announcement",
  });

  room.messages = room.messages.slice(-100);
}

function addPrivateAnnouncement(room, playerId, message) {
  if (!room.privateAnnouncements) room.privateAnnouncements = new Map();
  const history = room.privateAnnouncements.get(playerId) || [];
  history.push({
    name: "Whisper",
    message,
    time: new Date().toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
    }),
    createdAt: Date.now(),
    type: "private-announcement",
  });
  room.privateAnnouncements.set(playerId, history.slice(-100));
}

function getRoleLabel(role) {
  return String(role || "Unknown")
    .split("_")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function meetMafia(room, helper, helperTitle) {
  if (!helper || helper.met) return;

  helper.met = true;
  const mafiaMembers = [...room.players.values()].filter(
    (candidate) => candidate.status === "alive" && candidate.role === "mafia",
  );
  const names =
    mafiaMembers.map((candidate) => candidate.name).join(", ") ||
    "No ordinary Mafia members remain.";

  addPrivateAnnouncement(
    room,
    helper.id,
    `Contact established. You have met the Mafia. Their living identities: ${names}. You may now access the Mafia channel, but you cannot see or change the shared target.`,
  );

  for (const mafiaMember of mafiaMembers) {
    addPrivateAnnouncement(
      room,
      mafiaMember.id,
      `A new connection has been established. ${helper.name}, the ${helperTitle || getRoleLabel(helper.role)}, has made contact with the Mafia.`,
    );
  }
}

function eliminatePlayer(room, player, reason) {
  if (!player || player.status !== "alive") return false;
  player.status = "eliminated";
  for (const deceiver of room.players.values()) {
    if (
      deceiver.role === "deceiver" &&
      deceiver.deceiverTargetId === player.id &&
      reason &&
      !reason.toLowerCase().includes("by the vote")
    ) {
      deceiver.deceiverMissionFailed = true;
      deceiver.deceiverTargetId = null;
      addPrivateAnnouncement(
        room,
        deceiver.id,
        "Your target was eliminated by another cause. Your Deceiver mission has failed.",
      );
    }
  }
  if (player.role === "revenant") player.revenantPendingRevival = true;
  if (reason) addPublicAnnouncement(room, reason);
  sendGhostHistory(room, player);
  return true;
}

function reviveRevenants(room) {
  for (const player of room.players.values()) {
    if (
      player.role !== "revenant" ||
      player.status !== "eliminated" ||
      !player.revenantPendingRevival
    )
      continue;
    player.status = "alive";
    player.revenantPendingRevival = false;
    player.abilityDisabledUntilRound = 0;
    addPublicAnnouncement(
      room,
      `${player.name}, the Revenant, has returned to the game.`,
    );
    meetMafia(room, player, "Revenant");
  }
}

function isAbilityDisabled(player, room) {
  return Boolean(
    player?.abilityDisabledUntilRound &&
    player.abilityDisabledUntilRound >= room.round,
  );
}

function isSabotagedThisNight(room, playerId) {
  return [...room.nightActions.values()].some(
    (action) => action.action === "sabotage" && action.targetId === playerId,
  );
}

function roomSnapshot(room, viewer = null) {
  const canSeeMafiaChannel = Boolean(
    viewer &&
    (viewer.status === "eliminated" ||
      viewer.role === "mafia" ||
      (HELPER_ROLES.includes(viewer.role) && viewer.met)),
  );
  const visibleMessages = room.messages.filter((item) => {
    if (!item.chatChannel) return true;
    if (item.chatChannel === "mafia") return canSeeMafiaChannel;
    if (item.chatChannel === "memo")
      return viewer?.status === "eliminated" || item.authorId === viewer?.id;
    return true;
  });
  const playerDetails = [...room.players.values()].map((player) => ({
    id: player.id,
    name: player.name,
    isHost: player.id === room.hostId,
    status: player.status,
    color: player.color,
    ...(room.gameOver ? { role: player.role, faction: player.faction } : {}),
  }));

  return {
    type: "room-update",
    roomCode: room.code,
    players: playerDetails.map((player) => player.name),
    playerDetails,
    hostId: room.hostId,
    playerCount: room.players.size,
    minPlayers: MIN_PLAYERS,
    maxPlayers: room.maxPlayers,
    maxRoomCapacity: MAX_PLAYERS,
    messages: visibleMessages.slice(-50),
    gameOver: room.gameOver || null,
    roleMode: room.roleMode,
    roleConfig: room.roleConfig,
    roleTotal: getRoleTotal(room.roleConfig),
    automaticConfig: room.automaticConfig,
    gameStarted: room.gameStarted,
    phase: room.phase,
    round: room.round,
    phaseEndsAt: room.phaseEndsAt,
    votingResults: room.votingResults,
    tieCandidates: room.tieCandidates,
    judgeAnnouncement: room.judgeAnnouncement,
  };
}

function broadcast(room) {
  for (const player of room.players.values()) {
    const snapshot = roomSnapshot(room, player);
    if (player.socket && player.socket.readyState === WebSocket.OPEN) {
      send(player.socket, {
        type: "room-update",
        ...snapshot,
        privateAnnouncements: room.privateAnnouncements?.get(player.id) || [],
      });
    }
  }

  sendNightPrivateState(room);
}

function sendGhostHistory(room, player) {
  if (player.status !== "eliminated") return;

  send(player.socket, {
    type: "ghost-history",
    messages: room.ghostMessages.slice(-30),
  });
}

function isNightOpen(room) {
  return room.phase === "night" && Date.now() < room.phaseEndsAt;
}

function getNightAbility(role, room, player) {
  if (role === "forger" && player?.met) {
    return {
      action: "forge",
      title: "Forger",
      instruction:
        "Choose one other Mafia-team member to conceal from inspections tonight. They will appear as Civilian to investigators.",
    };
  }

  if (role === "sniper" && room) {
    const livingOrdinaryMafia = [...room.players.values()].some(
      (player) => player.status === "alive" && player.role === "mafia",
    );
    if (!livingOrdinaryMafia) {
      return {
        action: "shoot",
        title: "Sniper",
        instruction:
          "All ordinary Mafia members are gone. Choose one living player to shoot. This attack bypasses Doctor protection, Soldier survival, and Martyrdom.",
      };
    }
  }

  const abilities = {
    doctor: {
      action: "protect",
      title: "Doctor",
      instruction: "Choose one living player to protect tonight.",
    },
    detective: {
      action: "investigate",
      title: "Detective",
      instruction:
        "Choose one living player to learn whether they belong to the Civilian faction.",
    },
    sniper: {
      action: "meet",
      title: "Sniper",
      instruction:
        "Choose one living player to attempt to make contact with the Mafia. You will receive your result the following day.",
    },
    forger: {
      action: "meet",
      title: "Forger",
      instruction:
        "Choose one living player to attempt to make contact with the Mafia. You will receive your result the following day.",
    },
    spy: {
      action: "spy",
      title: "Spy",
      instruction:
        "Choose one living player to reveal their exact role. If you reveal an ordinary Mafia member, you will meet the Mafia.",
    },
    saboteur: {
      action: "sabotage",
      title: "Saboteur",
      instruction:
        "Choose one living player to disable their ability for this Night and the following day. The effect resets when the next Night begins. Targeting a Mafia-team member establishes contact.",
    },
    hitman: {
      action: "hitman",
      title: "Hitman",
      instruction:
        "Choose a player and guess their exact role. A correct guess eliminates them. Correctly guessing an ordinary Mafia member establishes contact.",
    },
  };
  return abilities[role] || null;
}

function sendNightPrivateState(room) {
  if (room.phase !== "night") return;

  for (const player of room.players.values()) {
    if (!player.socket || player.socket.readyState !== WebSocket.OPEN) continue;

    const ability = getNightAbility(player.role, room, player);
    const action = room.nightActions.get(player.id);

    send(player.socket, {
      type: "night-state",
      role: player.role,
      ability,
      submittedTargetId: action?.targetId || null,
      canAct:
        player.status === "alive" &&
        !isAbilityDisabled(player, room) &&
        Boolean(ability || player.role === "mafia"),
      met: Boolean(player.met),
      abilityDisabled: isAbilityDisabled(player, room),
      canUseMafiaChannel:
        player.status === "alive" &&
        (player.role === "mafia" ||
          (HELPER_ROLES.includes(player.role) && player.met)),
    });

    // Met Helpers can access the private channel, but never receive the shared kill target.
    if (player.status === "alive" && player.role === "mafia") {
      send(player.socket, {
        type: "mafia-night-state",
        targetId: room.mafiaKillTargetId,
        messages: room.mafiaMessages.slice(-30),
      });
    } else if (
      player.status === "alive" &&
      HELPER_ROLES.includes(player.role) &&
      player.met
    ) {
      send(player.socket, {
        type: "mafia-night-state",
        targetId: null,
        messages: room.mafiaMessages.slice(-30),
      });
    }
  }
}

function sendMafiaNightState(room) {
  if (room.phase !== "night") return;

  for (const player of room.players.values()) {
    if (
      player.status === "alive" &&
      (player.role === "mafia" ||
        (HELPER_ROLES.includes(player.role) && player.met)) &&
      player.socket?.readyState === WebSocket.OPEN
    ) {
      send(player.socket, {
        type: "mafia-night-state",
        targetId: player.role === "mafia" ? room.mafiaKillTargetId : null,
        messages: room.mafiaMessages.slice(-30),
      });
    }
  }
}

function resolveNight(room) {
  const sabotagedPlayerIds = new Set(
    [...room.nightActions.values()]
      .filter((action) => action.action === "sabotage")
      .map((action) => action.targetId),
  );
  const doctorActions = [...room.nightActions.entries()]
    .filter(
      ([playerId, action]) =>
        action.action === "protect" && !sabotagedPlayerIds.has(playerId),
    )
    .map(([, action]) => action);
  const protectedTargetIds = new Set(
    doctorActions.map((action) => action.targetId),
  );
  const detectiveActions = [...room.nightActions.entries()].filter(
    ([playerId, action]) =>
      action.action === "investigate" && !sabotagedPlayerIds.has(playerId),
  );

  const mafiaTarget =
    room.mafiaKillTargetId && !sabotagedPlayerIds.has(room.mafiaTargetSetBy)
      ? room.players.get(room.mafiaKillTargetId)
      : null;
  let someoneEliminatedTonight = false;
  const forgedInspectionTargetIds = new Set();

  // A Met Forger can conceal one other Mafia-team member from inspections this Night.
  for (const [forgerId, action] of room.nightActions.entries()) {
    if (action.action !== "forge" || sabotagedPlayerIds.has(forgerId)) continue;
    const forger = room.players.get(forgerId);
    const target = room.players.get(action.targetId);
    if (
      !forger ||
      forger.status !== "alive" ||
      forger.role !== "forger" ||
      !forger.met ||
      !target ||
      target.status !== "alive" ||
      target.faction !== "mafia" ||
      target.id === forger.id
    )
      continue;

    forgedInspectionTargetIds.add(target.id);
    addPrivateAnnouncement(
      room,
      forgerId,
      `You concealed ${target.name}'s role for tonight. Inspections will identify them as Civilian.`,
    );
  }

  // Hitman attacks are independent of the shared Mafia target.
  for (const [hitmanId, action] of room.nightActions.entries()) {
    if (action.action !== "hitman" || sabotagedPlayerIds.has(hitmanId))
      continue;
    const hitman = room.players.get(hitmanId);
    const target = room.players.get(action.targetId);
    if (
      !hitman ||
      hitman.status !== "alive" ||
      !target ||
      target.status !== "alive"
    )
      continue;

    if (action.guessRole !== target.role) continue;
    if (target.faction === "mafia") meetMafia(room, hitman, "Hitman");

    if (protectedTargetIds.has(target.id)) {
      addPublicAnnouncement(
        room,
        `${target.name} was targeted during the Night, but the Doctor saved them.`,
      );
      continue;
    }
    if (target.role === "soldier" && !target.soldierSurvivedAttack) {
      target.soldierSurvivedAttack = true;
      addPublicAnnouncement(
        room,
        `${target.name} was attacked during the Night but survived using their Soldier ability.`,
      );
      addPrivateAnnouncement(
        room,
        target.id,
        "Someone tried attacking you at Night. Your Soldier ability has been used.",
      );
      continue;
    }

    if (
      eliminatePlayer(
        room,
        target,
        `${target.name} was eliminated during the Night.`,
      )
    ) {
      someoneEliminatedTonight = true;
    }
    if (target.role === "martyrdom" && hitman.status === "alive") {
      if (
        eliminatePlayer(
          room,
          hitman,
          `${hitman.name} was also eliminated by Martyrdom.`,
        )
      ) {
        someoneEliminatedTonight = true;
      }
    }
  }

  if (mafiaTarget && mafiaTarget.status === "alive") {
    if (protectedTargetIds.has(mafiaTarget.id)) {
      addPublicAnnouncement(
        room,
        `${mafiaTarget.name} was targeted during the Night, but the Doctor saved them.`,
      );
    } else if (
      mafiaTarget.role === "soldier" &&
      !mafiaTarget.soldierSurvivedAttack
    ) {
      mafiaTarget.soldierSurvivedAttack = true;
      addPublicAnnouncement(
        room,
        `${mafiaTarget.name} was attacked during the Night but survived using their Soldier ability.`,
      );
      addPrivateAnnouncement(
        room,
        mafiaTarget.id,
        `Someone tried attacking you at Night. Your Soldier ability has been used.`,
      );
    } else {
      if (
        eliminatePlayer(
          room,
          mafiaTarget,
          `${mafiaTarget.name} was eliminated during the Night.`,
        )
      ) {
        someoneEliminatedTonight = true;
      }
    }
  }

  for (const [detectiveId, action] of detectiveActions) {
    const detective = room.players.get(detectiveId);
    const target = room.players.get(action.targetId);

    if (
      detective?.status === "alive" &&
      !sabotagedPlayerIds.has(detectiveId) &&
      target
    ) {
      const appearsCivilian =
        target.faction === "civilian" ||
        forgedInspectionTargetIds.has(target.id);
      addPrivateAnnouncement(
        room,
        detectiveId,
        `${target.name} appears to be ${appearsCivilian ? "Civilian" : "not Civilian"}.`,
      );
    }
  }

  // When no ordinary Mafia remain, the Sniper's shot bypasses all defenses.
  for (const [sniperId, action] of room.nightActions.entries()) {
    if (action.action !== "shoot" || sabotagedPlayerIds.has(sniperId)) continue;
    const sniper = room.players.get(sniperId);
    const target = room.players.get(action.targetId);
    if (
      !sniper ||
      sniper.status !== "alive" ||
      sniper.role !== "sniper" ||
      !target ||
      target.status !== "alive"
    )
      continue;

    const livingOrdinaryMafia = [...room.players.values()].some(
      (player) => player.status === "alive" && player.role === "mafia",
    );
    if (livingOrdinaryMafia) continue;

    if (
      eliminatePlayer(
        room,
        target,
        `${target.name} was eliminated during the Night.`,
      )
    ) {
      someoneEliminatedTonight = true;
    }
  }

  if (!someoneEliminatedTonight) {
    addPublicAnnouncement(room, "No one was eliminated during the Night.");
  }

  // Spy privately learns the exact role of their selected player.
  for (const [spyId, action] of room.nightActions.entries()) {
    if (action.action !== "spy" || sabotagedPlayerIds.has(spyId)) continue;
    const spy = room.players.get(spyId);
    const target = room.players.get(action.targetId);
    if (!spy || spy.status !== "alive" || !target) continue;

    const isConcealed = forgedInspectionTargetIds.has(target.id);
    addPrivateAnnouncement(
      room,
      spyId,
      `${target.name} is ${isConcealed ? "a Civilian" : `the ${getRoleLabel(target.role)}`}.`,
    );
    if (!isConcealed && target.faction === "mafia") meetMafia(room, spy, "Spy");
  }

  // Saboteur disables the selected player's ability for this Night and the following day.
  for (const [saboteurId, action] of room.nightActions.entries()) {
    if (action.action !== "sabotage") continue;
    const saboteur = room.players.get(saboteurId);
    const target = room.players.get(action.targetId);
    if (
      !saboteur ||
      saboteur.status !== "alive" ||
      sabotagedPlayerIds.has(saboteurId) ||
      !target ||
      target.status !== "alive"
    )
      continue;

    target.abilityDisabledUntilRound = room.round;
    addPrivateAnnouncement(
      room,
      saboteurId,
      `You sabotaged ${target.name}. Their ability was disabled for this Night and remains disabled through the following day. It resets at the next Night.`,
    );
    addPrivateAnnouncement(
      room,
      target.id,
      `Your ability has been sabotaged for this Night and the following day. It will reset when the next Night begins.`,
    );
    if (target.faction === "mafia") meetMafia(room, saboteur, "Saboteur");
  }

  // Sniper and Forger receive the outcome of their contact attempt the following day.
  for (const [helperId, action] of room.nightActions.entries()) {
    if (action.action !== "meet" || sabotagedPlayerIds.has(helperId)) continue;
    const helper = room.players.get(helperId);
    const target = room.players.get(action.targetId);
    if (
      !helper ||
      helper.status !== "alive" ||
      !["sniper", "forger"].includes(helper.role)
    )
      continue;

    if (target?.status === "alive" && target.role === "mafia") {
      meetMafia(room, helper, helper.role === "sniper" ? "Sniper" : "Forger");
    } else {
      addPrivateAnnouncement(
        room,
        helperId,
        "Your attempt to make contact was unsuccessful. No Mafia connection was established.",
      );
    }
  }

  broadcast(room);
}

function endGame(room, winningFaction, reason, soleWinnerId = null) {
  if (room.gameOver) return;
  if (room.phaseTimer) clearTimeout(room.phaseTimer);
  const winners = [...room.players.values()]
    .filter((player) => {
      if (soleWinnerId) return player.id === soleWinnerId;
      if (player.role === "survivor" && player.status === "alive") return true;
      if (winningFaction === "civilian" && player.faction === "neutral")
        return true;
      return player.faction === winningFaction;
    })
    .map((player) => player.id);
  room.gameOver = {
    winningFaction,
    reason,
    soleWinnerId,
    winnerIds: winners,
  };
  room.phase = "ended";
  room.phaseEndsAt = null;
  addPublicAnnouncement(room, reason);
  broadcast(room);
}

function evaluateVictory(room) {
  if (!room.gameStarted || room.gameOver) return false;
  const living = [...room.players.values()].filter(
    (player) => player.status === "alive",
  );
  const livingOrdinaryMafia = living.filter(
    (player) => player.role === "mafia",
  ).length;
  const livingMetHelpers = living.filter(
    (player) =>
      HELPER_ROLES.includes(player.role) &&
      player.role !== "sniper" &&
      player.met,
  ).length;
  const livingSniper = living.some((player) => player.role === "sniper");

  if (
    2 * (livingOrdinaryMafia + livingMetHelpers) >= living.length &&
    living.length > 0
  ) {
    endGame(room, "mafia", "The Mafia has reached parity and wins the game.");
    return true;
  }

  // The Sniper's role description explicitly says the game does not end while they remain,
  // even if they have not met the Mafia. They do not contribute to parity.
  const pendingRevenant = [...room.players.values()].some(
    (player) => player.role === "revenant" && player.revenantPendingRevival,
  );
  if (
    livingOrdinaryMafia === 0 &&
    livingMetHelpers === 0 &&
    !livingSniper &&
    !pendingRevenant
  ) {
    endGame(
      room,
      "civilian",
      "All ordinary Mafia and surviving Met Helpers have been eliminated. The Civilians win.",
    );
    return true;
  }
  return false;
}

function resolveVoting(room) {
  const totals = new Map();

  // Count all valid votes, including votes against the Judge.
  for (const [voterId, targetId] of room.votes) {
    if (targetId === "skip") {
      totals.set("skip", (totals.get("skip") || 0) + 1);
      continue;
    }

    const target = room.players.get(targetId);

    if (!target || target.status !== "alive") continue;

    totals.set(targetId, (totals.get(targetId) || 0) + 1);
  }

  const publicTotals = [...totals.entries()].map(([targetId, votes]) => ({
    targetId,
    votes,
    name:
      targetId === "skip"
        ? "Skip"
        : room.players.get(targetId)?.name || "Unknown",
  }));

  // JUDGE ACTIVE ABILITY
  if (room.judgeDecision) {
    const decision = room.judgeDecision;
    room.judgeDecision = null;

    if (decision.targetId === "skip") {
      room.votingResults = {
        outcome: "skip",
        totals: publicTotals,
        eliminatedId: null,
        judgeOverride: true,
        judgeId: decision.judgeId,
      };

      return "resolved";
    }

    const target = room.players.get(decision.targetId);

    if (target && target.status === "alive") {
      // A Judge cannot be eliminated, even through an override.
      if (target.role === "judge") {
        room.votingResults = {
          outcome: "judge_revealed",
          totals: publicTotals,
          eliminatedId: null,
          revealedJudgeId: target.id,
          judgeOverride: true,
          judgeId: decision.judgeId,
        };
      } else {
        room.votingResults = {
          outcome: "elimination",
          totals: publicTotals,
          eliminatedId: target.id,
          judgeOverride: true,
          judgeId: decision.judgeId,
        };
      }

      return "resolved";
    }

    // If the selected target is no longer valid, use the normal tally.
  }

  if (totals.size === 0) {
    room.votingResults = {
      outcome: "skip",
      totals: publicTotals,
      eliminatedId: null,
    };

    return "resolved";
  }

  const highestVotes = Math.max(...totals.values());

  const leaders = [...totals.entries()]
    .filter(([, votes]) => votes === highestVotes)
    .map(([targetId]) => targetId);

  const skipVotes = totals.get("skip") || 0;

  // Skip wins ties against any player.
  if (skipVotes === highestVotes) {
    room.votingResults = {
      outcome: "skip",
      totals: publicTotals,
      eliminatedId: null,
    };

    return "resolved";
  }

  // Multiple players tied above Skip.
  if (leaders.length > 1) {
    room.tieCandidates = leaders;

    room.votingResults = {
      outcome: "tie",
      totals: publicTotals,
      eliminatedId: null,
    };

    return "tie";
  }

  const winningTarget = room.players.get(leaders[0]);

  // Passive Judge immunity.
  if (winningTarget?.role === "judge") {
    room.votingResults = {
      outcome: "judge_revealed",
      totals: publicTotals,
      eliminatedId: null,
      revealedJudgeId: leaders[0],
    };

    return "resolved";
  }

  room.votingResults = {
    outcome: "elimination",
    totals: publicTotals,
    eliminatedId: leaders[0],
  };

  return "resolved";
}

function applyVotingElimination(room) {
  const eliminatedId = room.votingResults?.eliminatedId;

  if (!eliminatedId) return;

  const target = room.players.get(eliminatedId);

  if (!target || target.status !== "alive") return;

  if (target.role === "jester") {
    eliminatePlayer(
      room,
      target,
      `${target.name}, the Jester, was voted out and wins alone.`,
    );
    endGame(
      room,
      "neutral",
      `${target.name}, the Jester, wins the game alone.`,
      target.id,
    );
    return;
  }

  const deceiver = [...room.players.values()].find(
    (player) =>
      player.status === "alive" &&
      player.role === "deceiver" &&
      !player.deceiverMissionFailed &&
      player.deceiverTargetId === target.id,
  );
  eliminatePlayer(room, target, `${target.name} was eliminated by the vote.`);
  if (deceiver) {
    endGame(
      room,
      "neutral",
      `${deceiver.name}, the Deceiver, completed their objective and wins alone.`,
      deceiver.id,
    );
    return;
  }

  console.log(`Room ${room.code}: ${target.name} was eliminated by voting.`);
  evaluateVictory(room);
}

function resetVoting(room) {
  room.votes.clear();
  room.tieCandidates = [];
  room.votingResults = null;
  room.judgeDecision = null;
  room.judgeAnnouncement = null;
}

function startPhase(room, phase) {
  if (room.gameOver && phase !== "ended") return;
  if (room.phaseTimer) {
    clearTimeout(room.phaseTimer);
  }

  room.phase = phase;

  if (phase === "discussion") {
    reviveRevenants(room);
    if (evaluateVictory(room)) return;
  }

  if (phase === "voting") {
    resetVoting(room);
  }

  if (phase === "night") {
    room.round++;
    room.messages.push({
      name: "",
      message: `ROUND ${room.round}`,
      time: "",
      createdAt: Date.now(),
      type: "round-divider",
    });
    room.messages = room.messages.slice(-100);
    room.nightActions.clear();
    room.mafiaKillTargetId = null;
    room.mafiaTargetSetBy = null;
    room.mafiaMessages = [];
  }

  const duration = PHASE_DURATIONS[phase];
  if (!duration) {
    broadcast(room);
    return;
  }
  room.phaseEndsAt = Date.now() + duration;

  console.log(
    `Room ${room.code}: Round ${room.round} - ${phase.toUpperCase()}`,
  );

  broadcast(room);

  room.phaseTimer = setTimeout(() => {
    if (rooms.get(room.code) !== room || !room.gameStarted) {
      return;
    }

    switch (room.phase) {
      case "night":
        resolveNight(room);
        startPhase(room, "discussion");
        break;

      case "discussion":
        startPhase(room, "voting");
        break;

      case "voting": {
        const outcome = resolveVoting(room);

        if (outcome === "tie") {
          room.nextPhase = "tieDiscussion";
        } else {
          room.nextPhase = null;
          applyVotingElimination(room);
        }

        startPhase(room, "results");
        break;
      }

      case "tieDiscussion":
        room.votes.clear();
        startPhase(room, "tieVoting");
        break;

      case "tieVoting":
        room.nextPhase = null;
        resolveVoting(room);
        applyVotingElimination(room);
        startPhase(room, "results");
        break;

      case "results": {
        const nextPhase = room.nextPhase;
        room.nextPhase = null;

        if (nextPhase === "tieDiscussion") {
          startPhase(room, "tieDiscussion");
        } else {
          resetVoting(room);
          startPhase(room, "night");
        }
        break;
      }
    }
  }, duration);
}

function leaveRoom(socket) {
  if (!socket.roomCode || !socket.playerId) return;

  const room = rooms.get(socket.roomCode);

  if (room) {
    const wasHost = room.hostId === socket.playerId;

    room.players.delete(socket.playerId);
    room.nightActions?.delete(socket.playerId);

    if (room.players.size === 0) {
      if (room.phaseTimer) {
        clearTimeout(room.phaseTimer);
      }

      rooms.delete(room.code);
    } else {
      if (wasHost) {
        room.hostId = room.players.keys().next().value;
      }

      broadcast(room);
    }
  }

  socket.roomCode = null;
  socket.playerId = null;
}

wss.on("connection", (socket) => {
  socket.on("message", (raw) => {
    let data;

    try {
      data = JSON.parse(raw.toString());
    } catch {
      return send(socket, {
        type: "error",
        message: "Invalid message.",
      });
    }

    // CREATE ROOM
    if (data.type === "create-room") {
      leaveRoom(socket);

      const name = cleanName(data.name);

      if (!name) {
        return send(socket, {
          type: "error",
          message: "Please enter a player name.",
        });
      }

      const code = makeCode();
      const playerId = crypto.randomUUID();

      const room = {
        code,
        players: new Map(),
        messages: [],
        privateAnnouncements: new Map(),
        ghostMessages: [],
        hostId: playerId,
        maxPlayers: MAX_PLAYERS,

        // Role configuration
        roleMode: "manual",
        roleConfig: createEmptyRoleConfig(),
        automaticConfig: createEmptyAutomaticConfig(),

        // Game state
        gameStarted: false,
        gameOver: null,
        phase: null,
        round: 0,
        phaseEndsAt: null,
        phaseTimer: null,

        // Night state
        nightActions: new Map(),
        mafiaKillTargetId: null,
        mafiaTargetSetBy: null,
        mafiaMessages: [],

        // Voting state
        votes: new Map(),
        tieCandidates: [],
        votingResults: null,
        nextPhase: null,
        judgeDecision: null,
        judgeAnnouncement: null,
      };

      room.players.set(playerId, {
        id: playerId,
        name,
        socket,
        color: getAvailablePlayerColor(room),
        status: "alive",
      });

      rooms.set(code, room);

      socket.roomCode = code;
      socket.playerId = playerId;

      send(socket, {
        type: "joined",
        roomCode: code,
        playerId,
        isHost: true,
      });

      broadcast(room);
      return;
    }

    // JOIN ROOM
    if (data.type === "join-room") {
      leaveRoom(socket);

      const code = String(data.roomCode || "")
        .trim()
        .toUpperCase();
      const room = rooms.get(code);

      if (!room) {
        return send(socket, {
          type: "error",
          message: "Room not found. Check the code.",
        });
      }

      if (room.gameStarted) {
        return send(socket, {
          type: "error",
          message: "This game has already started.",
        });
      }

      const name = cleanName(data.name);

      if (!name) {
        return send(socket, {
          type: "error",
          message: "Please enter a player name.",
        });
      }

      if (nameExists(room, name)) {
        return send(socket, {
          type: "error",
          message: "That username is already taken in this room.",
        });
      }

      if (room.players.size >= room.maxPlayers) {
        return send(socket, {
          type: "error",
          message: "This room has reached its player limit.",
        });
      }

      const playerId = crypto.randomUUID();

      room.players.set(playerId, {
        id: playerId,
        name,
        socket,
        color: getAvailablePlayerColor(room),
        status: "alive",
      });

      socket.roomCode = code;
      socket.playerId = playerId;

      send(socket, {
        type: "joined",
        roomCode: code,
        playerId,
        isHost: false,
      });

      broadcast(room);
      return;
    }

    // CHANGE ROOM PLAYER LIMIT (HOST ONLY)
    if (data.type === "set-player-limit") {
      const room = rooms.get(socket.roomCode);

      if (!room || !room.players.has(socket.playerId)) return;

      if (room.gameStarted) {
        return send(socket, {
          type: "error",
          message: "Lobby settings cannot be changed after the game starts.",
        });
      }

      if (room.hostId !== socket.playerId) {
        return send(socket, {
          type: "error",
          message: "Only the host can change the player limit.",
        });
      }

      const newLimit = Number(data.maxPlayers);

      if (
        !Number.isInteger(newLimit) ||
        newLimit < MIN_PLAYERS ||
        newLimit > MAX_PLAYERS
      ) {
        return send(socket, {
          type: "error",
          message: `Player limit must be between ${MIN_PLAYERS} and ${MAX_PLAYERS}.`,
        });
      }

      if (newLimit < room.players.size) {
        return send(socket, {
          type: "error",
          message:
            "The player limit cannot be lower than the current player count.",
        });
      }

      if (newLimit < getRoleTotal(room.roleConfig)) {
        return send(socket, {
          type: "error",
          message:
            "Reduce the number of configured roles before lowering room capacity.",
        });
      }

      const automaticTotal =
        room.automaticConfig.mafia +
        room.automaticConfig.civilian +
        room.automaticConfig.neutral;

      if (newLimit < automaticTotal) {
        return send(socket, {
          type: "error",
          message:
            "Reduce the automatic faction slots before lowering room capacity.",
        });
      }

      room.maxPlayers = newLimit;
      broadcast(room);
      return;
    }

    // CHANGE AUTOMATIC ROLE CONFIGURATION (HOST ONLY)
    if (data.type === "set-automatic-config") {
      const room = rooms.get(socket.roomCode);

      if (!room || !room.players.has(socket.playerId)) return;

      if (room.gameStarted) {
        return send(socket, {
          type: "error",
          message: "Lobby settings cannot be changed after the game starts.",
        });
      }

      if (room.hostId !== socket.playerId) {
        return send(socket, {
          type: "error",
          message: "Only the host can configure automatic roles.",
        });
      }

      const config = data.automaticConfig;

      if (!config || typeof config !== "object" || Array.isArray(config)) {
        return send(socket, {
          type: "error",
          message: "Invalid automatic configuration.",
        });
      }

      const newConfig = {
        mafia: Number(config.mafia),
        civilian: Number(config.civilian),
        neutral: Number(config.neutral),
        helpersEnabled: config.helpersEnabled,
      };

      const counts = [newConfig.mafia, newConfig.civilian, newConfig.neutral];

      if (
        counts.some(
          (count) =>
            !Number.isInteger(count) || count < 0 || count > MAX_PLAYERS,
        ) ||
        typeof newConfig.helpersEnabled !== "boolean"
      ) {
        return send(socket, {
          type: "error",
          message: "Faction counts must be whole numbers between 0 and 16.",
        });
      }

      const total = counts.reduce((sum, count) => sum + count, 0);

      if (total > room.maxPlayers) {
        return send(socket, {
          type: "error",
          message: "Faction slots cannot exceed the room's player limit.",
        });
      }

      room.automaticConfig = newConfig;
      broadcast(room);
      return;
    }

    // CHANGE ROLE CONFIGURATION MODE (HOST ONLY)
    if (data.type === "set-role-mode") {
      const room = rooms.get(socket.roomCode);

      if (!room || !room.players.has(socket.playerId)) return;

      if (room.hostId !== socket.playerId) {
        return send(socket, {
          type: "error",
          message: "Only the host can change the configuration mode.",
        });
      }

      if (room.gameStarted) {
        return send(socket, {
          type: "error",
          message: "Lobby settings cannot be changed after the game starts.",
        });
      }

      const newMode = data.roleMode;

      if (!["manual", "automatic"].includes(newMode)) {
        return send(socket, {
          type: "error",
          message: "Invalid role configuration mode.",
        });
      }

      room.roleMode = newMode;
      broadcast(room);
      return;
    }

    // CHANGE ROLE CONFIGURATION (HOST ONLY)
    if (data.type === "set-role-config") {
      const room = rooms.get(socket.roomCode);

      if (!room || !room.players.has(socket.playerId)) return;

      if (room.gameStarted) {
        return send(socket, {
          type: "error",
          message: "Lobby settings cannot be changed after the game starts.",
        });
      }

      if (room.hostId !== socket.playerId) {
        return send(socket, {
          type: "error",
          message: "Only the host can configure roles.",
        });
      }

      if (
        !data.roleConfig ||
        typeof data.roleConfig !== "object" ||
        Array.isArray(data.roleConfig)
      ) {
        return send(socket, {
          type: "error",
          message: "Invalid role configuration.",
        });
      }

      const newConfig = createEmptyRoleConfig();

      for (const [role, quantity] of Object.entries(data.roleConfig)) {
        if (!ALL_ROLES.includes(role)) {
          return send(socket, {
            type: "error",
            message: `Unknown role: ${role}.`,
          });
        }

        if (
          !Number.isInteger(quantity) ||
          quantity < 0 ||
          quantity > MAX_PLAYERS
        ) {
          return send(socket, {
            type: "error",
            message: "Role quantities must be between 0 and 16.",
          });
        }

        newConfig[role] = quantity;
      }

      const total = getRoleTotal(newConfig);

      if (total > room.maxPlayers) {
        return send(socket, {
          type: "error",
          message: "The number of selected roles exceeds room capacity.",
        });
      }

      room.roleConfig = newConfig;
      broadcast(room);
      return;
    }

    // START GAME (HOST ONLY)
    if (data.type === "start-game") {
      const room = rooms.get(socket.roomCode);

      if (!room || !room.players.has(socket.playerId)) return;

      if (room.hostId !== socket.playerId) {
        return send(socket, {
          type: "error",
          message: "Only the host can start the game.",
        });
      }

      if (room.gameStarted) {
        return send(socket, {
          type: "error",
          message: "The game has already started.",
        });
      }

      const playerCount = room.players.size;
      let roles;

      try {
        roles =
          room.roleMode === "automatic"
            ? generateAutomaticRoles(room.automaticConfig, playerCount)
            : generateManualRoles(room.roleConfig, playerCount);
      } catch (error) {
        return send(socket, {
          type: "error",
          message: error.message,
        });
      }

      const players = shuffleArray([...room.players.values()]);

      if (roles.length !== players.length) {
        return send(socket, {
          type: "error",
          message: "Role assignment failed. Please check the configuration.",
        });
      }

      room.gameStarted = true;

      players.forEach((player, index) => {
        player.role = roles[index].role;
        player.faction = roles[index].faction;
        player.status = "alive";
        player.judgeAbilityUsed = false;
        player.soldierSurvivedAttack = false;
        player.met = false;
        player.abilityDisabledUntilRound = 0;
        player.revenantPendingRevival = false;
        player.deceiverTargetId = null;
        player.deceiverMissionFailed = false;

        send(player.socket, {
          type: "role-assigned",
          role: player.role,
          faction: player.faction,
        });
      });

      const deceiver = players.find((player) => player.role === "deceiver");
      if (deceiver) {
        const eligibleTargets = players.filter(
          (player) => player.id !== deceiver.id,
        );
        const selectedTarget =
          eligibleTargets[Math.floor(Math.random() * eligibleTargets.length)];
        deceiver.deceiverTargetId = selectedTarget?.id || null;
        if (selectedTarget)
          addPrivateAnnouncement(
            room,
            deceiver.id,
            `Your assigned target is ${selectedTarget.name}. If they are voted out, you win alone. If they die by another cause, your mission fails.`,
          );
      }
      room.gameOver = null;
      startPhase(room, "night");
      return;
    }

    // NIGHT ACTION SUBMISSION (DOCTOR / DETECTIVE)
    if (data.type === "night-action") {
      const room = rooms.get(socket.roomCode);
      if (!room || !room.players.has(socket.playerId)) return;

      const player = room.players.get(socket.playerId);
      if (!isNightOpen(room)) {
        return send(socket, {
          type: "error",
          message:
            "Night actions are only available while the Night timer is active.",
        });
      }
      if (player.status !== "alive") {
        return send(socket, {
          type: "error",
          message: "Eliminated players cannot use Night abilities.",
        });
      }

      const ability = getNightAbility(player.role, room, player);
      if (isAbilityDisabled(player, room)) {
        return send(socket, {
          type: "error",
          message: "Your ability has been disabled for this cycle.",
        });
      }
      if (!ability) {
        return send(socket, {
          type: "error",
          message: "Your role does not have an implemented Night action yet.",
        });
      }

      const targetId = String(data.targetId || "");
      const target = room.players.get(targetId);
      if (!target || target.status !== "alive") {
        return send(socket, {
          type: "error",
          message: "Choose a living player as your target.",
        });
      }

      if (
        ability.action === "forge" &&
        (target.faction !== "mafia" || target.id === player.id)
      ) {
        return send(socket, {
          type: "error",
          message: "Choose another Mafia-team member to conceal.",
        });
      }

      const guessRole = String(data.guessRole || "");
      if (player.role === "hitman" && !ALL_ROLES.includes(guessRole)) {
        return send(socket, {
          type: "error",
          message: "Choose a valid role to guess.",
        });
      }

      // Re-submitting replaces the player's selection for this Night.
      room.nightActions.set(player.id, {
        role: player.role,
        action: ability.action,
        targetId,
        guessRole: player.role === "hitman" ? guessRole : null,
        submittedAt: Date.now(),
      });

      send(socket, { type: "night-action-confirmed", targetId });
      return;
    }

    // ORDINARY MAFIA SHARED KILL TARGET
    if (data.type === "mafia-target") {
      const room = rooms.get(socket.roomCode);
      if (!room || !room.players.has(socket.playerId)) return;

      const player = room.players.get(socket.playerId);
      if (!isNightOpen(room)) {
        return send(socket, {
          type: "error",
          message:
            "The Mafia target can only be changed while the Night timer is active.",
        });
      }
      if (
        player.status !== "alive" ||
        player.role !== "mafia" ||
        isAbilityDisabled(player, room)
      ) {
        return send(socket, {
          type: "error",
          message:
            "Only living ordinary Mafia members can change the shared target.",
        });
      }

      const targetId = String(data.targetId || "");
      const target = room.players.get(targetId);
      if (!target || target.status !== "alive") {
        return send(socket, {
          type: "error",
          message: "Choose a living player as the Mafia target.",
        });
      }

      room.mafiaKillTargetId = targetId;
      room.mafiaTargetSetBy = player.id;
      send(socket, { type: "mafia-target-confirmed", targetId });
      sendMafiaNightState(room);
      return;
    }

    // PRIVATE MAFIA CHAT (NIGHT ONLY)
    if (data.type === "mafia-chat") {
      const room = rooms.get(socket.roomCode);
      if (!room || !room.players.has(socket.playerId)) return;

      const player = room.players.get(socket.playerId);
      if (!isNightOpen(room)) {
        return send(socket, {
          type: "error",
          message:
            "Mafia chat is only available while the Night timer is active.",
        });
      }
      const canUseChannel =
        player.status === "alive" &&
        (player.role === "mafia" ||
          (HELPER_ROLES.includes(player.role) && player.met));
      if (!canUseChannel) {
        return send(socket, {
          type: "error",
          message:
            "Only living Mafia members and Helpers who have met the Mafia can use this channel.",
        });
      }

      const message = String(data.message || "")
        .trim()
        .slice(0, 250);
      if (!message) return;

      const chatMessage = {
        name: player.name,
        color: player.color,
        message,
        time: new Date().toLocaleTimeString([], {
          hour: "2-digit",
          minute: "2-digit",
        }),
        createdAt: Date.now(),
      };

      room.mafiaMessages.push(chatMessage);
      room.mafiaMessages = room.mafiaMessages.slice(-30);
      for (const recipient of room.players.values()) {
        if (
          recipient.status === "alive" &&
          (recipient.role === "mafia" ||
            (HELPER_ROLES.includes(recipient.role) && recipient.met))
        ) {
          send(recipient.socket, {
            type: "mafia-message",
            message: chatMessage,
          });
        }
      }
      return;
    }

    // JUDGE ABILITY
    if (data.type === "judge-decision") {
      const room = rooms.get(socket.roomCode);

      if (!room || !room.players.has(socket.playerId)) return;

      if (!room.gameStarted) {
        return send(socket, {
          type: "error",
          message: "The game has not started.",
        });
      }

      if (!["voting", "tieVoting"].includes(room.phase)) {
        return send(socket, {
          type: "error",
          message: "The Judge ability is only available during voting.",
        });
      }

      const judge = room.players.get(socket.playerId);

      if (
        judge.status !== "alive" ||
        judge.role !== "judge" ||
        isAbilityDisabled(judge, room)
      ) {
        return send(socket, {
          type: "error",
          message: "Only a living Judge can use this ability.",
        });
      }

      if (judge.judgeAbilityUsed) {
        return send(socket, {
          type: "error",
          message: "You have already used your Judge ability.",
        });
      }

      if (room.judgeDecision) {
        return send(socket, {
          type: "error",
          message: "A Judge decision has already been made this voting phase.",
        });
      }

      // Tied candidates cannot vote during Tie Voting.
      if (
        room.phase === "tieVoting" &&
        room.tieCandidates.includes(socket.playerId)
      ) {
        return send(socket, {
          type: "error",
          message:
            "Tied candidates cannot use the Judge ability during Tie Voting.",
        });
      }

      const targetId = String(data.targetId || "");

      let targetName;

      if (targetId === "skip") {
        targetName = "Skip";
      } else {
        const target = room.players.get(targetId);

        if (!target || target.status !== "alive") {
          return send(socket, {
            type: "error",
            message: "Invalid voting target.",
          });
        }

        if (
          room.phase === "tieVoting" &&
          !room.tieCandidates.includes(targetId)
        ) {
          return send(socket, {
            type: "error",
            message: "You can only select a tied candidate or Skip.",
          });
        }

        targetName = target.name;
      }

      // Consume the ability.
      judge.judgeAbilityUsed = true;

      // Store the decision for voting resolution.
      room.judgeDecision = {
        judgeId: judge.id,
        targetId,
      };

      // Public announcement.
      room.judgeAnnouncement = {
        judgeId: judge.id,
        judgeName: judge.name,
        targetId,
        targetName,
      };

      addPublicAnnouncement(
        room,
        `${judge.name} used their Judge role to sway the vote, selecting ${targetName}.`,
      );

      send(socket, {
        type: "judge-decision-confirmed",
        targetId,
      });

      broadcast(room);
      return;
    }

    // SUBMIT VOTE
    if (data.type === "submit-vote") {
      const room = rooms.get(socket.roomCode);

      if (!room || !room.players.has(socket.playerId)) return;

      if (!room.gameStarted) {
        return send(socket, {
          type: "error",
          message: "The game has not started.",
        });
      }

      if (!["voting", "tieVoting"].includes(room.phase)) {
        return send(socket, {
          type: "error",
          message: "Voting is not currently available.",
        });
      }

      const player = room.players.get(socket.playerId);

      if (player.status !== "alive") {
        return send(socket, {
          type: "error",
          message: "Eliminated players cannot vote.",
        });
      }

      const targetId = data.targetId;

      // Tied candidates cannot vote during Tie Voting.
      if (
        room.phase === "tieVoting" &&
        room.tieCandidates.includes(socket.playerId)
      ) {
        return send(socket, {
          type: "error",
          message: "Tied candidates cannot vote during Tie Voting.",
        });
      }

      // Skip is always a valid voting option.
      if (targetId !== "skip") {
        const target = room.players.get(targetId);

        if (!target || target.status !== "alive") {
          return send(socket, {
            type: "error",
            message: "Invalid voting target.",
          });
        }

        // During Tie Voting, only tied candidates may be selected.
        if (
          room.phase === "tieVoting" &&
          !room.tieCandidates.includes(targetId)
        ) {
          return send(socket, {
            type: "error",
            message: "You can only vote for a tied candidate or Skip.",
          });
        }
      }

      // Store or replace the player's vote.
      room.votes.set(socket.playerId, targetId);

      // Confirm privately to the voter.
      send(socket, {
        type: "vote-confirmed",
        targetId,
      });

      return;
    }

    // TEST ELIMINATION (TEMPORARY - HOST ONLY)
    if (data.type === "test-eliminate") {
      const room = rooms.get(socket.roomCode);

      if (!room || !room.players.has(socket.playerId)) return;

      if (!room.gameStarted) {
        return send(socket, {
          type: "error",
          message: "The game has not started.",
        });
      }

      if (room.hostId !== socket.playerId) {
        return send(socket, {
          type: "error",
          message: "Only the host can use this testing control.",
        });
      }

      const target = room.players.get(data.targetId);

      if (!target) {
        return send(socket, {
          type: "error",
          message: "Player not found.",
        });
      }

      if (target.status !== "alive") {
        return send(socket, {
          type: "error",
          message: "That player is already eliminated.",
        });
      }

      eliminatePlayer(room, target, `${target.name} was eliminated (TEST).`);

      console.log(`Room ${room.code}: ${target.name} was eliminated (TEST).`);

      broadcast(room);
      evaluateVictory(room);
      return;
    }

    // GHOST CHAT (ELIMINATED PLAYERS ONLY)
    if (data.type === "ghost-chat") {
      const room = rooms.get(socket.roomCode);

      if (!room || !room.players.has(socket.playerId)) return;

      const player = room.players.get(socket.playerId);

      if (player.status !== "eliminated") {
        return send(socket, {
          type: "error",
          message: "Only eliminated players can use the Ghost Channel.",
        });
      }

      const message = String(data.message || "")
        .trim()
        .slice(0, 250);

      if (!message) return;

      const ghostMessage = {
        name: player.name,
        color: player.color,
        message,
        createdAt: Date.now(),
        time: new Date().toLocaleTimeString([], {
          hour: "2-digit",
          minute: "2-digit",
        }),
      };

      room.ghostMessages.push(ghostMessage);
      room.ghostMessages = room.ghostMessages.slice(-30);

      // Send only to eliminated players
      for (const recipient of room.players.values()) {
        if (recipient.status === "eliminated") {
          send(recipient.socket, {
            type: "ghost-message",
            message: ghostMessage,
          });
        }
      }

      return;
    }

    // CHAT (LOBBY, PUBLIC DISCUSSION, PRIVATE NIGHT CHANNELS)
    if (data.type === "chat" || data.type === "mafia-chat") {
      const room = rooms.get(socket.roomCode);
      if (!room || !room.players.has(socket.playerId)) return;
      const player = room.players.get(socket.playerId);
      const message = String(data.message || "")
        .trim()
        .slice(0, 250);
      if (!message) return;

      let chatChannel = null;
      if (!room.gameStarted) {
        chatChannel = null;
      } else if (room.phase === "discussion") {
        if (player.status !== "alive") {
          return send(socket, {
            type: "error",
            message: "Spectators can only read the discussion.",
          });
        }
        chatChannel = null;
      } else if (room.phase === "night") {
        if (player.status !== "alive") {
          return send(socket, {
            type: "error",
            message:
              "Spectators can observe all Night messages but cannot send them.",
          });
        }
        const canUseMafiaChannel =
          player.role === "mafia" ||
          (HELPER_ROLES.includes(player.role) && player.met);
        chatChannel = canUseMafiaChannel ? "mafia" : "memo";
      } else {
        return send(socket, {
          type: "error",
          message: "Chat is unavailable during this phase.",
        });
      }

      const chatMessage = {
        name: player.name,
        color: player.color,
        message,
        authorId: player.id,
        chatChannel,
        createdAt: Date.now(),
        time: new Date().toLocaleTimeString([], {
          hour: "2-digit",
          minute: "2-digit",
        }),
      };
      room.messages.push(chatMessage);
      room.messages = room.messages.slice(-100);
      broadcast(room);
      return;
    }
  });

  socket.on("close", () => leaveRoom(socket));
  socket.on("error", () => leaveRoom(socket));
});

server.listen(PORT, () => {
  console.log(`Mafia server listening on port ${PORT}`);
});
