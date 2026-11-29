# Mafia Hosting Test

A minimal real-time room prototype for testing a free Render Web Service.

## Run locally

1. Install Node.js (version 20 or newer).
2. Open a terminal in this folder.
3. Run:

   ```bash
   npm install
   npm start
   ```

4. Open http://localhost:3000 in your browser.

To test locally across devices on the same Wi-Fi, use your computer's local network IP and port 3000. Your firewall may ask permission.

## Deploy to Render

1. Upload this project to a GitHub repository.
2. In Render, choose **New + → Web Service** and connect that repository.
3. Use these settings:
   - Runtime: Node
   - Build Command: `npm install`
   - Start Command: `npm start`
   - Instance Type: Free
4. Deploy. Render will provide a public URL.

No environment variables or database are required for this test.

## What this prototype tests

- Public website hosting
- Creating and joining temporary rooms by code
- WebSocket-based live player-list updates
- WebSocket-based room chat

## Important limitations

- Room data is stored in server memory and disappears if the server restarts or redeploys.
- There is no login, password protection, or production-grade abuse prevention.
- Reconnecting after a disconnect does not restore a previous player session.
- This is a hosting experiment, not the actual Mafia game.
