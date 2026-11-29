const http = require("http");
const fs = require("fs");
const path = require("path");
const { WebSocketServer, WebSocket } = require("ws");

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, "public");
const rooms = new Map();

const server = http.createServer((req, res) => {
  const pathname = new URL(req.url, `http://${req.headers.host}`).pathname;
  const requested = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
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
      ".js": "text/javascript; charset=utf-8"
    };
    res.writeHead(200, { "Content-Type": types[ext] || "application/octet-stream" });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server });

function makeCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code;
  do {
    code = Array.from({ length: 5 }, () =>
      alphabet[Math.floor(Math.random() * alphabet.length)]
    ).join("");
  } while (rooms.has(code));
  return code;
}

function send(socket, payload) {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(payload));
  }
}

function roomSnapshot(room) {
  return {
    type: "room-update",
    roomCode: room.code,
    players: [...room.players.values()].map(p => p.name),
    messages: room.messages.slice(-30)
  };
}

function broadcast(room) {
  const payload = JSON.stringify(roomSnapshot(room));
  for (const player of room.players.values()) {
    if (player.socket.readyState === WebSocket.OPEN) {
      player.socket.send(payload);
    }
  }
}

function leaveRoom(socket) {
  if (!socket.roomCode || !socket.playerId) return;
  const room = rooms.get(socket.roomCode);
  if (room) {
    room.players.delete(socket.playerId);
    if (room.players.size === 0) {
      rooms.delete(room.code);
    } else {
      broadcast(room);
    }
  }
  socket.roomCode = null;
  socket.playerId = null;
}

wss.on("connection", socket => {
  socket.on("message", raw => {
    let data;
    try {
      data = JSON.parse(raw.toString());
    } catch {
      return send(socket, { type: "error", message: "Invalid message." });
    }

    if (data.type === "create-room") {
      leaveRoom(socket);
      const name = String(data.name || "Player").trim().slice(0, 18) || "Player";
      const code = makeCode();
      const playerId = Math.random().toString(36).slice(2);
      const room = { code, players: new Map(), messages: [] };
      room.players.set(playerId, { name, socket });
      rooms.set(code, room);
      socket.roomCode = code;
      socket.playerId = playerId;
      send(socket, { type: "joined", roomCode: code, playerId });
      broadcast(room);
      return;
    }

    if (data.type === "join-room") {
      leaveRoom(socket);
      const code = String(data.roomCode || "").trim().toUpperCase();
      const room = rooms.get(code);
      if (!room) return send(socket, { type: "error", message: "Room not found. Check the code." });
      if (room.players.size >= 12) return send(socket, { type: "error", message: "This test room is full (12 players)." });

      const name = String(data.name || "Player").trim().slice(0, 18) || "Player";
      const playerId = Math.random().toString(36).slice(2);
      room.players.set(playerId, { name, socket });
      socket.roomCode = code;
      socket.playerId = playerId;
      send(socket, { type: "joined", roomCode: code, playerId });
      broadcast(room);
      return;
    }

    if (data.type === "chat") {
      const room = rooms.get(socket.roomCode);
      if (!room || !room.players.has(socket.playerId)) return;
      const message = String(data.message || "").trim().slice(0, 250);
      if (!message) return;
      room.messages.push({
        name: room.players.get(socket.playerId).name,
        message,
        time: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
      });
      room.messages = room.messages.slice(-30);
      broadcast(room);
    }
  });

  socket.on("close", () => leaveRoom(socket));
  socket.on("error", () => leaveRoom(socket));
});

server.listen(PORT, () => {
  console.log(`Mafia hosting test listening on port ${PORT}`);
});
