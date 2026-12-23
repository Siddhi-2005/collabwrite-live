require('dotenv').config();

const crypto = require('crypto');
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const mongoose = require('mongoose');
const Groq = require('groq-sdk');

const USER_COLORS = ['#e74c3c', '#3498db', '#2ecc71', '#f1c40f', '#9b59b6', '#e67e22'];
const MAX_HISTORY_SNAPSHOTS = 15;

const DocumentSchema = new mongoose.Schema({
  _id: String,
  content: { type: String, default: '' },
  passwordHash: { type: String, default: '' },
  history: [{
    content: String,
    timestamp: String,
    savedBy: String
  }]
});

const Document = mongoose.models.Document || mongoose.model('Document', DocumentSchema);

/** Parse comma-separated CORS origins from CLIENT_URL. */
function parseAllowedOrigins(raw) {
  if (!raw || typeof raw !== 'string') return [];
  return raw
    .split(',')
    .map((origin) => origin.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}

/** Build a CORS origin validator supporting comma-separated allowlists. */
function buildCorsOrigin(allowedOrigins) {
  if (allowedOrigins.length === 0) return true;
  return (origin, callback) => {
    if (!origin) return callback(null, true);
    const normalized = origin.replace(/\/+$/, '');
    if (allowedOrigins.includes(normalized)) {
      return callback(null, true);
    }
    return callback(new Error(`Origin ${origin} not allowed by CORS`));
  };
}

/** Create a salted scrypt hash for a room password. */
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 32).toString('hex');
  return `${salt}:${derived}`;
}

