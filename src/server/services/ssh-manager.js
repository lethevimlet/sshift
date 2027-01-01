const { Client } = require('ssh2');
const { createHeadlessTerminal } = require('../utils/headless-terminal');

// Screen-sync payload cap (raw, pre-base64) and the scrollback tiers tried
// when the full history is larger than that. See _serializeForSync().
const SYNC_FULL_MAX_BYTES = 768 * 1024;
const SYNC_SCROLLBACK_TIERS = [2000, 500, 100, 0];
const pluginManager = require('../plugins/plugin-manager');
const { convertKeyIfNeeded } = require('../utils/key-converter');
const { resolveConnectionSecrets } = require('../utils/secrets');
const { removeTab } = require('../utils/tab-manager');

class SSHManager {
  constructor() {
    this.sessions = new Map();
    // Data batching configuration
    this.batchInterval = 4; // ~240fps - low latency for responsive rendering
    this.batchMaxSize = 128 * 1024; // 128KB max batch size - send immediately if exceeded
    // Socket.io instance (set via setIO method)
    this.io = null;
    // Makes the SSH connection. The server replaces it with one that lives in
    // the session keeper and so survives a restart (see session-keeper/).
    this.createClient = () => new Client();
    // Called with the id of a session whose keeper is gone.
    this.onSessionLost = null;
  }

  // Set the socket.io instance (called from server initialization)
  setIO(io) {
    this.io = io;
  }

  async connect(socket, options) {
    // "$NAME" credentials (sm secret manager) are resolved here, server-side only.
    options = resolveConnectionSecrets(options);
    // Pre-process private key (auto-convert PPK to OpenSSH format)
    if (options.privateKey && options.privateKey.length > 0) {
      try {
        let keyContent = options.privateKey;
        if (!keyContent.includes('BEGIN')) {
          keyContent = Buffer.from(keyContent, 'base64').toString('utf8');
        }
        options = {
          ...options,
          privateKey: await convertKeyIfNeeded(keyContent, options.passphrase)
        };
      } catch (e) {
        console.error('[SSH] Key conversion failed:', e.message);
        return Promise.reject(new Error(e.message));
      }
    }

    const sessionId = options.sessionId || require('uuid').v4();
    const info = {
      sessionId,
      name: options.name || 'SSH',
      host: options.host,
      port: options.port || 22,
      username: options.username,
      scrollback: options.scrollback || 10000,
      connectedAt: Date.now()
    };
    const conn = await this.createClient(info);

    return new Promise((resolve, reject) => {
      console.log(`[SSH] Attempting connection to ${options.username}@${options.host}:${options.port || 22}`);

      const session = this._createSession(conn, info, {
        cols: options.cols || 80,
        rows: options.rows || 24,
        socket
      });
      session.sockets.add(socket.id);
      session.controllerSocket = socket.id; // first client gets control
      if (options.notice) session.terminal.write(options.notice);

      const config = {
        host: options.host,
        port: options.port || 22,
        username: options.username,
        readyTimeout: 30000,
        // Keep SSH connection alive for sticky sessions
        // These values can be configured via config.json
        keepaliveInterval: options.sshKeepaliveInterval || 10000,
        keepaliveCountMax: options.sshKeepaliveCountMax || 1000
      };

      // Authentication method (key already pre-processed above)
      if (options.password && options.password.length > 0) {
        config.password = options.password;
        console.log('[SSH] Using password authentication');
      } else if (options.privateKey && options.privateKey.length > 0) {
        config.privateKey = options.privateKey;
        if (options.passphrase && options.passphrase.length > 0) {
          config.passphrase = options.passphrase;
        }
        console.log('[SSH] Using private key authentication');
      } else {
        // Try keyboard-interactive for servers that require it
        config.tryKeyboard = true;
        console.log('[SSH] No auth provided, trying keyboard-interactive');
      }

      // Handle keyboard-interactive authentication
      conn.on('keyboard-interactive', (name, instructions, instructionsLang, prompts, finish) => {
        console.log('[SSH] Keyboard-interactive auth requested');
        // For password-based keyboard-interactive, send the password
        if (prompts.length > 0 && options.password) {
          finish([options.password]);
        } else {
          finish([]);
        }
      });

      conn.on('ready', () => {
        console.log(`[SSH] Connection ready: ${sessionId}`);
        
        // Start shell with proper PTY
        conn.shell({
          term: 'xterm-256color',
          cols: session.cols,
          rows: session.rows
        }, (err, stream) => {
          if (err) {
            console.error(`[SSH] Shell error: ${err.message}`);
            socket.emit('ssh-error', { sessionId, message: err.message });
            conn.end();
            reject(err);
            return;
          }

          this._startSession(session, stream);
          // Join the session room to receive broadcasts
          socket.join(`session-${sessionId}`);
          console.log(`[SSH] Shell started: ${sessionId}`);
          resolve(sessionId);
        });
      });

      // A tab that connects again after a restart stays open if that fails.
      this._watchConnection(session, { socket, keepTab: options.reopening, onEnd: reject });

      try {
        conn.connect(config);
      } catch (err) {
        console.error(`[SSH] Connect exception: ${err.message}`);
        reject(err);
      }
    });
  }

