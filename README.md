# CollabWrite

Real-time collaborative rich-text editor built with React, Quill, Express, Socket.IO, MongoDB, and Groq AI.

**Author:** Siddhi Pawar (`siddhi019@gmail.com`)

## Features
- Real-time collaborative editing, live cursor presence, and typing indicators
- Manual version history snapshots (last 15 saves)
- Password-protected private rooms (persisted via salted scrypt hashes)
- Public read-only view (`/view/:roomId`, protected when room has a password)
- Built-in AI writing assistant (`Summarize`, `Improve`, `Quiz me`) via Groq
- WebRTC live voice room, push-to-talk audio clips, speech-to-text, and PDF export

---

## Local Development

### 1. Server (`server/`)
Copy `server/.env.example` to `server/.env`:
```env
PORT=1234
MONGO_URI=mongodb://127.0.0.1:27017/collabwrite
CLIENT_URL=http://localhost:3000
GROQ_API_KEY=your_groq_api_key_here
```
Install & start:
```bash
cd server
npm install
npm start
```

### 2. Client (`client/`)
Copy `client/.env.example` to `client/.env` (optional locally since `localhost:3000` defaults to `http://localhost:1234`):
```env
REACT_APP_API_URL=http://localhost:1234
```
Install & start:
```bash
cd client
npm install
npm start
```

---

## Deployment (Render Backend + Vercel Frontend)

> Because Socket.IO uses stateful WebSocket connections and rooms, host `server/` on a persistent Node service like **Render** and host `client/` on **Vercel**.

### Step 1: Deploy Backend on Render
1. Push this repository to GitHub.
2. On [Render](https://render.com), click **New + -> Blueprint** (uses `render.yaml`) or **Web Service** with:
   - **Root Directory**: `server`
   - **Build Command**: `npm ci`
   - **Start Command**: `npm start`
   - **Health Check Path**: `/health`
3. Set environment variables on Render:
   - `MONGO_URI`: your MongoDB Atlas connection string
   - `GROQ_API_KEY`: your Groq API key
   - `CLIENT_URL`: your Vercel frontend URL (e.g., `https://your-app.vercel.app`) — update this once Vercel deploys

### Step 2: Deploy Frontend on Vercel
1. On [Vercel](https://vercel.com), import the same GitHub repository:
   - **Root Directory**: `client`
   - **Framework Preset**: Create React App (`npm run build`, output `build`)
2. Set environment variable on Vercel:
   - `REACT_APP_API_URL`: your Render backend URL (e.g., `https://collabwrite-server.onrender.com`)
3. Redeploy Vercel if needed, and ensure `CLIENT_URL` on Render matches the final Vercel URL (comma-separated if you have multiple domains).
