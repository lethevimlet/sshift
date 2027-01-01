/**
 * MobileTerminalHandler - Provides mobile touch support for xterm.js terminals
 * 
 * Features:
 * - Touch-based text selection with custom handles
 * - Long-press for word selection and context menu
 * - Double-tap for line selection
 * - Mobile-optimized context menu (Copy, Paste, Clear)
 * - Virtual keyboard viewport management
 * - Coordinate mapping from screen touches to terminal row/column
 */
class MobileTerminalHandler {
  constructor(terminal, session, app) {
    this.terminal = terminal;
    this.session = session;
    this.app = app;
    this.sessionId = session.id;
    
    // Selection state
    this.selection = {
      start: null,  // { x, y } in terminal coordinates
      end: null,    // { x, y } in terminal coordinates
      active: false,
      text: ''
    };
    
    // Touch state
    this.touchState = {
      startTime: 0,
      startX: 0,
      startY: 0,
      lastTapTime: 0,
      isLongPress: false,
      longPressTimer: null,
      isDragging: false,
      dragHandle: null, // 'start' or 'end'
      isSelecting: false // True when in selection mode (prevents keyboard)
    };

    // Terminal resize listener disposable
    this._resizeDisposable = null;

    // Scroll tracking (RAF loop + viewport scroll listener)
    this._scrollTracking = false;
    this._scrollRAF = null;
    this._lastScrollOffset = 0;
    this._viewportScrollListener = null;
    
    // UI elements
    this.container = null;
    this.terminalElement = null;
    this.selectionOverlay = null;
    this.startHandle = null;
    this.endHandle = null;
    this.contextMenu = null;
    this.hiddenTextarea = null;
    this._isComposing = false;
    // Full textarea content that has already been synced (sent) to the
    // terminal. All input diffing runs against this persistent baseline —
    // see _syncTextareaToTerminal().
    this._sentValue = '';
    // Ring buffer of the last keyboard/IME events on the hidden textarea
    // (Debug Info → "Copy Input Trace"). Gboard behaviour cannot be
    // reproduced on a desktop; this is how device reports become
    // actionable.
    this._inputTrace = [];
    // xterm focus capture (see _captureTerminalFocus)
    this._xtermCore = null;
    this._xtermTextareaFocusListener = null;
    // Post-composition catch-up sync timer (see _onCompositionEnd)
    this._deferredSyncTimer = null;
    // True during the blur/focus pair that re-opens a dismissed keyboard:
    // the field content must survive it (see _reshowKeyboard).
    this._suppressBlurReset = false;
    // Tallest layout viewport seen per width: with
    // `interactive-widget=resizes-content` the virtual keyboard shrinks
    // window.innerHeight, so "current height well below the max" means
    // the keyboard is up (see _keyboardProbablyHidden).
    this._maxInnerHeightByWidth = {};
    this.contextMenuUserPositioned = false; // Track if user has manually positioned the menu
    
    // Configuration
    this.config = {
      longPressDelay: 500, // ms
      doubleTapDelay: 300,  // ms
      handleSize: 20,       // px
      contextMenuWidth: 50, // px (reduced for compact mobile UI)
      minTouchTarget: 44,   // px (Apple HIG recommendation)
      scrollEdgeSize: 50,   // px - trigger scroll when near edge
      scrollSpeed: 2        // lines per frame
    };
    
    // Viewport management
    this.viewport = {
      originalHeight: null,
      keyboardHeight: 0,
      isKeyboardVisible: false
    };
    
    // Set to true before intentionally blurring the textarea (e.g., collapseKeyboard)
    // so the blur handler knows not to auto-refocus
    this._intentionalBlur = false;
    // The keyboard was open when the finger came down (long press, see
    // _returnFocusAfterLongPress)
    this._typingAtTouchStart = false;
    this._returningFocus = false;
    // True while the keyboard is collapsed (textarea blurred + readonly).
    // Lets _collapseKeyboard early-out: it runs on EVERY touchstart, and
    // repeatedly blurring/re-adding readonly needlessly tears down the
    // IME session state.
    this._keyboardCollapsed = true;
    
    // Bound methods (for event listener management)
    this._boundHandleTouchStart = this._handleTouchStart.bind(this);
    this._boundHandleTouchMove = this._handleTouchMove.bind(this);
    this._boundHandleTouchEnd = this._handleTouchEnd.bind(this);
    this._boundHandleResize = this._handleResize.bind(this);
    this._boundHandleVisualViewport = this._handleVisualViewport.bind(this);
    this._boundHandleContextMenu = this._handleContextMenu.bind(this);
    this._boundHandleKeyDown = this._handleKeyDown.bind(this);
    
    console.log('[MobileTerminal] Handler created for session:', this.sessionId);
  }

  /**
   * Get accurate terminal rendering metrics accounting for CSS padding and font size
   * Uses the actual canvas/xterm-screen element for precise coordinate mapping
   * @private
   * @returns {Object|null} Terminal metrics or null if unavailable
   */
  _getTerminalMetrics() {
    if (!this.terminal || !this.terminal.element) return null;

    const containerRect = this.container.getBoundingClientRect();
    if (containerRect.width === 0 || containerRect.height === 0) return null;

    const cols = this.terminal.cols;
    const rows = this.terminal.rows;
    if (cols === 0 || rows === 0) return null;

    const screenEl = this.terminal.element.querySelector('.xterm-screen');
    if (!screenEl) {
      return this._getFallbackMetrics(containerRect, cols, rows);
    }

    const canvasEl = screenEl.querySelector('canvas');

    let contentLeft, contentTop, contentWidth, contentHeight;

    if (canvasEl) {
      const canvasRect = canvasEl.getBoundingClientRect();
      if (canvasRect.width === 0 || canvasRect.height === 0) {
        return this._getFallbackMetrics(containerRect, cols, rows);
      }
      contentLeft = canvasRect.left;
      contentTop = canvasRect.top;
      contentWidth = canvasRect.width;
      contentHeight = canvasRect.height;
    } else {
      const screenRect = screenEl.getBoundingClientRect();
      const style = window.getComputedStyle(screenEl);
      const paddingLeft = parseFloat(style.paddingLeft) || 0;
      const paddingRight = parseFloat(style.paddingRight) || 0;
      const paddingTop = parseFloat(style.paddingTop) || 0;
      const paddingBottom = parseFloat(style.paddingBottom) || 0;

      contentLeft = screenRect.left + paddingLeft;
      contentTop = screenRect.top + paddingTop;
      contentWidth = screenRect.width - paddingLeft - paddingRight;
      contentHeight = screenRect.height - paddingTop - paddingBottom;
    }

    if (contentWidth <= 0 || contentHeight <= 0) {
      return this._getFallbackMetrics(containerRect, cols, rows);
    }

    const cellWidth = contentWidth / cols;
    const cellHeight = contentHeight / rows;

    return {
      cellWidth,
      cellHeight,
      contentLeft,
      contentTop,
      contentWidth,
      contentHeight,
      offsetX: contentLeft - containerRect.left,
      offsetY: contentTop - containerRect.top,
      cols,
      rows,
      scrollOffset: this.terminal.buffer.active.viewportY,
      containerRect
    };
  }

  /**
   * Fallback metrics using container rect (legacy behavior)
   * @private
   */
  _getFallbackMetrics(containerRect, cols, rows) {
    const cellWidth = containerRect.width / cols;
    const cellHeight = containerRect.height / rows;
    return {
      cellWidth,
      cellHeight,
      contentLeft: containerRect.left,
      contentTop: containerRect.top,
      contentWidth: containerRect.width,
      contentHeight: containerRect.height,
      offsetX: 0,
      offsetY: 0,
      cols,
      rows,
      scrollOffset: this.terminal.buffer.active.viewportY,
      containerRect
    };
  }

  /**
   * Initialize the mobile handler - attach to terminal element
   * @param {HTMLElement} terminalElement - The terminal wrapper element
   */
  init(terminalElement) {
    this.terminalElement = terminalElement;
    this.container = terminalElement.querySelector('.terminal-container') || terminalElement;
    
    if (!this.container) {
      console.error('[MobileTerminal] No terminal container found');
      return;
    }
    
    // Turns off the browser's own text selection (style.css)
    this.container.classList.add('touch-selection');

    // Create UI elements
    this._createSelectionOverlay();
    this._createSelectionHandles();
    this._createContextMenu();
    this._createHiddenTextarea();
    this._captureTerminalFocus();
    this._noteViewportHeight();
    
    // Attach event listeners
    this._attachEventListeners();
    
    console.log('[MobileTerminal] Initialized for session:', this.sessionId);
  }

  /**
   * Route every xterm focus request to the hidden textarea (v1.8.2).
   *
   * xterm registers its own `mousedown` listener on the terminal element
   * that focuses ITS helper textarea. On a phone a tap fires
   * touchstart/touchend (our handlers focus the mobile textarea) and then
   * the browser's compatibility mousedown about 1 ms later, which let
   * xterm steal the focus straight back. Verified in headless Chrome with
   * touch emulation: `document.activeElement` ended on
   * `.xterm-helper-textarea` after every tap. Gboard was therefore typing
   * into xterm's textarea, whose Android IME handling (clear the field
   * after every input) is the well-known source of repeated/duplicated
   * words with suggestions, and the diff pipeline below never saw a
   * single keystroke on real devices.
   *
   * The core's `focus()` is shadowed with an own property (the mousedown
   * listener calls `this.focus()` dynamically) and restored in destroy();
   * a focus listener on xterm's textarea is the safety net for any other
   * path that manages to focus it.
   * @private
   */
  _captureTerminalFocus() {
    const t = this.terminal;
    if (!t) return;
    const core = t._core;
    if (core && typeof core.focus === 'function' &&
        !Object.prototype.hasOwnProperty.call(core, 'focus')) {
      this._xtermCore = core;
      core.focus = () => { this._focusHiddenTextarea(); };
    }
    const ta = t.textarea;
    if (ta && typeof ta.addEventListener === 'function') {
      try { ta.tabIndex = -1; } catch (_) {}
      this._xtermTextareaFocusListener = () => {
        if (!this.hiddenTextarea) return;
        this._trace('xterm-focus', {});
        this._focusHiddenTextarea();
        // Could not take it (selection mode): at least keep Gboard off
        // xterm's textarea so no input ever flows through xterm's path.
        if (typeof document !== 'undefined' && document.activeElement === ta &&
            typeof ta.blur === 'function') {
          ta.blur();
        }
      };
      ta.addEventListener('focus', this._xtermTextareaFocusListener);
    }
  }

  /**
   * Undo _captureTerminalFocus.
   * @private
   */
  _releaseTerminalFocus() {
    if (this._xtermCore) {
      try { delete this._xtermCore.focus; } catch (_) {}
      this._xtermCore = null;
    }
    const ta = this.terminal && this.terminal.textarea;
    if (ta && this._xtermTextareaFocusListener && typeof ta.removeEventListener === 'function') {
      ta.removeEventListener('focus', this._xtermTextareaFocusListener);
    }
    this._xtermTextareaFocusListener = null;
  }
  
  /**
   * Create the selection overlay element
   * @private
   */
  _createSelectionOverlay() {
    this.selectionOverlay = document.createElement('div');
    this.selectionOverlay.className = 'mobile-selection-overlay';
    this.selectionOverlay.style.display = 'none';
    this.container.appendChild(this.selectionOverlay);
  }
  