  /**
   * Takes over a session that the keeper held while the server restarted.
   * Resolves when its screen is complete, so that browsers can join.
   */
  async adopt({ conn, stream, info, cols, rows, screen }) {
    const noop = () => {};
    const socket = { id: null, emit: noop }; // nobody: the first browser to join gets control
    const session = this._createSession(conn, info, { cols, rows, socket });
    const complete = new Promise((resolve) => session.terminal.write(screen, resolve));
    this._watchConnection(session, { socket });
    this._startSession(session, stream);
    console.log(`[SSH] Session resumed: ${info.sessionId}`);
    conn.release();
    await complete;
  }

  _createSession(conn, info, { cols, rows, socket }) {
    // Create a headless terminal to maintain state
    const { terminal, serializeAddon } = createHeadlessTerminal({ cols, rows, scrollback: info.scrollback });
    return {
      id: info.sessionId,
      conn: conn,
      stream: null,
      socket: socket,
      sockets: new Set(), // Track all connected sockets for this session
      controllerSocket: null, // The socket that has control
      cols: cols,
      rows: rows,
      terminal: terminal, // Headless terminal for state management
      serializeAddon: serializeAddon, // Serialize addon for syncing state
      // Connection info for sessions API
      name: info.name,
      host: info.host,
      port: info.port,
      username: info.username,
      connectedAt: info.connectedAt,
      // Data batching state
      dataChunks: [], // Array of raw Buffers for outgoing data
      dataBufferSize: 0, // Running total of chunk byte lengths for size checks
      batchTimer: null, // Timer for batched sends
      lastDataTime: 0, // Timestamp of last data received
      // Streaming UTF-8 decoder that carries incomplete bytes across
      // flushes. If a multi-byte character is split between two SSH
      // data events and the first half is flushed before the second
      // arrives, toString('utf8') would replace the partial byte with
      // \uFFFD. The streaming decoder instead carries the partial byte
      // forward until the character is complete.
      decoder: new TextDecoder('utf-8'),
      writeQueue: null, // Queue for writes when stream is congested
      drainListener: false // Whether a drain listener is active
    };
  }

