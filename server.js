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

  if (config.helpersEnabled && config.mafia < 2) {
    return "A Helper needs at least 2 Mafia-team slots (one ordinary Mafia plus the Helper). Add a Mafia slot or turn the Helper off.";
  }

  if (playerCount - config.mafia < 3) {
    return "At least three non-Mafia players are required.";
  }

  if (config.civilian > ROLE_CATALOG.civilian.length) {
    return "There are not enough unique Citizen roles for this configuration.";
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

  const availableCitizenRoles = new Set(ROLE_CATALOG.civilian);
  const selectedCitizenRoles = [];

  function addCitizenRole(role) {
    if (availableCitizenRoles.has(role)) {
      selectedCitizenRoles.push(role);
      availableCitizenRoles.delete(role);
    }
  }

  // Priority 1: Detective
  if (config.civilian >= 1) {
    addCitizenRole("detective");
  }

  // Priority 2: Doctor
  if (config.civilian >= 2) {
    addCitizenRole("doctor");
  }

  // Priority 3 and 4: Up to two distinct Passive/Special roles
  const priorityRoles = shuffleArray([...PASSIVE_ROLES, ...SPECIAL_ROLES]);

  const prioritySlots = Math.min(
    2,
    config.civilian - selectedCitizenRoles.length,
  );

  for (let i = 0; i < prioritySlots; i++) {
    addCitizenRole(priorityRoles[i]);
  }

  // Fill remaining slots with unused Citizen roles
  const remainingSlots = config.civilian - selectedCitizenRoles.length;

  const remainingCitizenRoles = shuffleArray([...availableCitizenRoles]);

  for (let i = 0; i < remainingSlots; i++) {
    selectedCitizenRoles.push(remainingCitizenRoles[i]);
  }

  selectedCitizenRoles.forEach((role) => {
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

const NARRATIVES = {
  nightDeath: [
    "Dawn crept over the town, and {name} was found lifeless, claimed by the night.",
    "The rooster never crowed for {name}. They did not survive the night.",
    "A cold silence greeted the morning. {name} would never wake again.",
    "Whispers spread at first light: {name} was gone, taken in the dark.",
    "The shadows were hungry last night, and {name} paid the price.",
    "Footsteps in the dark, a muffled cry, and by morning {name} was no more.",
  ],
  doctorSave: [
    "Footsteps stalked {name} through the dark, but a vigilant doctor stood in the way. They live to see the dawn.",
    "{name} was marked for death, yet a doctor's lamp burned bright and kept them breathing.",
    "Someone wanted {name} dead tonight. A doctor made sure they didn't get their wish.",
    "A close call! A doctor's steady hands pulled {name} back from the edge.",
    "Death knocked on {name}'s door, but a doctor was already waiting inside.",
  ],
  soldierSurvive: [
    "{name} was ambushed in the dark, but this soldier does not fall easily. They stand, bruised and unbroken.",
    "A blade found {name} in the night, and a soldier's stubborn will turned it aside.",
    "Whoever came for {name} underestimated them. The soldier took the hit and lived.",
    "{name} took a blow that should have been fatal. Their soldier's grit held.",
  ],
  quietNight: [
    "The night passed in uneasy silence. Everyone woke to see the sun.",
    "Nothing stirred in the dark. By dawn, every villager was still breathing.",
    "A strangely peaceful night. No blood was spilled, but someone is surely plotting.",
    "The town held its breath all night, and for once, nobody was lost.",
  ],
  martyrStrike: [
    "With their final breath, the fallen martyr struck back, and {name} was dragged into the grave with them.",
    "Revenge in dying: the martyr's last act of defiance cut down {name}.",
    "The martyr did not fall alone. {name} was taken down along with them.",
    "A dying curse, a final strike. {name} perished alongside the martyr.",
  ],
  bounty: [
    "A bounty on {name} has been claimed. The hunter's work was swift and silent.",
    "Wanted posters don't lie. The bounty on {name} has been claimed.",
    "The hunter tracked {name} through the night, and the bounty on their head has been claimed.",
    "Justice by lantern light: the bounty on {name} has been claimed.",
  ],
  voteOut: [
    "The town has spoken. {name} was cast out by the vote.",
    "Fingers were pointed, voices raised, and in the end the crowd sent {name} to the gallows.",
    "The verdict is in: {name} was voted out and led away from the town.",
    "Torches and shouting filled the square as {name} was driven out by the vote.",
    "The vote is final. {name} will trouble the town no more.",
  ],
  voteSkipped: [
    "The majority chose to skip the vote. No one was eliminated today.",
    "Doubt hung heavy in the square. Most of the town voted to skip, so no one was eliminated.",
    "The majority had no stomach for a verdict. The vote was skipped and no one was eliminated.",
    "Too many suspects, too little proof. The town decided to skip, and no one was eliminated.",
    "The crowd muttered and shrugged, and the majority sided with skipping. No one was eliminated.",
  ],
  judgeSkip: [
    "The Judge's gavel fell on a skip. No one was eliminated.",
    "By the Judge's decree, the vote ends in a skip. No one was eliminated.",
  ],
  voteSilence: [
    "Nobody cast a vote. The day passed in uneasy silence, and no one was eliminated.",
    "The square stayed quiet. With no votes cast, no one was eliminated.",
  ],
  jesterVoted: [
    "{name}, the Jester, was voted out, and the villagers realize too late that they were played.",
    "The crowd cheered as {name} was led away, never suspecting that the Jester had planned it all.",
  ],
  jesterWin: [
    "The Jester has the last laugh. {name} wins the game alone!",
    "Hoodwinked to the very end: {name}, the Jester, wins the game alone.",
  ],
  snitchVoted: [
    "{name}, the Snitch, was dragged to the gallows, but they still have one last secret to spill...",
    "{name}, the Snitch, was voted out, and is whispering a final confession.",
  ],
  snitchReveal: [
    "With their last words, the Snitch pointed a finger: {target} stands with the {faction}.",
    "A dying confession echoes through the square: {target} belongs to the {faction}.",
  ],
  survivorLastStanding: [
    "The smoke clears over a town in ruins. Family and citizens alike are gone, and {name}, the Survivor, is the last one standing amidst the chaos.",
    "When the dust settled, nobody else was left on either side. {name}, the Survivor, outlasted them all.",
    "Every side bled out, but {name} the Survivor kept breathing. Last one standing amidst the chaos, theirs is the only victory left.",
  ],
  survivorTale: [
    "Shared victory: {name}, the Survivor, lived to tell the tale.",
    "Against all odds, {name} the Survivor made it out alive and shares the victory.",
    "{name}, the Survivor, slipped through the chaos and walks away with the winners.",
  ],
  snitchShare: [
    "{name}, the Snitch, bet on the right side and shares the victory.",
    "{name}, the Snitch, pointed the finger at a winner and shares the win.",
  ],
  snitchFinal: [
    "{name}, the Snitch, was silenced by the vote.",
    "The Snitch, {name}, has told their last tale and was voted out.",
  ],
  revenant: [
    "The grave could not hold them. {name}, the Revenant, has clawed their way back into the game.",
    "A cold wind, a creak of earth: {name}, the Revenant, walks among the living again.",
  ],
  priest: [
    "A prayer rises, a candle flickers, and {name} walks out of the grave, brought back by a priest's rite.",
    "A miracle in the morning light: {name} has been resurrected by the Priest.",
  ],
  reporter: [
    "Extra! Extra! A reporter's late-night scoop reveals that {name} is the {role}.",
    "Fresh from the printing press: {name} is the {role}.",
  ],
  judge: [
    "{judge} rose in the courtroom, revealed themselves as the Judge, and swayed the vote toward {target}.",
    "The gavel fell. {judge}, the Judge, stepped forward and decided the vote for {target}.",
  ],
  mafiaWin: [
    "The last lights go out. The Mafia has reached parity, seized the town, and wins the game.",
    "The family has finally taken over. The Mafia reached parity and wins the game.",
  ],
  civilianWin: [
    "Dawn breaks over a safe town. Every Mafia threat has been rooted out, and the Citizens win.",
    "The streets are quiet at last. All ordinary Mafia and met Helpers are gone, and the Citizens win.",
  ],
  deceiverWin: [
    "{name}, the Deceiver, watched their scheme come together. Their mark was voted out, and they win alone.",
    "The mark has fallen exactly as planned. {name}, the Deceiver, wins alone.",
  ],
};

function narrate(key, vars = {}) {
  const template = pickRandom(NARRATIVES[key] || [""]);
  return template.replace(/\{(\w+)\}/g, (_, name) => vars[name] ?? "");
}

function announceSkipResult(room) {
  const results = room.votingResults;
  if (!results || results.outcome !== "skip") return;
  const key = results.judgeOverride
    ? "judgeSkip"
    : results.noVotes
      ? "voteSilence"
      : "voteSkipped";
  addPublicAnnouncement(room, narrate(key));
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
  const raw = String(role || "Unknown");
  const isFormer = raw.startsWith("former_");
  const name = (isFormer ? raw.slice(7) : raw)
    .split("_")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
  return isFormer ? `Former ${name}` : name;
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

function eliminatePlayer(room, player, reason, byVote = false) {
  if (!player || player.status !== "alive") return false;
  player.status = "eliminated";
  for (const deceiver of room.players.values()) {
    if (
      deceiver.role === "deceiver" &&
      deceiver.deceiverTargetId === player.id &&
      !byVote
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
  if (player.role === "revenant" && !player.revenantRevived)
    player.revenantPendingRevival = true;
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
    player.revenantRevived = true;
    player.abilityDisabledUntilRound = 0;
    addPublicAnnouncement(room, narrate("revenant", { name: player.name }));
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

function pickRandom(items) {
  return items.length ? items[crypto.randomInt(items.length)] : null;
}

// The Grave Robber can steal any role, including Neutral roles.
function isStealableRole(role) {
  return ALL_ROLES.includes(role);
}

// 80% of living players, rounded up. Integer math avoids floating-point error.
// 80% of living players, rounded down.
function getSkipRequired(room) {
  const living = [...room.players.values()].filter(
    (player) => player.status === "alive",
  ).length;

  return Math.floor((4 * living) / 5);
}

// Passive abilities are disabled by the Saboteur, except for the Insomniac and the Mafia team.
function isPassiveDisabled(room, player) {
  if (!player || player.role === "insomniac" || player.faction === "mafia")
    return false;
  return (
    Boolean(room.sabotagedNow?.has(player.id)) ||
    isAbilityDisabled(player, room)
  );
}

// A random Citizen role from the lobby, used by Forger concealment.
function getRandomCitizenRole(room) {
  const lobbyRoles = [
    ...new Set(
      [...room.players.values()]
        .filter(
          (player) =>
            player.faction === "civilian" &&
            ROLE_CATALOG.civilian.includes(player.role),
        )
        .map((player) => player.role),
    ),
  ];
  return pickRandom(lobbyRoles.length ? lobbyRoles : ROLE_CATALOG.civilian);
}

// Shared Helper interaction rules (Spy model), also used by Sniper/Forger contact attempts.
// - Helper finds an ordinary Mafia member: the Helper meets the Mafia.
// - Two unmet Helpers: nothing happens (neither meets).
// - Met Helper + unmet Helper (either direction): the unmet Helper meets the Mafia.
function tryHelperContact(room, actor, target, concealed = false) {
  if (!actor || !target || concealed) return false;
  if (!HELPER_ROLES.includes(actor.role)) return false;

  if (target.role === "mafia") {
    if (actor.met) return false;
    meetMafia(room, actor, getRoleLabel(actor.role));
    return true;
  }

  if (HELPER_ROLES.includes(target.role) && target.id !== actor.id) {
    if (actor.met && !target.met) {
      meetMafia(room, target, getRoleLabel(target.role));
      return true;
    }
    if (!actor.met && target.met) {
      meetMafia(room, actor, getRoleLabel(actor.role));
      return true;
    }
  }
  return false;
}

// The Nurse inherits the Doctor's position while no living Doctor exists, and loses it when one returns.
function syncNurseSuccession(room) {
  const doctors = [...room.players.values()].filter(
    (player) => player.role === "doctor",
  );
  const doctorExists = doctors.length > 0;
  const doctorAlive = doctors.some((player) => player.status === "alive");

  for (const nurse of room.players.values()) {
    if (nurse.role !== "nurse") continue;
    const shouldInherit =
      nurse.status === "alive" && doctorExists && !doctorAlive;

    if (shouldInherit && !nurse.nurseInherited) {
      nurse.nurseInherited = true;
      addPrivateAnnouncement(
        room,
        nurse.id,
        "The Doctor is gone. You have inherited the Doctor's position and protection ability.",
      );
    } else if (!shouldInherit && nurse.nurseInherited) {
      nurse.nurseInherited = false;
      if (nurse.status === "alive") {
        addPrivateAnnouncement(
          room,
          nurse.id,
          "A Doctor has returned to the game. You no longer have the Doctor's protection ability.",
        );
      }
    }
  }
}

function findDeceiverFor(room, target) {
  return (
    [...room.players.values()].find(
      (player) =>
        player.status === "alive" &&
        player.role === "deceiver" &&
        !player.deceiverMissionFailed &&
        player.deceiverTargetId === target.id,
    ) || null
  );
}

// Completes a voted-out Snitch's elimination (with or without a final reveal).
// Returns true if the game ended.
function factionLabel(faction) {
  return (
    { mafia: "Mafia", civilian: "Citizens", neutral: "Neutrals" }[faction] ||
    "town"
  );
}

function joinNames(names) {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

function finalizePendingSnitch(room, revealTargetId) {
  const snitch = room.players.get(room.pendingSnitchId);
  room.pendingSnitchId = null;
  if (!snitch || snitch.status !== "alive") return false;

  const revealTarget = revealTargetId ? room.players.get(revealTargetId) : null;
  if (
    revealTarget &&
    revealTarget.status === "alive" &&
    revealTarget.id !== snitch.id
  ) {
    // Only the faction is revealed, and the chosen player's win becomes the Snitch's win.
    snitch.snitchTargetId = revealTarget.id;
    send(snitch.socket, {
      type: "snitch-bound",
      targetName: revealTarget.name,
    });
    addPublicAnnouncement(
      room,
      narrate("snitchReveal", {
        target: revealTarget.name,
        faction: factionLabel(revealTarget.faction),
      }),
    );
  }

  const deceiver = findDeceiverFor(room, snitch);
  eliminatePlayer(
    room,
    snitch,
    narrate("snitchFinal", { name: snitch.name }),
    true,
  );
  if (deceiver) {
    endGame(
      room,
      "neutral",
      narrate("deceiverWin", { name: deceiver.name }),
      deceiver.id,
    );
    return true;
  }
  return evaluateVictory(room);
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
    if (item.chatChannel === "medical")
      return (
        viewer?.status === "eliminated" ||
        ["doctor", "nurse"].includes(viewer?.role)
      );
    if (item.chatChannel === "memo")
      return viewer?.status === "eliminated" || item.authorId === viewer?.id;
    return true;
  });
  // The curse marker is only visible to the Witch who cast it and to spectators.
  const visibleCurseTargetIds = new Set(
    viewer
      ? [...room.players.values()]
          .filter(
            (witch) =>
              witch.role === "witch" &&
              witch.witchCurseTargetId &&
              (viewer.status === "eliminated" || witch.id === viewer.id),
          )
          .map((witch) => witch.witchCurseTargetId)
      : [],
  );
  const playerDetails = [...room.players.values()].map((player) => ({
    id: player.id,
    name: player.name,
    isHost: player.id === room.hostId,
    status: player.status,
    color: player.color,
    cursed: player.status === "alive" && visibleCurseTargetIds.has(player.id),
    stealable: Boolean(
      viewer?.role === "grave_robber" &&
      player.status === "eliminated" &&
      isStealableRole(player.role),
    ),
    deceiverTarget: Boolean(
      viewer?.role === "deceiver" &&
      player.status === "alive" &&
      viewer.deceiverTargetId === player.id &&
      !viewer.deceiverMissionFailed,
    ),
    ...(room.gameOver || room.rolesRevealed
      ? { role: player.role, faction: player.faction }
      : {}),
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
    discussionSkipVotes: room.discussionSkipVotes?.size || 0,
    discussionSkipRequired: getSkipRequired(room),
    discussionSkipVoted: Boolean(
      viewer && room.discussionSkipVotes?.has(viewer.id),
    ),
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
  if (role === "witch" && (room?.round !== 1 || player?.witchCurseTargetId))
    return null;
  if (role === "grave_robber" && player?.graveRobberUsed) return null;
  if (role === "reporter" && player?.reporterUsed) return null;
  if (role === "priest" && player?.priestUsed) return null;
  if (role === "archivist" && player?.archivistUsed) return null;
  if (role === "bounty_hunter" && player?.bountyHunterUsed) return null;
  if (role === "nurse" && room && player) {
    const doctorExists = [...room.players.values()].some(
      (candidate) => candidate.role === "doctor",
    );
    const doctorAlive = [...room.players.values()].some(
      (candidate) =>
        candidate.role === "doctor" && candidate.status === "alive",
    );
    if (doctorExists && !doctorAlive)
      return {
        action: "protect",
        title: "Nurse",
        instruction:
          "The Doctor has been eliminated. You have taken over their role. Choose one living player to protect tonight.",
      };
  }

  if (role === "forger" && player?.met) {
    return {
      action: "forge",
      title: "Forger",
      instruction:
        "Choose one other Mafia-team member to conceal from inspections tonight. They will appear as Citizen to investigators.",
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
    grave_robber: {
      action: "steal_role",
      title: "Grave Robber",
      instruction:
        "Choose one eliminated player to steal their role. You will become that role and its faction. A stolen Helper role starts unmet. This can only be done once.",
    },
    doctor: {
      action: "protect",
      title: "Doctor",
      instruction: "Choose one living player to protect tonight.",
    },
    detective: {
      action: "investigate",
      title: "Detective",
      instruction:
        "Choose one living player to learn whether they belong to the Citizen faction.",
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
    reporter: {
      action: "report",
      title: "Reporter",
      instruction:
        "Choose one living player. Their exact role will be revealed publicly the following day. This ability can only be used once.",
    },
    priest: {
      action: "revive",
      title: "Priest",
      instruction:
        "Choose one eliminated player to revive at the start of the following day. This ability can only be used once.",
    },
    bounty_hunter: {
      action: "raid",
      title: "Bounty Hunter",
      instruction:
        "Choose one living player to raid. If they belong to the Mafia team, they will be eliminated. You may keep trying until you successfully eliminate a Mafia-team member.",
    },
    witch: {
      action: "curse",
      title: "Witch",
      instruction:
        "On Night 1, choose one player to curse. If you are attacked at night, the curse target is eliminated instead and the attacker is revealed to you.",
    },
    investigator: {
      action: "investigate_interactions",
      title: "Investigator",
      instruction:
        "Choose one living player to learn who they interacted with during the Night.",
    },
    archivist: {
      action: "inspect_dead",
      title: "Archivist",
      instruction:
        "Choose one eliminated player to learn their exact role. This ability can only be used once.",
    },
  };
  return abilities[role] || null;
}

// Explains why a role has nothing to do tonight, so the player is never left guessing.
function getNightIdleReason(role, room, player) {
  const former = String(role || "").startsWith("former_");
  if (former)
    return "A Grave Robber took your role, so you sit idle. You have no ability, but you still share your side's fate.";
  if (player?.status !== "alive")
    return "You have been eliminated. You can watch the night unfold from the spectator view.";
  const reasons = {
    mafia: null,
    judge:
      "The Judge has no Night action. Your power is used during voting, once per game, when you can reveal yourself and decide the result.",
    soldier:
      "The Soldier has no Night action. Your Iron Resolve works on its own: you survive one Night attack automatically.",
    insomniac:
      "The Insomniac has no Night action. You never sleep, so you automatically learn who interacted with you, and you will hear it at dawn.",
    martyrdom:
      "Martyrdom has no Night action. If you are killed at Night, one of your killers is taken down with you.",
    revenant: player?.revenantRevived
      ? "Your Second Life has already been spent. You have no Night action."
      : "The Revenant has no Night action. If you are eliminated, you return to the game on the next day.",
    nurse:
      "The Doctor is still alive, so you have no Night action yet. If the Doctor is eliminated, you take over their protection ability.",
    jester:
      "The Jester has no Night action. Your goal is to get voted out during the day.",
    snitch:
      "The Snitch has no Night action. If you are voted out, you will choose a player to expose, and their win becomes your win. If you never snitch, you cannot win.",
    survivor:
      "The Survivor has no Night action. Just stay alive until the game ends.",
    deceiver:
      "The Deceiver has no Night action. Get your assigned target voted out during the day to win alone.",
    reporter:
      "You have already used your one report. You have no Night action left.",
    priest:
      "You have already used your one resurrection. You have no Night action left.",
    archivist:
      "You have already inspected a grave. You have no Night action left.",
    bounty_hunter:
      "Your bounty has already been claimed. You cannot raid again.",
    grave_robber:
      "You have already stolen a role. You have no Night action left.",
    witch: player?.witchCurseTargetId
      ? "Your curse is already cast. If you are attacked at Night, your cursed target dies in your place."
      : "The Witch can only curse a player on Night 1. You have no Night action now.",
  };
  if (role === "nurse") {
    const doctorExists = [...room.players.values()].some(
      (candidate) => candidate.role === "doctor",
    );
    if (!doctorExists)
      return "No Doctor was assigned this match, so the Nurse has no ability and no Night action.";
  }
  return (
    reasons[role] ||
    "Your role has nothing to do at Night. Rest easy and keep an ear out for the others."
  );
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
      idleReason:
        ability || player.role === "mafia"
          ? null
          : getNightIdleReason(player.role, room, player),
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

function retaliateMartyrdom(room, attackers, protectedTargetIds) {
  const living = [...new Set(attackers)].filter(
    (player) => player && player.status === "alive",
  );
  // Priority: ordinary Mafia, then Helpers, then a random attacker.
  const victim =
    pickRandom(living.filter((player) => player.role === "mafia")) ||
    pickRandom(living.filter((player) => HELPER_ROLES.includes(player.role))) ||
    pickRandom(living);
  if (!victim) return;
  // If the Doctor protected the retaliation target, they survive and the save is announced.
  if (protectedTargetIds && protectedTargetIds.has(victim.id)) {
    addPublicAnnouncement(room, narrate("doctorSave", { name: victim.name }));
    return;
  }
  eliminatePlayer(room, victim, narrate("martyrStrike", { name: victim.name }));
}

// Resolves every attack against one target together, so multiple attackers
// produce a single Doctor/Soldier outcome and Martyrdom can pick by priority.
function resolveAttackGroup(room, target, attacks, protectedTargetIds) {
  if (!target || target.status !== "alive") return false;
  const bypass = attacks.some((attack) => attack.bypass);
  const attackers = attacks.map((attack) => attack.attacker).filter(Boolean);
  const attackerNames = [...new Set(attackers.map((player) => player.name))];

  // Witch redirect: the cursed player dies instead, regardless of defenses.
  if (
    target.role === "witch" &&
    target.witchCurseTargetId &&
    !isPassiveDisabled(room, target)
  ) {
    const cursed = room.players.get(target.witchCurseTargetId);
    if (cursed && cursed.status === "alive") {
      addPrivateAnnouncement(
        room,
        target.id,
        `Your curse activated. ${cursed.name} was eliminated instead. The attacker${attackerNames.length === 1 ? " was" : "s were"} ${attackerNames.join(", ") || "the Mafia"}.`,
      );
      const eliminated = eliminatePlayer(
        room,
        cursed,
        narrate("nightDeath", { name: cursed.name }),
      );
      if (
        eliminated &&
        !bypass &&
        cursed.role === "martyrdom" &&
        !isPassiveDisabled(room, cursed)
      ) {
        retaliateMartyrdom(room, attackers, protectedTargetIds);
      }
      return eliminated;
    }
  }

  if (!bypass) {
    if (protectedTargetIds.has(target.id)) {
      addPublicAnnouncement(room, narrate("doctorSave", { name: target.name }));
      return false;
    }

    if (
      target.role === "soldier" &&
      !target.soldierSurvivedAttack &&
      !isPassiveDisabled(room, target)
    ) {
      target.soldierSurvivedAttack = true;
      addPublicAnnouncement(
        room,
        narrate("soldierSurvive", { name: target.name }),
      );
      addPrivateAnnouncement(
        room,
        target.id,
        "Someone tried attacking you at Night. Your Soldier ability has been used.",
      );
      return false;
    }
  }

  const bountyClaimed = attacks.some((attack) => attack.source === "raid");
  const eliminated = eliminatePlayer(
    room,
    target,
    bountyClaimed
      ? narrate("bounty", { name: target.name })
      : narrate("nightDeath", { name: target.name }),
  );
  if (
    eliminated &&
    !bypass &&
    target.role === "martyrdom" &&
    !isPassiveDisabled(room, target)
  ) {
    retaliateMartyrdom(room, attackers, protectedTargetIds);
  }
  return eliminated;
}

function resolveNight(room) {
  const nightActions = room.nightActions;
  const interactions = [];
  room.sabotagedNow = null;

  // 1. Grave Robber's one-time role theft is resolved before other Night actions.
  for (const [robberId, action] of nightActions.entries()) {
    if (action.action !== "steal_role") continue;
    const robber = room.players.get(robberId);
    const victim = room.players.get(action.targetId);
    if (
      !robber ||
      robber.status !== "alive" ||
      robber.role !== "grave_robber" ||
      robber.graveRobberUsed ||
      !victim ||
      victim.status !== "eliminated" ||
      !isStealableRole(victim.role)
    )
      continue;
    const stolenRole = victim.role;
    const stolenFaction = victim.faction;
    robber.role = stolenRole;
    robber.faction = stolenFaction;
    // Stealing another Grave Robber's role grants a fresh steal.
    robber.graveRobberUsed = stolenRole !== "grave_robber";
    // Only an ordinary Mafia is "met" by default. A stolen Helper always starts unmet.
    robber.met = stolenRole === "mafia";
    robber.judgeAbilityUsed = false;
    robber.soldierSurvivedAttack = false;
    robber.reporterUsed = false;
    robber.priestUsed = false;
    robber.archivistUsed = false;
    robber.bountyHunterUsed = false;
    robber.witchCurseTargetId = null;
    robber.deceiverTargetId = null;
    robber.deceiverMissionFailed = false;
    robber.snitchTargetId = null;
    robber.revenantPendingRevival = false;
    robber.revenantRevived = false;
    robber.nurseInherited = false;
    // The original owner loses the role. They keep only a hollow "former" shell with no abilities.
    // Former Mafia-team players still win with the Mafia; former Citizens/Neutrals win with Citizens.
    victim.role = `former_${stolenRole}`;
    victim.faction = stolenFaction === "mafia" ? "mafia" : "civilian";
    victim.met = false;
    victim.revenantPendingRevival = false;
    victim.witchCurseTargetId = null;
    victim.deceiverTargetId = null;
    victim.snitchTargetId = null;
    send(victim.socket, {
      type: "role-stripped",
      role: victim.role,
      faction: victim.faction,
    });
    addPrivateAnnouncement(
      room,
      victim.id,
      `After a Grave Robber took your role, you now sit idle. The ${getRoleLabel(stolenRole)} you once were is gone, and only an echo remains. You have no ability, but you still share your side's fate.`,
    );
    send(robber.socket, {
      type: "role-stolen",
      role: stolenRole,
      faction: stolenFaction,
    });
    addPrivateAnnouncement(
      room,
      robber.id,
      `You stole the ${getRoleLabel(stolenRole)} role. Your faction is now ${stolenFaction === "mafia" ? "Mafia" : stolenFaction === "civilian" ? "Citizen" : "Neutral"}.${HELPER_ROLES.includes(stolenRole) ? " You have not met the Mafia yet." : ""}`,
    );

    if (stolenRole === "mafia") {
      const teammates = [...room.players.values()].filter(
        (player) =>
          player.status === "alive" &&
          player.id !== robber.id &&
          player.role === "mafia",
      );
      addPrivateAnnouncement(
        room,
        robber.id,
        `You have joined the Mafia. Your living teammates: ${teammates.map((player) => player.name).join(", ") || "none"}. You can now use the Mafia channel and the shared target.`,
      );
      for (const mate of teammates) {
        addPrivateAnnouncement(
          room,
          mate.id,
          `${robber.name} has joined the Mafia.`,
        );
      }
    }

    if (stolenRole === "deceiver") {
      const pick = pickRandom(
        [...room.players.values()].filter(
          (player) => player.status === "alive" && player.id !== robber.id,
        ),
      );
      robber.deceiverTargetId = pick ? pick.id : null;
      if (pick) {
        addPrivateAnnouncement(
          room,
          robber.id,
          `Your assigned target is ${pick.name}. If they are voted out, you win alone. If they die by another cause, your mission fails.`,
        );
      }
    }

    if (stolenRole === "doctor") {
      for (const nurse of room.players.values()) {
        if (nurse.role !== "nurse" || nurse.status !== "alive") continue;
        addPrivateAnnouncement(
          room,
          nurse.id,
          `A new Doctor, ${robber.name}, has taken the Doctor's position. You can communicate privately during the Night.`,
        );
        addPrivateAnnouncement(
          room,
          robber.id,
          `Your Nurse is ${nurse.name}. You can communicate privately during the Night.`,
        );
      }
    }
  }

  // 2. Sabotage. Insomniac and Sniper are immune.
  const sabotagedPlayerIds = new Set();
  const sabotageAttempts = [];
  for (const [saboteurId, action] of nightActions.entries()) {
    if (action.action !== "sabotage") continue;
    const saboteur = room.players.get(saboteurId);
    const target = room.players.get(action.targetId);
    if (
      !saboteur ||
      saboteur.status !== "alive" ||
      saboteur.role !== "saboteur" ||
      !target ||
      target.status !== "alive"
    )
      continue;
    if (target.id === saboteur.id) continue;
    sabotageAttempts.push({ saboteur, target });
    if (target.role !== "insomniac" && target.faction !== "mafia") {
      sabotagedPlayerIds.add(target.id);
    }
  }
  room.sabotagedNow = sabotagedPlayerIds;

  const protectedTargetIds = new Set();
  for (const [playerId, action] of nightActions.entries()) {
    if (action.action === "protect" && !sabotagedPlayerIds.has(playerId)) {
      protectedTargetIds.add(action.targetId);
    }
  }

  // 3. Witch Night 1 curse is registered before attacks so it can redirect immediately.
  for (const [witchId, action] of nightActions.entries()) {
    const witch = room.players.get(witchId);
    const target = room.players.get(action.targetId);
    if (
      action.action === "curse" &&
      witch?.role === "witch" &&
      witch.status === "alive" &&
      !sabotagedPlayerIds.has(witchId) &&
      room.round === 1 &&
      target?.status === "alive"
    ) {
      witch.witchCurseTargetId = target.id;
    }
  }

  // 4. Forger concealment: one random Citizen identity per concealed player,
  // used consistently by every inspection and report this Night.
  const forgedIdentities = new Map();
  for (const [forgerId, action] of nightActions.entries()) {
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

    forgedIdentities.set(target.id, getRandomCitizenRole(room));
    addPrivateAnnouncement(
      room,
      forgerId,
      `You concealed ${target.name}'s role for tonight. Inspections and reports will show a false Citizen identity.`,
    );
  }

  // 5. Central interaction record (attempted interactions, including blocked ones).
  const interactionByActor = new Map();
  for (const [actorId, action] of nightActions.entries()) {
    if (!action.targetId) continue;
    const entry = {
      actorId,
      targetId: action.targetId,
      action: action.action,
      outcome: sabotagedPlayerIds.has(actorId) ? "blocked" : "attempted",
    };
    interactions.push(entry);
    interactionByActor.set(actorId, entry);
  }
  let mafiaInteraction = null;
  if (room.mafiaKillTargetId && room.mafiaTargetSetBy) {
    mafiaInteraction = {
      actorId: room.mafiaTargetSetBy,
      targetId: room.mafiaKillTargetId,
      action: "mafia_kill",
      outcome: sabotagedPlayerIds.has(room.mafiaTargetSetBy)
        ? "blocked"
        : "attempted",
    };
    interactions.push(mafiaInteraction);
  }

  // 6. Collect every attack, then resolve them grouped by target.
  const attacks = [];
  const addAttack = (attacker, target, source, interaction, bypass = false) =>
    attacks.push({
      attacker,
      target,
      source,
      interaction,
      bypass,
      landed: false,
    });

  for (const [hitmanId, action] of nightActions.entries()) {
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
    const entry = interactionByActor.get(hitmanId);
    if (action.guessRole !== target.role) {
      if (entry) entry.outcome = "failed";
      continue;
    }
    // A correct guess is an interaction: it can establish contact (same rules as the Spy).
    tryHelperContact(room, hitman, target, forgedIdentities.has(target.id));
    addAttack(hitman, target, "hitman", entry);
  }

  const mafiaTarget =
    room.mafiaKillTargetId && !sabotagedPlayerIds.has(room.mafiaTargetSetBy)
      ? room.players.get(room.mafiaKillTargetId)
      : null;
  if (mafiaTarget && mafiaTarget.status === "alive") {
    addAttack(
      room.players.get(room.mafiaTargetSetBy) || null,
      mafiaTarget,
      "mafia",
      mafiaInteraction,
    );
  }

  // Once no ordinary Mafia remain, the Sniper's shot bypasses all defenses.
  const livingOrdinaryMafia = [...room.players.values()].some(
    (player) => player.status === "alive" && player.role === "mafia",
  );
  if (!livingOrdinaryMafia) {
    for (const [sniperId, action] of nightActions.entries()) {
      if (action.action !== "shoot" || sabotagedPlayerIds.has(sniperId))
        continue;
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
      addAttack(
        sniper,
        target,
        "sniper",
        interactionByActor.get(sniperId),
        true,
      );
    }
  }

  // Bounty Hunter raids: only an ordinary Mafia target can be eliminated.
  const raids = [];
  for (const [hunterId, action] of nightActions.entries()) {
    if (action.action !== "raid" || sabotagedPlayerIds.has(hunterId)) continue;
    const hunter = room.players.get(hunterId);
    const target = room.players.get(action.targetId);
    if (
      !hunter ||
      hunter.status !== "alive" ||
      hunter.role !== "bounty_hunter" ||
      hunter.bountyHunterUsed ||
      !target ||
      target.status !== "alive"
    )
      continue;
    const entry = interactionByActor.get(hunterId);
    if (target.role === "mafia" && !forgedIdentities.has(target.id)) {
      addAttack(hunter, target, "raid", entry);
      raids.push({ hunter, target });
    } else {
      if (entry) entry.outcome = "failed";
      addPrivateAnnouncement(
        room,
        hunterId,
        `Your raid attempt on player ${target.name} failed.`,
      );
    }
  }

  const attacksByTarget = new Map();
  for (const attack of attacks) {
    if (!attacksByTarget.has(attack.target.id))
      attacksByTarget.set(attack.target.id, []);
    attacksByTarget.get(attack.target.id).push(attack);
  }

  let someoneEliminatedTonight = false;
  for (const group of attacksByTarget.values()) {
    const eliminated = resolveAttackGroup(
      room,
      group[0].target,
      group,
      protectedTargetIds,
    );
    for (const attack of group) {
      attack.landed = eliminated;
      if (attack.interaction)
        attack.interaction.outcome = eliminated ? "succeeded" : "failed";
    }
    if (eliminated) someoneEliminatedTonight = true;
  }

  for (const { hunter, target } of raids) {
    const attack = attacks.find(
      (item) => item.source === "raid" && item.attacker === hunter,
    );
    if (attack?.landed) {
      hunter.bountyHunterUsed = true;
      addPrivateAnnouncement(
        room,
        hunter.id,
        `Your raid succeeded. ${target.name} was an ordinary Mafia member. You cannot raid again.`,
      );
    } else {
      addPrivateAnnouncement(
        room,
        hunter.id,
        `Your raid attempt on player ${target.name} failed.`,
      );
    }
  }

  if (!someoneEliminatedTonight) {
    addPublicAnnouncement(room, narrate("quietNight"));
  }

  // 7. Detective: reveals only whether the target is on the Mafia team.
  for (const [detectiveId, action] of nightActions.entries()) {
    if (action.action !== "investigate" || sabotagedPlayerIds.has(detectiveId))
      continue;
    const detective = room.players.get(detectiveId);
    const target = room.players.get(action.targetId);
    if (detective?.status !== "alive" || !target) continue;
    const onMafiaTeam =
      target.faction === "mafia" && !forgedIdentities.has(target.id);
    addPrivateAnnouncement(
      room,
      detectiveId,
      `${target.name} ${onMafiaTeam ? "is part of the Mafia team." : "is not part of the Mafia team."}`,
    );
  }

  // 8. Special Citizen abilities.
  const deadAtNightStart = room.deadAtNightStart || new Set();
  for (const [actorId, action] of nightActions.entries()) {
    const actor = room.players.get(actorId);
    const target = room.players.get(action.targetId);
    if (!actor || actor.status !== "alive" || sabotagedPlayerIds.has(actorId))
      continue;

    if (action.action === "report" && target && !actor.reporterUsed) {
      actor.reporterUsed = true;
      room.publicRoleReveals.push({
        playerId: target.id,
        name: target.name,
        role: forgedIdentities.get(target.id) || target.role,
      });
      addPrivateAnnouncement(
        room,
        actorId,
        `Your report is ready. ${target.name}'s role will be revealed publicly at the start of the day.`,
      );
    }

    if (
      action.action === "revive" &&
      target?.status === "eliminated" &&
      deadAtNightStart.has(target.id) &&
      !actor.priestUsed
    ) {
      actor.priestUsed = true;
      target.status = "alive";
      target.revenantPendingRevival = false;
      if (target.role === "revenant") {
        target.revenantRevived = true;
        meetMafia(room, target, "Revenant");
      }
      room.priestRevives.push({ playerId: target.id, name: target.name });
      addPrivateAnnouncement(
        room,
        actorId,
        `You selected ${target.name} for resurrection. They will return at the start of the day.`,
      );
    }

    // Eligibility is fixed at Night start, so a same-Night revival does not block the Archivist.
    if (
      action.action === "inspect_dead" &&
      target &&
      deadAtNightStart.has(target.id) &&
      !actor.archivistUsed
    ) {
      actor.archivistUsed = true;
      addPrivateAnnouncement(
        room,
        actorId,
        target.role.startsWith("former_")
          ? `${target.name} was once the ${getRoleLabel(target.role.slice(7))}, but a Grave Robber took the role. They now sit idle with no ability.`
          : `${target.name}'s exact role was ${getRoleLabel(target.role)}.`,
      );
    }

    if (
      action.action === "curse" &&
      target?.status === "alive" &&
      actor.role === "witch" &&
      room.round === 1
    ) {
      actor.witchCurseTargetId = target.id;
      addPrivateAnnouncement(
        room,
        actorId,
        `You cursed ${target.name}. If you are attacked at Night, they will be eliminated in your place.`,
      );
    }
  }

  // 9. Investigator: who the selected player interacted with (including failed or blocked actions).
  for (const [investigatorId, action] of nightActions.entries()) {
    if (
      action.action !== "investigate_interactions" ||
      sabotagedPlayerIds.has(investigatorId)
    )
      continue;
    const investigator = room.players.get(investigatorId);
    const subject = room.players.get(action.targetId);
    if (!investigator || investigator.status !== "alive" || !subject) continue;
    const names = [
      ...new Set(
        interactions
          .filter((item) => item.actorId === subject.id)
          .map((item) => room.players.get(item.targetId)?.name)
          .filter(Boolean),
      ),
    ];
    addPrivateAnnouncement(
      room,
      investigatorId,
      names.length
        ? `${subject.name} interacted with: ${names.join(", ")}.`
        : `${subject.name} did not interact with anyone this Night.`,
    );
  }

  // 10. Insomniac: who interacted with them (identities only). Cannot be silenced.
  for (const insomniac of room.players.values()) {
    if (insomniac.role !== "insomniac" || insomniac.status !== "alive")
      continue;
    const visitors = [
      ...new Set(
        interactions
          .filter(
            (item) =>
              item.targetId === insomniac.id && item.actorId !== insomniac.id,
          )
          .map((item) => room.players.get(item.actorId)?.name)
          .filter(Boolean),
      ),
    ];
    const silenceAttempted = sabotageAttempts.some(
      (attempt) => attempt.target.id === insomniac.id,
    );
    addPrivateAnnouncement(
      room,
      insomniac.id,
      `${silenceAttempted ? "Someone tried to silence you, but you were awake. " : ""}${
        visitors.length
          ? `During the Night, these players interacted with you: ${visitors.join(", ")}.`
          : "No one interacted with you during the Night."
      }`,
    );
  }

  // 11. Spy: learns the exact role (or the Forger's false identity) and may trigger contact.
  for (const [spyId, action] of nightActions.entries()) {
    if (action.action !== "spy" || sabotagedPlayerIds.has(spyId)) continue;
    const spy = room.players.get(spyId);
    const target = room.players.get(action.targetId);
    if (!spy || spy.status !== "alive" || spy.role !== "spy" || !target)
      continue;

    const concealed = forgedIdentities.has(target.id);
    const shownRole = concealed ? forgedIdentities.get(target.id) : target.role;
    addPrivateAnnouncement(
      room,
      spyId,
      `${target.name} is the ${getRoleLabel(shownRole)}.`,
    );
    tryHelperContact(room, spy, target, concealed);
  }

  // 12. Saboteur: disables the target for this Night and the following day.
  for (const { saboteur, target } of sabotageAttempts) {
    if (sabotagedPlayerIds.has(saboteur.id)) continue;

    if (target.role === "insomniac") {
      addPrivateAnnouncement(
        room,
        saboteur.id,
        "They were awake. You were caught in the act.",
      );
    } else {
      addPrivateAnnouncement(
        room,
        saboteur.id,
        `You sabotaged ${target.name}. Their ability was disabled for this Night and remains disabled through the following day. It resets at the next Night.`,
      );
      if (target.faction !== "mafia") {
        target.abilityDisabledUntilRound = room.round;
        addPrivateAnnouncement(
          room,
          target.id,
          "Your ability has been sabotaged for this Night and the following day. It will reset when the next Night begins.",
        );
      }
    }
    // Contact does not depend on whether the sabotage took effect.
    tryHelperContact(room, saboteur, target, forgedIdentities.has(target.id));
  }

  // 13. Sniper and Forger contact attempts (Spy interaction model).
  for (const [helperId, action] of nightActions.entries()) {
    if (action.action !== "meet" || sabotagedPlayerIds.has(helperId)) continue;
    const helper = room.players.get(helperId);
    const target = room.players.get(action.targetId);
    if (
      !helper ||
      helper.status !== "alive" ||
      !["sniper", "forger"].includes(helper.role)
    )
      continue;

    if (
      !tryHelperContact(
        room,
        helper,
        target,
        Boolean(target && forgedIdentities.has(target.id)),
      )
    ) {
      addPrivateAnnouncement(
        room,
        helperId,
        "Your attempt to make contact was unsuccessful. No Mafia connection was established.",
      );
    }
  }

  if (!room.interactionLog) room.interactionLog = [];
  room.interactionLog.push(
    ...interactions.map((item) => ({ round: room.round, ...item })),
  );
  room.sabotagedNow = null;
  broadcast(room);
}

function endGame(room, winningFaction, reason, soleWinnerId = null) {
  if (room.gameOver) return;
  if (room.phaseTimer) clearTimeout(room.phaseTimer);
  const players = [...room.players.values()];
  const winnerSet = new Set(
    players
      .filter((player) => {
        if (soleWinnerId) return [].concat(soleWinnerId).includes(player.id);
        // Survivor shares any faction victory, but only while alive.
        if (player.role === "survivor") return player.status === "alive";
        // Neutrals never share a faction win on their own: the Jester only wins when voted out,
        // the Deceiver only through its target, an unstolen Grave Robber cannot win, and a Snitch
        // only wins together with the player they snitched on (handled below).
        if (player.faction === "neutral") return false;
        return player.faction === winningFaction;
      })
      .map((player) => player.id),
  );

  // A Snitch wins whenever the player they snitched on wins, including solo
  // victories such as the Jester's or the Deceiver's (a shared victory).
  const boundSnitches = players.filter(
    (player) =>
      player.role === "snitch" &&
      player.snitchTargetId &&
      winnerSet.has(player.snitchTargetId),
  );
  boundSnitches.forEach((snitch) => winnerSet.add(snitch.id));

  // Surviving Survivors share Citizen and Mafia wins, never solo wins.
  const survivors = soleWinnerId
    ? []
    : players.filter(
        (player) => player.role === "survivor" && winnerSet.has(player.id),
      );

  const extras = [];
  if (survivors.length)
    extras.push(
      narrate("survivorTale", {
        name: joinNames(survivors.map((player) => player.name)),
      }),
    );
  if (boundSnitches.length)
    extras.push(
      narrate("snitchShare", {
        name: joinNames(boundSnitches.map((player) => player.name)),
      }),
    );
  const fullReason = [reason, ...extras].join(" ");

  room.gameOver = {
    winningFaction,
    reason: fullReason,
    soleWinnerId,
    winnerIds: [...winnerSet],
    sharedVictory: extras.length > 0,
  };
  room.phase = "ended";
  room.phaseEndsAt = null;
  addPublicAnnouncement(room, fullReason);
  broadcast(room);
}

// Survivor: privately learns every living player's role when the Mafia is exactly one
// elimination from parity (one ordinary Mafia kill on a non-Mafia player would reach it).
function notifySurvivorMafiaThreat(room) {
  if (room.gameOver) return;
  const survivors = [...room.players.values()].filter(
    (player) =>
      player.role === "survivor" &&
      player.status === "alive" &&
      !isAbilityDisabled(player, room),
  );
  if (!survivors.length) return;

  const living = [...room.players.values()].filter(
    (player) => player.status === "alive",
  );
  const mafiaPower = living.filter(
    (player) =>
      player.role === "mafia" ||
      (HELPER_ROLES.includes(player.role) &&
        player.role !== "sniper" &&
        player.met),
  ).length;

  if (
    living.length < 2 ||
    2 * mafiaPower < living.length - 1 ||
    2 * mafiaPower >= living.length
  )
    return;

  // Send once per distinct situation, not on every phase change.
  const key = `${living
    .map((player) => player.id)
    .sort()
    .join(",")}|${mafiaPower}`;
  if (!room.survivorRevealKeys) room.survivorRevealKeys = new Map();

  const roster = living
    .map((player) => `${player.name}: ${getRoleLabel(player.role)}`)
    .join("; ");
  for (const survivor of survivors) {
    if (room.survivorRevealKeys.get(survivor.id) === key) continue;
    room.survivorRevealKeys.set(survivor.id, key);
    addPrivateAnnouncement(
      room,
      survivor.id,
      `Warning: the Mafia is one elimination away from reaching parity. Living players and their roles: ${roster}`,
    );
  }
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
  const livingUnmetSniper = living.some(
    (player) => player.role === "sniper" && !player.met,
  );

  if (
    2 * (livingOrdinaryMafia + livingMetHelpers) >= living.length &&
    living.length > 0 &&
    !livingUnmetSniper
  ) {
    endGame(room, "mafia", narrate("mafiaWin"));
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
    // Every Citizen and Mafia-side player is dead and only Neutrals remain. If none of them
    // could win along with the Citizens, the Survivor wins alone as the last one standing.
    const survivors = living.filter((player) => player.role === "survivor");
    const teamPlayersAlive = living.some(
      (player) => player.faction === "mafia" || player.faction === "civilian",
    );
    const canWinWithCitizens = living.some(
      (player) =>
        player.role === "snitch" &&
        player.snitchTargetId &&
        room.players.get(player.snitchTargetId)?.faction === "civilian",
    );
    if (survivors.length && !teamPlayersAlive && !canWinWithCitizens) {
      endGame(
        room,
        "neutral",
        narrate("survivorLastStanding", {
          name: joinNames(survivors.map((player) => player.name)),
        }),
        survivors.map((player) => player.id),
      );
      return true;
    }
    endGame(room, "civilian", narrate("civilianWin"));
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
      if (target.role === "judge" && !isAbilityDisabled(target, room)) {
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
      noVotes: true,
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
  if (
    winningTarget?.role === "judge" &&
    !isAbilityDisabled(winningTarget, room)
  ) {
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

  if (target.role === "snitch" && !isAbilityDisabled(target, room)) {
    room.pendingSnitchId = target.id;
    const eligible = [...room.players.values()].filter(
      (player) => player.id !== target.id && player.status === "alive",
    );
    send(target.socket, {
      type: "snitch-choice-required",
      players: eligible.map((player) => ({ id: player.id, name: player.name })),
    });
    addPublicAnnouncement(room, narrate("snitchVoted", { name: target.name }));
    return;
  }

  if (target.role === "jester") {
    eliminatePlayer(
      room,
      target,
      narrate("jesterVoted", { name: target.name }),
      true,
    );
    endGame(
      room,
      "neutral",
      narrate("jesterWin", { name: target.name }),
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
  eliminatePlayer(
    room,
    target,
    narrate("voteOut", { name: target.name }),
    true,
  );
  if (deceiver) {
    endGame(
      room,
      "neutral",
      narrate("deceiverWin", { name: deceiver.name }),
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
    room.messages.push({
      name: "",
      message: `Round ${room.round} (Day)`,
      time: "",
      createdAt: Date.now(),
      type: "round-divider",
    });
    room.messages = room.messages.slice(-100);
    for (const revived of room.priestRevives || []) {
      addPublicAnnouncement(room, narrate("priest", { name: revived.name }));
    }
    room.priestRevives = [];
    for (const reveal of room.publicRoleReveals || []) {
      addPublicAnnouncement(
        room,
        narrate("reporter", {
          name: reveal.name,
          role: getRoleLabel(reveal.role),
        }),
      );
    }
    room.publicRoleReveals = [];
    reviveRevenants(room);
    syncNurseSuccession(room);
    if (evaluateVictory(room)) return;
    notifySurvivorMafiaThreat(room);
  }

  if (phase === "voting") {
    resetVoting(room);
  }

  if (phase === "night") {
    // Skip votes are valid for one Day only.
    room.discussionSkipVotes = new Set();
    room.round++;
    // Priest and Archivist eligibility is fixed by who was already dead when the Night began.
    room.deadAtNightStart = new Set(
      [...room.players.values()]
        .filter((player) => player.status === "eliminated")
        .map((player) => player.id),
    );
    syncNurseSuccession(room);
    notifySurvivorMafiaThreat(room);
    room.messages.push({
      name: "",
      message: `Round ${room.round} (Night)`,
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

  // Skip votes are valid for one Day only.
  room.discussionSkipVotes = new Set();

  const duration =
    phase === "results" && room.pendingSnitchId
      ? 30 * 1000
      : PHASE_DURATIONS[phase];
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
          announceSkipResult(room);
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
        announceSkipResult(room);
        startPhase(room, "results");
        break;

      case "results": {
        // A voted-out Snitch who never chose is eliminated without a reveal.
        if (room.pendingSnitchId) {
          finalizePendingSnitch(room, null);
          if (room.gameOver) break;
        }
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
    room.discussionSkipVotes?.delete(socket.playerId);

    if (room.players.size === 0) {
      if (room.phaseTimer) {
        clearTimeout(room.phaseTimer);
      }

      rooms.delete(room.code);
    } else {
      if (wasHost) {
        room.hostId = room.players.keys().next().value;
      }
      if (room.phase === "discussion") {
        const livingCount = [...room.players.values()].filter(
          (player) => player.status === "alive",
        ).length;
        if (room.discussionSkipVotes?.size >= getSkipRequired(room)) {
          startPhase(room, "voting");
        } else {
          broadcast(room);
        }
      } else {
        broadcast(room);
      }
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

    // LEAVE ROOM
    if (data.type === "leave-room") {
      leaveRoom(socket);

      return send(socket, {
        type: "left-room",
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
        roleMode: "automatic",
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
        publicRoleReveals: [],
        priestRevives: [],

        // Voting state
        votes: new Map(),
        tieCandidates: [],
        votingResults: null,
        nextPhase: null,
        judgeDecision: null,
        judgeAnnouncement: null,
        discussionSkipVotes: new Set(),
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
        player.revenantRevived = false;
        player.reporterUsed = false;
        player.priestUsed = false;
        player.archivistUsed = false;
        player.bountyHunterUsed = false;
        player.witchCurseTargetId = null;
        player.deceiverTargetId = null;
        player.deceiverMissionFailed = false;
        player.graveRobberUsed = false;
        player.snitchTargetId = null;
        player.nurseInherited = false;

        send(player.socket, {
          type: "role-assigned",
          role: player.role,
          faction: player.faction,
        });
      });

      const doctors = players.filter((player) => player.role === "doctor");
      const nurses = players.filter((player) => player.role === "nurse");
      nurses.forEach((nurse, index) => {
        const doctor = doctors.length ? doctors[index % doctors.length] : null;
        if (doctor) {
          addPrivateAnnouncement(
            room,
            doctor.id,
            `Your Nurse is ${nurse.name}. You can communicate privately during the Night.`,
          );
          addPrivateAnnouncement(
            room,
            nurse.id,
            `Your Doctor is ${doctor.name}. You can communicate privately during the Night. You will take over the Doctor's protection ability only after the Doctor is eliminated.`,
          );
        } else {
          addPrivateAnnouncement(
            room,
            nurse.id,
            "No Doctor was assigned in this match, so you will not inherit a protection ability.",
          );
        }
      });

      for (const deceiver of players.filter(
        (player) => player.role === "deceiver",
      )) {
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
      room.rolesRevealed = false;
      room.pendingSnitchId = null;
      room.survivorRevealKey = null;
      room.survivorRevealKeys = new Map();
      room.deadAtNightStart = new Set();
      room.interactionLog = [];
      room.publicRoleReveals = [];
      room.priestRevives = [];
      startPhase(room, "night");
      return;
    }

    // HOST RETURNS EVERYONE TO THE LOBBY AFTER A COMPLETED MATCH.
    if (data.type === "return-to-lobby") {
      const room = rooms.get(socket.roomCode);
      if (!room || room.hostId !== socket.playerId || !room.gameOver) {
        return send(socket, {
          type: "error",
          message: "Only the host can return a completed game to the lobby.",
        });
      }
      if (room.phaseTimer) clearTimeout(room.phaseTimer);
      room.gameStarted = false;
      room.gameOver = null;
      room.rolesRevealed = false;
      room.pendingSnitchId = null;
      room.survivorRevealKey = null;
      room.survivorRevealKeys = new Map();
      room.phase = null;
      room.round = 0;
      room.phaseEndsAt = null;
      room.phaseTimer = null;
      room.nightActions.clear();
      room.mafiaKillTargetId = null;
      room.mafiaTargetSetBy = null;
      room.mafiaMessages = [];
      room.votes.clear();
      room.discussionSkipVotes = new Set();
      room.tieCandidates = [];
      room.votingResults = null;
      room.nextPhase = null;
      room.judgeDecision = null;
      room.judgeAnnouncement = null;
      room.publicRoleReveals = [];
      room.priestRevives = [];
      room.messages = [];
      room.ghostMessages = [];
      room.privateAnnouncements = new Map();
      for (const player of room.players.values()) {
        player.status = "alive";
        for (const key of [
          "role",
          "faction",
          "met",
          "judgeAbilityUsed",
          "soldierSurvivedAttack",
          "abilityDisabledUntilRound",
          "revenantPendingRevival",
          "revenantRevived",
          "reporterUsed",
          "priestUsed",
          "archivistUsed",
          "bountyHunterUsed",
          "witchCurseTargetId",
          "deceiverTargetId",
          "deceiverMissionFailed",
          "graveRobberUsed",
          "snitchTargetId",
          "nurseInherited",
        ])
          delete player[key];
        send(player.socket, { type: "returned-to-lobby" });
      }
      broadcast(room);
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
      const deadTargetActions = ["revive", "inspect_dead", "steal_role"];
      const requiredStatus = deadTargetActions.includes(ability.action)
        ? "eliminated"
        : "alive";
      if (
        !target ||
        target.status !== requiredStatus ||
        (ability.action === "steal_role" && !isStealableRole(target.role))
      ) {
        return send(socket, {
          type: "error",
          message:
            ability.action === "steal_role"
              ? "Choose an eliminated player with a stealable role."
              : deadTargetActions.includes(ability.action)
                ? "Choose an eliminated player."
                : "Choose a living player as your target.",
        });
      }

      if (ability.action === "sabotage" && target.id === player.id) {
        return send(socket, {
          type: "error",
          message: "You cannot sabotage yourself.",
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

      if (ability.action === "steal_role" && player.graveRobberUsed)
        return send(socket, {
          type: "error",
          message: "You have already stolen a role.",
        });
      if (ability.action === "report" && player.reporterUsed)
        return send(socket, {
          type: "error",
          message: "You have already used the Reporter ability.",
        });
      if (ability.action === "revive" && player.priestUsed)
        return send(socket, {
          type: "error",
          message: "You have already used the Priest ability.",
        });
      if (ability.action === "inspect_dead" && player.archivistUsed)
        return send(socket, {
          type: "error",
          message: "You have already used the Archivist ability.",
        });
      if (ability.action === "raid" && player.bountyHunterUsed)
        return send(socket, {
          type: "error",
          message: "You have already completed a successful raid.",
        });
      if (
        ability.action === "curse" &&
        (room.round !== 1 || player.witchCurseTargetId)
      )
        return send(socket, {
          type: "error",
          message: "The Witch can choose a curse target only once, on Night 1.",
        });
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
        narrate("judge", { judge: judge.name, target: targetName }),
      );

      send(socket, {
        type: "judge-decision-confirmed",
        targetId,
      });

      broadcast(room);
      return;
    }

    // SNITCH REVEAL: choice is made after being voted out, before elimination completes.
    if (data.type === "snitch-reveal") {
      const room = rooms.get(socket.roomCode);
      if (!room || room.pendingSnitchId !== socket.playerId) return;
      const snitch = room.players.get(socket.playerId);
      const targetId = String(data.targetId || "");
      const target = room.players.get(targetId);
      if (!snitch || snitch.role !== "snitch") return;
      if (
        targetId !== "__skip__" &&
        (!target || target.id === snitch.id || target.status !== "alive")
      ) {
        return send(socket, {
          type: "error",
          message: "Choose a valid living player to reveal.",
        });
      }
      const ended = finalizePendingSnitch(room, target ? target.id : null);
      if (!ended && !room.gameOver) {
        room.nextPhase = null;
        resetVoting(room);
        startPhase(room, "night");
      } else {
        broadcast(room);
      }
      return;
    }

    // DISCUSSION EARLY-SKIP VOTE (80% OF LIVING PLAYERS)
    if (data.type === "discussion-skip-vote") {
      const room = rooms.get(socket.roomCode);
      if (!room || room.phase !== "discussion") return;
      const player = room.players.get(socket.playerId);
      if (!player || player.status !== "alive") return;
      if (!room.discussionSkipVotes) room.discussionSkipVotes = new Set();
      // Skip votes are only counted (shown as "x / y"), never announced.
      if (room.discussionSkipVotes.has(player.id)) {
        room.discussionSkipVotes.delete(player.id);
      } else {
        room.discussionSkipVotes.add(player.id);
      }
      const livingCount = [...room.players.values()].filter(
        (candidate) => candidate.status === "alive",
      ).length;
      for (const voterId of [...room.discussionSkipVotes])
        if (room.players.get(voterId)?.status !== "alive")
          room.discussionSkipVotes.delete(voterId);
      const required = getSkipRequired(room);
      if (room.discussionSkipVotes.size >= required) {
        startPhase(room, "voting");
      } else {
        broadcast(room);
      }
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
        const hasMedicalPartner =
          ["doctor", "nurse"].includes(player.role) &&
          [...room.players.values()].some(
            (candidate) =>
              candidate.status === "alive" &&
              candidate.id !== player.id &&
              ["doctor", "nurse"].includes(candidate.role) &&
              candidate.role !== player.role,
          );
        chatChannel = hasMedicalPartner
          ? "medical"
          : canUseMafiaChannel
            ? "mafia"
            : "memo";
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