  /**
   * Create selection handles (start and end)
   * @private
   */
  _createSelectionHandles() {
    // Start handle
    this.startHandle = document.createElement('div');
    this.startHandle.className = 'mobile-selection-handle mobile-selection-handle-start';
    this.startHandle.innerHTML = '<div class="handle-visual"></div>';
    this.startHandle.style.display = 'none';
    this.container.appendChild(this.startHandle);
    
    // End handle
    this.endHandle = document.createElement('div');
    this.endHandle.className = 'mobile-selection-handle mobile-selection-handle-end';
    this.endHandle.innerHTML = '<div class="handle-visual"></div>';
    this.endHandle.style.display = 'none';
    this.container.appendChild(this.endHandle);
    
    // Add touch listeners to handles
    this._setupHandleTouchListeners(this.startHandle, 'start');
    this._setupHandleTouchListeners(this.endHandle, 'end');
  }
  
  /**
   * Setup touch listeners for selection handles
   * @private
   */
  _setupHandleTouchListeners(handle, type) {
    handle.addEventListener('touchstart', (e) => {
      e.preventDefault();
      e.stopPropagation();
      
      // Set selecting mode to prevent keyboard
      this.touchState.isSelecting = true;
      this.touchState.isDragging = true;
      this.touchState.dragHandle = type;
      // The container never sees this touchstart (stopPropagation), so
      // reset the gesture flags of the long press that made the selection
      // here; otherwise a cancelled drag left isDragging stuck (see the
      // touchcancel listener below).
      this.touchState.isLongPress = false;
      this.touchState.gestureHandled = false;
      handle.classList.add('active');

      // The handle hangs below the text and the finger lands on the
      // handle, not on the character. Remember how far the finger is from
      // the middle of the selected cell, so a sideways drag stays on the
      // same row instead of jumping to the row under the handle.
      this._dragGrabOffset = { x: 0, y: 0 };
      const touch = e.touches && e.touches[0];
      const anchor = type === 'start' ? this.selection.start : this.selection.end;
      const cell = anchor ? this._terminalToScreenCoords(anchor.x, anchor.y) : null;
      const containerRect = this.container.getBoundingClientRect();
      if (touch && cell) {
        this._dragGrabOffset = {
          x: touch.clientX - (containerRect.left + cell.x + cell.width / 2),
          y: touch.clientY - (containerRect.top + cell.y + cell.height / 2)
        };
      }
    }, { passive: false });
    
    handle.addEventListener('touchmove', (e) => {
      if (!this.touchState.isDragging) return;
      e.preventDefault();

      const touch = e.touches[0];
      const off = this._dragGrabOffset || { x: 0, y: 0 };
      const coords = this._screenToTerminalCoords(touch.clientX - off.x, touch.clientY - off.y);

      if (coords) {
        if (type === 'start') {
          this.selection.start = coords;
        } else {
          this.selection.end = coords;
        }

        this._scheduleSelectionUpdate();
      }
    }, { passive: false });
    
    const endDrag = (e) => {
      if (e.cancelable) e.preventDefault();
      e.stopPropagation();
      this.touchState.isDragging = false;
      this.touchState.dragHandle = null;
      handle.classList.remove('active');
      
      // Update context menu position after handle drag
      if (this.selection.active) {
        this._positionContextMenu();
      }
    };
    handle.addEventListener('touchend', endDrag, { passive: false });
    // The OS can cancel a touch (notification shade, back gesture, call).
    handle.addEventListener('touchcancel', endDrag, { passive: false });
  }
  
  /**
   * Normalize selection so start is always before end
   * @private
   */
  _normalizeSelection() {
    if (!this.selection.start || !this.selection.end) return;
    
    const start = this.selection.start;
    const end = this.selection.end;
    
    // Compare positions (row first, then column)
    const startPos = start.y * this.terminal.cols + start.x;
    const endPos = end.y * this.terminal.cols + end.x;
    
    // If end is before start, swap them
    if (endPos < startPos) {
      const temp = this.selection.start;
      this.selection.start = this.selection.end;
      this.selection.end = temp;
    }
  }
  
  /**
   * Create the mobile context menu
   * @private
   */
  _createContextMenu() {
    this.contextMenu = document.createElement('div');
    this.contextMenu.className = 'mobile-context-menu';
    this.contextMenu.innerHTML = `
      <div class="mobile-menu-drag-handle">
        <i class="fas fa-grip-lines"></i>
      </div>
      <div class="mobile-menu-row">
        <button class="mobile-menu-btn" data-action="copy">
          <i class="fas fa-copy"></i>
          <span>Copy</span>
        </button>
        <button class="mobile-menu-btn" data-action="paste">
          <i class="fas fa-paste"></i>
          <span>Paste</span>
        </button>
        <button class="mobile-menu-btn" data-action="clear">
          <i class="fas fa-times"></i>
          <span>Clear</span>
        </button>
      </div>
    `;
    this.contextMenu.style.display = 'none';
    document.body.appendChild(this.contextMenu);
    
    // Setup drag handle
    this._setupContextMenuDrag();
    
    // Add click handlers
    this.contextMenu.querySelectorAll('.mobile-menu-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const action = btn.dataset.action;
        this._handleMenuAction(action);
      });
      
      // Prevent context menu from closing on item touch
      btn.addEventListener('touchstart', (e) => {
        e.stopPropagation();
      }, { passive: true });