  // The shell is open: from here on the session exists for everybody.
  _startSession(session, stream) {
    const sessionId = session.id;
    session.stream = stream;
    // A client-chosen id can collide (two browsers recreating the
    // same expired session after a restart). Retire the previous
    // connection so it cannot keep feeding or tearing down this id.
    const previous = this.sessions.get(sessionId);
    if (previous && previous !== session) {
      console.warn(`[SSH] Replacing existing session with the same id: ${sessionId}`);
      previous.replaced = true;
      if (previous.batchTimer) clearTimeout(previous.batchTimer);
      if (previous.exitTimer) clearTimeout(previous.exitTimer);
      try { previous.stream && previous.stream.destroy(); } catch (_) {}
      try { previous.conn && previous.conn.end(); } catch (_) {}
      try { previous.terminal && previous.terminal.dispose(); } catch (_) {}
    }
    this.sessions.set(sessionId, session);
    const isCurrent = () => this.sessions.get(sessionId) === session;

    // Notify plugins about new session
    pluginManager.onSessionConnect(sessionId, {
      host: session.host,
      port: session.port,
      username: session.username,
      name: session.name,
    });

    // Handle stream data with batching to reduce socket events
    // This prevents performance issues when multiple clients are connected.
    // Buffer raw bytes rather than converting to strings immediately —
    // this avoids corrupting multi-byte UTF-8 characters that span
    // chunk boundaries (each .toString('utf8') would replace the
    // incomplete halves with U+FFFD).
    stream.on('data', (data) => {
      if (isCurrent()) this.bufferData(sessionId, data);
    });

    stream.stderr.on('data', (data) => {
      if (isCurrent()) this.bufferData(sessionId, data);
    });

    stream.on('close', () => {
      console.log(`[SSH] Stream closed: ${sessionId}`);
      if (!isCurrent()) return;
      if (session.exitTimer) {
        clearTimeout(session.exitTimer);
        session.exitTimer = null;
      }
      this.flushData(sessionId);
      this.broadcastToSession(sessionId, 'ssh-disconnected', { sessionId });
      this.disconnect(sessionId);
      removeTab(sessionId);
      if (this.io) {
        this.io.emit('tab-closed', { sessionId });
        this.io.emit('sessions-updated');
      }
    });

    stream.on('exit', (code, signal) => {
      console.log(`[SSH] Stream exit: ${sessionId}, code: ${code}, signal: ${signal}`);
      if (!isCurrent()) return;
      this.broadcastToSession(sessionId, 'ssh-exit', { sessionId, code, signal });
      // Remote process exited. The ssh2 channel normally fires
      // `close` shortly after, but if it doesn't (network drop,
      // half-open socket) the session would linger in the map
      // forever, freezing sticky clients that reattach to it.
      // Arm a 500ms safety timer to force teardown if `close`
      // doesn't fire.
      if (session.exitTimer) clearTimeout(session.exitTimer);
      session.exitTimer = setTimeout(() => {
        console.warn(`[SSH] Stream close did not fire after exit; forcing disconnect for ${sessionId}`);
        this.disconnect(sessionId);
        if (this.io) {
          this.io.emit('tab-closed', { sessionId });
          this.io.emit('sessions-updated');
        }
      }, 500);
    });

    stream.on('error', (err) => {
      console.error(`[SSH] Stream error: ${sessionId}`, err);
      this.broadcastToSession(sessionId, 'ssh-error', { sessionId, message: err.message });
    });
  }

  // `onEnd` is called with an error whenever the connection ends; that only
  // matters to somebody who still waits for it to open.
  _watchConnection(session, { socket, keepTab = false, onEnd = () => {} }) {
    const { conn, id: sessionId } = session;

    // ssh2 emits conn 'error' then 'close' BEFORE the channel's own
    // 'close' on a network drop / keepalive timeout. Tear down through
    // disconnect() (idempotent) so the headless terminal, line buffers
    // and plugin state are released too, not just the map entry; and
    // only when this connection still owns the id.
    const teardown = () => {
      if (this.sessions.get(sessionId) === session) {
        this.broadcastToSession(sessionId, 'ssh-disconnected', { sessionId });
        this.disconnect(sessionId);
      } else if (session.replaced) {
        return;
      } else {
        try { session.terminal && session.terminal.dispose(); } catch (_) {}
        // Another live connection owns this id: leave its tab alone.
        if (this.sessions.has(sessionId)) return;
        if (keepTab && !session.stream) return;
      }
      removeTab(sessionId);
      if (this.io) {
        this.io.emit('tab-closed', { sessionId });
        this.io.emit('sessions-updated');
      }
    };

    conn.on('error', (err) => {
      console.error(`[SSH] Connection error: ${err.message}`);
      if (!session.replaced) socket.emit('ssh-error', { sessionId, message: err.message });
      teardown();
      onEnd(err);
    });

    conn.on('close', () => {
      console.log(`[SSH] Connection closed: ${sessionId}`);
      teardown();
      // A connection that closes before the shell opened never settles
      // otherwise (no error event), leaving ssh-connect hanging.
      onEnd(new Error('Connection closed'));
    });

    // The keeper that held the connection is gone. Nobody ended the session,
    // so its tab stays and connects again.
    conn.on('lost', () => {
      const wasOpen = this.sessions.get(sessionId) === session;
      if (wasOpen) this._release(sessionId);
      else try { session.terminal.dispose(); } catch (_) {}
      onEnd(new Error('The session keeper ended'));
      if (wasOpen && this.onSessionLost) this.onSessionLost(sessionId);
    });
  }