/** Verify a plaintext password against a stored salt:hash string. */
function verifyPassword(password, storedHash) {
  if (!storedHash) return true;
  if (!password || typeof password !== 'string') return false;
  const [salt, expectedHex] = storedHash.split(':');
  if (!salt || !expectedHex) return false;
  const actualBuf = crypto.scryptSync(password, salt, 32);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

/** Lazily instantiate Groq only when GROQ_API_KEY is configured. */
function getGroqClient() {
  const apiKey = process.env.GROQ_API_KEY && process.env.GROQ_API_KEY.trim();
  if (!apiKey) return null;
  return new Groq({ apiKey });
}

/**
 * Create a document persistence adapter that uses MongoDB when connected
 * and falls back to an in-memory map if MongoDB is unavailable.
 */
function createDocumentStore() {
  const memoryDocs = new Map();
  let warnedFallback = false;

  const isDbReady = () => mongoose.connection.readyState === 1;

  const logFallbackOnce = () => {
    if (!warnedFallback) {
      warnedFallback = true;
      console.warn('⚠️ MongoDB not connected; using in-memory fallback store (changes will not persist across restarts).');
    }
  };

  return {
    async findById(roomId) {
      if (isDbReady()) {
        return Document.findById(roomId).lean();
      }
      logFallbackOnce();
      return memoryDocs.get(roomId) || null;
    },

    async findOrCreate(roomId) {
      if (isDbReady()) {
        let doc = await Document.findById(roomId);
        if (!doc) doc = await Document.create({ _id: roomId, content: '', passwordHash: '', history: [] });
        return doc.toObject();
      }
      logFallbackOnce();
      if (!memoryDocs.has(roomId)) {
        memoryDocs.set(roomId, { _id: roomId, content: '', passwordHash: '', history: [] });
      }
      return memoryDocs.get(roomId);
    },

    async setPasswordHash(roomId, passwordHash) {
      if (isDbReady()) {
        await Document.findByIdAndUpdate(
          roomId,
          { $set: { passwordHash }, $setOnInsert: { content: '', history: [] } },
          { upsert: true }
        );
        return;
      }
      logFallbackOnce();
      const existing = memoryDocs.get(roomId) || { _id: roomId, content: '', passwordHash: '', history: [] };
      existing.passwordHash = passwordHash;
      memoryDocs.set(roomId, existing);
    },

    async saveText(roomId, newText, snapshot) {
      if (isDbReady()) {
        let doc = await Document.findById(roomId);
        if (!doc) doc = new Document({ _id: roomId, content: newText, passwordHash: '', history: [] });
        doc.content = newText;
        if (snapshot) {
          doc.history.push(snapshot);
          if (doc.history.length > MAX_HISTORY_SNAPSHOTS) doc.history.shift();
          doc.markModified('history');
        }
        await doc.save();
        return doc.history || [];
      }
      logFallbackOnce();
      const doc = memoryDocs.get(roomId) || { _id: roomId, content: '', passwordHash: '', history: [] };
      doc.content = newText;
      if (snapshot) {
        doc.history.push(snapshot);
        if (doc.history.length > MAX_HISTORY_SNAPSHOTS) doc.history.shift();
      }
      memoryDocs.set(roomId, doc);
      return doc.history;
    }
  };
}

/** Build the Express app, HTTP server, and Socket.IO instance. */
function createApp(options = {}) {
  const allowedOrigins = parseAllowedOrigins(options.clientUrl ?? process.env.CLIENT_URL);
  const corsOrigin = buildCorsOrigin(allowedOrigins);
  const store = options.store || createDocumentStore();

  const app = express();
  app.use(cors({ origin: corsOrigin }));
  app.use(express.json({ limit: '50mb' }));

  app.get('/', (req, res) => {
    res.json({ status: 'ok', service: 'collabwrite-server' });
  });

  app.get('/health', (req, res) => {
    res.json({
      status: 'ok',
      db: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected',
      aiConfigured: Boolean(process.env.GROQ_API_KEY && process.env.GROQ_API_KEY.trim())
    });
  });

  app.post('/ai', async (req, res) => {
    const { text, instruction } = req.body || {};

    if (!text || typeof text !== 'string' || !text.trim()) {
      return res.status(400).json({ error: 'No text provided' });
    }

    const groq = options.groqClient ?? getGroqClient();
    if (!groq) {
      return res.status(503).json({
        error: 'AI service is not configured. Set GROQ_API_KEY on the server.'
      });
    }

    try {
      const promptInstruction = typeof instruction === 'string' && instruction.trim()
        ? instruction.trim()
        : 'Improve this text.';

      const chatCompletion = await groq.chat.completions.create({
        messages: [
          {
            role: 'system',
            content: 'You are a helpful writing assistant for a collaborative editor. Keep responses concise and professional.'
          },
          {
            role: 'user',
            content: `${promptInstruction}\n\nText to process:\n${text}`
          }
        ],
        model: 'llama-3.3-70b-versatile',
        temperature: 0.7
      });

      return res.json({
        result: chatCompletion.choices[0].message.content
      });
    } catch (error) {
      console.error('AI Error:', error.message);
      return res.status(500).json({
        error: 'AI processing failed',
        msg: error.message
      });
    }
  });

  const server = http.createServer(app);
  const io = new Server(server, {
    cors: {
      origin: corsOrigin,
      methods: ['GET', 'POST']
    }
  });

  const roomUsers = {};

  const emitRoomUsers = (roomId) => {
    const usersObj = roomUsers[roomId] || {};
    const usersList = Object.values(usersObj);
    const room = io.sockets.adapter.rooms.get(roomId);
    const usersInRoom = room
      ? Array.from(room).map((id) => ({
          userId: id,
          userName: usersObj[id]?.userName || 'Guest'
        }))
      : [];

    io.to(roomId).emit('all-users-in-room', usersInRoom);
    io.in(roomId).emit('update-user-list', usersList);
  };

  io.on('connection', (socket) => {
    // WebRTC signaling
    socket.on('call-user', ({ offer, to } = {}) => {
      if (!to) return;
      io.to(to).emit('call-made', { offer, from: socket.id });
    });

    socket.on('make-answer', ({ answer, to } = {}) => {
      if (!to) return;
      io.to(to).emit('answer-made', { answer, to: socket.id });
    });

    socket.on('ice-candidate', ({ candidate, to } = {}) => {
      if (!to || !candidate) return;
      io.to(to).emit('ice-candidate', { candidate, from: socket.id });
    });

    // Public read-only view listener (respects password-protected rooms)
    socket.on('join-view-only', async (payload) => {
      const roomId = typeof payload === 'string' ? payload : payload?.roomId;
      const password = typeof payload === 'object' && payload ? payload.password : '';
      if (!roomId || typeof roomId !== 'string') return;

      try {
        const doc = await store.findById(roomId);
        if (doc?.passwordHash && !verifyPassword(password, doc.passwordHash)) {
          socket.emit('view-locked', {
            roomId,
            message: password ? 'Incorrect password for this private room.' : 'This room is password-protected.'
          });
          return;
        }

        socket.join(roomId);
        if (doc) {
          socket.emit('init-text', {
            content: doc.content || '',
            assignedColor: '#95a5a6'
          });
        } else {
          socket.emit('init-text', {
            content: '<p>This document is empty.</p>',
            assignedColor: '#95a5a6'
          });
        }
      } catch (err) {
        console.error('Public view load error:', err);
      }
    });

    // Collaborative editor room join
    socket.on('join-room', async ({ roomId, userName, password } = {}) => {
      if (!roomId || typeof roomId !== 'string') return;

      try {
        const doc = await store.findOrCreate(roomId);

        if (doc.passwordHash && !verifyPassword(password, doc.passwordHash)) {
          socket.emit('error-msg', 'Incorrect password for this room!');
          return;
        }

        if (!doc.passwordHash && password && typeof password === 'string' && password.trim()) {
          await store.setPasswordHash(roomId, hashPassword(password));
        }

        socket.join(roomId);
        socket.roomId = roomId;
        socket.userName = (typeof userName === 'string' && userName.trim()) ? userName.trim() : 'Guest';
        socket.userColor = USER_COLORS[Math.floor(Math.random() * USER_COLORS.length)];

        if (!roomUsers[roomId]) roomUsers[roomId] = {};

        // Deduplicate previous stale connection with the same display name
        Object.keys(roomUsers[roomId]).forEach((socketId) => {
          if (roomUsers[roomId][socketId].userName === socket.userName && socketId !== socket.id) {
            delete roomUsers[roomId][socketId];
          }
        });

        roomUsers[roomId][socket.id] = {
          userId: socket.id,
          userName: socket.userName,
          color: socket.userColor
        };

        emitRoomUsers(roomId);
        socket.to(roomId).emit('user-notification', `${socket.userName} joined the room`);

        socket.emit('init-text', {
          content: doc.content || '',
          assignedColor: socket.userColor,
          history: doc.history || []
        });
      } catch (err) {
        console.error('Load Error:', err);
        socket.emit('error-msg', 'Failed to join room.');
      }
    });

    socket.on('text-update', async ({ roomId, newText, isManualSave } = {}) => {
      if (!roomId || typeof roomId !== 'string' || !socket.rooms.has(roomId)) return;
      if (typeof newText !== 'string') return;

      socket.to(roomId).emit('text-update', newText);

      try {
        const now = new Date().toLocaleTimeString([], {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit'
        });

        const snapshot = isManualSave
          ? { content: newText, timestamp: now, savedBy: socket.userName || 'Guest' }
          : null;

        const history = await store.saveText(roomId, newText, snapshot);

        if (isManualSave) {
          socket.emit('save-success', { timestamp: now, history });
        }
      } catch (err) {
        console.error('Save Error:', err);
      }
    });

    socket.on('cursor-move', ({ roomId, range, userName, userColor } = {}) => {
      if (!roomId || !socket.rooms.has(roomId) || !range) return;
      socket.to(roomId).emit('cursor-update', {
        id: socket.id,
        range,
        userName: userName || socket.userName,
        userColor: userColor || socket.userColor
      });
    });

    socket.on('typing', ({ roomId, isTyping } = {}) => {
      if (!roomId || !socket.rooms.has(roomId)) return;
      socket.to(roomId).emit('user-typing', {
        isTyping: Boolean(isTyping),
        userName: socket.userName,
        userColor: socket.userColor
      });
    });

    socket.on('audio-clip', ({ roomId, audioBlob } = {}) => {
      if (!roomId || !socket.rooms.has(roomId) || !audioBlob) return;
      socket.to(roomId).emit('audio-clip', { audioBlob });
    });

    socket.on('disconnecting', () => {
      socket.rooms.forEach((roomId) => {
        if (roomId !== socket.id && roomUsers[roomId]?.[socket.id]) {
          const leavingUserName = roomUsers[roomId][socket.id].userName;
          delete roomUsers[roomId][socket.id];
          const remainingUsers = Object.values(roomUsers[roomId]);

          io.in(roomId).emit('update-user-list', remainingUsers);
          io.in(roomId).emit('user-left', socket.id);
          socket.to(roomId).emit('user-notification', `${leavingUserName} left the room`);

          if (remainingUsers.length === 0) {
            delete roomUsers[roomId];
          }
        }
      });
    });
  });

  return { app, server, io, store };
}

/** Connect to MongoDB (if configured) and start listening. */
async function startServer() {
  const mongoUri = process.env.MONGO_URI && process.env.MONGO_URI.trim();
  if (mongoUri) {
    mongoose.connect(mongoUri)
      .then(() => console.log('🏠 Connected to MongoDB'))
      .catch((err) => console.error('❌ MongoDB Connection Error:', err.message));
  } else {
    console.warn('⚠️ MONGO_URI is not set. Running with in-memory fallback storage.');
  }

  const { server } = createApp();
  const PORT = process.env.PORT || 1234;
  server.listen(PORT, () => {
    console.log(`🚀 Server is running on ${PORT}`);
  });
  return server;
}

if (require.main === module) {
  startServer();
}

module.exports = {
  createApp,
  startServer,
  parseAllowedOrigins,
  hashPassword,
  verifyPassword
};