      // A button takes the focus when pressed, which closes the keyboard.
      btn.addEventListener('mousedown', (e) => e.preventDefault());
    });
    
    // Close menu on outside click. Ignore the click a browser may still
    // synthesize from the gesture that opened the menu.
    this._boundDocumentClick = (e) => {
      if (!this.contextMenu || this.contextMenu.contains(e.target)) return;
      if (this._menuShownAt && Date.now() - this._menuShownAt < 400) return;
      this.hideContextMenu();
    };
    document.addEventListener('click', this._boundDocumentClick);
  }
  
  /**
   * Setup drag functionality for context menu
   * @private
   */
  _setupContextMenuDrag() {
    const dragHandle = this.contextMenu.querySelector('.mobile-menu-drag-handle');
    if (!dragHandle) return;
    
    let isDragging = false;
    let startX, startY;
    let menuX, menuY;
    
    dragHandle.addEventListener('touchstart', (e) => {
      e.preventDefault();
      e.stopPropagation();
      
      isDragging = true;
      const touch = e.touches[0];
      startX = touch.clientX;
      startY = touch.clientY;
      
      // Get current menu position
      const rect = this.contextMenu.getBoundingClientRect();
      menuX = rect.left;
      menuY = rect.top;
      
      dragHandle.style.cursor = 'grabbing';
    }, { passive: false });
    
    // Touch events keep targeting the element the touch started on, so
    // the move/end listeners live on the drag handle itself (they used to
    // be added to document per handler and were never removed, keeping
    // every closed tab's handler and terminal alive).
    dragHandle.addEventListener('touchmove', (e) => {
      if (!isDragging) return;
      
      const touch = e.touches[0];
      const deltaX = touch.clientX - startX;
      const deltaY = touch.clientY - startY;
      
      // Update menu position
      const newX = menuX + deltaX;
      const newY = menuY + deltaY;
      
      // Keep menu within viewport bounds
      const maxX = window.innerWidth - this.contextMenu.offsetWidth;
      const maxY = window.innerHeight - this.contextMenu.offsetHeight;
      
      this.contextMenu.style.left = `${Math.max(0, Math.min(maxX, newX))}px`;
      this.contextMenu.style.top = `${Math.max(0, Math.min(maxY, newY))}px`;
      
      // Mark that user has manually positioned the menu
      this.contextMenuUserPositioned = true;
    }, { passive: true });
    
    const endMenuDrag = () => {
      if (isDragging) {
        isDragging = false;
        dragHandle.style.cursor = 'grab';
      }
    };
    dragHandle.addEventListener('touchend', endMenuDrag);
    dragHandle.addEventListener('touchcancel', endMenuDrag);
  }
  
  /**
   * Create hidden textarea for clipboard operations and keyboard input
   * @private
   */
  _createHiddenTextarea() {
    this.hiddenTextarea = document.createElement('textarea');
    this.hiddenTextarea.className = 'mobile-hidden-textarea';
    this.hiddenTextarea.setAttribute('autocomplete', 'off');
    this.hiddenTextarea.setAttribute('autocorrect', 'off');
    this.hiddenTextarea.setAttribute('autocapitalize', 'off');
    this.hiddenTextarea.setAttribute('spellcheck', 'false');
    this.hiddenTextarea.setAttribute('readonly', 'true');
    this.hiddenTextarea.style.position = 'absolute';
    this.hiddenTextarea.style.left = '-9999px';
    this.hiddenTextarea.style.top = '0';
    this.hiddenTextarea.style.width = '1px';
    this.hiddenTextarea.style.height = '1px';
    this.hiddenTextarea.style.opacity = '0';
    this.hiddenTextarea.style.fontSize = '16px'; // Prevent zoom on iOS
    document.body.appendChild(this.hiddenTextarea);
    
    // Handle paste events
    this.hiddenTextarea.addEventListener('paste', (e) => {
      e.preventDefault();
      if (this._pasteInProgress) return;
      const text = e.clipboardData.getData('text');
      this._pasteText(text);
    });
    
    // Handle input events (for virtual keyboard)
    //
    // The textarea accumulates what the user typed so IME/autocorrect
    // keyboards (Gboard etc.) can operate on real text (replacing a
    // misspelled word with the correction, inserting suggestions, ...).
    //
    // We mirror the textarea into the terminal by diffing its content
    // against `_sentValue` — the content we've already sent — inside
    // _syncTextareaToTerminal(). Diffing against a PERSISTENT baseline
    // (instead of a per-event `beforeinput` snapshot) makes the sync
    // idempotent: Gboard fires input/composition events in
    // device-specific orders around suggestion taps, sometimes without a
    // matching beforeinput, and any event sequence now converges to the
    // textarea content being sent exactly once.
    //
    // This fixes the "each autocomplete tap re-types the whole line" loop:
    // the old per-event snapshot was reset to '' after every input and on
    // compositionend, so an input event arriving without a fresh snapshot
    // treated the ENTIRE textarea as newly-appended text and re-sent it.
    // Worse, a post-compositionend guard overwrote the textarea with that
    // empty snapshot, desyncing Gboard's own state from the textarea and
    // making it re-insert the full text on the next suggestion tap.
    this.hiddenTextarea.addEventListener('input', (e) => {
      this._trace('input', {
        inputType: e.inputType,
        data: e.data,
        composing: !!(e.isComposing || this._isComposing)
      });

      if (this.touchState.isDragging || this.selection.active) {
        return;
      }

      // Sync on EVERY input event, including the ones fired while an IME
      // composition is in flight (v1.8.2). Composition updates are almost
      // always plain appends (one letter, or a whole glided word), so the
      // diff emits just the new characters and the terminal echoes the
      // word as it is typed, exactly like a physical keyboard. When Gboard
      // reshapes the composed word (autocorrect, suggestion tap) the diff
      // erases back to the divergence and retypes, which is what a human
      // would do. Waiting for compositionend (v1.7.x) made every word
      // appear only when the space was pressed and lost the final commit
      // whenever Chrome delivered compositionend before the last DOM
      // update. The diff is idempotent, so extra events cost nothing.
      this._syncTextareaToTerminal();
    });
    
    // Handle keydown for special keys
    this.hiddenTextarea.addEventListener('keydown', (e) => {
      this._handleTextareaKeyDown(e);
    });

    this._attachTextareaFocusListeners();
  }

  /**
   * keydown on the hidden textarea. Extracted for unit tests.
   *
   * Text keys are left to the browser (the input diff mirrors them).
   * Enter inserts a newline that the diff turns into \r. Backspace on an
   * empty field is sent straight to the terminal (the browser has nothing
   * to delete, so no input event would follow). Every other non-text key
   * (arrows, Home/End, Delete, F-keys, Ctrl/Alt chords from a physical
   * keyboard) is translated to its escape sequence here, because on
   * mobile xterm's own textarea never has focus any more (see
   * _captureTerminalFocus) and the caret must not move inside the field.
   * @private
   */
  _handleTextareaKeyDown(e) {
    if (e.key === 'Enter' || e.key === 'Backspace' || e.key === 'Tab') {
      this._trace('keydown', { key: e.key, composing: this._isComposing });
    }
    if (this.selection.active) {
      e.preventDefault();
      return;
    }

    // IME-driven keydowns (keyCode 229 / "Unidentified" / "Process")
    // carry no key; the IME edits the field through input events.
    // Never preventDefault them: on some Gboard builds the Enter key
    // arrives this way while a word is still composing, and swallowing
    // it meant "Enter needs two taps".
    if (e.keyCode === 229 || e.key === 'Unidentified' || e.key === 'Process') {
      return;
    }

    if (e.key === 'Enter') {
      // Let the browser insert the newline into the textarea. The input
      // diff (_syncTextareaToTerminal) translates it to \r and KEEPS the
      // submitted text in the field. Clearing the field here (the old
      // behaviour) was a programmatic edit that Gboard never sees: its
      // own model of the field still held the previous sentence, and the
      // next suggestion tap re-committed "old sentence + new word" —
      // which the diff then faithfully re-typed into the terminal
      // (the "autocomplete repeats previous sentences" bug). The field
      // is only cleared when the keyboard is collapsed (textarea blurred),
      // at which point the IME session is torn down anyway.
      return;
    } else if (e.key === 'Backspace') {
      // Let the browser handle backspace in the textarea; the input diff
      // will detect the deletion and send \x7f to the terminal.
      // Only prevent default if the textarea is empty (nothing to delete).
      if (!this.hiddenTextarea.value) {
        e.preventDefault();
        this._sendToTerminal('\x7f');
      }
    } else if (e.key === 'Tab') {
      e.preventDefault();
      this._sendToTerminal('\t');
      // No tracking reset: see the Enter comment above.
    } else {
      const seq = this._specialKeySequence(e);
      if (seq) {
        e.preventDefault();
        this._trace('special', { key: e.key, seq });
        this._sendToTerminal(seq);
      }
    }
  }

  /**
   * Escape sequence for a physical-keyboard special key, or null when the
   * browser should handle the key (plain text, paste/copy/select-all
   * chords that the app handles elsewhere, bare modifiers).
   * @private
   */
  _specialKeySequence(e) {
    const key = e.key;
    if (!key) return null;
    const ctrl = !!e.ctrlKey;
    const alt = !!e.altKey;
    const meta = !!e.metaKey;
    const shift = !!e.shiftKey;
    const mod = 1 + (shift ? 1 : 0) + (alt ? 2 : 0) + (ctrl ? 4 : 0);
    const app = !!(this.terminal && this.terminal.modes && this.terminal.modes.applicationCursorKeysMode);

    if (key.length === 1) {
      if (!ctrl && !alt && !meta) return null; // typed text → input diff
      if (meta) return null;
      const lower = key.toLowerCase();
      // Ctrl+V / Ctrl+Shift+V paste and Ctrl+A select-all are handled by
      // the document-level handler (_handleKeyDown); Ctrl+C copies when a
      // selection is active (that case returned earlier).
      if (ctrl && !alt && (lower === 'v' || lower === 'a')) return null;
      let seq = null;
      if (ctrl) {
        const code = lower.charCodeAt(0);
        if (code >= 97 && code <= 122) seq = String.fromCharCode(code - 96);
        else if (key === ' ' || key === '@' || key === '2') seq = '\x00';
        else if (key === '[' || key === '3') seq = '\x1b';
        else if (key === '\\' || key === '4') seq = '\x1c';
        else if (key === ']' || key === '5') seq = '\x1d';
        else if (key === '^' || key === '6') seq = '\x1e';
        else if (key === '_' || key === '7' || key === '-') seq = '\x1f';
        else if (key === '8' || key === '?') seq = '\x7f';
        else seq = key;
      } else {
        seq = key;
      }
      return alt ? '\x1b' + seq : seq;
    }

    const cursor = (letter) => {
      if (mod > 1) return '\x1b[1;' + mod + letter;
      return (app ? '\x1bO' : '\x1b[') + letter;
    };
    const tilde = (n) => (mod > 1 ? '\x1b[' + n + ';' + mod + '~' : '\x1b[' + n + '~');
    const fkey = (n) => {
      if (n <= 4) {
        const l = 'PQRS'[n - 1];
        return mod > 1 ? '\x1b[1;' + mod + l : '\x1bO' + l;
      }
      const codes = { 5: 15, 6: 17, 7: 18, 8: 19, 9: 20, 10: 21, 11: 23, 12: 24 };
      return tilde(codes[n]);
    };

    switch (key) {
      case 'ArrowUp': return cursor('A');
      case 'ArrowDown': return cursor('B');
      case 'ArrowRight': return cursor('C');
      case 'ArrowLeft': return cursor('D');
      case 'Home': return cursor('H');
      case 'End': return cursor('F');
      case 'PageUp': return tilde(5);
      case 'PageDown': return tilde(6);
      case 'Insert': return tilde(2);
      case 'Delete': return tilde(3);
      case 'Escape': return '\x1b';
      default: {
        const m = /^F(\d{1,2})$/.exec(key);
        if (m) {
          const n = parseInt(m[1], 10);
          if (n >= 1 && n <= 12) return fkey(n);
        }
        return null;
      }
    }
  }

  /**
   * The rest of the hidden-textarea listeners (focus/blur/composition).
   * @private
   */
  _attachTextareaFocusListeners() {
    // Prevent focus when in selection mode or when selection is active
    this.hiddenTextarea.addEventListener('focus', (e) => {
      this._trace('focus', {});
      if (this._returningFocus) return;
      if (this.touchState.isSelecting || this.selection.active) {
        e.preventDefault();
        this._intentionalBlur = true;
        this.hiddenTextarea.blur();
        this._collapseKeyboard();
      }
    });

    // The blur tears down the IME session: a reset that had to wait for
    // the field to lose focus (see _resetInputTracking) is applied now.
    this.hiddenTextarea.addEventListener('blur', () => this._onTextareaBlur());

    // Composition events for IME/autocomplete handling
    this.hiddenTextarea.addEventListener('compositionstart', (e) => {
      this._trace('compositionstart', { data: e && e.data });
      this._isComposing = true;
    });

    this.hiddenTextarea.addEventListener('compositionend', (e) => {
      this._trace('compositionend', { data: e && e.data });
      this._onCompositionEnd();
    });
  }

  /**
   * blur on the hidden textarea: the IME session is gone, so a reset that
   * had to wait for the field to lose focus (see _resetInputTracking) is
   * applied now — except during the blur/focus pairs of _reshowKeyboard and
   * of a long press (_returnFocusAfterLongPress), which must keep the field
   * exactly as the IME last saw it.
   * @private
   */
  _onTextareaBlur() {
    this._trace('blur', { reshow: this._suppressBlurReset });
    this._isComposing = false;
    if (this._pendingTrackingReset && !this._suppressBlurReset && !this._typingAtTouchStart) {
      this._resetInputTracking();
    }
  }

  /**
   * Chrome takes the focus from the input field on every long press, just
   * before it fires contextmenu, and Android then closes the keyboard: the
   * page grows and the text moves away from the selection. Giving the focus
   * back at once keeps the keyboard open. One that was closed when the finger
   * came down stays closed.
   * @private
   */
  _returnFocusAfterLongPress() {
    if (!this._typingAtTouchStart || !this.hiddenTextarea || this._isTextareaFocused()) return;
    const { selectionStart, selectionEnd } = this.hiddenTextarea;
    this._returningFocus = true;
    try {
      this.hiddenTextarea.focus({ preventScroll: true });
      this.hiddenTextarea.setSelectionRange(selectionStart, selectionEnd);
    } finally {
      this._returningFocus = false;
    }
  }

  /**
   * Record one keyboard/IME event (ring buffer, see Debug Info → Copy
   * Input Trace). Values are trimmed so the trace stays small.
   * @private
   */
  _trace(kind, extra) {
    if (!this._inputTrace) this._inputTrace = [];
    const ta = this.hiddenTextarea;
    const value = ta && typeof ta.value === 'string' ? ta.value : '';
    const entry = {
      t: Date.now(),
      kind,
      len: value.length,
      tail: value.length > 48 ? '…' + value.slice(-48) : value,
      sel: ta && typeof ta.selectionStart === 'number' ? [ta.selectionStart, ta.selectionEnd] : undefined,
      sentLen: this._sentValue ? this._sentValue.length : 0
    };
    if (typeof document !== 'undefined' && ta) {
      entry.focused = document.activeElement === ta;
    }
    Object.keys(extra || {}).forEach(k => {
      let v = extra[k];
      if (typeof v === 'string' && v.length > 64) v = v.slice(0, 64) + '…';
      if (v !== undefined) entry[k] = v;
    });
    this._inputTrace.push(entry);
    if (this._inputTrace.length > 400) this._inputTrace.splice(0, this._inputTrace.length - 400);
  }

  /**
   * @returns {Array} copy of the keyboard/IME event trace
   */
  getInputTrace() {
    return (this._inputTrace || []).slice();
  }

  /**
   * @returns {boolean} true while the hidden textarea owns focus (a live
   *   IME session may be tracking its content)
   * @private
   */
  _isTextareaFocused() {
    return typeof document !== 'undefined' && !!this.hiddenTextarea &&
      document.activeElement === this.hiddenTextarea;
  }

  /**
   * compositionend handler, extracted so the deferred-reset behaviour is
   * unit-testable without a DOM.
   * @private
   */
  _onCompositionEnd() {
    this._isComposing = false;
    // A reset was requested while the composition was in flight
    // (e.g. a selection started mid-word): apply it now, discarding the
    // composition result, instead of having cleared the field under the
    // IME. If the field is still focused the reset stays deferred (until
    // blur) and the composition result is synced like any other input.
    if (this._pendingTrackingReset) {
      this._resetInputTracking();
      if (!this._pendingTrackingReset) return;
    }
    // Sync whatever the composition left in the textarea. Because the
    // diff runs against the persistent _sentValue baseline, this is
    // idempotent: text that was already sent by an input event firing
    // before compositionstart (a Gboard timing quirk) is not re-sent,
    // and a duplicate input event firing right after compositionend
    // diffs to nothing.
    if (!this.touchState.isDragging) {
      this._syncTextareaToTerminal();
      // Chrome sometimes commits the final composition text to the DOM
      // AFTER dispatching compositionend (and the matching input event
      // can still carry isComposing=true). A catch-up sync on the next
      // task sees the settled field; idempotent, so harmless otherwise.
      this._scheduleDeferredSync();
    }
  }

  /**
   * Run one more diff sync on the next task (see _onCompositionEnd).
   * @private
   */
  _scheduleDeferredSync() {
    if (typeof setTimeout !== 'function') return;
    if (this._deferredSyncTimer) clearTimeout(this._deferredSyncTimer);
    this._deferredSyncTimer = setTimeout(() => {
      this._deferredSyncTimer = null;
      if (!this.hiddenTextarea) return;
      if (this.touchState.isDragging || this.selection.active) return;
      this._syncTextareaToTerminal();
    }, 0);
  }

  /**
   * Reset the textarea input tracking: clear the textarea and the
   * synced-content baseline together so future diffs start from a clean
   * state. Must be used everywhere the textarea is cleared — clearing one
   * without the other makes the next diff re-send or drop text.
   *
   * Composition guard: clearing the textarea while a Gboard/IME
   * composition is in flight is INVISIBLE to the keyboard (programmatic
   * value assignment fires no input/beforeinput events the IME can see).
   * Gboard keeps its own cached model of the field content, notices the
   * mismatch on the next suggestion tap, and re-inserts text computed
   * from the stale model — the "autocomplete types repetitive text"
   * bug. When composing, defer the reset to compositionend instead.
   *
   * Focus guard (v1.8.1): the same applies to ANY clear while the
   * textarea is focused — the IME session is alive and keeps its own
   * model. So a reset is only ever applied when the field is not focused
   * (after the blur in _collapseKeyboard, or from the blur listener);
   * otherwise it is remembered and applied on the next blur.
   * @private
   */
  _resetInputTracking() {
    if (this._isComposing || this._isTextareaFocused()) {
      this._pendingTrackingReset = true;
      this._trace('reset-deferred', { composing: this._isComposing });
      return;
    }
    this._pendingTrackingReset = false;
    if (this.hiddenTextarea) {
      this.hiddenTextarea.value = '';
    }
    this._sentValue = '';
    this._trace('reset', {});
  }

  /**
   * Diff the textarea content against what has already been sent to the
   * terminal (_sentValue) and emit only the delta.
   *
   * The terminal cursor sits at the end of the text we've sent, so a
   * change at position P is realised as: erase back to P with DEL (\x7f),
   * then retype everything from P onward. (Erasing only the changed middle
   * span — like the previous implementation did — is impossible with a
   * cursor at the end and corrupted the line on mid-word autocorrect.)
   *
   * The sync is idempotent: calling it twice in a row sends nothing the
   * second time. This property is what makes Gboard's unpredictable
   * input/composition event interleavings safe.
   * @private
   */
  _syncTextareaToTerminal() {
    if (!this.hiddenTextarea) return;
    const prev = this._sentValue;
    const curr = this.hiddenTextarea.value;
    if (curr === prev) return;

    // Longest common prefix.
    let prefixLen = 0;
    const minLen = Math.min(prev.length, curr.length);
    while (prefixLen < minLen && prev[prefixLen] === curr[prefixLen]) {
      prefixLen++;
    }
    // Never split a surrogate pair: if the common prefix ends between a
    // high and low surrogate, back off one unit so the deletion count and
    // the retyped text operate on whole code points.
    if (prefixLen > 0 && prefixLen < prev.length && prefixLen < curr.length) {
      const beforeCode = prev.charCodeAt(prefixLen - 1);
      if (beforeCode >= 0xD800 && beforeCode <= 0xDBFF) {
        prefixLen--;
      }
    }

    // The field accumulates every submitted line (separated by \n — see
    // the Enter keydown comment). Lines above the current one were already
    // submitted and cannot be edited any more.
    const lineStart = prev.lastIndexOf('\n') + 1;

    let removed;
    let insert;
    if (prefixLen >= lineStart) {
      // Divergence inside the current line: erase back to it and retype.
      removed = prev.substring(prefixLen);
      insert = curr.substring(prefixLen);
    } else if (prev.startsWith(curr)) {
      // Pure deletion reaching back across the line break (Backspace on
      // an empty line, or a swipe-to-delete that crossed it). A physical
      // keyboard sends one DEL per press, so do the same — including one
      // for the newline. On a shell prompt that is a no-op; in a
      // multi-line TUI editor it joins lines, exactly like a real key.
      removed = prev.substring(curr.length);
      insert = '';
    } else {
      // The IME rewrote text on an already submitted line (only a stale
      // keyboard model or a caret jump can do this). Nothing above the
      // current line can be sent any more, so limit the damage to the
      // current line: diff prev's and curr's last lines only.
      const pLine = prev.substring(lineStart);
      const cLine = curr.substring(curr.lastIndexOf('\n') + 1);
      let p = 0;
      const m = Math.min(pLine.length, cLine.length);
      while (p < m && pLine[p] === cLine[p]) p++;
      removed = pLine.substring(p);
      insert = cLine.substring(p);
    }

    // Count code points (not UTF-16 units) so astral characters (emoji
    // etc.) get one DEL each.
    const deleteCount = removed ? Array.from(removed).length : 0;

    // Translate newlines (some keyboards commit Enter through the input
    // path instead of a keydown) into \r.
    const hadNewline = /[\r\n]/.test(insert);
    if (hadNewline) {
      insert = insert.replace(/\r\n/g, '\r').replace(/\n/g, '\r');
    }

    this._trace('sync', { prefixLen, del: deleteCount, insert });
    if (deleteCount > 0) {
      this._sendToTerminal('\x7f'.repeat(deleteCount));
    }
    if (insert) {
      this._sendToTerminal(insert);
    }

    // Keep the submitted text (including the newline) as the baseline —
    // never clear the field while the IME may still be tracking it.
    this._sentValue = curr;
  }
  
  /**
   * Attach event listeners to terminal element
   * @private
   */
  _attachEventListeners() {
    // Touch events for selection
    this.container.addEventListener('touchstart', this._boundHandleTouchStart, { passive: false });
    this.container.addEventListener('touchmove', this._boundHandleTouchMove, { passive: false });
    this.container.addEventListener('touchend', this._boundHandleTouchEnd, { passive: false });
    this.container.addEventListener('touchcancel', this._boundHandleTouchEnd, { passive: false });
    
    // Context menu (long press). Capturing, to come before xterm, which would
    // focus its own field on this event and so close the keyboard.
    this.container.addEventListener('contextmenu', this._boundHandleContextMenu, true);
    
    // Viewport management
    window.addEventListener('resize', this._boundHandleResize);
    
    // Visual viewport API for keyboard detection
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', this._boundHandleVisualViewport);
      window.visualViewport.addEventListener('scroll', this._boundHandleVisualViewport);
    }
    
    // Keyboard events
    document.addEventListener('keydown', this._boundHandleKeyDown);

    // Terminal resize events - refresh selection overlay when dimensions change
    if (this.terminal && this.terminal.onResize) {
      this._resizeDisposable = this.terminal.onResize(() => {
        // A width change reflows the buffer (long lines wrap differently,
        // rows shift): move the selection with its text before redrawing.
        if (this.selection.active) this._remapSelectionAfterReflow();
        requestAnimationFrame(() => {
          if (this.selection.active) {
            this._updateSelection();
            this._revealSelection();
          }
        });
      });
    }

    // Output keeps arriving while text is selected. When the scrollback is
    // full, every new line drops the oldest one and shifts all buffer rows
    // up: follow the selected text through its markers. A switch to the
    // alternate screen (vim, less, a TUI) leaves nothing to point at.
    if (this.terminal && typeof this.terminal.onWriteParsed === 'function') {
      this._writeParsedDisposable = this.terminal.onWriteParsed(() => {
        if (!this.selection.active || !this._selAnchor || this._selFollowRAF) return;
        this._selFollowRAF = requestAnimationFrame(() => {
          this._selFollowRAF = null;
          if (!this._destroyed) this._followSelectionAnchor();
        });
      });
    }
    if (this.terminal && this.terminal.buffer && typeof this.terminal.buffer.onBufferChange === 'function') {
      this._bufferChangeDisposable = this.terminal.buffer.onBufferChange(() => {
        if (this.selection.active) this.clearSelection();
      });
    }

    // Listen for native scroll on .xterm-viewport element
    const viewportEl = this.terminal.element
      ? this.terminal.element.querySelector('.xterm-viewport')
      : null;
    if (viewportEl) {
      this._viewportScrollListener = () => {
        if (this.selection.active) {
          requestAnimationFrame(() => {
            if (this.selection.active) {
              const currentScrollOffset = this.terminal.buffer.active.viewportY;
              if (currentScrollOffset !== this._lastScrollOffset) {
                this._lastScrollOffset = currentScrollOffset;
                this._updateSelectionOverlay(this.selection.start, this.selection.end);
                this._updateHandles(this.selection.start, this.selection.end);
              }
            }
          });
        }
      };
      viewportEl.addEventListener('scroll', this._viewportScrollListener, { passive: true });
    }
  }
  
  /**
   * Detach all event listeners
   */
  destroy() {
    // Queued frame callbacks / timers check this and do nothing.
    this._destroyed = true;
    for (const key of ['_writeParsedDisposable', '_bufferChangeDisposable']) {
      if (this[key]) {
        try { this[key].dispose(); } catch (_) {}
        this[key] = null;
      }
    }
    if (this._selFollowRAF) {
      cancelAnimationFrame(this._selFollowRAF);
      this._selFollowRAF = null;
    }
    if (this.touchState && this.touchState.longPressTimer) {
      clearTimeout(this.touchState.longPressTimer);
      this.touchState.longPressTimer = null;
    }
    if (this._selectionUpdateRAF) {
      cancelAnimationFrame(this._selectionUpdateRAF);
      this._selectionUpdateRAF = null;
    }
    this._stopScrollTracking();
    if (this.selection) this.selection.active = false;
    this._disposeSelectionAnchor();
    this._releaseTerminalFocus();
    if (this._deferredSyncTimer) {
      clearTimeout(this._deferredSyncTimer);
      this._deferredSyncTimer = null;
    }
    if (this.container) {
      this.container.removeEventListener('touchstart', this._boundHandleTouchStart);
      this.container.removeEventListener('touchmove', this._boundHandleTouchMove);
      this.container.removeEventListener('touchend', this._boundHandleTouchEnd);
      this.container.removeEventListener('touchcancel', this._boundHandleTouchEnd);
      this.container.removeEventListener('contextmenu', this._boundHandleContextMenu, true);
      this.container.classList.remove('touch-selection');
    }
    
    window.removeEventListener('resize', this._boundHandleResize);
    
    if (window.visualViewport) {
      window.visualViewport.removeEventListener('resize', this._boundHandleVisualViewport);
      window.visualViewport.removeEventListener('scroll', this._boundHandleVisualViewport);
    }
    
    document.removeEventListener('keydown', this._boundHandleKeyDown);
    if (this._boundDocumentClick) {
      document.removeEventListener('click', this._boundDocumentClick);
      this._boundDocumentClick = null;
    }

    // Dispose terminal resize listener
    if (this._resizeDisposable) {
      this._resizeDisposable.dispose();
      this._resizeDisposable = null;
    }

    // Stop scroll tracking
    this._stopScrollTracking();

    // Cancel any pending coalesced selection update
    if (this._selectionUpdateRAF) {
      cancelAnimationFrame(this._selectionUpdateRAF);
      this._selectionUpdateRAF = null;
    }

    // Remove viewport scroll listener
    if (this._viewportScrollListener) {
      const viewportEl = this.terminal && this.terminal.element
        ? this.terminal.element.querySelector('.xterm-viewport')
        : null;
      if (viewportEl) {
        viewportEl.removeEventListener('scroll', this._viewportScrollListener);
      }
      this._viewportScrollListener = null;
    }

    // Remove UI elements
    if (this.selectionOverlay && this.selectionOverlay.parentNode) {
      this.selectionOverlay.parentNode.removeChild(this.selectionOverlay);
    }
    if (this.startHandle && this.startHandle.parentNode) {
      this.startHandle.parentNode.removeChild(this.startHandle);
    }
    if (this.endHandle && this.endHandle.parentNode) {
      this.endHandle.parentNode.removeChild(this.endHandle);
    }
    if (this.contextMenu && this.contextMenu.parentNode) {
      this.contextMenu.parentNode.removeChild(this.contextMenu);
    }
    if (this.hiddenTextarea && this.hiddenTextarea.parentNode) {
      this.hiddenTextarea.parentNode.removeChild(this.hiddenTextarea);
    }
    
    console.log('[MobileTerminal] Handler destroyed for session:', this.sessionId);
  }
  
  /**
   * Handle touch start event
   * @private
   */
  _handleTouchStart(e) {
    // Ignore if not on mobile or if dragging a handle
    if (!this.app.isMobile || this.touchState.isDragging) return;

    this._typingAtTouchStart = this._isTextareaFocused() && !this._keyboardProbablyHidden();

    // A second finger (pinch zoom) is never a tap, double tap or long press.
    if (e.touches && e.touches.length > 1) {
      if (this.touchState.longPressTimer) {
        clearTimeout(this.touchState.longPressTimer);
        this.touchState.longPressTimer = null;
      }
      this.touchState.multiTouch = true;
      this.touchState.isSelecting = false;
      this.touchState.lastTapTime = 0;
      return;
    }
    this.touchState.multiTouch = false;
    
    // Set selecting mode immediately to prevent keyboard from appearing
    // during long press detection. This will be reset in touchEnd if it's
    // a quick tap for text input.
    this.touchState.isSelecting = true;

    // Do NOT collapse the keyboard here. Until v1.8.0 every touchstart
    // blurred AND cleared the hidden textarea and a quick tap re-focused
    // it ~100 ms later. That is a programmatic clear under a live Gboard
    // session (Chrome coalesces the blur/focus into one IME state update
    // when they land close together, so Gboard never restarts its field
    // model): the next suggestion tap then re-inserted text from the
    // stale model — the "autocomplete repeats words" family. A tap on the
    // terminal while typing is extremely common (dismissing a suggestion
    // popup, repositioning). Selecting doesn't close the keyboard either:
    // that moved the text away from under the finger.
    
    const touch = e.touches[0];
    const now = Date.now();
    
    this.touchState.startTime = now;
    this.touchState.startX = touch.clientX;
    this.touchState.startY = touch.clientY;
    this.touchState.isLongPress = false;
    
    // Check for double-tap
    const timeSinceLastTap = now - this.touchState.lastTapTime;
    this.touchState.gestureHandled = false;
    if (timeSinceLastTap < this.config.doubleTapDelay) {
      // Double-tap detected - select line
      e.preventDefault();
      this._handleDoubleTap(touch);
      this.touchState.lastTapTime = 0;
      // The touchend of this same tap must not be treated as a new tap
      // (which clears the selection it just made — the v1.8.2 regression).
      this.touchState.gestureHandled = true;
      return;
    }
    
    // Start long-press timer
    if (this.touchState.longPressTimer) clearTimeout(this.touchState.longPressTimer);
    this.touchState.longPressTimer = setTimeout(() => {
      this.touchState.longPressTimer = null;
      this.touchState.isLongPress = true;
      this._handleLongPress(touch);
    }, this.config.longPressDelay);
    // lastTapTime is set in touchend, and only for real taps: two quick
    // scroll flicks used to count as a double tap and select a line.
  }
  
  /**
   * Handle touch move event
   * @private
   */
  _handleTouchMove(e) {
    if (!this.app.isMobile) return;
    
    // Cancel long-press if moved too much
    if (this.touchState.longPressTimer) {
      const touch = e.touches[0];
      const dx = touch.clientX - this.touchState.startX;
      const dy = touch.clientY - this.touchState.startY;
      const distance = Math.sqrt(dx * dx + dy * dy);
      
      if (distance > 10) { // 10px threshold
        clearTimeout(this.touchState.longPressTimer);
        this.touchState.longPressTimer = null;
        // Reset selecting mode since this is not a long press anymore
        // (user is scrolling or moving, not selecting)
        this.touchState.isSelecting = false;
      }
    }
    
    if (this.selection.active && this.touchState.isDragging) {
      e.preventDefault();
      const touch = e.touches[0];
      // Same grab offset as the handle's own touchmove (the event bubbles
      // here from the handle; without it this handler overwrote the
      // corrected position with the row under the finger).
      const off = this._dragGrabOffset || { x: 0, y: 0 };
      const coords = this._screenToTerminalCoords(touch.clientX - off.x, touch.clientY - off.y);

      if (coords) {
        if (this.touchState.dragHandle === 'start') {
          this.selection.start = coords;
        } else {
          this.selection.end = coords;
        }
        this._scheduleSelectionUpdate();
      }
    }
  }
  
  /**
   * Handle touch end event
   * @private
   */
  _handleTouchEnd(e) {
    if (!this.app.isMobile) return;

    // Pinch: wait for the last finger, and never treat it as a tap.
    if (e && e.touches && e.touches.length > 0) return;
    this._typingAtTouchStart = false;
    if (this.touchState.multiTouch) {
      this.touchState.multiTouch = false;
      this.touchState.isSelecting = false;
      if (this.touchState.longPressTimer) {
        clearTimeout(this.touchState.longPressTimer);
        this.touchState.longPressTimer = null;
      }
      return;
    }
    
    // Clear long-press timer
    if (this.touchState.longPressTimer) {
      clearTimeout(this.touchState.longPressTimer);
      this.touchState.longPressTimer = null;
    }
    
    // A long press or double tap already did its job (selected text,
    // opened the menu). Swallow the touchend so the browser does not
    // synthesize mousedown/click from it: that click reached the
    // document-level "click outside closes the menu" listener and hid
    // the copy/paste menu the gesture had just opened, and a tap-style
    // touchend cleared the double-tap line selection.
    if (this.touchState.isLongPress || this.touchState.gestureHandled) {
      this.touchState.gestureHandled = false;
      if (e && e.cancelable) e.preventDefault();
      return;
    }
    
    // If we're dragging, finalize selection
    if (this.touchState.isDragging) {
      this.touchState.isDragging = false;
      return;
    }
    
    // The long-press window is over: whatever this touch was, it is not
    // a selection gesture any more. (Leaving isSelecting set — the old
    // behaviour for taps longer than 200 ms — blocked every later focus
    // request until the next touch.)
    this.touchState.isSelecting = false;

    // A cancelled touch (browser took over the gesture) is not a tap.
    if (e && e.type === 'touchcancel') return;

    // A scroll/drag is not a tap.
    const touch = e.changedTouches && e.changedTouches[0];
    if (touch) {
      const dx = touch.clientX - this.touchState.startX;
      const dy = touch.clientY - this.touchState.startY;
      if (Math.sqrt(dx * dx + dy * dy) > 10) return;
    }

    // A real tap: remembered for double-tap detection (start-to-start).
    this.touchState.lastTapTime = this.touchState.startTime;

    // Tap: clear the selection if there is one, otherwise focus for input.
    if (this.selection.active) {
      this.clearSelection();
    } else {
      this._focusHiddenTextarea({ userGesture: true });
    }
  }
  
  /**
   * Handle double-tap - select line
   * @private
   */
  _handleDoubleTap(touch) {
    const coords = this._screenToTerminalCoords(touch.clientX, touch.clientY);
    if (!coords) {
      this.touchState.isSelecting = false;
      return;
    }
    
    // Set selecting mode to prevent keyboard from appearing. One that is
    // already open stays: closing it resizes the page under the finger.
    this.touchState.isSelecting = true;
    
    // Select the entire line
    this.selection.start = { x: 0, y: coords.y };
    this.selection.end = { x: this.terminal.cols - 1, y: coords.y };
    this.selection.active = true;
    
    this._updateSelection();
    this._showContextMenu(touch.clientX, touch.clientY);
  }
  
  /**
   * Handle long-press - select word and show context menu
   * @private
   */
  _handleLongPress(touch) {
    if (this._destroyed) return;
    const coords = this._screenToTerminalCoords(touch.clientX, touch.clientY);
    if (!coords) {
      this.touchState.isLongPress = false;
      this.touchState.isSelecting = false;
      return;
    }
    
    // Set selecting mode to prevent keyboard from appearing. One that is
    // already open stays: closing it resizes the page under the finger.
    this.touchState.isSelecting = true;
    
    // Select word at position
    const wordRange = this._getWordAtPosition(coords.x, coords.y);
    if (wordRange) {
      this.selection.start = wordRange.start;
      this.selection.end = wordRange.end;
      this.selection.active = true;
      
      this._updateSelection();
      this._showContextMenu(touch.clientX, touch.clientY);
    }
  }
  
  /**
   * Get word boundaries at position
   * @private
   */
  _getWordAtPosition(x, y) {
    // Work on cells, not on translateToString() indexes: a wide character
    // (CJK, many emoji) takes two cells but one string position, and an
    // astral character takes one cell but two UTF-16 units, so string
    // indexes drifted from columns and long press picked the wrong word.
    const buffer = this.terminal.buffer.active;
    const line = buffer.getLine(y);
    if (!line) return null;

    const cols = Math.min(line.length, this.terminal.cols);
    const cell = typeof buffer.getNullCell === 'function' ? buffer.getNullCell() : undefined;
    const chars = new Array(cols);
    const widths = new Array(cols);
    for (let i = 0; i < cols; i++) {
      const c = line.getCell(i, cell);
      chars[i] = c ? c.getChars() : '';
      widths[i] = c ? c.getWidth() : 1;
    }
    // The right half of a wide character (width 0) belongs to the cell
    // before it.
    const isWord = (i) => {
      let j = i;
      while (j > 0 && widths[j] === 0) j--;
      return this._isWordChar(chars[j]);
    };
    let px = Math.max(0, Math.min(cols - 1, x));
    while (px > 0 && widths[px] === 0) px--;

    if (!isWord(px)) {
      // No word: select the character (both cells if it is wide).
      const w = Math.max(1, widths[px] || 1);
      return { start: { x: px, y }, end: { x: Math.min(cols - 1, px + w - 1), y } };
    }
    let start = px;
    while (start > 0 && isWord(start - 1)) start--;
    while (start > 0 && widths[start] === 0) start--;
    let end = px;
    while (end + 1 < cols && isWord(end + 1)) end++;
    return { start: { x: start, y }, end: { x: end, y } };
  }
  
  /**
   * Check if character is part of a word
   * @private
   */
  _isWordChar(char) {
    // Letters and digits of any script (accents, CJK, Cyrillic...), plus
    // the punctuation that belongs to paths, hosts and emails.
    if (!char) return false;
    return /^[\p{L}\p{N}\p{M}_\-./@~:+]+$/u.test(char);
  }
  
  /**
   * Convert screen coordinates to terminal coordinates
   * Uses actual terminal rendering metrics for accurate mapping
   * @private
   */
  _screenToTerminalCoords(screenX, screenY) {
    const metrics = this._getTerminalMetrics();
    if (!metrics) return null;

    const { cellWidth, cellHeight, contentLeft, contentTop, scrollOffset, cols } = metrics;

    const x = screenX - contentLeft;
    const y = screenY - contentTop;

    const termX = Math.floor(x / cellWidth);
    const termY = Math.floor(y / cellHeight);

    const bufferY = termY + scrollOffset;
    const bufferLength = this.terminal.buffer.active.length;

    return {
      x: Math.max(0, Math.min(cols - 1, termX)),
      y: Math.max(0, Math.min(bufferLength - 1, bufferY))
    };
  }
  
  /**
   * Convert terminal coordinates to container-relative screen position
   * Returns coordinates relative to the container for absolute positioning
   * @private
   */
  _terminalToScreenCoords(termX, termY) {
    const metrics = this._getTerminalMetrics();
    if (!metrics) return null;

    const { cellWidth, cellHeight, offsetX, offsetY, scrollOffset } = metrics;
    const viewportY = termY - scrollOffset;

    return {
      x: offsetX + (termX * cellWidth),
      y: offsetY + (viewportY * cellHeight),
      width: cellWidth,
      height: cellHeight
    };
  }
  
  /**
   * Coalesce selection overlay rebuilds to one per frame.
   * _updateSelection() scans the buffer for the selection text and
   * rebuilds the overlay DOM — far too heavy to run per touchmove event
   * during a selection-handle drag (events outpace frames on 90/120Hz
   * phones). The drag handlers update selection.start/end immediately
   * and schedule the visual refresh once per frame instead.
   * @private
   */
  _scheduleSelectionUpdate() {
    if (this._selectionUpdateRAF) return;
    this._selectionUpdateRAF = requestAnimationFrame(() => {
      this._selectionUpdateRAF = null;
      if (this.selection.active) {
        this._updateSelection();
      }
    });
  }

  /**
   * Update selection overlay and handles
   * @private
   */
  _updateSelection() {
    if (this._destroyed) return;
    if (!this.selection.active || !this.selection.start || !this.selection.end) {
      this._stopScrollTracking();
      this.selectionOverlay.style.display = 'none';
      this.startHandle.style.display = 'none';
      this.endHandle.style.display = 'none';
      return;
    }
    
    // Start scroll tracking when selection is active
    this._startScrollTracking();
    
    // Normalize selection (start should be before end)
    const start = this.selection.start;
    const end = this.selection.end;

    // Keep a reflow-proof anchor of the endpoints (see
    // _remapSelectionAfterReflow). A pending width change is remapped
    // first so a stale anchor never overwrites the moved selection.
    if (this._selAnchor && this._selAnchor.cols !== this.terminal.cols) {
      this._remapSelectionAfterReflow();
    }
    this._anchorSelection();
    
    // Get selection text
    this.selection.text = this._getSelectionText();
    
    // Update selection overlay
    this._updateSelectionOverlay(start, end);
    
    // Update handles
    this._updateHandles(start, end);
  }
  
  /**
   * Get selected text from terminal
   * @private
   */
  _getSelectionText() {
    if (!this.selection.active || !this.selection.start || !this.selection.end) {
      return '';
    }
    
    const buffer = this.terminal.buffer.active;
    
    // Determine actual start and end positions (handle reversed selection)
    const startPos = (this.selection.start.y < this.selection.end.y) || 
                     (this.selection.start.y === this.selection.end.y && this.selection.start.x <= this.selection.end.x)
                   ? this.selection.start : this.selection.end;
    const endPos = (this.selection.start.y < this.selection.end.y) || 
                   (this.selection.start.y === this.selection.end.y && this.selection.start.x <= this.selection.end.x)
                 ? this.selection.end : this.selection.start;
    
    let text = '';
    
    for (let y = startPos.y; y <= endPos.y; y++) {
      const line = buffer.getLine(y);
      if (!line) continue;
      
      let lineText = '';
      
      if (startPos.y === endPos.y) {
        // Single line selection
        lineText = line.translateToString(false, startPos.x, endPos.x + 1);
      } else if (y === startPos.y) {
        // First line - from start.x to end of line
        lineText = line.translateToString(false, startPos.x);
      } else if (y === endPos.y) {
        // Last line - from beginning to end.x
        lineText = line.translateToString(false, 0, endPos.x + 1);
      } else {
        // Middle lines - full line
        lineText = line.translateToString(false);
      }
      
      // A row continued by a soft wrap is one logical line: no newline and
      // no trimming (its trailing cells are real text). Otherwise drop the
      // blank cells xterm pads every row with up to the terminal width.
      const next = y < endPos.y ? buffer.getLine(y + 1) : null;
      const wrapsIntoNext = !!(next && next.isWrapped);
      text += wrapsIntoNext ? lineText : lineText.replace(/\s+$/, '');
      if (y < endPos.y && !wrapsIntoNext) {
        text += '\n';
      }
    }
    
    // Keep the first line's indentation (copied code); drop trailing blanks.
    return text.replace(/\s+$/, '');
  }
  
  /**
   * Update selection overlay visual
   * @private
   */
  _updateSelectionOverlay(start, end) {
    const metrics = this._getTerminalMetrics();
    if (!metrics) return;

    const startY = Math.min(start.y, end.y);
    const endY = Math.max(start.y, end.y);

    const textBeginX = (start.y < end.y || (start.y === end.y && start.x <= end.x)) ? start.x : end.x;
    const textEndX = (start.y < end.y || (start.y === end.y && start.x <= end.x)) ? end.x : start.x;

    // Visible viewport range in buffer coordinates
    const visibleTop = metrics.scrollOffset;
    const visibleBottom = metrics.scrollOffset + metrics.rows - 1;

    this.selectionOverlay.innerHTML = '';

    for (let y = startY; y <= endY; y++) {
      // Skip lines entirely above the visible viewport
      if (y < visibleTop) continue;
      // No more visible lines below
      if (y > visibleBottom) break;

      const lineStartX = (y === startY) ? textBeginX : 0;
      const lineEndX = (y === endY) ? textEndX : metrics.cols - 1;
      const extendsToRight = (lineEndX === metrics.cols - 1);

      const lineStartPos = this._terminalToScreenCoords(lineStartX, y);

      if (!lineStartPos) continue;

      const rect = document.createElement('div');
      rect.className = 'mobile-selection-rect';
      rect.style.position = 'absolute';
      rect.style.left = `${lineStartPos.x}px`;
      rect.style.top = `${lineStartPos.y}px`;
      rect.style.height = `${lineStartPos.height}px`;

      if (extendsToRight) {
        rect.style.right = '0px';
      } else {
        const lineEndPos = this._terminalToScreenCoords(lineEndX, y);
        if (!lineEndPos) continue;
        rect.style.width = `${Math.ceil(lineEndPos.x - lineStartPos.x + lineEndPos.width)}px`;
      }

      this.selectionOverlay.appendChild(rect);
    }

    this.selectionOverlay.style.display = 'block';
  }
  
  /**
   * Update selection handles positions
   * @private
   */
  _updateHandles(start, end) {
    const metrics = this._getTerminalMetrics();
    if (!metrics) {
      this.startHandle.style.display = 'none';
      this.endHandle.style.display = 'none';
      return;
    }

    const { offsetY, contentHeight, cellHeight } = metrics;

    // Clamp limits for handle positions within visible content area
    const clampMinY = offsetY;
    const clampMaxY = offsetY + contentHeight - cellHeight;

    const startPos = start.y * this.terminal.cols + start.x;
    const endPos = end.y * this.terminal.cols + end.x;
    const isInverted = startPos > endPos;

    const startCoords = this._terminalToScreenCoords(start.x, start.y);
    if (startCoords) {
      this.startHandle.style.display = 'block';
      if (isInverted) {
        this.startHandle.style.left = `${startCoords.x + startCoords.width}px`;
      } else {
        this.startHandle.style.left = `${startCoords.x}px`;
      }
      const handleTop = startCoords.y + startCoords.height;
      this.startHandle.style.top = `${Math.max(clampMinY, Math.min(clampMaxY, handleTop))}px`;
    } else {
      this.startHandle.style.display = 'none';
    }

    const endCoords = this._terminalToScreenCoords(end.x, end.y);
    if (endCoords) {
      this.endHandle.style.display = 'block';
      if (isInverted) {
        this.endHandle.style.left = `${endCoords.x}px`;
      } else {
        this.endHandle.style.left = `${endCoords.x + endCoords.width}px`;
      }
      const handleTop = endCoords.y + endCoords.height;
      this.endHandle.style.top = `${Math.max(clampMinY, Math.min(clampMaxY, handleTop))}px`;
    } else {
      this.endHandle.style.display = 'none';
    }

    if (isInverted) {
      this.startHandle.classList.add('mobile-selection-handle-end');
      this.startHandle.classList.remove('mobile-selection-handle-start');
      this.endHandle.classList.add('mobile-selection-handle-start');
      this.endHandle.classList.remove('mobile-selection-handle-end');
    } else {
      this.startHandle.classList.add('mobile-selection-handle-start');
      this.startHandle.classList.remove('mobile-selection-handle-end');
      this.endHandle.classList.add('mobile-selection-handle-end');
      this.endHandle.classList.remove('mobile-selection-handle-start');
    }
  }
  
  /**
   * Start tracking terminal scroll position via RAF loop.
   * Updates overlay/handles when ydisp changes during active selection.
   * @private
   */
  _startScrollTracking() {
    if (this._scrollTracking || this._destroyed) return;
    this._scrollTracking = true;
    this._lastScrollOffset = this.terminal.buffer.active.viewportY;
    this._scrollTrackLoop();
  }

  /**
   * Stop the RAF scroll tracking loop
   * @private
   */
  _stopScrollTracking() {
    this._scrollTracking = false;
    if (this._scrollRAF) {
      cancelAnimationFrame(this._scrollRAF);
      this._scrollRAF = null;
    }
  }

  /**
   * RAF loop that checks for scroll offset changes and updates selection visuals
   * @private
   */
  _scrollTrackLoop() {
    if (!this._scrollTracking || !this.selection.active) {
      this._scrollRAF = null;
      return;
    }

    const currentScrollOffset = this.terminal.buffer.active.viewportY;
    if (currentScrollOffset !== this._lastScrollOffset) {
      this._lastScrollOffset = currentScrollOffset;
      if (this.selection.start && this.selection.end) {
        this._updateSelectionOverlay(this.selection.start, this.selection.end);
        this._updateHandles(this.selection.start, this.selection.end);
      }
    }

    this._scrollRAF = requestAnimationFrame(() => this._scrollTrackLoop());
  }

  /**
   * Show context menu at position
   * @private
   */
  _showContextMenu(x, y) {
    if (!this.contextMenu) return;
    
    // Position menu above the start handle
    this._positionContextMenu();
    
    // Pre-read clipboard for paste action
    this._readClipboard();
  }
  
  /**
   * Position context menu above the start selection handle
   * @private
   */
  _positionContextMenu() {
    if (!this.contextMenu || !this.selection.active) return;
    
    // If user has manually positioned the menu, keep it there
    if (this.contextMenuUserPositioned) {
      this.contextMenu.style.display = 'block';
      return;
    }
    
    // Get start handle position
    const startHandleRect = this.startHandle.getBoundingClientRect();
    const menuWidth = this.config.contextMenuWidth;
    const menuHeight = 50; // Approximate height for single row menu
    
    // Position above the start handle
    let posX = startHandleRect.left + (startHandleRect.width / 2) - (menuWidth / 2);
    let posY = startHandleRect.top - menuHeight - 55; // 55px gap above handle to keep clear of finger
    
    // Adjust position to stay within viewport
    if (posX + menuWidth > window.innerWidth) {
      posX = window.innerWidth - menuWidth - 10;
    }
    if (posX < 10) {
      posX = 10;
    }
    
    // If menu would go above viewport, position below start handle instead
    if (posY < 10) {
      posY = startHandleRect.bottom + 10;
    }
    
    this.contextMenu.style.left = `${posX}px`;
    this.contextMenu.style.top = `${posY}px`;
    if (this.contextMenu.style.display !== 'block') this._menuShownAt = Date.now();
    this.contextMenu.style.display = 'block';
  }
  
  /**
   * Hide context menu
   */
  hideContextMenu() {
    if (this.contextMenu) {
      this.contextMenu.style.display = 'none';
    }
  }
  
  /**
   * Handle context menu action
   * @private
   */
  async _handleMenuAction(action) {
    switch (action) {
      case 'copy':
        await this._copySelection();
        // Reset selecting mode after copy
        this.touchState.isSelecting = false;
        break;
      case 'paste':
        await this._pasteFromClipboard();
        // Reset selecting mode after paste
        this.touchState.isSelecting = false;
        break;
      case 'clear':
        this.clearSelection(); // Already resets isSelecting
        break;
      case 'selectAll':
        this._selectAll();
        break;
    }
    
    this.hideContextMenu();
  }
  
  /**
   * Copy selection to clipboard
   * @private
   */
  async _copySelection() {
    if (!this.selection.text) return;
    
    // The app helper tries the Clipboard API and falls back to
    // execCommand('copy'), which also works on plain-http origins where
    // navigator.clipboard does not exist.
    let ok = false;
    try {
      if (this.app && typeof this.app.copyToClipboard === 'function') {
        ok = await this.app.copyToClipboard(this.selection.text);
      } else {
        await navigator.clipboard.writeText(this.selection.text);
        ok = true;
      }
    } catch (err) {
      console.error('[MobileTerminal] Failed to copy:', err);
    }
    this.app.showToast(ok ? 'Copied to clipboard' : 'Failed to copy', ok ? 'success' : 'error');
  }
  
  /**
   * Paste from clipboard
   * @private
   */
  async _pasteFromClipboard() {
    try {
      if (!navigator.clipboard || typeof navigator.clipboard.readText !== 'function') {
        throw new Error('Clipboard API not available');
      }
      const text = await navigator.clipboard.readText();
      this._pasteText(text);
    } catch (err) {
      // No API (plain http) or permission denied: let the user paste into
      // the app's paste dialog with the OS paste action instead.
      console.warn('[MobileTerminal] Clipboard read failed, opening paste dialog:', err && err.message);
      if (this.app && typeof this.app.showPasteModal === 'function') {
        this.app.showPasteModal(this.sessionId);
      } else {
        this.app.showToast('Failed to paste', 'error');
      }
    }
  }
  
  /**
   * Paste text into terminal
   * @private
   */
  _pasteText(text) {
    if (!text) return;
    
    const session = this.app.sessions.get(this.sessionId);
    if (session && session.connected) {
      this.app.sendChunkedInput(this.sessionId, text);
      this.app.showToast('Pasted', 'success');
    }
  }
  
  /**
   * Read clipboard content (pre-read for context menu)
   * @private
   */
  async _readClipboard() {
    // Pre-reading runs from the long-press timer, not a user gesture: only
    // do it when reading is already allowed, so it never pops a browser
    // permission prompt or paste callout on every long press. Paste reads
    // the clipboard itself when tapped.
    try {
      this.app.terminalClipboardContent = null;
      if (!navigator.clipboard || !navigator.permissions || typeof navigator.permissions.query !== 'function') return;
      const status = await navigator.permissions.query({ name: 'clipboard-read' });
      if (!status || status.state !== 'granted') return;
      this.app.terminalClipboardContent = await navigator.clipboard.readText();
    } catch (err) {
      // Clipboard read might fail due to permissions
      this.app.terminalClipboardContent = null;
    }
  }
  
  /**
   * Select all terminal content
   * @private
   */
  _selectAll() {
    const buffer = this.terminal.buffer.active;
    const maxY = buffer.length - 1;
    
    // Set selecting mode to prevent keyboard
    this.touchState.isSelecting = true;
    
    this.selection.start = { x: 0, y: 0 };
    this.selection.end = { x: this.terminal.cols - 1, y: maxY };
    this.selection.active = true;
    
    this._updateSelection();
  }
  
  /**
   * Clear selection
   */
  /**
   * Record each selection endpoint as (marker on the first row of its
   * logical line, character offset into that logical line). xterm moves
   * markers when a resize reflows the buffer, so the endpoints can be
   * recomputed for the new width: resizing the text (font size, pinch
   * zoom) changes the column count, and plain row/column coordinates then
   * pointed at different text or at rows scrolled out of view.
   * @private
   */
  _anchorSelection() {
    const sel = this.selection;
    const t = this.terminal;
    if (!sel.active || !sel.start || !sel.end || !t || typeof t.registerMarker !== 'function') return;
    const a = this._selAnchor;
    if (a && a.cols === t.cols && a.sx === sel.start.x && a.sy === sel.start.y &&
        a.ex === sel.end.x && a.ey === sel.end.y && !a.start.marker.isDisposed && !a.end.marker.isDisposed) {
      return; // unchanged
    }
    const make = (pos) => {
      const buffer = t.buffer.active;
      let row = pos.y;
      while (row > 0) {
        const line = buffer.getLine(row);
        if (!line || !line.isWrapped) break;
        row--;
      }
      const cursorLine = buffer.baseY + buffer.cursorY;
      let marker = null;
      try { marker = t.registerMarker(row - cursorLine); } catch (_) {}
      if (!marker) return null;
      return { marker, offset: (pos.y - row) * t.cols + pos.x };
    };
    const start = make(sel.start);
    const end = make(sel.end);
    this._disposeSelectionAnchor();
    if (!start || !end) {
      if (start) start.marker.dispose();
      if (end) end.marker.dispose();
      return;
    }
    this._selAnchor = {
      start, end, cols: t.cols,
      sx: sel.start.x, sy: sel.start.y, ex: sel.end.x, ey: sel.end.y
    };
  }

  /** @private */
  _disposeSelectionAnchor() {
    if (!this._selAnchor) return;
    try { this._selAnchor.start.marker.dispose(); } catch (_) {}
    try { this._selAnchor.end.marker.dispose(); } catch (_) {}
    this._selAnchor = null;
  }

  /**
   * After a width change, move the selection endpoints to where their
   * text now is. Clears the selection if its lines were dropped (marker
   * disposed: trimmed scrollback or a full screen resync).
   * @private
   */
  _remapSelectionAfterReflow() {
    const a = this._selAnchor;
    const t = this.terminal;
    if (!a || !t || a.cols === t.cols) return;
    if (a.start.marker.isDisposed || a.end.marker.isDisposed ||
        a.start.marker.line < 0 || a.end.marker.line < 0) {
      this._disposeSelectionAnchor();
      this.clearSelection();
      return;
    }
    const cols = t.cols;
    const last = t.buffer.active.length - 1;
    const place = (p) => ({
      x: Math.min(cols - 1, p.offset % cols),
      y: Math.max(0, Math.min(last, p.marker.line + Math.floor(p.offset / cols)))
    });
    this.selection.start = place(a.start);
    this.selection.end = place(a.end);
    // Re-anchor at the new width (offsets stay valid, rows may differ).
    a.cols = cols;
    a.sx = this.selection.start.x; a.sy = this.selection.start.y;
    a.ex = this.selection.end.x; a.ey = this.selection.end.y;
  }

  /**
   * Same width, but the anchored lines moved (scrollback trimmed while
   * output streams in): shift the endpoints with them. Clears the
   * selection when its lines left the buffer.
   * @private
   */
  _followSelectionAnchor() {
    const a = this._selAnchor;
    if (!a || !this.selection.active) return;
    if (a.cols !== this.terminal.cols) {
      this._remapSelectionAfterReflow();
      this._updateSelection();
      return;
    }
    if (a.start.marker.isDisposed || a.end.marker.isDisposed ||
        a.start.marker.line < 0 || a.end.marker.line < 0) {
      this.clearSelection();
      return;
    }
    const startRow = a.start.marker.line + Math.floor(a.start.offset / a.cols);
    if (startRow === a.sy) return; // nothing moved
    const delta = startRow - a.sy;
    this.selection.start = { x: this.selection.start.x, y: this.selection.start.y + delta };
    this.selection.end = { x: this.selection.end.x, y: this.selection.end.y + delta };
    a.sy += delta;
    a.ey += delta;
    this._updateSelection();
  }

  /**
   * Scroll so the selection is on screen (a resize usually jumps the
   * viewport to the bottom).
   * @private
   */
  _revealSelection() {
    const t = this.terminal;
    const sel = this.selection;
    if (!t || !sel.active || !sel.start || !sel.end) return;
    const top = Math.min(sel.start.y, sel.end.y);
    const bottom = Math.max(sel.start.y, sel.end.y);
    const vy = t.buffer.active.viewportY;
    if (top >= vy && bottom < vy + t.rows) return;
    const target = Math.max(0, top - Math.floor(t.rows / 3));
    try { t.scrollToLine(target); } catch (_) {}
    requestAnimationFrame(() => {
      if (this.selection.active) this._updateSelection();
    });
  }

  clearSelection() {
    this._disposeSelectionAnchor();
    this.selection.active = false;
    this.selection.start = null;
    this.selection.end = null;
    this.selection.text = '';
    this.hideContextMenu();
    
    // Stop scroll tracking since selection is cleared
    this._stopScrollTracking();
    
    // Reset selecting mode to allow keyboard input
    this.touchState.isSelecting = false;
    
    // Reset context menu positioning flag
    this.contextMenuUserPositioned = false;
    
    this._updateSelection();
    
    // Allow keyboard input again after selection is cleared
    this._enableKeyboardInput();
  }

  /**
   * Refresh selection overlay positions
   * Called after font size changes or terminal dimension changes
   */
  refreshSelection() {
    if (this.selection.active) {
      requestAnimationFrame(() => {
        if (this.selection.active) {
          this._updateSelection();
        }
      });
    }
  }
  
  /**
   * Focus hidden textarea for keyboard input
   * @private
   */
  _focusHiddenTextarea(opts) {
    // Don't focus keyboard if we're in selection mode or selection is active
    if (this.touchState.isSelecting || this.selection.active) {
      return;
    }

    if (this.hiddenTextarea) {
      // Already focused (e.g. re-focus after a mobile-keys-bar tap or a
      // screen-sync while the keyboard stayed open): leave everything
      // untouched. Re-running the readonly dance or focusing again would
      // at best be a no-op and at worst tear down the IME session.
      //
      // Exception: the user tapped the terminal (a real gesture) while
      // the field is focused but the keyboard was dismissed with the
      // Android back button. focus() on an already focused element does
      // not bring the keyboard back, so re-open it explicitly.
      if (document.activeElement === this.hiddenTextarea) {
        if (opts && opts.userGesture && this._keyboardProbablyHidden()) {
          this._reshowKeyboard();
        }
        return;
      }

      // Remove readonly to allow keyboard
      this.hiddenTextarea.removeAttribute('readonly');
      // Do NOT clear the textarea on refocus. The diff baseline
      // (_sentValue) tracks exactly what was sent to the terminal, so
      // stale-looking content is NOT stale: textarea, baseline and the
      // remote prompt line all agree. Clearing here (v1.7.0 behaviour)
      // is a programmatic assignment INVISIBLE to Gboard, desyncing its
      // field model — the "hel" + autocomplete → "helhel" bug. Keeping
      // the text lets the IME operate on the real pending line so
      // suggestion taps send only the true delta.
      //
      // CRITICAL: the diff is append-at-end semantics (longest common
      // prefix from the END of the sent baseline). After a programmatic
      // focus() the caret typically lands at position 0 (NOT at the end
      // of the text), so the next keystroke would be inserted at the
      // START of the field — the diff then sees total divergence and
      // re-sends the ENTIRE field, retyping already-echoed words on
      // every keystroke after a tap (the "repeats words without
      // autocomplete" regression). Force the caret to the end so typing
      // appends, matching both the diff and the remote prompt cursor.
      const len = this.hiddenTextarea.value.length;
      this._trace('focus-request', { from: document.activeElement ? document.activeElement.tagName : null });
      this.hiddenTextarea.focus();
      try { this.hiddenTextarea.setSelectionRange(len, len); } catch (_) {}
      this._keyboardCollapsed = false;
    }
  }

  /**
   * Re-open a dismissed virtual keyboard on an already focused field:
   * blur + focus inside the tap's user gesture. The field content is
   * deliberately kept across the pair (no pending reset is applied on
   * this blur) so Gboard's model cannot diverge from the DOM even if
   * Chrome coalesces the two focus changes into one IME update.
   * @private
   */
  _reshowKeyboard() {
    const ta = this.hiddenTextarea;
    if (!ta) return;
    this._trace('reshow', {});
    this._suppressBlurReset = true;
    this._intentionalBlur = true;
    try { ta.blur(); } finally { this._suppressBlurReset = false; }
    const len = typeof ta.value === 'string' ? ta.value.length : 0;
    ta.focus();
    try { ta.setSelectionRange(len, len); } catch (_) {}
    this._keyboardCollapsed = false;
  }

  /**
   * Remember the tallest layout viewport seen at the current width
   * (called at init and on every resize / visual-viewport event).
   * @private
   */
  _noteViewportHeight() {
    if (typeof window === 'undefined') return;
    const w = window.innerWidth;
    const h = window.innerHeight;
    if (!(w > 0 && h > 0)) return;
    if (!(this._maxInnerHeightByWidth[w] >= h)) {
      this._maxInnerHeightByWidth[w] = h;
    }
  }

  /**
   * Best-effort "is the virtual keyboard currently dismissed?" for a
   * focused field. Two signals: an overlay keyboard shrinks the visual
   * viewport below the layout viewport; a `resizes-content` keyboard
   * (this app's meta viewport) shrinks the layout viewport itself, which
   * shows as innerHeight well below the tallest height seen at this
   * width. When neither says "keyboard up", assume it is hidden — the
   * cost of a wrong guess is one blur/focus flicker, while a missed
   * re-open leaves the user with no way to get the keyboard back.
   * @private
   */
  _keyboardProbablyHidden() {
    if (typeof window === 'undefined') return false;
    this._noteViewportHeight();
    const vv = window.visualViewport;
    if (vv && typeof vv.height === 'number' && window.innerHeight - vv.height > 100) {
      return false;
    }
    const ref = this._maxInnerHeightByWidth[window.innerWidth] || window.innerHeight;
    return window.innerHeight >= ref - 120;
  }

  /**
   * Collapse keyboard by blurring hidden textarea
   * @private
   */
  _collapseKeyboard() {
    if (this.hiddenTextarea) {
      // Already collapsed (this runs on every touchstart) — nothing to do.
      if (this._keyboardCollapsed) return;
      this._keyboardCollapsed = true;
      this._intentionalBlur = true;
      this._trace('collapse', {});
      this.hiddenTextarea.blur();
      // Restore readonly to prevent keyboard on any accidental focus
      this.hiddenTextarea.setAttribute('readonly', 'true');
      // The blur tore down the IME session, so this is the one place a
      // programmatic clear cannot desync Gboard's field model. Drop the
      // accumulated (already submitted) text so the field doesn't grow
      // for the whole session. Blur also ends any composition.
      this._isComposing = false;
      this._pendingTrackingReset = false;
      this._resetInputTracking();
      // Also blur any active element that might have focus
      if (document.activeElement && document.activeElement !== document.body) {
        document.activeElement.blur();
      }
    }
  }

  /**
   * Enable keyboard input by removing readonly from hidden textarea
   * @private
   */
  _enableKeyboardInput() {
    if (this.hiddenTextarea) {
      this.hiddenTextarea.removeAttribute('readonly');
      this._keyboardCollapsed = false;
    }
  }
  
  /**
   * Send text to terminal
   * @private
   */
  _sendToTerminal(text) {
    const session = this.app.sessions.get(this.sessionId);
    if (session && session.connected && session.isController) {
      this.app.socket.emit('ssh-data', { sessionId: this.sessionId, data: text });
    }
  }
  
  /**
   * Handle context menu event (right-click)
   * @private
   */
  _handleContextMenu(e) {
    if (!this.app.isMobile) return;
    
    e.preventDefault();
    e.stopPropagation();
    this._returnFocusAfterLongPress();
    
    const coords = this._screenToTerminalCoords(e.clientX, e.clientY);
    if (coords) {
      // If no selection, select word at position
      if (!this.selection.active) {
        const wordRange = this._getWordAtPosition(coords.x, coords.y);
        if (wordRange) {
          this.selection.start = wordRange.start;
          this.selection.end = wordRange.end;
          this.selection.active = true;
          this._updateSelection();
        }
      }
      
      this._showContextMenu(e.clientX, e.clientY);
    }
  }
  
  /**
   * Handle window resize
   * @private
   */
  _handleResize() {
    this._noteViewportHeight();
    if (this.selection.active) {
      requestAnimationFrame(() => {
        if (this.selection.active) {
          this._updateSelection();
        }
      });
    }
  }
  
  /**
   * Handle visual viewport changes (keyboard show/hide)
   * @private
   */
  _handleVisualViewport() {
    if (!window.visualViewport) return;
    this._noteViewportHeight();
    
    const viewportHeight = window.visualViewport.height;
    const windowHeight = window.innerHeight;
    
    // Detect keyboard visibility
    const keyboardHeight = windowHeight - viewportHeight;
    const wasKeyboardVisible = this.viewport.isKeyboardVisible;
    this.viewport.isKeyboardVisible = keyboardHeight > 100; // Threshold for keyboard detection
    this.viewport.keyboardHeight = keyboardHeight;
    
    // Adjust when the keyboard appears/disappears, and also while it stays
    // up but the space changes (rotation, emoji panel, floating keyboard):
    // the old code only reacted to the show/hide flip and kept a stale
    // pixel height after a rotation.
    const heightChanged = this.viewport.isKeyboardVisible &&
      Math.abs((this._appliedKeyboardViewportHeight || 0) - viewportHeight) > 1;
    if (this.viewport.isKeyboardVisible !== wasKeyboardVisible || heightChanged) {
      this._adjustForKeyboard({ skipScroll: this.viewport.isKeyboardVisible === wasKeyboardVisible });
    }
  }
  
  /**
   * Adjust terminal for virtual keyboard
   * @private
   */
  _adjustForKeyboard(opts) {
    if (!this.terminalElement || this._destroyed) return;
    
    if (this.viewport.isKeyboardVisible) {
      // Keyboard is visible - adjust viewport
      const availableHeight = window.visualViewport.height;
      this._appliedKeyboardViewportHeight = availableHeight;
      this.terminalElement.style.height = `${availableHeight}px`;
      
      // Scroll terminal into view (only when the keyboard just appeared,
      // and only for the tab on screen)
      const isActive = !this.app || this.app.activeSessionId === this.sessionId;
      if (isActive && !(opts && opts.skipScroll)) {
        this.terminalElement.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    } else {
      // Keyboard is hidden - restore original height
      this._appliedKeyboardViewportHeight = 0;
      this.terminalElement.style.height = '';
    }
    // Hidden tabs only keep their inline height in step; the refit happens
    // when they are shown (switchTab fits the terminal).
    if (this.app && this.app.activeSessionId !== this.sessionId) return;
    
    // Refit terminal. Prefer the app's guarded refit (it refuses to fit a
    // hidden/unlaid-out container, which a bare fit() would resize to a
    // bogus 10x5) and falls back to fit() when the app isn't reachable.
    if (this.session.fitAddon) {
      requestAnimationFrame(() => {
        try {
          if (this.app && typeof this.app._fitTerminal === 'function') {
            this.app._fitTerminal(this.session);
          } else {
            this.session.fitAddon.fit();
          }
        } catch (err) {
          console.warn('[MobileTerminal] Failed to fit terminal:', err);
        }
      });
    }
  }
  
  /**
   * Handle keydown events
   * @private
   */
  _handleKeyDown(e) {
    // Every session's handler listens on document. Only the one whose
    // input field has focus (or, with no editable focus, the active tab's
    // handler while it holds a selection) may act; otherwise Ctrl+V pasted
    // into EVERY open tab and Ctrl+V/Ctrl+A were swallowed in other inputs.
    if (!(e.ctrlKey || e.metaKey) || typeof e.key !== 'string') return;
    const target = e.target;
    const ownField = !!this.hiddenTextarea && target === this.hiddenTextarea;
    const editable = target && target !== document.body &&
      (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName || ''));
    const isActiveTab = this.app && this.app.activeSessionId === this.sessionId;
    if (!ownField && (editable || !isActiveTab)) return;

    switch (e.key.toLowerCase()) {
      case 'c':
        if (this.selection.active) {
          e.preventDefault();
          this._copySelection();
        }
        break;
      case 'v':
        if (!ownField && !this.selection.active) return;
        e.preventDefault();
        this._pasteInProgress = true;
        this._pasteFromClipboard().finally(() => {
          setTimeout(() => { this._pasteInProgress = false; }, 100);
        });
        break;
      case 'a':
        if (this.selection.active) {
          e.preventDefault();
          this._selectAll();
        } else if (ownField && e.ctrlKey && !e.metaKey && !e.altKey) {
          // Typing in the terminal: Ctrl+A is the shell's
          // beginning-of-line, not "select the hidden field".
          e.preventDefault();
          this._sendToTerminal('\x01');
        }
        break;
    }
  }
}

// Export for use in app.js
if (typeof window !== 'undefined') {
  window.MobileTerminalHandler = MobileTerminalHandler;
}