  // Broadcast data to all sockets connected to a session
  broadcastToSession(sessionId, event, data) {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    
    // Use the socket.io instance set during initialization
    if (!this.io) return;
    
    // Emit to all sockets in the session room
    this.io.to(`session-${sessionId}`).emit(event, data);
  }

  // Buffer data for batched broadcast to reduce socket events
  // This improves performance when multiple clients are connected
  bufferData(sessionId, data) {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    
    // Track byte length for size-based flush threshold
    const byteLen = Buffer.isBuffer(data) ? data.length : data.length;
    
    // Add data to chunk array (avoids O(n^2) string concatenation)
    session.dataChunks.push(data);
    session.dataBufferSize += byteLen;
    session.lastDataTime = Date.now();
    
    // If buffer exceeds max size, flush immediately
    if (session.dataBufferSize >= this.batchMaxSize) {
      this.flushData(sessionId);
      return;
    }
    
    // If no timer is running, start one
    if (!session.batchTimer) {
      session.batchTimer = setTimeout(() => {
        this.flushData(sessionId);
      }, this.batchInterval);
    }
  }

  // Flush buffered data to all connected clients
  flushData(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    
    // Clear any pending timer
    if (session.batchTimer) {
      clearTimeout(session.batchTimer);
      session.batchTimer = null;
    }
    
    // If there's data to send, broadcast it
    if (session.dataChunks.length > 0) {
      // Concatenate raw Buffers first, then decode with the streaming
      // TextDecoder. Using { stream: true } carries any incomplete
      // trailing UTF-8 bytes forward to the next flush instead of
      // replacing them with U+FFFD. This is critical for TUI apps
      // whose escape sequences and wide characters span multiple SSH
      // data events that may be flushed separately.
      const combined = Buffer.concat(
        session.dataChunks.map(c => Buffer.isBuffer(c) ? c : Buffer.from(c, 'utf8'))
      );
      const joinedData = session.decoder.decode(combined, { stream: true });
      session.dataChunks = [];
      session.dataBufferSize = 0;
      
      // Write to headless terminal for state sync (batched write)
      if (session.terminal) {
        session.terminal.write(joinedData);
      }
      
      // Notify plugins about terminal output (batched, not per-chunk)
      pluginManager.onData(sessionId, joinedData);
      
      this.broadcastToSession(sessionId, 'ssh-data', { 
        sessionId, 
        data: joinedData
      });
    }
  }

  // Join a session (for receiving updates)
  joinSession(socket, sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      console.log(`[SSH] Cannot join session ${sessionId}: session not found`);
      return false;
    }
    
    // Check if we have a terminal state to send
    let hasTerminalState = false;
    
    // Send current terminal state to the joining socket BEFORE joining the room
    // This ensures the client gets the full state before receiving any new data
    if (session.terminal && session.serializeAddon) {
      const snapshot = this._serializeForSync(session, SYNC_FULL_MAX_BYTES);
      if (snapshot) {
        const base64State = Buffer.from(snapshot.state, 'utf-8').toString('base64');
        console.log(`[SSH] Sending serialized terminal state to socket ${socket.id}, size: ${snapshot.state.length}, base64: ${base64State.length}, scrollback: ${snapshot.scrollbackLines === undefined ? 'full' : snapshot.scrollbackLines}`);
        socket.emit('ssh-screen-sync', {
          sessionId: sessionId,
          state: base64State,
          cols: session.cols,
          rows: session.rows,
          encoded: true,
          partial: snapshot.partial
        });
        hasTerminalState = true;
      }
    }
    
    // Now join the session room to receive future updates
    socket.join(`session-${sessionId}`);
    session.sockets.add(socket.id);
    // Nobody holds control (a server-opened tab, or every client left): the
    // joining client takes it, otherwise its input would be dropped until a
    // manual "take control".
    if (!session.controllerSocket) session.controllerSocket = socket.id;
    console.log(`[SSH] Socket ${socket.id} joined session ${sessionId}`);
    
    // Notify client that they've joined, including whether terminal state was sent
    // and who is the current controller
    socket.emit('ssh-joined', {
      sessionId: sessionId,
      noTerminalState: !hasTerminalState,
      controllerSocket: session.controllerSocket,
      isController: session.controllerSocket === socket.id,
      socketCount: session.sockets.size
    });
    
    if (this.io) {
      this.io.emit('sessions-updated');
    }
    
    return true;
  }

  // Leave a session
  leaveSession(socket, sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    
    const wasController = session.controllerSocket === socket.id;
    session.sockets.delete(socket.id);
    socket.leave(`session-${sessionId}`);
    console.log(`[SSH] Socket ${socket.id} left session ${sessionId}`);
    
    // If the controller left, assign control to another socket
    if (wasController) {
      const remainingSockets = Array.from(session.sockets);
      if (remainingSockets.length > 0) {
        // Assign control to the first remaining socket
        session.controllerSocket = remainingSockets[0];
        console.log(`[SSH] Controller left, reassigning control to ${session.controllerSocket}`);
        
        // Notify the new controller and remaining clients about the new controller
        // Include terminal dimensions so the new controller can resize if needed
        if (this.io) {
          // Broadcast to all clients in the session about the new controller
          this.io.to(`session-${sessionId}`).emit('ssh-control-taken', {
            sessionId,
            controllerSocket: session.controllerSocket,
            cols: session.cols,
            rows: session.rows
          });
        }
      } else {
        session.controllerSocket = null;
      }
    }
    
    if (this.io) {
      this.io.emit('sessions-updated');
    }
  }

  // Take control of a session
  takeControl(socket, sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      console.log(`[SSH] Cannot take control: session ${sessionId} not found`);
      return { success: false, error: 'Session not found' };
    }
    
    // Prevent rapid control transfers (cooldown of 1 second)
    // This prevents "control wars" where multiple clients keep taking control
    const now = Date.now();
    if (session.lastControlTransfer && (now - session.lastControlTransfer) < 1000) {
      console.log(`[SSH] Control transfer cooldown active for session ${sessionId}`);
      return { success: false, error: 'Please wait before taking control again' };
    }
    
    const previousController = session.controllerSocket;
    session.controllerSocket = socket.id;
    session.lastControlTransfer = now;
    console.log(`[SSH] Socket ${socket.id} took control of session ${sessionId} (was ${previousController})`);
    
    // Notify other clients that control was taken
    if (this.io) {
      // Broadcast to all OTHER clients that control was taken
      socket.to(`session-${sessionId}`).emit('ssh-control-taken', {
        sessionId,
        controllerSocket: socket.id
      });
    }
    
    if (this.io) {
      this.io.emit('sessions-updated');
    }
    
    return { 
      success: true, 
      cols: session.cols, 
      rows: session.rows,
      previousController: previousController
    };
  }

  // Release control of a session (become observer)
  releaseControl(socket, sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return { success: false, error: 'Session not found' };
    }
    
    if (session.controllerSocket !== socket.id) {
      return { success: false, error: 'Not the controller' };
    }
    
    // Find another socket to give control to
    const remainingSockets = Array.from(session.sockets).filter(id => id !== socket.id);
    if (remainingSockets.length > 0) {
      session.controllerSocket = remainingSockets[0];
      console.log(`[SSH] Socket ${socket.id} released control, new controller: ${session.controllerSocket}`);
      
      if (this.io) {
        this.io.to(`session-${sessionId}`).emit('ssh-control-released', {
          sessionId,
          controllerSocket: session.controllerSocket
        });
      }
    } else {
      session.controllerSocket = null;
    }
    
    if (this.io) {
      this.io.emit('sessions-updated');
    }
    
    return { success: true };
  }

  // Check if a socket is the controller
  isController(socketId, sessionId) {
    const session = this.sessions.get(sessionId);
    return session && session.controllerSocket === socketId;
  }

  write(sessionId, data) {
    const session = this.sessions.get(sessionId);
    if (session && session.stream) {
      const canWrite = session.stream.write(data);
      if (!canWrite) {
        // Stream buffer is full — queue write and wait for drain.
        // Cap the queue to avoid OOM on a slow/half-open remote;
        // 64 chunks is enough headroom for normal paste flows
        // while bounding memory in pathological cases.
        if (!session.writeQueue) session.writeQueue = [];
        if (session.writeQueue.length >= 64) {
          console.warn(`[SSH] writeQueue overflow for ${sessionId}; dropping ${session.writeQueue.length} queued chunks`);
          session.writeQueue = [];
if (this.io) {
          this.io.to(`session-${sessionId}`).emit('ssh-error', {
            sessionId,
            message: 'bufferFull',
            advisory: true
          });
        }
          return;
        }
        session.writeQueue.push(data);
        if (!session.drainListener) {
          session.drainListener = true;
          session.stream.once('drain', () => {
            session.drainListener = false;
            if (session.writeQueue && session.writeQueue.length > 0) {
              const queue = session.writeQueue;
              session.writeQueue = [];
              for (const chunk of queue) {
                this.write(sessionId, chunk);
              }
            }
          });
        }
      }
    }
  }

  resize(sessionId, cols, rows) {
    const session = this.sessions.get(sessionId);
    if (session && session.stream) {
      try {
        session.stream.setWindow(rows, cols);
      } catch (err) {
        console.error(`[SSH] stream.setWindow failed for ${sessionId}:`, err.message);
      }
      session.cols = cols;
      session.rows = rows;

      // Also resize the headless terminal. xterm.js v6 throws on
      // resize(0, 0) or out-of-range values — wrap so a malformed
      // payload doesn't tear down the entire session.
      if (session.terminal) {
        try {
          session.terminal.resize(cols, rows);
        } catch (err) {
          console.error(`[SSH] headless terminal.resize failed for ${sessionId}:`, err.message);
        }
      }
    }
  }

  // Get current terminal state for a session
  getTerminalState(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session || !session.terminal || !session.serializeAddon) {
      return null;
    }
    const snapshot = this._serializeForSync(session, SYNC_FULL_MAX_BYTES);
    if (!snapshot) return null;
    return {
      state: snapshot.state,
      cols: session.cols,
      rows: session.rows,
      partial: snapshot.partial
    };
  }

  hasSession(sessionId) {
    return this.sessions.has(sessionId);
  }

  // Plain-text view of the active buffer for remote-control/automation
  // plugins: the visible screen plus up to `history` earlier lines, with
  // the input modes a client needs to send correct key sequences. Reads the
  // headless terminal directly — no ANSI serialization.
  getTerminalText(sessionId, { history = 0 } = {}) {
    const session = this.sessions.get(sessionId);
    if (!session || !session.terminal) return null;
    try {
      const terminal = session.terminal;
      const buffer = terminal.buffer.active;
      const extra = Math.max(0, Math.min(Number(history) || 0, 2000));
      const start = Math.max(0, buffer.baseY - extra);
      const end = buffer.baseY + terminal.rows;
      const lines = [];
      for (let y = start; y < end; y++) {
        const line = buffer.getLine(y);
        lines.push(line ? line.translateToString(true) : '');
      }
      while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
      const modes = terminal.modes || {};
      return {
        lines,
        cursorLine: buffer.baseY + buffer.cursorY - start,
        alternateScreen: buffer.type === 'alternate',
        bracketedPaste: !!modes.bracketedPasteMode,
        applicationCursorKeys: !!modes.applicationCursorKeysMode,
        cols: session.cols,
        rows: session.rows
      };
    } catch (err) {
      console.error(`[SSH] Error reading terminal text:`, err.message);
      return null;
    }
  }

  // Serialize a session's screen for a client sync, shrinking the amount
  // of scrollback until the payload fits under `maxBytes`.
  //
  // The old code tried `serialize({ mode: 'normal' })` as a "viewport-only"
  // fallback. `mode` is not a SerializeAddon option — that call returned the
  // exact same full-scrollback payload, so any long-running session whose
  // history serialized above the cap got NO screen state at all: the
  // joining browser saw only the live stream from that point on, and
  // line-diff TUIs (which never repaint rows they consider unchanged) left
  // it with a screen full of black rows until a resize forced a full
  // repaint. That is the "alternating text/black lines when opening a new
  // window" bug.
  //
  // Tiers: full scrollback → recent scrollback → viewport only. The viewport
  // tier is a few KB and is always sent, so a sync can only fail if the
  // serialize addon itself throws.
  _serializeForSync(session, maxBytes) {
    if (!session || !session.terminal || !session.serializeAddon) return null;
    const tiers = [undefined, ...SYNC_SCROLLBACK_TIERS];
    for (const scrollback of tiers) {
      let state;
      try {
        state = scrollback === undefined
          ? session.serializeAddon.serialize()
          : session.serializeAddon.serialize({ scrollback });
      } catch (err) {
        console.error(`[SSH] Error serializing terminal state (scrollback=${scrollback}):`, err.message);
        continue;
      }
      if (typeof state !== 'string') state = String(state);
      if (state.length <= maxBytes || scrollback === 0) {
        if (scrollback !== undefined) {
          console.warn(`[SSH] Terminal state trimmed to ${scrollback} scrollback lines (${state.length} bytes) for sync`);
        }
        return { state, partial: scrollback !== undefined, scrollbackLines: scrollback };
      }
    }
    return null;
  }

  // Get ONLY the visible viewport of a session (no scrollback).
  //
  // getTerminalState() serializes the full 10k-line scrollback, which for a
  // busy session easily exceeds its 1MB guard — it then returns null. That
  // is fine for the client sync path (a one-off manual refresh) but fatal
  // for plugins that poll every couple of seconds to look at the screen:
  // they went blind exactly in the sessions that produce the most output.
  // This serializes the viewport only (~2KB instead of ~200KB), which is
  // also two orders of magnitude cheaper to build.
  getTerminalViewport(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session || !session.terminal || !session.serializeAddon) {
      return null;
    }

    try {
      // scrollback: 0 => last `rows` lines of the normal buffer. When the
      // alternate buffer is active (full-screen TUIs) the addon appends it
      // after a `\x1b[?1049h` marker, so the real screen is at the tail.
      const state = session.serializeAddon.serialize({ scrollback: 0, excludeModes: true });
      return {
        state,
        cols: session.cols,
        rows: session.rows
      };
    } catch (err) {
      console.error(`[SSH] Error getting terminal viewport:`, err.message);
      return null;
    }
  }

  disconnect(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this._release(sessionId);
    removeTab(sessionId);
  }

  // Ends a session and forgets it, but not its tab.
  _release(sessionId) {
    const session = this.sessions.get(sessionId);
    // Clear any pending batch timer
    if (session.batchTimer) {
      clearTimeout(session.batchTimer);
      session.batchTimer = null;
    }
    // Clear any pending exit-safety timer
    if (session.exitTimer) {
      clearTimeout(session.exitTimer);
      session.exitTimer = null;
    }
    // Flush any remaining incomplete UTF-8 bytes from the streaming
    // decoder. Passing { stream: false } (or no option) signals the
    // decoder that the stream has ended, emitting any buffered bytes
    // as replacement characters — there should be none in a clean
    // disconnect, but this prevents a memory leak.
    try { session.decoder.decode(new Uint8Array(0)); } catch (_) {}
    if (session.stream) {
      try { session.stream.end(); } catch (_) {}
      // Also call destroy() to force teardown of half-open sockets.
      // end() only signals EOF and waits for the peer to acknowledge;
      // if the remote is unreachable, end() alone can leave a
      // half-open socket pinning the session in the map until GC.
      try { session.stream.destroy(); } catch (_) {}
    }
    if (session.conn) {
      try { session.conn.end(); } catch (_) {}
    }
    // Dispose of the headless terminal
    if (session.terminal) {
      session.terminal.dispose();
    }
    this.sessions.delete(sessionId);
    // Notify plugins about disconnect
    pluginManager.onSessionDisconnect(sessionId);
  }

  disconnectAll(socketId) {
    for (const [sessionId, session] of this.sessions) {
      if (session.socket.id === socketId) {
        this.disconnect(sessionId);
      }
    }
  }

  getActiveSessions() {
    return this.sessions;
  }
}

module.exports = new SSHManager();